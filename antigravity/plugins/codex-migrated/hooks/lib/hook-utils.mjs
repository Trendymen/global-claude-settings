import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeRealpath = realpathSync.native ?? realpathSync;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TMP_STALE_TTL_MS = 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const CLEANUP_STAMP_FILE = '.cleanup-ts';
const LOCK_STALE_MS = 10 * 1000;
const LOCK_MAX_ATTEMPTS = 60;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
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

function unlinkWithRetry(targetPath, { maxAttempts = 4, unlinkFn = unlinkSync } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      unlinkFn(targetPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts - 1) {
        throw err;
      }
      sleepSync(10 * (attempt + 1));
    }
  }
}

function cleanGitProcessEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  return env;
}

function runGitRevParse(dir, flag, env) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', flag], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      timeout: 5000,
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

function readRootFromConfigFile(configPath, readFile) {
  try {
    const config = JSON.parse(readFile(configPath, 'utf8'));
    return typeof config?.root === 'string' && config.root.trim() ? config.root.trim() : '';
  } catch {
    return '';
  }
}

export function getCreatorFrameworkRoot({
  homeDir = homedir(),
  readFile = readFileSync,
  env = process.env,
} = {}) {
  const fromEnv = typeof env?.CREATOR_FRAMEWORK_ROOT === 'string' ? env.CREATOR_FRAMEWORK_ROOT.trim() : '';
  if (fromEnv) return normalizeFsPath(fromEnv);

  for (const configPath of [
    path.join(homeDir, '.agents', 'creatorframework.json'),
    path.join(homeDir, '.codex', 'creatorframework.json'),
  ]) {
    const root = readRootFromConfigFile(configPath, readFile);
    if (root) return normalizeFsPath(root);
  }
  return '';
}

function fileUrlToPlatformPath(importMetaUrl, platform) {
  return fileURLToPath(importMetaUrl, { windows: platform === 'win32' });
}

export function isDirectExecution(
  importMetaUrl,
  argv1 = process.argv[1],
  { platform = process.platform, realpath } = {},
) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const selfPath = normalizeFsPath(fileUrlToPlatformPath(importMetaUrl, platform), { platform, realpath });
  const entryPath = normalizeFsPath(argv1, { platform, realpath });
  return platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

export function normalizeFsPath(value, { platform = process.platform, realpath } = {}) {
  if (!value || typeof value !== 'string' || !value.trim()) return '';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathApi.resolve(value.trim());
  const shouldResolveRealpath = typeof realpath === 'function' || platform === process.platform;
  if (!shouldResolveRealpath) return resolved;
  const realpathFn = typeof realpath === 'function' ? realpath : nativeRealpath;
  try {
    return pathApi.resolve(realpathFn(resolved));
  } catch {
    return resolved;
  }
}

export function normalizePosixPath(value) {
  return String(value ?? '').trim().replace(/^\.\//, '').replaceAll('\\', '/');
}

export function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJson(obj) {
  process.stdout.write(JSON.stringify(obj));
}

export function sha256(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex');
}

export function getDataDir() {
  const base = process.env.PLUGIN_DATA?.trim()
    ? path.resolve(process.env.PLUGIN_DATA.trim())
    : path.join(tmpdir(), 'codex-migrated-hooks');
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    tryChmod(base, 0o700);
  } catch {
    // 忽略目录创建失败，由后续 IO 容错兜底。
  }
  return base;
}

function getStateDir() {
  return path.join(getDataDir(), 'state');
}

/** 提取当前会话标识，缺失时返回空串。 */
export function getConversationId(input) {
  for (const candidate of [input?.conversationId, input?.conversation_id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return '';
}

/** 清洗会话标识为安全文件名，无效时返回空串。 */
export function sanitizeConversationId(conversationId) {
  const raw = String(conversationId ?? '').trim();
  if (!raw) return '';
  let safe = raw
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 128);
  if (!safe) return '';
  if (WINDOWS_RESERVED_NAME_RE.test(safe)) {
    safe = `_${safe}`.slice(0, 128);
  }
  return safe;
}

/** 返回会话状态文件路径，缺少有效会话标识时返回空串。 */
export function getStateFilePath(conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return '';
  return path.join(getStateDir(), `${safeId}.json`);
}

// 按时间间隔节流清理过期状态文件，仅处理普通文件不跟随软链
function cleanupExpiredStates(
  stateDir,
  activeFileName,
  activeLockName = '',
  chmodFn = chmodSync,
  renameFn = renameSync,
) {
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

  // 用同目录临时文件原子替换 .cleanup-ts，防止软链穿透覆写外部文件
  const stampTmpPath = path.join(stateDir, `.tmp-stamp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(stampTmpPath, String(now), { encoding: 'utf8', mode: 0o600 });
    tryChmod(stampTmpPath, 0o600, chmodFn);
    renameWithRetry(stampTmpPath, stampPath, { renameFn });
  } catch {
    try {
      unlinkSync(stampTmpPath);
    } catch {
      // 忽略节流临时文件清理失败
    }
  }
}

function acquireStateLock(
  stateDir,
  lockPath,
  { staleMs = LOCK_STALE_MS, maxAttempts = LOCK_MAX_ATTEMPTS, chmod = chmodSync } = {},
) {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    tryChmod(stateDir, 0o700, chmod);
  } catch {
    return '';
  }

  const lockToken = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      let wroteToken = false;
      try {
        writeSync(fd, `${lockToken}\n`);
        wroteToken = true;
      } finally {
        closeSync(fd);
        if (!wroteToken) {
          try {
            unlinkSync(lockPath);
          } catch {
            // 忽略空锁清理失败
          }
        }
      }
      tryChmod(lockPath, 0o600, chmod);
      return lockToken;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const stat = lstatSync(lockPath);
          if (stat.isFile() && Date.now() - stat.mtimeMs > staleMs) {
            unlinkSync(lockPath);
            continue;
          }
        } catch (staleErr) {
          if (staleErr?.code !== 'ENOENT') {
            sleepSync(15 + (attempt % 4) * 5);
          }
          continue;
        }
        sleepSync(15 + (attempt % 4) * 5);
        continue;
      }
      if (TRANSIENT_FS_CODES.has(err?.code)) {
        sleepSync(15 + (attempt % 4) * 5);
        continue;
      }
      return '';
    }
  }
  return '';
}

function releaseStateLock(lockPath, lockToken) {
  if (!lockToken) return;
  try {
    const current = readTextWithRetry(lockPath).trim();
    if (current === lockToken) {
      unlinkWithRetry(lockPath);
    }
  } catch {
    // 忽略锁文件已移除或读取异常
  }
}

/** 读取会话状态对象，空标识或损坏文件返回空对象。 */
export function readConversationState(conversationId) {
  const filePath = getStateFilePath(conversationId);
  if (!filePath) return {};
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readTextWithRetry(filePath));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写入会话状态文件，空标识不写盘。 */
export function writeConversationState(
  conversationId,
  state,
  { chmod = chmodSync, rename = renameSync } = {},
) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return false;
  const stateDir = getStateDir();
  const fileName = `${safeId}.json`;
  const lockName = `${safeId}.lock`;
  const filePath = path.join(stateDir, fileName);
  const tmpPath = path.join(stateDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    tryChmod(stateDir, 0o700, chmod);
    const payload = JSON.stringify(state && typeof state === 'object' ? state : {}, null, 2);
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    tryChmod(tmpPath, 0o600, chmod);
    renameWithRetry(tmpPath, filePath, { renameFn: rename });
    cleanupExpiredStates(stateDir, fileName, lockName, chmod, rename);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 忽略清理失败
    }
    return false;
  }
}

/** 加锁串行更新会话状态，防止并发写入丢失字段。 */
export function updateConversationState(conversationId, updater, options = {}) {
  if (typeof updater !== 'function') return undefined;
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return updater({});
  const stateDir = getStateDir();
  const lockPath = path.join(stateDir, `${safeId}.lock`);
  const lockToken = acquireStateLock(stateDir, lockPath, options);
  if (!lockToken) return undefined;

  try {
    const state = readConversationState(conversationId);
    const beforeSnapshot = JSON.stringify(state);
    const result = updater(state);
    const afterSnapshot = JSON.stringify(state);
    if (afterSnapshot !== beforeSnapshot) {
      if (!writeConversationState(conversationId, state, options)) return undefined;
    }
    return result;
  } finally {
    releaseStateLock(lockPath, lockToken);
  }
}

export function resolveCandidateCwds(input) {
  const candidates = [];
  if (typeof input?.cwd === 'string' && input.cwd.trim()) {
    candidates.push(input.cwd.trim());
  }
  if (Array.isArray(input?.workspacePaths)) {
    for (const p of input.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  return [...new Set(candidates)];
}

export function resolveDirectoryForPath(targetPath, fallbackCwd = '') {
  if (targetPath && typeof targetPath === 'string') {
    const abs = path.isAbsolute(targetPath)
      ? targetPath
      : fallbackCwd
        ? path.resolve(fallbackCwd, targetPath)
        : '';
    if (abs) {
      try {
        if (existsSync(abs) && statSync(abs).isDirectory()) return abs;
      } catch {
        // fallback to dirname
      }
      let dir = path.dirname(abs);
      while (dir && dir !== path.dirname(dir)) {
        if (existsSync(dir)) return dir;
        dir = path.dirname(dir);
      }
      return path.dirname(abs);
    }
  }
  return fallbackCwd || '';
}

export function isSamePath(leftPath, rightPath, { platform = process.platform, realpath } = {}) {
  if (!leftPath || !rightPath) return false;
  const normLeft = normalizeFsPath(leftPath, { platform, realpath });
  const normRight = normalizeFsPath(rightPath, { platform, realpath });
  if (!normLeft || !normRight) return false;
  return platform === 'win32'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

export function isPathInside(targetPath, rootPath, { platform = process.platform, realpath } = {}) {
  if (typeof targetPath !== 'string' || typeof rootPath !== 'string' || !targetPath.trim() || !rootPath.trim()) {
    return false;
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normTarget = normalizeFsPath(targetPath, { platform, realpath });
  const normRoot = normalizeFsPath(rootPath, { platform, realpath });
  if (!normTarget || !normRoot) return false;
  const comparableTarget = platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const comparableRoot = platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const relative = pathApi.relative(comparableRoot, comparableTarget);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

export function getGitInfo(dirPath, options = {}) {
  const result = {
    worktreeRoot: '',
    commonDir: '',
    isCreatorFramework: false,
    hasLocalAgents: false,
    hasWorkspaceHooks: false,
  };
  if (!dirPath || typeof dirPath !== 'string') return result;

  const gitEnv = cleanGitProcessEnv({ ...process.env, ...(options.env ?? {}) });
  const cfRoot = getCreatorFrameworkRoot(options);
  let cfCommonDir = '';
  if (cfRoot) {
    if (existsSync(cfRoot)) {
      const cfCommon = runGitRevParse(cfRoot, '--git-common-dir', gitEnv);
      cfCommonDir = cfCommon
        ? normalizeFsPath(path.resolve(cfRoot, cfCommon))
        : normalizeFsPath(path.join(cfRoot, '.git'));
    } else {
      cfCommonDir = normalizeFsPath(path.join(cfRoot, '.git'));
    }
  }

  let checkDir = normalizeFsPath(dirPath);
  try {
    if (checkDir && existsSync(checkDir) && !statSync(checkDir).isDirectory()) {
      checkDir = normalizeFsPath(path.dirname(checkDir));
    }
  } catch {
    // keep checkDir
  }

  if (checkDir && existsSync(checkDir)) {
    const top = runGitRevParse(checkDir, '--show-toplevel', gitEnv);
    if (top) result.worktreeRoot = normalizeFsPath(top);

    const common = runGitRevParse(checkDir, '--git-common-dir', gitEnv);
    if (common) {
      result.commonDir = normalizeFsPath(path.resolve(checkDir, common));
    }
  }

  if (cfRoot) {
    if (result.commonDir && cfCommonDir && isSamePath(result.commonDir, cfCommonDir)) {
      result.isCreatorFramework = true;
    } else if (isPathInside(dirPath, cfRoot)) {
      result.isCreatorFramework = true;
    }
  }

  if (result.worktreeRoot) {
    result.hasLocalAgents = existsSync(path.join(result.worktreeRoot, 'AGENTS.local.md'));
    result.hasWorkspaceHooks = existsSync(path.join(result.worktreeRoot, '.agents', 'hooks.json'));
  }

  return result;
}

export function extractToolCommand(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? {};
  const cmd = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? '';
  return typeof cmd === 'string' ? cmd : '';
}

export function extractToolName(input) {
  const name = input?.toolCall?.name ?? input?.toolName ?? input?.tool_name ?? '';
  return typeof name === 'string' ? name : '';
}

export function extractToolPaths(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? {};
  const rawPaths = [];

  function collect(value, key = '') {
    if (typeof value === 'string') {
      if (/^(?:Path|path|filePath|file_path|targetPath|sourcePath|TargetFile|AbsolutePath|DirectoryPath)$/i.test(key)) {
        if (value.trim()) rawPaths.push(value.trim());
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, key);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        collect(v, k);
      }
    }
  }

  collect(args);
  return [...new Set(rawPaths)];
}
