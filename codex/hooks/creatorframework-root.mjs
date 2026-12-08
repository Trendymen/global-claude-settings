import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeRealpath = realpathSync.native ?? realpathSync;

const PYTHON_PROJECT_MARKERS = [
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'Pipfile',
  'requirements.txt',
  'manage.py',
  'poetry.lock',
];

function readRootFromConfigFile(configPath, readFile) {
  try {
    const config = JSON.parse(readFile(configPath, 'utf8'));
    return typeof config?.root === 'string' && config.root.trim() ? config.root.trim() : '';
  } catch {
    return '';
  }
}

export function cleanGitProcessEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  return env;
}

export function normalizeFsPath(value, { platform = process.platform, realpath } = {}) {
  if (typeof value !== 'string' || !value.trim()) return '';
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

export function isSamePath(leftPath, rightPath, { platform = process.platform, realpath } = {}) {
  if (!leftPath || !rightPath) return false;
  const normLeft = normalizeFsPath(leftPath, { platform, realpath });
  const normRight = normalizeFsPath(rightPath, { platform, realpath });
  if (!normLeft || !normRight) return false;
  return platform === 'win32'
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

export function isDirectExecution(
  importMetaUrl,
  argv1 = process.argv[1],
  { platform = process.platform, realpath } = {},
) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const selfPath = normalizeFsPath(
    fileURLToPath(importMetaUrl, { windows: platform === 'win32' }),
    { platform, realpath },
  );
  const entryPath = normalizeFsPath(argv1, { platform, realpath });
  return platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

export function loadCreatorFrameworkRoot({
  homeDir = homedir(),
  readFile = readFileSync,
  env = process.env,
} = {}) {
  const fromEnv = typeof env?.CREATOR_FRAMEWORK_ROOT === 'string' ? env.CREATOR_FRAMEWORK_ROOT.trim() : '';
  if (fromEnv) return fromEnv;

  for (const configPath of [
    path.join(homeDir, '.agents', 'creatorframework.json'),
    path.join(homeDir, '.codex', 'creatorframework.json'),
  ]) {
    const root = readRootFromConfigFile(configPath, readFile);
    if (root) return root;
  }
  return '';
}

export function readHookInput(rawInput) {
  try {
    return rawInput ? JSON.parse(rawInput) : {};
  } catch {
    return {};
  }
}

export function getHookCwd(input, fallback = process.cwd()) {
  return input?.cwd
    ?? input?.current_working_directory
    ?? input?.currentWorkingDirectory
    ?? input?.project_root
    ?? input?.projectRoot
    ?? fallback;
}

export function isInsideCreatorFramework(cwd, root, { platform = process.platform, realpath } = {}) {
  if (typeof cwd !== 'string' || typeof root !== 'string' || !cwd.trim() || !root.trim()) return false;

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalizedCwd = normalizeFsPath(cwd, { platform, realpath });
  const normalizedRoot = normalizeFsPath(root, { platform, realpath });
  if (!normalizedCwd || !normalizedRoot) return false;
  const comparableCwd = platform === 'win32' ? normalizedCwd.toLowerCase() : normalizedCwd;
  const comparableRoot = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  const relative = pathApi.relative(comparableRoot, comparableCwd);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
  );
}

function resolveExistingDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return '';
  let target = normalizeFsPath(dirPath);
  if (!target) return '';
  try {
    if (!existsSync(target)) return '';
    if (!statSync(target).isDirectory()) {
      target = normalizeFsPath(path.dirname(target));
    }
    return existsSync(target) ? target : '';
  } catch {
    return '';
  }
}

function runGitRevParse(dirPath, flag, baseEnv = process.env) {
  const actualDir = resolveExistingDir(dirPath);
  if (!actualDir) return '';
  try {
    return execFileSync('git', ['-C', actualDir, 'rev-parse', flag], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: cleanGitProcessEnv(baseEnv),
      timeout: 2000,
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

export function getGitWorktreeRoot(cwd, { env = process.env } = {}) {
  const top = runGitRevParse(cwd, '--show-toplevel', env);
  return top ? normalizeFsPath(top) : '';
}

export function getGitCommonDir(cwd, { env = process.env } = {}) {
  const actualDir = resolveExistingDir(cwd);
  if (!actualDir) return '';
  const common = runGitRevParse(actualDir, '--git-common-dir', env);
  if (!common) return '';
  return normalizeFsPath(path.resolve(actualDir, common));
}

export function sharesGitCommonDir(cwd, root, { env = process.env } = {}) {
  if (typeof cwd !== 'string' || typeof root !== 'string' || !cwd.trim() || !root.trim()) return false;
  const commonDir = getGitCommonDir(cwd, { env });
  if (!commonDir) return false;
  const projectCommonDir = getGitCommonDir(root, { env });
  return Boolean(projectCommonDir) && isSamePath(commonDir, projectCommonDir);
}

export function isCreatorFrameworkWorkspace(cwd, root, { platform = process.platform, env = process.env } = {}) {
  if (!root) return false;
  return isInsideCreatorFramework(cwd, root, { platform }) || sharesGitCommonDir(cwd, root, { env });
}

export function isPythonProjectDir(dirPath, { env = process.env } = {}) {
  const actualDir = resolveExistingDir(dirPath);
  if (!actualDir) return false;
  const worktree = getGitWorktreeRoot(actualDir, { env });
  const roots = [...new Set([worktree, actualDir].filter(Boolean))];
  for (const dir of roots) {
    for (const marker of PYTHON_PROJECT_MARKERS) {
      if (existsSync(path.join(dir, marker))) return true;
    }
  }
  return false;
}
