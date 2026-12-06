#!/usr/bin/env node
/**
 * claude-mem 跨项目个人偏好提炼常驻调度器（Antigravity sidecar）。
 * 每天 22:30（Asia/Shanghai）准点触发；若错过 22:30，下次打开 Antigravity
 * 或系统休眠唤醒后立即补发一次，并复用原 Antigravity 会话。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  DEFAULT_SCHEDULE,
  buildConversationServiceUrl,
  checkOwnership,
  claimSchedulerOwnership,
  evaluateDispatchNeed,
  extractAgentApiError,
  parseAgentApiOutput,
  parseGetConversationResponse,
  readJsonSafe,
  resolveAgentApiCommand,
  resolveInitialConversationId,
  runSchedulerTick,
  validateSidecarEnv,
  writeJsonAtomic,
} from './scheduler-lib.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROMPT_PATH = path.join(__dirname, 'prompt.md');
const MODEL = process.env.DISTILL_MODEL || 'gemini-4-neon-xhigh';
const CONVERSATION_TITLE = 'Claude Mem 个人偏好提炼';
const FALLBACK_CONVERSATION_ID = (process.env.DISTILL_FALLBACK_CONVERSATION_ID || '').trim();

const AGENTAPI_TIMEOUT_MS = 30_000;
const PRECHECK_TIMEOUT_MS = 10_000;

export function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

const STARTUP_DELAY_MS = parseNonNegativeInt(process.env.DISTILL_STARTUP_DELAY_MS, 5_000);
const POLL_INTERVAL_MS = Math.max(5_000, parseNonNegativeInt(process.env.DISTILL_POLL_INTERVAL_MS, 30_000));

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'claude-mem-personal-distill', 'data');
const EVENTS_DIR = path.resolve(DATA_DIR, '..', 'events');
const STATE_PATH = path.join(DATA_DIR, 'scheduler-state.json');
const OWNER_PATH = path.join(DATA_DIR, 'scheduler-owner.json');
const LOCK_PATH = path.join(DATA_DIR, 'dispatch.lock');
const CURSOR_PATH =
  process.env.DISTILL_CURSOR_PATH ||
  path.join(os.homedir(), '.claude-mem', 'state', 'personal-distill-cursor.json');

function log(message) {
  const ts = new Date().toISOString();
  process.stdout.write(`${ts} [distill-scheduler] ${message}\n`);
}

function logError(message) {
  const ts = new Date().toISOString();
  process.stderr.write(`${ts} [distill-scheduler] ${message}\n`);
}

export function createAgentApiAdapters({
  env = process.env,
  execFileFn = execFileAsync,
  fetchFn = fetch,
} = {}) {
  async function execAgentApi(args) {
    const cmd = resolveAgentApiCommand(env);
    const fullArgs = [...cmd.prefixArgs, ...args];
    try {
      const { stdout } = await execFileFn(cmd.file, fullArgs, {
        encoding: 'utf8',
        timeout: AGENTAPI_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseAgentApiOutput(stdout);
    } catch (err) {
      throw new Error(extractAgentApiError(err));
    }
  }

  async function getConversation(conversationId) {
    const lsAddr = env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrf) {
      return { status: 'error', error: 'missing LS address or CSRF token' };
    }

    try {
      const url = buildConversationServiceUrl(lsAddr, 'GetConversation');
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
      });

      const bodyText = await res.text();
      return parseGetConversationResponse(res.status, res.ok, bodyText);
    } catch (err) {
      return { status: 'error', error: String(err?.message || err) };
    }
  }

  async function sendMessage(conversationId, prompt, { model }) {
    return execAgentApi([
      'send-message',
      '--as-user',
      `--model=${model}`,
      '--',
      conversationId,
      prompt,
    ]);
  }

  async function createConversation(prompt, { model, title }) {
    const parsed = await execAgentApi([
      'new-conversation',
      `--model=${model}`,
      `--title=${title}`,
      '--',
      prompt,
    ]);
    return {
      conversationId: parsed?.response?.newConversation?.conversationId || '',
    };
  }

  return { execAgentApi, getConversation, sendMessage, createConversation };
}

export function loadPrompt(promptPath = PROMPT_PATH) {
  if (!fs.existsSync(promptPath)) {
    throw new Error(`Prompt file not found: ${promptPath}`);
  }
  const content = fs.readFileSync(promptPath, 'utf8').replace(/\r\n/g, '\n');
  if (!content.trim()) {
    throw new Error(`Prompt file is empty: ${promptPath}`);
  }
  return content;
}

/**
 * 封装单轮调度执行状态机，便于对 ownership 让位、日志去重与内存兜底补写进行单元测试。
 */
export function createSchedulerRunner({
  instanceId,
  checkOwnershipFn,
  runTickFn,
  persistFallbackStateFn = null,
  logger = log,
  errorLogger = logError,
  onExit = (code) => process.exit(code),
}) {
  let lastLoggedIdleKey = '';
  let memoryFallbackState = null;

  async function runStep() {
    const ownerStatus = await checkOwnershipFn();
    if (ownerStatus === 'superseded') {
      logger(`Instance ${instanceId} superseded by a newer scheduler instance; exiting.`);
      onExit(0, 'superseded');
      return { action: 'exit' };
    }
    if (ownerStatus === 'io_error') {
      if (lastLoggedIdleKey !== 'owner_io_error') {
        lastLoggedIdleKey = 'owner_io_error';
        logger('Ownership file transiently unreadable; deferring tick.');
      }
      return { action: 'defer_io' };
    }

    // 若此前投递成功但状态落盘失败，优先补写磁盘状态
    if (memoryFallbackState && typeof persistFallbackStateFn === 'function') {
      try {
        await persistFallbackStateFn(memoryFallbackState);
        logger(`Persisted previously cached dispatch state for slot ${memoryFallbackState.lastDispatchedSlot}.`);
        memoryFallbackState = null;
      } catch (err) {
        errorLogger(`Still unable to persist cached dispatch state: ${err?.message || err}`);
      }
    }

    const result = await runTickFn({ memoryFallbackState });

    if (result.outcome === 'superseded') {
      logger(`Instance ${instanceId} superseded during tick; exiting.`);
      onExit(0, 'superseded');
      return { action: 'exit' };
    }

    if (result.outcome === 'dispatched') {
      lastLoggedIdleKey = '';
      if (result.statePersisted === false && result.dispatchedState) {
        memoryFallbackState = result.dispatchedState;
      } else {
        memoryFallbackState = null;
      }
      return { action: 'dispatched', result };
    }

    if (result.outcome === 'skipped' || result.outcome === 'deferred') {
      const idleKey = `${result.outcome}:${result.slotKey || '-'}:${result.reason}`;
      if (idleKey !== lastLoggedIdleKey) {
        lastLoggedIdleKey = idleKey;
        const nextInfo = result.nextSlotMs
          ? `; next scheduled slot at ${new Date(result.nextSlotMs).toISOString()}`
          : '';
        const prefix = result.outcome === 'deferred' ? 'Deferred' : 'Idle';
        logger(`${prefix} for slot ${result.slotKey || '-'} (${result.reason})${nextInfo}`);
      }
      return { action: result.outcome, result };
    }

    lastLoggedIdleKey = '';
    return { action: result.outcome, result };
  }

  return { runStep };
}

function runCheckOnce() {
  const nowMs = Date.now();
  const state = readJsonSafe(STATE_PATH, {}) || {};
  const cursor = readJsonSafe(CURSOR_PATH, {}) || {};
  const decision = evaluateDispatchNeed({
    nowMs,
    cursorUpdatedAt: cursor?.updatedAt ?? null,
    state,
    schedule: DEFAULT_SCHEDULE,
  });
  const conversationId = resolveInitialConversationId({
    stateConversationId: state.conversationId,
    envConversationId: process.env.DISTILL_CONVERSATION_ID || '',
    eventsDir: EVENTS_DIR,
    fallbackConversationId: FALLBACK_CONVERSATION_ID,
  });

  process.stdout.write(
    JSON.stringify(
      {
        now: new Date(nowMs).toISOString(),
        model: MODEL,
        conversationId,
        cursorUpdatedAt: cursor?.updatedAt ?? null,
        statePath: STATE_PATH,
        decision: {
          shouldDispatch: decision.shouldDispatch,
          reason: decision.reason,
          latestSlotKey: decision.latestSlotKey,
          latestSlotAt: new Date(decision.latestSlotMs).toISOString(),
          nextSlotKey: decision.nextSlotKey,
          nextSlotAt: new Date(decision.nextSlotMs).toISOString(),
          retryAfterMs: decision.retryAfterMs ?? null,
        },
      },
      null,
      2
    ) + '\n'
  );
}

async function main() {
  if (process.argv.includes('--check-once')) {
    runCheckOnce();
    return;
  }

  if (process.env.DISTILL_ALLOW_NO_SIDECAR_ENV !== '1') {
    const envCheck = validateSidecarEnv(process.env);
    if (!envCheck.ok) {
      logError(
        `Missing Antigravity sidecar environment (${envCheck.missing.join(', ')}). ` +
          `Use "--check-once" for local diagnostics; daemon mode must be launched by Antigravity sidecar.`
      );
      process.exit(1);
    }
  }

  const prompt = loadPrompt();
  const cmd = resolveAgentApiCommand(process.env);
  const instanceId = `${process.pid}-${crypto.randomUUID()}`;
  await claimSchedulerOwnership(OWNER_PATH, instanceId, Date.now());

  const bootState = readJsonSafe(STATE_PATH, {}) || {};
  const bootCursor = readJsonSafe(CURSOR_PATH, {}) || {};
  const bootDecision = evaluateDispatchNeed({
    nowMs: Date.now(),
    cursorUpdatedAt: bootCursor?.updatedAt ?? null,
    state: bootState,
    schedule: DEFAULT_SCHEDULE,
  });
  const initialConv = resolveInitialConversationId({
    stateConversationId: bootState.conversationId,
    envConversationId: process.env.DISTILL_CONVERSATION_ID || '',
    eventsDir: EVENTS_DIR,
    fallbackConversationId: FALLBACK_CONVERSATION_ID,
  });

  log(
    `Started (instance=${instanceId}, schedule=22:30 Asia/Shanghai, model=${MODEL}, conv=${initialConv}, agentapi=${cmd.file}, ` +
      `latestSlot=${bootDecision.latestSlotKey}, nextSlot=${new Date(bootDecision.nextSlotMs).toISOString()}, ` +
      `bootAction=${bootDecision.reason})`
  );

  const adapters = createAgentApiAdapters();
  let stopped = false;
  let timer = null;
  let tickInFlight = false;

  const stopAndExit = (code, reason) => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (reason) log(reason);
    process.exit(code);
  };

  const runner = createSchedulerRunner({
    instanceId,
    checkOwnershipFn: () => checkOwnership(OWNER_PATH, instanceId),
    persistFallbackStateFn: (s) => writeJsonAtomic(STATE_PATH, s),
    runTickFn: ({ memoryFallbackState }) =>
      runSchedulerTick({
        clock: () => Date.now(),
        statePath: STATE_PATH,
        cursorPath: CURSOR_PATH,
        lockPath: LOCK_PATH,
        ownerPath: OWNER_PATH,
        instanceId,
        memoryFallbackState,
        eventsDir: EVENTS_DIR,
        envConversationId: process.env.DISTILL_CONVERSATION_ID || '',
        fallbackConversationId: FALLBACK_CONVERSATION_ID,
        prompt,
        model: MODEL,
        title: CONVERSATION_TITLE,
        schedule: DEFAULT_SCHEDULE,
        getConversation: adapters.getConversation,
        sendMessage: adapters.sendMessage,
        createConversation: adapters.createConversation,
        logger: log,
      }),
    logger: log,
    errorLogger: logError,
    onExit: (code) => stopAndExit(code, ''),
  });

  const scheduleNext = (delayMs) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(loop, delayMs);
  };

  const loop = async () => {
    if (stopped) return;
    if (tickInFlight) {
      scheduleNext(POLL_INTERVAL_MS);
      return;
    }

    tickInFlight = true;
    try {
      await runner.runStep();
    } catch (err) {
      logError(`Unexpected scheduler error: ${err?.stack || err}`);
    } finally {
      tickInFlight = false;
      scheduleNext(POLL_INTERVAL_MS);
    }
  };

  process.on('SIGINT', () => stopAndExit(0, 'Received SIGINT; shutting down.'));
  process.on('SIGTERM', () => stopAndExit(0, 'Received SIGTERM; shutting down.'));

  scheduleNext(STARTUP_DELAY_MS);
}

export function isSameModulePath(entryArg, moduleFile, platform = process.platform) {
  if (!entryArg || !moduleFile) return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolvedEntry = pathApi.resolve(entryArg);
  const resolvedModule = pathApi.resolve(moduleFile);
  return platform === 'win32'
    ? resolvedEntry.toLowerCase() === resolvedModule.toLowerCase()
    : resolvedEntry === resolvedModule;
}

if (isSameModulePath(process.argv[1], __filename)) {
  main().catch((err) => {
    logError(`Fatal startup error: ${err?.stack || err}`);
    process.exit(1);
  });
}
