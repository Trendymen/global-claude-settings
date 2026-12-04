import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return fileURLToPath(importMetaUrl);
}

export function isDirectExecution(
  importMetaUrl,
  argv1 = process.argv[1],
  { platform = process.platform, realpath = realpathSync } = {},
) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolveCanonical = (value) => {
    const resolved = pathApi.resolve(value);
    try {
      return pathApi.resolve(realpath(resolved));
    } catch {
      return resolved;
    }
  };
  const selfPath = resolveCanonical(fileUrlToPlatformPath(importMetaUrl, platform));
  const entryPath = resolveCanonical(argv1);
  return platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

export function normalizeFsPath(value) {
  if (!value || typeof value !== 'string') return '';
  const resolved = path.resolve(value.trim());
  try {
    return realpathSync(resolved);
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

function isSamePath(leftPath, rightPath, { platform = process.platform } = {}) {
  if (!leftPath || !rightPath) return false;
  if (platform === 'win32') {
    return path.win32.resolve(leftPath).toLowerCase() === path.win32.resolve(rightPath).toLowerCase();
  }
  return normalizeFsPath(leftPath) === normalizeFsPath(rightPath);
}

export function isPathInside(targetPath, rootPath, { platform = process.platform } = {}) {
  if (typeof targetPath !== 'string' || typeof rootPath !== 'string' || !targetPath.trim() || !rootPath.trim()) {
    return false;
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normTarget = platform === 'win32' ? pathApi.resolve(targetPath.trim()) : normalizeFsPath(targetPath);
  const normRoot = platform === 'win32' ? pathApi.resolve(rootPath.trim()) : normalizeFsPath(rootPath);
  if (!normTarget || !normRoot) return false;
  const comparableTarget = platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const comparableRoot = platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const relative = pathApi.relative(comparableRoot, comparableTarget);
  return relative === '' || (!relative.startsWith('..') && !pathApi.isAbsolute(relative));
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

  const cfRoot = getCreatorFrameworkRoot(options);
  const cfCommonDir = cfRoot ? normalizeFsPath(path.join(cfRoot, '.git')) : '';

  let checkDir = dirPath;
  try {
    if (existsSync(checkDir) && !statSync(checkDir).isDirectory()) {
      checkDir = path.dirname(checkDir);
    }
  } catch {
    // keep checkDir
  }

  if (existsSync(checkDir)) {
    try {
      const top = execFileSync('git', ['-C', checkDir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (top) result.worktreeRoot = normalizeFsPath(top);
    } catch {
      // 非 git 目录或 git 不可用
    }

    try {
      const common = execFileSync('git', ['-C', checkDir, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (common) {
        result.commonDir = normalizeFsPath(path.resolve(checkDir, common));
      }
    } catch {
      // 非 git 目录或 git 不可用
    }
  }

  if (cfRoot) {
    if (result.commonDir && isSamePath(result.commonDir, cfCommonDir)) {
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
