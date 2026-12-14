import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TMP_STALE_TTL_MS = 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const CLEANUP_STAMP_FILE = '.cleanup-ts';
const LOCK_STALE_MS = 10 * 1000;
const LOCK_MAX_ATTEMPTS = 25;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const ALLOWED_CONTEXT_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
]);
const WAIT_BUFFER =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(delayMs) {
  if (delayMs <= 0) return;
  if (WAIT_BUFFER) {
    try {
      Atomics.wait(WAIT_BUFFER, 0, 0, delayMs);
      return;
    } catch {
      // 回退到时间循环等待
    }
  }
  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    // 短暂退避等待
  }
}

function tryChmod(targetPath, mode, chmodFn = chmodSync) {
  if (process.platform === 'win32') return;
  try {
    chmodFn(targetPath, mode);
  } catch {
    // 目录权限受限时跳过收紧权限，不阻断写盘
  }
}

function renameWithRetry(srcPath, dstPath, { maxAttempts = 5, renameFn = renameSync } = {}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameFn(srcPath, dstPath);
      return;
    } catch (err) {
      lastError = err;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(10 * (attempt + 1));
    }
  }
  throw lastError;
}

function readTextWithRetry(filePath, maxAttempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (err) {
      lastError = err;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(10 * (attempt + 1));
    }
  }
  throw lastError;
}

/** 从标准输入读取 JSON 对象，空输入或解析失败时返回 null。 */
export function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 向标准输出写入 JSON 对象，空值或数组不输出任何内容。 */
export function writeJson(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  process.stdout.write(JSON.stringify(obj));
}

/** 提取当前会话标识，缺失时返回空串。 */
export function getSessionId(input) {
  for (const candidate of [input?.session_id, input?.sessionId, input?.thread_id, input?.threadId]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return '';
}

/** 将会话标识清洗为安全文件名，防止路径穿越和系统保留名。 */
export function sanitizeSessionId(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'default';
  let safe = raw
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 128);
  if (!safe) return 'default';
  if (WINDOWS_RESERVED_NAME_RE.test(safe)) {
    safe = `_${safe}`.slice(0, 128);
  }
  return safe;
}

/** 按优先级提取工作目录，缺省时使用当前进程目录。 */
export function getEffectiveCwd(input) {
  const candidates = [
    input?.cwd,
    input?.workspace_cwd,
    input?.workspaceCwd,
    input?.current_working_directory,
    input?.currentWorkingDirectory,
    input?.project_root,
    input?.projectRoot,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return process.cwd();
}

// 动态读取状态目录环境变量，方便测试隔离临时目录
function getStateDir() {
  const override = process.env.CODEX_HOOK_STATE_DIR?.trim();
  return override ? path.resolve(override) : path.join(homedir(), '.codex', 'hook-state');
}

// 动态读取会话约束目录环境变量，方便测试隔离临时目录
function getConstraintsDir() {
  const override = process.env.CODEX_CONSTRAINTS_DIR?.trim();
  return override ? path.resolve(override) : path.join(homedir(), '.codex', 'session-constraints');
}

function getStateFilePath(sessionId) {
  return path.join(getStateDir(), `${sanitizeSessionId(sessionId)}.json`);
}

// 按时间间隔节流清理过期状态文件，仅处理普通文件不跟随软链
function cleanupExpiredStates(stateDir, activeFileName, activeLockName = '', chmodFn = chmodSync) {
  const now = Date.now();
  const stampPath = path.join(stateDir, CLEANUP_STAMP_FILE);
  try {
    const stampStat = lstatSync(stampPath);
    if (stampStat.isFile() && now - stampStat.mtimeMs < CLEANUP_INTERVAL_MS) {
      return;
    }
  } catch {
    // 节流标记不存在时执行清理
  }

  let entries;
  try {
    entries = readdirSync(stateDir);
  } catch {
    return;
  }

  for (const name of entries) {
    if (name === activeFileName || name === activeLockName || name === CLEANUP_STAMP_FILE) continue;
    const isJson = name.endsWith('.json');
    const isTmp = name.startsWith('.tmp-');
    const isLock = name.endsWith('.lock');
    if (!isJson && !isTmp && !isLock) continue;

    const fullPath = path.join(stateDir, name);
    try {
      const stat = lstatSync(fullPath);
      if (!stat.isFile()) continue;
      const ttl = isJson ? STATE_TTL_MS : TMP_STALE_TTL_MS;
      if (now - stat.mtimeMs > ttl) {
        unlinkSync(fullPath);
      }
    } catch {
      // 忽略并发清理造成的单文件异常
    }
  }

  try {
    writeFileSync(stampPath, String(now), { encoding: 'utf8', mode: 0o600 });
    tryChmod(stampPath, 0o600, chmodFn);
  } catch {
    // 节流标记写入失败不影响主流程
  }
}

function acquireStateLock(stateDir, lockPath, { staleMs = LOCK_STALE_MS, maxAttempts = LOCK_MAX_ATTEMPTS } = {}) {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    tryChmod(stateDir, 0o700);
  } catch {
    return false;
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${process.pid}:${Date.now()}\n`);
      } finally {
        closeSync(fd);
      }
      tryChmod(lockPath, 0o600);
      return true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const stat = lstatSync(lockPath);
          if (stat.isFile() && Date.now() - stat.mtimeMs > staleMs) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // 锁已被其他进程释放，直接进入下一轮争抢
          continue;
        }
        sleepSync(10 + (attempt % 4) * 5);
        continue;
      }
      if (TRANSIENT_FS_CODES.has(err?.code)) {
        sleepSync(10 + (attempt % 4) * 5);
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseStateLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // 忽略锁文件释放异常
  }
}

/** 读取会话状态对象，文件不存在或损坏时返回空对象。 */
export function readSessionState(sessionId) {
  if (sessionId == null || !String(sessionId).trim()) return {};
  const filePath = getStateFilePath(sessionId);
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readTextWithRetry(filePath));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写入会话状态文件，并清理超过 7 天的旧状态。 */
export function writeSessionState(sessionId, state, { chmod = chmodSync, rename = renameSync } = {}) {
  if (sessionId == null || !String(sessionId).trim()) return false;
  const stateDir = getStateDir();
  const safeId = sanitizeSessionId(sessionId);
  const fileName = `${safeId}.json`;
  const lockName = `${safeId}.lock`;
  const targetPath = path.join(stateDir, fileName);
  const tmpPath = path.join(stateDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);

  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    tryChmod(stateDir, 0o700, chmod);

    const payload = JSON.stringify(state && typeof state === 'object' ? state : {}, null, 2);
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    tryChmod(tmpPath, 0o600, chmod);

    renameWithRetry(tmpPath, targetPath, { renameFn: rename });
    cleanupExpiredStates(stateDir, fileName, lockName, chmod);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    return false;
  }
}

/** 加锁串行执行读改写更新会话状态，防止并发覆盖丢失字段。 */
export function updateSessionState(sessionId, updater, options = {}) {
  if (typeof updater !== 'function') return undefined;
  if (sessionId == null || !String(sessionId).trim()) return updater({});
  const stateDir = getStateDir();
  const safeId = sanitizeSessionId(sessionId);
  const lockPath = path.join(stateDir, `${safeId}.lock`);
  const acquired = acquireStateLock(stateDir, lockPath, options);
  if (!acquired) return undefined;

  try {
    const state = readSessionState(sessionId);
    const beforeSnapshot = JSON.stringify(state);
    const result = updater(state);
    const afterSnapshot = JSON.stringify(state);
    if (afterSnapshot !== beforeSnapshot) {
      if (!writeSessionState(sessionId, state, options)) return undefined;
    }
    return result;
  } finally {
    releaseStateLock(lockPath);
  }
}

/** 返回当前会话持久化约束文件的完整路径。 */
export function getSessionConstraintsPath(sessionId) {
  return path.join(getConstraintsDir(), `${sanitizeSessionId(sessionId)}.md`);
}

/** 返回面向提示文案的约束文件路径，默认路径折叠为 ~ 避免暴露用户名。 */
export function formatDisplayConstraintsPath(sessionId) {
  const safeId = sanitizeSessionId(sessionId);
  if (!process.env.CODEX_CONSTRAINTS_DIR?.trim()) {
    return `~/.codex/session-constraints/${safeId}.md`;
  }
  return getSessionConstraintsPath(sessionId);
}

/** 提取工具调用名称。 */
export function extractToolName(input) {
  const name = input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? '';
  return typeof name === 'string' ? name : '';
}

/** 提取 Shell 类工具调用的命令行文本。 */
export function extractToolCommand(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args ?? {};
  if (!toolInput || typeof toolInput !== 'object') return '';
  const cmd = toolInput.command ?? toolInput.cmd ?? toolInput.CommandLine ?? toolInput.commandLine ?? '';
  return typeof cmd === 'string' ? cmd : '';
}

/** 提取补丁类工具调用的补丁正文。 */
export function extractPatchText(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args;
  if (typeof toolInput === 'string') return toolInput;
  if (toolInput && typeof toolInput === 'object') {
    const candidates = [
      toolInput.patch,
      toolInput.input,
      toolInput.command,
      toolInput.diff,
      toolInput.patchText,
      toolInput.patch_text,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
  }
  return typeof input?.patch === 'string' ? input.patch : '';
}

const FAILED_EXIT_TEXT_RE =
  /(?:(?:Process|Command)\s+exited\s+with\s+code\s+(-?[1-9]\d*)|\bexit(?:_code|Code|\s+code|\s+status)\s*[:=]\s*(-?[1-9]\d*))/i;
const FAILED_STATUS_TEXT_RE = /^(?:error|failed|failure)$/i;

function isNonEmptyErrorField(value) {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (value && typeof value === 'object') {
    return Array.isArray(value) ? value.length > 0 : Object.keys(value).length > 0;
  }
  return false;
}

function isFailedResponseValue(value, depth = 0) {
  if (depth > 4 || value == null) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return isFailedResponseValue(parsed, depth + 1);
        }
      } catch {
        // 非合法 JSON 时回退文本退出码匹配
      }
    }
    return FAILED_EXIT_TEXT_RE.test(trimmed);
  }
  if (typeof value !== 'object' || Array.isArray(value)) return false;

  if (
    value.isError === true ||
    value.is_error === true ||
    value.ok === false ||
    value.success === false ||
    isNonEmptyErrorField(value.error)
  ) {
    return true;
  }

  for (const key of ['exit_code', 'exitCode', 'status']) {
    const field = value[key];
    if (typeof field === 'number' && Number.isFinite(field) && field !== 0) {
      return true;
    }
  }
  if (typeof value.status === 'string' && FAILED_STATUS_TEXT_RE.test(value.status.trim())) {
    return true;
  }

  for (const nestedKey of ['metadata', 'result', 'response']) {
    if (nestedKey in value && isFailedResponseValue(value[nestedKey], depth + 1)) {
      return true;
    }
  }
  return false;
}

/** 判断工具调用结果是否表示执行失败。 */
export function isFailedToolResponse(input) {
  if (!input || typeof input !== 'object') return false;
  if (isNonEmptyErrorField(input.error)) return true;
  return isFailedResponseValue(input.tool_response, 0);
}

/** 构造 PreToolUse 拒绝响应。 */
export function buildPreToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: String(reason ?? ''),
    },
  };
}

/** 构造 PreToolUse 改参放行响应，参数非法或为空对象时返回 null。 */
export function buildPreToolUpdatedInput(updatedInput) {
  if (
    !updatedInput ||
    typeof updatedInput !== 'object' ||
    Array.isArray(updatedInput) ||
    Object.keys(updatedInput).length === 0
  ) {
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput,
    },
  };
}

/** 构造事件附加注入上下文响应，仅放行白名单事件。 */
export function buildHookContext(eventName, additionalContext) {
  const normalizedEvent = typeof eventName === 'string' ? eventName.trim() : '';
  if (!ALLOWED_CONTEXT_EVENTS.has(normalizedEvent)) {
    return null;
  }
  if (typeof additionalContext !== 'string' || !additionalContext.trim()) {
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: normalizedEvent,
      additionalContext,
    },
  };
}

/** 构造 Stop 强制续跑拦截响应。 */
export function buildStopBlock(reason) {
  const text = typeof reason === 'string' ? reason.trim() : String(reason ?? '').trim();
  if (!text) return null;
  return {
    decision: 'block',
    reason: text,
  };
}
