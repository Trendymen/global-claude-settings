import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SCHEDULE = {
  hour: 22,
  minute: 30,
  utcOffsetMinutes: 480, // Asia/Shanghai (UTC+8)
};

export const DEFAULT_RETRY_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_ON_TIME_GRACE_MS = 60_000;
export const DEFAULT_LOCK_STALE_MS = 120_000;
export const DEFAULT_READ_RETRY_MS = [25, 75, 150];
export const DEFAULT_WRITE_RETRY_MS = [25, 75, 150, 300];

const TRANSIENT_IO_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const CONVERSATION_NOT_FOUND_RE = /not[\s_-]*found|does\s+not\s+exist|no\s+such\s+conversation/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatUtcYmd(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/**
 * 按固定 UTC 偏移量计算最近一个已到点的排期槽位与下一个排期槽位。
 */
export function computeScheduleWindow(nowMs, schedule = DEFAULT_SCHEDULE) {
  const hour = schedule.hour ?? DEFAULT_SCHEDULE.hour;
  const minute = schedule.minute ?? DEFAULT_SCHEDULE.minute;
  const utcOffsetMinutes = schedule.utcOffsetMinutes ?? DEFAULT_SCHEDULE.utcOffsetMinutes;
  const offsetMs = utcOffsetMinutes * 60_000;

  const shiftedNow = new Date(nowMs + offsetMs);
  const year = shiftedNow.getUTCFullYear();
  const month = shiftedNow.getUTCMonth();
  const day = shiftedNow.getUTCDate();

  const todaySlotMs = Date.UTC(year, month, day, hour, minute, 0, 0) - offsetMs;

  if (nowMs >= todaySlotMs) {
    const nextSlotMs = Date.UTC(year, month, day + 1, hour, minute, 0, 0) - offsetMs;
    return {
      latestSlotKey: formatUtcYmd(new Date(todaySlotMs + offsetMs)),
      latestSlotMs: todaySlotMs,
      nextSlotKey: formatUtcYmd(new Date(nextSlotMs + offsetMs)),
      nextSlotMs,
    };
  }

  const prevSlotMs = Date.UTC(year, month, day - 1, hour, minute, 0, 0) - offsetMs;
  return {
    latestSlotKey: formatUtcYmd(new Date(prevSlotMs + offsetMs)),
    latestSlotMs: prevSlotMs,
    nextSlotKey: formatUtcYmd(new Date(todaySlotMs + offsetMs)),
    nextSlotMs: todaySlotMs,
  };
}

/**
 * 判断当前是否需要触发（准点触发、错过补发或失败重试）。
 */
export function evaluateDispatchNeed({
  nowMs,
  cursorUpdatedAt = null,
  state = {},
  schedule = DEFAULT_SCHEDULE,
  retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  onTimeGraceMs = DEFAULT_ON_TIME_GRACE_MS,
}) {
  const win = computeScheduleWindow(nowMs, schedule);

  const cursorMs = typeof cursorUpdatedAt === 'string' ? Date.parse(cursorUpdatedAt) : Number.NaN;
  if (Number.isFinite(cursorMs) && cursorMs >= win.latestSlotMs) {
    return {
      shouldDispatch: false,
      reason: 'cursor_already_covered',
      ...win,
    };
  }

  if (typeof state?.lastDispatchedSlot === 'string' && state.lastDispatchedSlot >= win.latestSlotKey) {
    return {
      shouldDispatch: false,
      reason: 'slot_already_dispatched',
      ...win,
    };
  }

  if (state?.lastAttemptSlot === win.latestSlotKey && state?.lastAttemptStatus === 'failed') {
    const failures = Math.max(1, Number(state.consecutiveFailures) || 1);
    if (failures >= maxRetries) {
      return {
        shouldDispatch: false,
        reason: 'max_retries_exhausted',
        ...win,
      };
    }

    const backoffList = retryBackoffMs.length > 0 ? retryBackoffMs : DEFAULT_RETRY_BACKOFF_MS;
    const delayMs = backoffList[Math.min(failures - 1, backoffList.length - 1)];
    const attemptMs = typeof state.lastAttemptAt === 'string' ? Date.parse(state.lastAttemptAt) : Number.NaN;

    if (Number.isFinite(attemptMs) && nowMs < attemptMs + delayMs) {
      return {
        shouldDispatch: false,
        reason: 'retry_backoff',
        retryAfterMs: attemptMs + delayMs - nowMs,
        ...win,
      };
    }

    return {
      shouldDispatch: true,
      reason: 'retry_after_failure',
      ...win,
    };
  }

  const isOnTime = nowMs - win.latestSlotMs <= onTimeGraceMs;
  return {
    shouldDispatch: true,
    reason: isOnTime ? 'scheduled_slot_due' : 'catch_up_missed_slot',
    ...win,
  };
}

/**
 * 区分不存在、损坏 JSON 与瞬态 IO 错误的异步读取，对 Windows 锁冲突做短退避重试。
 */
export async function readJsonFile(
  filePath,
  {
    retryDelaysMs = DEFAULT_READ_RETRY_MS,
    readFileFn = (p) => fs.readFileSync(p, 'utf8'),
  } = {}
) {
  let raw;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      raw = readFileFn(filePath);
      break;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { status: 'missing' };
      }
      if (TRANSIENT_IO_CODES.has(err?.code) && attempt < retryDelaysMs.length) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      return {
        status: 'io_error',
        code: err?.code || 'IO_ERROR',
        error: err,
      };
    }
  }

  try {
    return { status: 'ok', value: JSON.parse(raw) };
  } catch (err) {
    return { status: 'corrupt', error: err };
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 原子写入 JSON，对 Windows 瞬态重命名锁冲突按退避间隔重试。
 */
export async function writeJsonAtomic(
  filePath,
  data,
  {
    retryDelaysMs = DEFAULT_WRITE_RETRY_MS,
    renameFn = (src, dst) => fs.renameSync(src, dst),
  } = {}
) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      renameFn(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (TRANSIENT_IO_CODES.has(err?.code) && attempt < retryDelaysMs.length) {
        await sleep(retryDelaysMs[attempt]);
        continue;
      }
      break;
    }
  }

  try {
    fs.unlinkSync(tmpPath);
  } catch {
    // 忽略临时文件清理失败
  }
  throw lastErr;
}

export function resolveInitialConversationId({
  stateConversationId = '',
  envConversationId = '',
  eventsDir = '',
  fallbackConversationId = '',
}) {
  if (typeof stateConversationId === 'string' && stateConversationId.trim()) {
    return stateConversationId.trim();
  }
  if (typeof envConversationId === 'string' && envConversationId.trim()) {
    return envConversationId.trim();
  }

  if (eventsDir && fs.existsSync(eventsDir)) {
    try {
      const files = fs
        .readdirSync(eventsDir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .reverse();

      for (const name of files) {
        const ev = readJsonSafe(path.join(eventsDir, name), null);
        const id =
          ev?.payload?.sendMessage?.recipientId ||
          ev?.payload?.newConversation?.conversationId ||
          '';
        if (typeof id === 'string' && id.trim()) {
          return id.trim();
        }
      }
    } catch {
      // 读取历史事件目录失败时回退默认值
    }
  }

  return typeof fallbackConversationId === 'string' ? fallbackConversationId.trim() : '';
}

export function resolveAgentApiCommand(env = process.env, options = {}) {
  const {
    batPath,
    posixBinPath,
    existsSync = fs.existsSync,
    platform = process.platform,
  } = options;

  const exeFromEnv = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string'
    ? env.ANTIGRAVITY_AGENTAPI_EXE.trim()
    : '';
  if (exeFromEnv) {
    return { file: exeFromEnv, prefixArgs: ['agentapi'] };
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const appDataDir = typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()
    ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
    : pathApi.join(os.homedir(), '.gemini', 'antigravity');

  if (batPath || platform === 'win32') {
    const resolvedBatPath = batPath || pathApi.join(appDataDir, 'bin', 'agentapi.bat');
    if (existsSync(resolvedBatPath)) {
      try {
        const content = fs.readFileSync(resolvedBatPath, 'utf8');
        const match = /"([^"]+\.exe)"\s+agentapi\b/i.exec(content);
        if (match?.[1]) {
          return { file: match[1], prefixArgs: ['agentapi'] };
        }
      } catch {
        // 回退默认命令名
      }
    }
    return { file: 'agentapi', prefixArgs: [] };
  }

  const candidatePosixBin = posixBinPath || pathApi.join(appDataDir, 'bin', 'agentapi');
  if (existsSync(candidatePosixBin)) {
    return { file: candidatePosixBin, prefixArgs: [] };
  }

  return { file: 'agentapi', prefixArgs: [] };
}

export function parseAgentApiOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid agentapi JSON output: ${err.message}`);
  }
  if (typeof parsed?.error === 'string' && parsed.error.trim()) {
    throw new Error(parsed.error.trim());
  }
  return parsed;
}

export function extractAgentApiError(err) {
  for (const stream of [err?.stdout, err?.stderr]) {
    const text = String(stream ?? '').trim();
    if (!text) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  }
  return String(err?.stderr || err?.stdout || err?.message || err).trim() || 'agentapi execution failed';
}

export function buildConversationServiceUrl(lsAddr, method) {
  const cleaned = String(lsAddr ?? '').trim().replace(/\/+$/, '');
  const base = /^https?:\/\//i.test(cleaned) ? cleaned : `http://${cleaned}`;
  return `${base}/product.v1.ConversationService/${method}`;
}

/**
 * 解析 ConversationService/GetConversation 响应。
 * 仅在 Connect 响应体明确给出 code === 'not_found' 时判定会话不存在；
 * 其他 HTTP 404（如路径错误、unimplemented）及非法 JSON 均判为 error，避免误建重复会话。
 */
export function parseGetConversationResponse(status, ok, bodyText) {
  let parsed = null;
  if (typeof bodyText === 'string' && bodyText.trim()) {
    try {
      const candidate = JSON.parse(bodyText);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate;
      }
    } catch {
      parsed = null;
    }
  }

  if (parsed?.code === 'not_found') {
    return { status: 'not_found' };
  }
  if (!ok) {
    return {
      status: 'error',
      error: parsed?.message || parsed?.code || `HTTP ${status}`,
    };
  }
  if (!parsed) {
    return {
      status: 'error',
      error: 'invalid JSON response',
    };
  }

  return {
    status: 'ok',
    archived: Boolean(parsed.annotations?.archived),
    runState: String(parsed.state?.runState || ''),
  };
}

export function validateSidecarEnv(env = process.env) {
  const required = ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'];
  const missing = required.filter((k) => !String(env?.[k] ?? '').trim());
  return { ok: missing.length === 0, missing };
}

/**
 * 将提炼任务投递到目标会话；若会话已归档或不存在则回退新建会话。
 */
export async function dispatchToConversation({
  conversationId,
  prompt,
  model,
  title,
  getConversation,
  sendMessage,
  createConversation,
  logger = () => {},
}) {
  let shouldCreateNew = !conversationId;

  if (conversationId && typeof getConversation === 'function') {
    const inspect = await getConversation(conversationId);
    if (inspect?.status === 'ok') {
      if (inspect.runState === 'RUN_STATE_RUNNING' || inspect.runState === 'RUN_STATE_CANCELLING') {
        return {
          status: 'deferred',
          reason: 'conversation_running',
          conversationId,
        };
      }
      if (inspect.archived) {
        logger(`Conversation ${conversationId} is archived; creating a new conversation.`);
        shouldCreateNew = true;
      }
    } else if (inspect?.status === 'not_found') {
      logger(`Conversation ${conversationId} not found; creating a new conversation.`);
      shouldCreateNew = true;
    } else if (inspect?.status === 'error') {
      logger(`Conversation precheck unavailable (${inspect.error || 'unknown'}); trying send-message directly.`);
    }
  }

  if (!shouldCreateNew && conversationId) {
    try {
      await sendMessage(conversationId, prompt, { model });
      return {
        status: 'dispatched',
        action: 'send_message',
        conversationId,
      };
    } catch (err) {
      if (CONVERSATION_NOT_FOUND_RE.test(String(err?.message || err))) {
        logger(`send-message reported missing conversation ${conversationId}; falling back to new-conversation.`);
        shouldCreateNew = true;
      } else {
        throw err;
      }
    }
  }

  const created = await createConversation(prompt, { model, title });
  const newId = typeof created?.conversationId === 'string' ? created.conversationId.trim() : '';
  if (!newId) {
    throw new Error('new-conversation succeeded without returning conversationId');
  }
  return {
    status: 'dispatched',
    action: 'new_conversation',
    conversationId: newId,
  };
}

function acquireDispatchLock(lockPath, nowMs, staleMs = DEFAULT_LOCK_STALE_MS) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const content = JSON.stringify({
    pid: process.pid,
    token,
    acquiredAt: new Date(nowMs).toISOString(),
    acquiredAtMs: nowMs,
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }
      return {
        release() {
          const current = readJsonSafe(lockPath, null);
          if (current?.token === token) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // 忽略锁清理失败
            }
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      const existing = readJsonSafe(lockPath, null);
      let existingMs = Number(existing?.acquiredAtMs);
      if (!Number.isFinite(existingMs)) {
        try {
          existingMs = fs.statSync(lockPath).mtimeMs;
        } catch {
          existingMs = 0;
        }
      }
      if (nowMs - existingMs >= staleMs) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // 已被其他实例清理时进入下一次抢占
        }
        continue;
      }
      return null;
    }
  }

  return null;
}

export async function claimSchedulerOwnership(
  ownerPath,
  instanceId,
  nowMs = Date.now(),
  writeFn = writeJsonAtomic
) {
  await writeFn(ownerPath, {
    instanceId,
    pid: process.pid,
    startedAt: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
  });
}

/**
 * 校验当前实例是否仍为最新接管者。
 * 遇瞬态 IO 错误返回 'io_error'（fail-closed），既不放行投递也不误杀主实例。
 */
export async function checkOwnership(ownerPath, instanceId, { readJsonFn = readJsonFile } = {}) {
  if (!ownerPath || !instanceId) return 'owner';
  const res = await readJsonFn(ownerPath);
  if (res.status === 'io_error') {
    return 'io_error';
  }
  if (res.status !== 'ok' || !res.value || typeof res.value !== 'object') {
    return 'owner';
  }
  const currentId = typeof res.value.instanceId === 'string' ? res.value.instanceId.trim() : '';
  if (!currentId) {
    return 'owner';
  }
  return currentId === instanceId ? 'owner' : 'superseded';
}

function mergeStateWithFallback(diskState, memoryFallbackState) {
  if (!memoryFallbackState || typeof memoryFallbackState !== 'object') {
    return diskState;
  }
  const diskSlot = typeof diskState?.lastDispatchedSlot === 'string' ? diskState.lastDispatchedSlot : '';
  const memSlot =
    typeof memoryFallbackState.lastDispatchedSlot === 'string' ? memoryFallbackState.lastDispatchedSlot : '';
  if (memSlot && memSlot >= diskSlot) {
    return { ...diskState, ...memoryFallbackState };
  }
  return diskState;
}

async function loadStateAndCursor(statePath, cursorPath, { readJsonFn, memoryFallbackState, logger }) {
  const [stateRead, cursorRead] = await Promise.all([readJsonFn(statePath), readJsonFn(cursorPath)]);

  if (stateRead.status === 'io_error') {
    logger(`State file transiently unreadable (${stateRead.code}); skipping tick.`);
    return { ok: false, reason: 'state_io_error' };
  }
  if (cursorRead.status === 'io_error') {
    logger(`Cursor file transiently unreadable (${cursorRead.code}); skipping tick.`);
    return { ok: false, reason: 'cursor_io_error' };
  }

  if (stateRead.status === 'corrupt') {
    logger(`State file JSON is corrupt; falling back safely.`);
  }
  if (cursorRead.status === 'corrupt') {
    logger(`Cursor file JSON is corrupt; treating cursorUpdatedAt as unknown.`);
  }

  const diskState =
    stateRead.status === 'ok' && stateRead.value && typeof stateRead.value === 'object' ? stateRead.value : {};
  const cursor =
    cursorRead.status === 'ok' && cursorRead.value && typeof cursorRead.value === 'object' ? cursorRead.value : {};

  return {
    ok: true,
    state: mergeStateWithFallback(diskState, memoryFallbackState),
    cursor,
  };
}

/**
 * 执行单轮调度检查：读取最新游标与状态，按需投递并持久化结果。
 */
export async function runSchedulerTick({
  nowMs,
  clock,
  statePath,
  cursorPath,
  lockPath,
  ownerPath = '',
  instanceId = '',
  memoryFallbackState = null,
  eventsDir = '',
  envConversationId = '',
  fallbackConversationId = '',
  prompt,
  model,
  title,
  schedule = DEFAULT_SCHEDULE,
  retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  onTimeGraceMs = DEFAULT_ON_TIME_GRACE_MS,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  readJsonFn = readJsonFile,
  writeStateFn = writeJsonAtomic,
  getConversation,
  sendMessage,
  createConversation,
  logger = () => {},
}) {
  const getNow = typeof clock === 'function' ? clock : () => (nowMs ?? Date.now());
  const checkNowMs = getNow();

  const preOwner = await checkOwnership(ownerPath, instanceId, { readJsonFn });
  if (preOwner === 'superseded') {
    return { outcome: 'superseded', reason: 'superseded_by_newer_instance' };
  }
  if (preOwner === 'io_error') {
    return { outcome: 'skipped', reason: 'owner_io_error' };
  }

  const preLoad = await loadStateAndCursor(statePath, cursorPath, {
    readJsonFn,
    memoryFallbackState,
    logger,
  });
  if (!preLoad.ok) {
    return { outcome: 'skipped', reason: preLoad.reason };
  }

  const initialDecision = evaluateDispatchNeed({
    nowMs: checkNowMs,
    cursorUpdatedAt: preLoad.cursor?.updatedAt ?? null,
    state: preLoad.state,
    schedule,
    retryBackoffMs,
    maxRetries,
    onTimeGraceMs,
  });

  if (!initialDecision.shouldDispatch) {
    return {
      outcome: 'skipped',
      reason: initialDecision.reason,
      slotKey: initialDecision.latestSlotKey,
      nextSlotMs: initialDecision.nextSlotMs,
      retryAfterMs: initialDecision.retryAfterMs,
    };
  }

  const lock = acquireDispatchLock(lockPath, checkNowMs, lockStaleMs);
  if (!lock) {
    return {
      outcome: 'skipped',
      reason: 'lock_busy',
      slotKey: initialDecision.latestSlotKey,
      nextSlotMs: initialDecision.nextSlotMs,
    };
  }

  try {
    const lockedOwner = await checkOwnership(ownerPath, instanceId, { readJsonFn });
    if (lockedOwner === 'superseded') {
      return { outcome: 'superseded', reason: 'superseded_by_newer_instance' };
    }
    if (lockedOwner === 'io_error') {
      return { outcome: 'skipped', reason: 'owner_io_error' };
    }

    // 加锁后重读一次，防止极短窗口内的重复投递
    const loaded = await loadStateAndCursor(statePath, cursorPath, {
      readJsonFn,
      memoryFallbackState,
      logger,
    });
    if (!loaded.ok) {
      return { outcome: 'skipped', reason: loaded.reason };
    }

    const decisionNowMs = getNow();
    const decision = evaluateDispatchNeed({
      nowMs: decisionNowMs,
      cursorUpdatedAt: loaded.cursor?.updatedAt ?? null,
      state: loaded.state,
      schedule,
      retryBackoffMs,
      maxRetries,
      onTimeGraceMs,
    });

    if (!decision.shouldDispatch) {
      return {
        outcome: 'skipped',
        reason: decision.reason,
        slotKey: decision.latestSlotKey,
        nextSlotMs: decision.nextSlotMs,
        retryAfterMs: decision.retryAfterMs,
      };
    }

    const conversationId = resolveInitialConversationId({
      stateConversationId: loaded.state.conversationId,
      envConversationId,
      eventsDir,
      fallbackConversationId,
    });

    // 边界 1：仅包裹真实投递动作，避免状态写盘错误被误判为投递失败
    let dispatchResult;
    try {
      dispatchResult = await dispatchToConversation({
        conversationId,
        prompt,
        model,
        title,
        getConversation,
        sendMessage,
        createConversation,
        logger,
      });
    } catch (err) {
      const failedNowIso = new Date(getNow()).toISOString();
      const prevFailures =
        loaded.state.lastAttemptSlot === decision.latestSlotKey &&
        loaded.state.lastAttemptStatus === 'failed'
          ? Number(loaded.state.consecutiveFailures) || 0
          : 0;
      const errMsg = String(err?.message || err);

      // 失败时不固化 fallbackConversationId，仅保留原本已确认的 state.conversationId
      const failedState = {
        ...loaded.state,
        lastAttemptSlot: decision.latestSlotKey,
        lastAttemptAt: failedNowIso,
        lastAttemptStatus: 'failed',
        lastError: errMsg,
        consecutiveFailures: prevFailures + 1,
      };
      try {
        await writeStateFn(statePath, failedState);
      } catch (saveErr) {
        logger(`Warning: failed to persist dispatch error state: ${saveErr?.message || saveErr}`);
      }

      logger(
        `Failed to dispatch slot ${decision.latestSlotKey} (attempt ${prevFailures + 1}/${maxRetries}): ${errMsg}`
      );

      return {
        outcome: 'failed',
        reason: decision.reason,
        error: errMsg,
        consecutiveFailures: prevFailures + 1,
        slotKey: decision.latestSlotKey,
        nextSlotMs: decision.nextSlotMs,
      };
    }

    if (dispatchResult.status === 'deferred') {
      return {
        outcome: 'deferred',
        reason: dispatchResult.reason,
        slotKey: decision.latestSlotKey,
        nextSlotMs: decision.nextSlotMs,
      };
    }

    // 边界 2：投递已成功，独立落盘；落盘失败保留内存兜底，绝不写 failed 或丢弃新会话 ID
    const dispatchedIso = new Date(getNow()).toISOString();
    const nextState = {
      ...loaded.state,
      conversationId: dispatchResult.conversationId,
      lastDispatchedSlot: decision.latestSlotKey,
      lastDispatchedAt: dispatchedIso,
      lastDispatchReason: decision.reason,
      lastDispatchAction: dispatchResult.action,
      lastAttemptSlot: decision.latestSlotKey,
      lastAttemptAt: dispatchedIso,
      lastAttemptStatus: 'ok',
      lastError: null,
      consecutiveFailures: 0,
    };

    let statePersisted = true;
    let stateSaveError = null;
    try {
      await writeStateFn(statePath, nextState);
    } catch (saveErr) {
      statePersisted = false;
      stateSaveError = String(saveErr?.message || saveErr);
      logger(
        `Warning: slot ${decision.latestSlotKey} dispatched to ${dispatchResult.conversationId}, ` +
          `but persisting state failed (${stateSaveError}); keeping in-memory guard to prevent duplicate dispatch.`
      );
    }

    logger(
      `Dispatched slot ${decision.latestSlotKey} (${decision.reason}) via ${dispatchResult.action} -> ${dispatchResult.conversationId}`
    );

    return {
      outcome: 'dispatched',
      statePersisted,
      stateSaveError,
      dispatchedState: nextState,
      reason: decision.reason,
      action: dispatchResult.action,
      conversationId: dispatchResult.conversationId,
      slotKey: decision.latestSlotKey,
      nextSlotMs: decision.nextSlotMs,
    };
  } finally {
    lock.release();
  }
}
