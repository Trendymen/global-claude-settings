import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeRealpath = realpathSync.native ?? realpathSync;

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
  if (platform === 'win32' && /^file:\/\/\/[A-Za-z]:\//i.test(importMetaUrl)) {
    return path.win32.normalize(decodeURIComponent(importMetaUrl.slice('file:///'.length)));
  }
  if (platform !== 'win32' && process.platform === 'win32' && importMetaUrl.startsWith('file:///')) {
    return path.posix.normalize(decodeURIComponent(importMetaUrl.slice('file://'.length)));
  }
  return fileURLToPath(importMetaUrl);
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
  } catch {
    // 忽略目录创建失败，由后续 IO 容错兜底。
  }
  return base;
}

export function sanitizeConversationId(conversationId) {
  const raw = String(conversationId ?? '').trim();
  if (!raw) return 'default';
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  return safe || 'default';
}

export function getStateFilePath(conversationId) {
  const stateDir = path.join(getDataDir(), 'state');
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch {
    // 忽略目录创建失败
  }
  return path.join(stateDir, `${sanitizeConversationId(conversationId)}.json`);
}

export function readConversationState(conversationId) {
  const filePath = getStateFilePath(conversationId);
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeConversationState(conversationId, state) {
  const filePath = getStateFilePath(conversationId);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmpPath, filePath);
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

export function isPythonProjectDir(dirPath) {
  if (!dirPath) return false;
  const gitInfo = getGitInfo(dirPath);
  const checkRoots = [...new Set([gitInfo.worktreeRoot, dirPath].filter(Boolean))];
  const markers = [
    'pyproject.toml',
    'setup.py',
    'setup.cfg',
    'Pipfile',
    'requirements.txt',
    'manage.py',
    'poetry.lock',
  ];
  for (const root of checkRoots) {
    for (const marker of markers) {
      if (existsSync(path.join(root, marker))) return true;
    }
  }
  return false;
}
