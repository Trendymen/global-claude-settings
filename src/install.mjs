import { spawnSync as defaultSpawnSync } from 'node:child_process';
import defaultFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CliUsageError,
  ConfigMergeError,
  IGNORED_JUNK_NAMES,
  LegacyMigrationError,
  buildInstallIntent,
  parseCliArgs,
  renderCodexConfig,
  resolveFilePlan,
  resolvePullDiagnostics,
  resolveStatusReport,
  validateInstallContext,
} from './install-core.mjs';
import { findMissingExternalSkills } from './external-skills.mjs';
import { formatDoctorReport, runDoctor } from './doctor.mjs';
import { SHARED_SKILLS } from './targets/shared.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_EXTERNAL_SKILLS_MANIFEST = path.join(DEFAULT_REPO_ROOT, 'shared', 'external-skills.json');
const DEFAULT_CLAUDE_MEM_API_KEY_NAME = 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY';
const CLAUDE_MEM_PROVIDER_API_KEY_MAP = Object.freeze({
  'openai-compatible': 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY',
  gemini: 'CLAUDE_MEM_GEMINI_API_KEY',
});

function resolveClaudeMemApiKeyName(provider) {
  if (typeof provider !== 'string') return DEFAULT_CLAUDE_MEM_API_KEY_NAME;
  const normalized = provider.trim().toLowerCase();
  if (!normalized) return DEFAULT_CLAUDE_MEM_API_KEY_NAME;
  return Object.hasOwn(CLAUDE_MEM_PROVIDER_API_KEY_MAP, normalized)
    ? CLAUDE_MEM_PROVIDER_API_KEY_MAP[normalized]
    : DEFAULT_CLAUDE_MEM_API_KEY_NAME;
}

function formatTimestamp(value) {
  return value.toISOString().replace(/[-:.TZ]/g, '');
}

function fileExists(fs, target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    if (err?.code === 'ENOTDIR') {
      throw new ConfigMergeError(`路径祖先不是目录，无法访问目标: ${target}`);
    }
    return fs.existsSync(target);
  }
}

function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  return env;
}

function probeExecutableInPath(candidates, env, platform, checkExists) {
  const pathKey = Object.keys(env ?? {}).find((k) => k.toLowerCase() === 'path');
  const rawPath = pathKey ? env[pathKey] : '';
  if (typeof rawPath !== 'string' || !rawPath) return null;

  const delimiter = platform === 'win32' ? ';' : ':';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) continue;
    for (const name of candidates) {
      const candidate = pathApi.join(trimmed, name);
      if (checkExists(candidate)) return candidate;
    }
  }
  return null;
}

export function detectRuntimeBins({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  execPath = process.execPath,
  fs = defaultFs,
  existsSync,
  overrides = {},
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const checkExists = typeof existsSync === 'function' ? existsSync : (target) => fs.existsSync(target);

  let nodeBin;
  let nodeSource;
  if (overrides.nodeBin) {
    nodeBin = overrides.nodeBin;
    nodeSource = 'flag';
  } else {
    const voltaShim =
      platform === 'win32'
        ? env?.VOLTA_HOME
          ? pathApi.join(env.VOLTA_HOME, 'bin', 'node.exe')
          : pathApi.join(homeDir, 'AppData', 'Local', 'Volta', 'bin', 'node.exe')
        : pathApi.join(homeDir, '.volta', 'bin', 'node');
    if (checkExists(voltaShim)) {
      nodeBin = voltaShim;
      nodeSource = 'volta';
    } else {
      nodeBin = execPath;
      nodeSource = 'execPath';
    }
  }

  let bunBin;
  let bunDetected;
  let bunSource;
  const defaultBun =
    platform === 'win32'
      ? pathApi.join(homeDir, '.bun', 'bin', 'bun.exe')
      : pathApi.join(homeDir, '.bun', 'bin', 'bun');

  if (overrides.bunBin) {
    bunBin = overrides.bunBin;
    bunDetected = checkExists(overrides.bunBin);
    bunSource = 'flag';
  } else if (checkExists(defaultBun)) {
    bunBin = defaultBun;
    bunDetected = true;
    bunSource = 'home';
  } else {
    const found = probeExecutableInPath(
      platform === 'win32' ? ['bun.exe', 'bun.cmd'] : ['bun'],
      env,
      platform,
      checkExists,
    );
    if (found) {
      if (platform === 'win32' && pathApi.basename(found).toLowerCase() === 'bun.cmd') {
        const directExe = pathApi.join(pathApi.dirname(found), 'node_modules', 'bun', 'bin', 'bun.exe');
        bunBin = checkExists(directExe) ? directExe : found;
      } else {
        bunBin = found;
      }
      bunDetected = true;
      bunSource = 'path';
    } else {
      bunBin = defaultBun;
      bunDetected = false;
      bunSource = 'default';
    }
  }

  return { nodeBin, nodeSource, bunBin, bunDetected, bunSource };
}

function readDirectoryTree(fs, rootDir, prefix = '') {
  const files = {};
  let latestMtimeMs = 0;

  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const item of entries) {
    if (IGNORED_JUNK_NAMES.has(item.name)) continue;
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    const full = path.join(rootDir, item.name);
    if (item.isSymbolicLink()) {
      throw new ConfigMergeError(`受管目录内不允许包含符号链接: ${full}`);
    }
    if (item.isDirectory()) {
      const nested = readDirectoryTree(fs, full, rel);
      Object.assign(files, nested.files);
      if (nested.latestMtimeMs > latestMtimeMs) latestMtimeMs = nested.latestMtimeMs;
    } else if (item.isFile()) {
      const stat = fs.statSync(full);
      files[rel] = {
        raw: fs.readFileSync(full),
        mode: stat.mode,
        mtimeMs: stat.mtimeMs,
      };
      if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
    } else {
      throw new ConfigMergeError(`受管目录内包含不支持的条目类型: ${full}`);
    }
  }

  return { files, latestMtimeMs };
}

function readPathSnapshot(fs, targetPath) {
  let lstat;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false };
    if (err?.code === 'ENOTDIR') {
      throw new ConfigMergeError(`路径祖先不是目录，无法访问目标: ${targetPath}`);
    }
    throw err;
  }

  let stat = lstat;
  if (lstat.isSymbolicLink()) {
    try {
      stat = fs.statSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'ELOOP') {
        return {
          exists: true,
          isDirectory: false,
          isSymlink: true,
          isDanglingSymlink: true,
          mtimeMs: lstat.mtimeMs,
          mtimeIso: new Date(lstat.mtimeMs).toISOString(),
        };
      }
      throw err;
    }
  }

  if (stat.isDirectory()) {
    const tree = readDirectoryTree(fs, targetPath);
    const mtimeMs = tree.latestMtimeMs || stat.mtimeMs;
    return {
      exists: true,
      isDirectory: true,
      isSymlink: lstat.isSymbolicLink(),
      files: tree.files,
      mtimeMs,
      mtimeIso: new Date(mtimeMs).toISOString(),
    };
  }
  const raw = fs.readFileSync(targetPath, 'utf8');
  return {
    exists: true,
    isDirectory: false,
    isSymlink: lstat.isSymbolicLink(),
    raw,
    mode: stat.mode,
    mtimeMs: stat.mtimeMs,
    mtimeIso: new Date(stat.mtimeMs).toISOString(),
  };
}

function inspectLegacySkillsDir(fs, legacySkillsDir) {
  if (!legacySkillsDir) return null;
  let rootStat;
  try {
    rootStat = fs.lstatSync(legacySkillsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing', path: legacySkillsDir };
    if (err?.code === 'ENOTDIR') {
      throw new ConfigMergeError(`遗留软链目录祖先不是目录: ${legacySkillsDir}`);
    }
    throw err;
  }

  if (rootStat.isSymbolicLink()) {
    return {
      kind: 'symlink',
      path: legacySkillsDir,
      linkTarget: fs.readlinkSync(legacySkillsDir),
    };
  }

  if (!rootStat.isDirectory()) {
    return { kind: 'file', path: legacySkillsDir };
  }

  const childNames = fs.readdirSync(legacySkillsDir);
  const children = [];
  for (const name of childNames) {
    const childPath = `${legacySkillsDir}/${name}`;
    const childStat = fs.lstatSync(childPath);
    if (childStat.isSymbolicLink()) {
      children.push({
        name,
        path: childPath,
        kind: 'symlink',
        linkTarget: fs.readlinkSync(childPath),
      });
    } else if (childStat.isDirectory()) {
      children.push({ name, path: childPath, kind: 'dir' });
    } else if (childStat.isFile()) {
      children.push({ name, path: childPath, kind: 'file' });
    } else {
      children.push({ name, path: childPath, kind: 'other' });
    }
  }

  return { kind: 'dir', path: legacySkillsDir, children };
}

function readInstalledExternalSkills(fs, sharedSkillsDir) {
  let entries;
  try {
    entries = fs.readdirSync(sharedSkillsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    if (err?.code === 'ENOTDIR') {
      throw new ConfigMergeError(`共用 skills 目录不是目录: ${sharedSkillsDir}`);
    }
    throw err;
  }

  const names = [];
  for (const item of entries) {
    if (!item?.name || item.name.startsWith('.')) continue;
    if (item.isDirectory()) {
      names.push(item.name);
      continue;
    }
    if (item.isSymbolicLink()) {
      try {
        if (fs.statSync(path.join(sharedSkillsDir, item.name)).isDirectory()) {
          names.push(item.name);
        }
      } catch {
        // 悬空或不可访问软链不计入已安装
      }
    }
  }
  return names;
}

function readExternalSkillsManifest(fs, repoRoot) {
  const repoManifestPath = path.join(repoRoot, 'shared', 'external-skills.json');
  for (const candidate of [repoManifestPath, BUNDLED_EXTERNAL_SKILLS_MANIFEST]) {
    if (fs.existsSync(candidate)) {
      try {
        return JSON.parse(fs.readFileSync(candidate, 'utf8'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function inspectPrerequisites(fs, intent) {
  if (intent.target === 'codex') return null;
  const thedotmackWorker = path.join(
    intent.homeDir,
    '.claude',
    'plugins',
    'marketplaces',
    'thedotmack',
    'plugin',
    'scripts',
    'worker-service.cjs',
  );
  const thedotmackInstalled = fs.existsSync(thedotmackWorker);

  const settingsPath = path.join(intent.claudeMemHome, 'settings.json');
  let claudeMemApiKeyName = DEFAULT_CLAUDE_MEM_API_KEY_NAME;
  let claudeMemApiKeyConfigured = false;
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        claudeMemApiKeyName = resolveClaudeMemApiKeyName(parsed.CLAUDE_MEM_PROVIDER);
        claudeMemApiKeyConfigured =
          Object.hasOwn(parsed, claudeMemApiKeyName) &&
          typeof parsed[claudeMemApiKeyName] === 'string' &&
          parsed[claudeMemApiKeyName].trim().length > 0;
      }
    } catch {
      claudeMemApiKeyName = DEFAULT_CLAUDE_MEM_API_KEY_NAME;
      claudeMemApiKeyConfigured = false;
    }
  }

  return {
    bunDetected: Boolean(intent.runtimeBins?.bunDetected),
    bunBin: intent.runtimeBins?.bunBin,
    thedotmackInstalled,
    claudeMemApiKeyName,
    claudeMemApiKeyConfigured,
  };
}

function resolveRepoEntryTime(repoRoot, repoEntryPath, fallbackMtimeIso, spawnSync) {
  const rel = path.relative(repoRoot, repoEntryPath).replaceAll('\\', '/');
  try {
    const res = spawnSync('git', ['-C', repoRoot, 'log', '-1', '--format=%cI', '--', rel], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      timeout: 5000,
      windowsHide: true,
    });
    if (res?.status === 0 && typeof res.stdout === 'string' && res.stdout.trim().length > 0) {
      return { source: 'git', iso: res.stdout.trim() };
    }
  } catch {
    // 非 git 环境或 git 不可用时降级为文件 mtime
  }
  return fallbackMtimeIso ? { source: 'file', iso: fallbackMtimeIso } : null;
}

/**
 * 严格只读收集执行计划或状态诊断所需的磁盘快照。
 * 禁止执行任何 mkdir、copy、rename、unlink 或 write 操作。
 */
export function collectFileState({
  fs = defaultFs,
  intent,
  now = new Date(),
  spawnSync = defaultSpawnSync,
}) {
  const timestamp = formatTimestamp(now);
  const paths = {};
  const sources = {};
  const diagnostics = {};
  const repoEntries = {};
  const homeEntries = {};

  if (intent.mode === 'status') {
    for (const entry of intent.entries) {
      if (!entry.repoPath) continue;
      const repoSnap = readPathSnapshot(fs, entry.repoPath);
      if (repoSnap.exists) {
        repoSnap.time = resolveRepoEntryTime(intent.repoRoot, entry.repoPath, repoSnap.mtimeIso, spawnSync);
      }
      repoEntries[entry.repoPath] = repoSnap;
      homeEntries[entry.homePath] = readPathSnapshot(fs, entry.homePath);
    }

    return {
      timestamp,
      repoEntries,
      homeEntries,
      legacySymlinks: inspectLegacySkillsDir(fs, intent.legacySkillsDir),
      externalSkillsManifest: readExternalSkillsManifest(fs, intent.repoRoot),
      installedExternalSkills: readInstalledExternalSkills(fs, intent.sharedSkillsDir),
      prerequisites: inspectPrerequisites(fs, intent),
    };
  }

  const skipSet = new Set(intent.skipIds ?? []);
  for (const entry of intent.entries) {
    if (skipSet.has(entry.id)) continue;
    if (entry.source !== null && entry.source !== undefined) {
      sources[entry.source] = readPathSnapshot(fs, entry.source);
    }

    if (fileExists(fs, entry.target)) {
      // restore + --no-overwrite 时，受控合并 JSON 不读取内容（Spec 5.1）
      if (intent.mode === 'restore' && intent.noOverwrite && entry.mergeSpec !== undefined) {
        paths[entry.target] = { exists: true, isDirectory: false };
      } else {
        paths[entry.target] = readPathSnapshot(fs, entry.target);
      }

      if (intent.mode === 'restore' && !intent.noOverwrite) {
        let sequence = 1;
        while (true) {
          const backup =
            entry.backupMode === 'out-of-band'
              ? `${entry.backupRoot}/${entry.backupName}.before-restore-${timestamp}-${sequence}`
              : `${entry.target}.before-restore-${timestamp}-${sequence}`;
          if (!fileExists(fs, backup)) break;
          paths[backup] = { exists: true };
          sequence += 1;
        }
      }
    }
  }

  if (intent.mode === 'pull') {
    for (const diag of intent.diagnosticEntries ?? []) {
      const homeSnap = readPathSnapshot(fs, diag.homePath);
      const repoSnap = readPathSnapshot(fs, diag.repoPath);
      diagnostics[diag.homePath] = {
        exists: homeSnap.exists,
        isDirectory: homeSnap.isDirectory,
        isDanglingSymlink: homeSnap.isDanglingSymlink,
        raw: homeSnap.raw,
        repoExists: repoSnap.exists,
        repoRaw: repoSnap.raw,
      };
    }
  }

  return {
    timestamp,
    paths,
    sources,
    diagnostics,
    legacySymlinks: intent.mode === 'restore' ? inspectLegacySkillsDir(fs, intent.legacySkillsDir) : null,
    externalSkillsManifest: intent.mode === 'restore' ? readExternalSkillsManifest(fs, intent.repoRoot) : null,
    installedExternalSkills: intent.mode === 'restore' ? readInstalledExternalSkills(fs, intent.sharedSkillsDir) : [],
    prerequisites: intent.mode === 'restore' ? inspectPrerequisites(fs, intent) : null,
  };
}

function log(io, message) {
  if (typeof io?.log === 'function') io.log(`[install] ${message}`);
}

function actionLabel(action) {
  if (action.type === 'backup') return `backup ${action.from} -> ${action.to}`;
  if (action.type === 'prune-legacy-symlinks') {
    return `prune-legacy-symlinks ${action.target} (${action.items?.length ?? 0} 项)`;
  }
  if (action.type === 'skip') {
    return `skip ${action.target} (${action.reason})${action.note ? ` - ${action.note}` : ''}`;
  }
  const changedSuffix = action.changedKeys?.length ? ` [keys: ${action.changedKeys.join(', ')}]` : '';
  const verb = action.type === 'write-dir' ? 'write-dir' : 'write';
  return `${verb} ${action.source ?? 'inline content'} -> ${action.target}${changedSuffix}`;
}

export function printPlan(plan, io = console) {
  for (const action of plan) log(io, `[dry-run] ${actionLabel(action)}`);
  return plan;
}

export function printStatusReport(report, io = console) {
  for (const item of report.items) {
    const repoTimeText = item.repoTime ? `${item.repoTime.source}:${item.repoTime.iso}` : 'missing';
    const homeTimeText = item.homeTime ? `file:${item.homeTime}` : 'missing';
    const keysSuffix = item.changedKeys?.length ? ` [changed: ${item.changedKeys.join(', ')}]` : '';
    log(io, `[status] ${item.state.padEnd(9)} ${item.id} (repo ${repoTimeText} | home ${homeTimeText})${keysSuffix}`);
  }

  if (report.legacySymlinks) {
    const ls = report.legacySymlinks;
    if (ls.status === 'conflict') {
      log(io, `[status] legacy-symlinks: conflict (${ls.conflictReason})`);
    } else if (ls.status === 'cleanable-symlinks') {
      log(io, `[status] legacy-symlinks: cleanable-symlinks (${ls.items.length} 项待清理)`);
    } else {
      log(io, '[status] legacy-symlinks: none');
    }
  }

  if (report.externalSkills && report.externalSkills.total > 0) {
    const { installed, total, missing } = report.externalSkills;
    const suffix = missing.length > 0 ? `，缺失: ${missing.join(', ')}` : '';
    log(io, `[status] external-skills: ${installed.length}/${total} 已就位${suffix}`);
  }

  if (report.prerequisites) {
    const p = report.prerequisites;
    const apiKeyName = p.claudeMemApiKeyName || DEFAULT_CLAUDE_MEM_API_KEY_NAME;
    log(
      io,
      `[status] prerequisites: bun=${p.bunDetected ? 'ok' : 'missing'}, thedotmack=${p.thedotmackInstalled ? 'ok' : 'missing'}, ${apiKeyName}=${p.claudeMemApiKeyConfigured ? 'configured' : 'missing'}`,
    );
  }

  return report;
}

function ensureParentDirectory(fs, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
}

function removeExistingTarget(fs, target) {
  let exists = false;
  try {
    fs.lstatSync(target);
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (exists) fs.rmSync(target, { recursive: true, force: true });
}

function removeSymlinkSafely(fs, linkPath) {
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    // Windows 目录软链与 junction 需通过 rmdirSync 删除自身（不跟随目标目录）
    if (err?.code === 'EPERM' || err?.code === 'EISDIR') {
      fs.rmdirSync(linkPath);
      return;
    }
    throw err;
  }
}

function copyDirectoryWithoutJunk(fs, sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const item of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (IGNORED_JUNK_NAMES.has(item.name)) continue;
    const src = path.join(sourceDir, item.name);
    const dst = path.join(targetDir, item.name);
    if (item.isSymbolicLink()) {
      throw new ConfigMergeError(`受管目录内不允许包含符号链接: ${src}`);
    }
    if (item.isDirectory()) {
      copyDirectoryWithoutJunk(fs, src, dst);
    } else if (item.isFile()) {
      const stat = fs.statSync(src);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, stat.mode);
    } else {
      throw new ConfigMergeError(`受管目录内包含不支持的条目类型: ${src}`);
    }
  }
}

function writeFileAction(action, fs) {
  if (action.content !== undefined) {
    ensureParentDirectory(fs, action.target);
    removeExistingTarget(fs, action.target);
    fs.writeFileSync(action.target, action.content, 'utf8');
    if (action.mode !== undefined) {
      fs.chmodSync(action.target, action.mode);
    }
    return true;
  }

  if (!action.source || !fs.existsSync(action.source)) return false;
  const sourceState = fs.statSync(action.source);
  ensureParentDirectory(fs, action.target);
  removeExistingTarget(fs, action.target);
  if (sourceState.isDirectory()) {
    copyDirectoryWithoutJunk(fs, action.source, action.target);
    return true;
  }

  if (action.transform === 'render-codex-config') {
    fs.writeFileSync(action.target, renderCodexConfig(fs.readFileSync(action.source, 'utf8'), path.dirname(action.target)));
  } else {
    fs.copyFileSync(action.source, action.target);
  }
  fs.chmodSync(action.target, sourceState.mode);
  return true;
}

function writeDirAction(action, fs) {
  if (action.files !== undefined) {
    ensureParentDirectory(fs, action.target);
    removeExistingTarget(fs, action.target);
    fs.mkdirSync(action.target, { recursive: true });
    for (const [relPath, fileData] of Object.entries(action.files)) {
      const dst = path.join(action.target, ...relPath.split('/'));
      ensureParentDirectory(fs, dst);
      if (fileData.text !== undefined) {
        fs.writeFileSync(dst, fileData.text, 'utf8');
      } else {
        fs.writeFileSync(dst, fileData.raw);
      }
      if (fileData.mode !== undefined) {
        fs.chmodSync(dst, fileData.mode);
      }
    }
    return true;
  }

  if (!action.source || !fs.existsSync(action.source)) return false;
  ensureParentDirectory(fs, action.target);
  removeExistingTarget(fs, action.target);
  copyDirectoryWithoutJunk(fs, action.source, action.target);
  return true;
}

function pruneLegacySymlinksAction(action, fs) {
  if (action.removeSelf === 'symlink') {
    removeSymlinkSafely(fs, action.target);
    return;
  }

  const dirPath = action.dirPath ?? action.target;
  if (action.removeSelf === 'dir-with-symlinks') {
    for (const linkPath of action.symlinkPaths ?? []) {
      removeSymlinkSafely(fs, linkPath);
    }
  }

  if (fs.existsSync(dirPath)) {
    for (const name of fs.readdirSync(dirPath)) {
      if (IGNORED_JUNK_NAMES.has(name)) {
        fs.unlinkSync(path.join(dirPath, name));
      }
    }
    fs.rmdirSync(dirPath);
  }
}

export function executePlan(plan, fs = defaultFs, io = console) {
  const sourceMissingTargets = new Set();
  for (let index = 0; index < plan.length; index += 1) {
    const action = plan[index];
    if (action.type === 'skip') {
      log(io, `跳过: ${action.target} (${action.reason})${action.note ? ` - ${action.note}` : ''}`);
      continue;
    }
    if (action.type === 'backup') {
      const nextAction = plan[index + 1];
      if (
        nextAction &&
        (nextAction.type === 'write' || nextAction.type === 'write-dir') &&
        nextAction.target === action.from &&
        nextAction.content === undefined &&
        nextAction.files === undefined &&
        nextAction.source != null &&
        !fs.existsSync(nextAction.source)
      ) {
        sourceMissingTargets.add(action.from);
        log(io, `跳过: ${action.from} (source-missing)`);
        continue;
      }
      ensureParentDirectory(fs, action.to);
      fs.renameSync(action.from, action.to);
      log(io, `已备份: ${action.from} -> ${action.to}`);
      continue;
    }
    if (action.type === 'prune-legacy-symlinks') {
      pruneLegacySymlinksAction(action, fs);
      log(io, `已清理遗留软链: ${action.target}`);
      continue;
    }
    if (sourceMissingTargets.has(action.target)) continue;

    const ok = action.type === 'write-dir' ? writeDirAction(action, fs) : writeFileAction(action, fs);
    if (ok) {
      const keysSuffix = action.changedKeys?.length ? ` [keys: ${action.changedKeys.join(', ')}]` : '';
      log(io, `已写入: ${action.target}${keysSuffix}`);
    } else {
      log(io, `跳过: ${action.target} (source-missing)`);
    }
  }
  return plan;
}

function printPullDiagnostics(diagnostics, io) {
  for (const item of diagnostics) {
    if (!item.differs) {
      log(io, `[drift] ${item.id} (${item.filePath}): 无漂移`);
      continue;
    }
    const parts = [];
    if (item.changedKeys.length > 0) parts.push(`受管键差异=[${item.changedKeys.join(', ')}]`);
    if (item.unknownKeys.length > 0) parts.push(`未归类新增键=[${item.unknownKeys.join(', ')}]`);
    log(io, `[drift] ${item.id} (${item.filePath}) 不自动覆写模板，仅只读提示: ${parts.join('；')}`);
  }
}

function printPostRestoreGuidance({ intent, fileState, fs, io }) {
  // 1. 外部 11 个开源 skills 汇总提示
  if (fileState.externalSkillsManifest) {
    const installedNames = intent.dryRun
      ? fileState.installedExternalSkills
      : readInstalledExternalSkills(fs, intent.sharedSkillsDir);
    const summary = findMissingExternalSkills(fileState.externalSkillsManifest, installedNames, {
      platform: intent.platform,
      selfManagedSkills: SHARED_SKILLS,
    });
    if (summary.missing.length === 0) {
      log(io, `外部开源 skills: ${summary.installed.length}/${summary.total} 已就位`);
    } else {
      log(
        io,
        `外部开源 skills: ${summary.installed.length}/${summary.total} 已就位，缺失 (${summary.missing.length}): ${summary.missing.join(', ')}。请运行 npm run skills:install 安装（或 node scripts/install-external-skills.mjs --dry-run 预览）。`,
      );
    }
  }

  if (intent.target === 'codex') return;

  // 2. Antigravity 市场插件与 claude-mem 前置依赖提示
  log(io, 'Antigravity 市场插件（superpowers、gdrive）不随仓库复制，请在新机通过 Antigravity 插件市场安装。');

  const prereqs = intent.dryRun ? fileState.prerequisites : inspectPrerequisites(fs, intent);
  if (!prereqs) return;
  if (!prereqs.bunDetected) {
    if (intent.runtimeBins?.bunSource === 'flag') {
      log(io, `提示: 指定的 --bun-bin 路径不存在 (${prereqs.bunBin})，请确认 bun 安装位置后重新执行 restore。`);
    } else {
      log(io, `提示: 未检测到 bun（当前已写入占位默认路径 ${prereqs.bunBin}）。安装 bun 后请重新执行 restore 或传 --bun-bin <abs>。`);
    }
  }
  if (!prereqs.thedotmackInstalled) {
    log(io, '提示: 未检测到 ~/.claude/plugins/marketplaces/thedotmack，请按 docs/RESTORE.md 安装 claude-mem 插件源码。');
  }
  if (!prereqs.claudeMemApiKeyConfigured) {
    const apiKeyName = prereqs.claudeMemApiKeyName || DEFAULT_CLAUDE_MEM_API_KEY_NAME;
    log(io, `提示: ~/.claude-mem/settings.json 尚未配置 ${apiKeyName}，请在完成恢复后手工填入。`);
  }
}

export function runInstall({
  platform,
  homeDir,
  repoRoot,
  argv = [],
  io = console,
  fs = defaultFs,
  now = () => new Date(),
  env = process.env,
  execPath = process.execPath,
  spawnSync = defaultSpawnSync,
  detectRuntimeBins: detectBins = detectRuntimeBins,
} = {}) {
  // ① parseCliArgs
  const args = parseCliArgs(argv);

  // ② 前置校验 platform、homeDir 与全部 CLI 路径参数（非法即抛 CliUsageError，零探测、零写入）
  const validated = validateInstallContext({ platform, homeDir, repoRoot, args });

  if (validated.args.mode === 'doctor') {
    throw new CliUsageError('--doctor 模式包含异步端口探测，请通过 node install.mjs --doctor 或 runCliAsync 调用');
  }

  // ③ 仅在 target !== 'codex' 时探测 node / bun 运行时路径
  const runtimeBins =
    validated.args.target !== 'codex'
      ? detectBins({
          platform: validated.platform,
          homeDir: validated.normalizedHome,
          env,
          execPath,
          fs,
          overrides: {
            nodeBin: validated.normalizedNodeBin,
            bunBin: validated.normalizedBunBin,
          },
        })
      : {};

  // ④ 构建执行意图
  const intent = buildInstallIntent({
    platform: validated.platform,
    homeDir: validated.normalizedHome,
    repoRoot: validated.repoRoot,
    args: validated.args,
    runtimeBins,
  });

  // ⑤ 严格只读收集磁盘状态
  const fileState = collectFileState({ fs, intent, now: now(), spawnSync });

  // ⑥ 按 mode 分发
  if (intent.mode === 'status') {
    const report = resolveStatusReport(intent, fileState);
    printStatusReport(report, io);
    return report;
  }

  if (intent.mode === 'pull') {
    // 写入前先完成全部 JSON 校验（5 份 JSON 任一损坏均在执行前抛出 ConfigMergeError）
    const diagnostics = resolvePullDiagnostics(intent, fileState);
    const plan = resolveFilePlan(intent, fileState);
    const result = intent.dryRun ? printPlan(plan, io) : executePlan(plan, fs, io);
    printPullDiagnostics(diagnostics, io);
    return result;
  }

  // restore 模式：resolveFilePlan 先完成全部 5 份受控 JSON 合并与遗留软链校验
  const plan = resolveFilePlan(intent, fileState);
  const result = intent.dryRun ? printPlan(plan, io) : executePlan(plan, fs, io);
  printPostRestoreGuidance({ intent, fileState, fs, io });
  return result;
}

export function printUsage(io = console) {
  const usage = `Usage:
  node install.mjs [--target all|codex|antigravity] [--skip <id[,id...]>] [--creatorframework-path <abs>] [--node-bin <abs>] [--bun-bin <abs>] [--no-overwrite] [--dry-run]
  node install.mjs --pull-from-home [--target all|codex|antigravity] [--skip <id[,id...]>] [--no-overwrite] [--dry-run]
  node install.mjs --status [--target all|codex|antigravity] [--node-bin <abs>] [--bun-bin <abs>]
  node install.mjs --doctor [--target all|codex|antigravity] [--json]
  node install.mjs --help | -h

默认恢复三层可移植配置：shared（3 个共用 skills + 可选 ~/.agents/creatorframework.json）、codex 与 antigravity（含 claude-mem）。
11 个外部开源 skills 不直接入库，请通过 npm run skills:install（scripts/install-external-skills.mjs）安装。`;
  if (typeof io?.log === 'function') io.log(usage);
}

export function runCli({
  argv = process.argv.slice(2),
  platform = process.platform,
  homeDir = os.homedir(),
  repoRoot = DEFAULT_REPO_ROOT,
  io = console,
  fs = defaultFs,
  now = () => new Date(),
  env = process.env,
  execPath = process.execPath,
  spawnSync = defaultSpawnSync,
  detectRuntimeBins: detectBins = detectRuntimeBins,
} = {}) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    printUsage(io);
    return 0;
  }

  try {
    runInstall({
      platform,
      homeDir,
      repoRoot,
      argv,
      io,
      fs,
      now,
      env,
      execPath,
      spawnSync,
      detectRuntimeBins: detectBins,
    });
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      if (typeof io?.error === 'function') io.error(`[install] 参数错误: ${error.message}`);
      return error.exitCode;
    }
    if (error instanceof ConfigMergeError || error instanceof LegacyMigrationError) {
      if (typeof io?.error === 'function') io.error(`[install] 配置校验失败: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}

export async function runCliAsync({
  argv = process.argv.slice(2),
  platform = process.platform,
  homeDir = os.homedir(),
  repoRoot = DEFAULT_REPO_ROOT,
  io = console,
  fs = defaultFs,
  now = () => new Date(),
  env = process.env,
  execPath = process.execPath,
  spawnSync = defaultSpawnSync,
  detectRuntimeBins: detectBins = detectRuntimeBins,
  probeWorker,
} = {}) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    printUsage(io);
    return 0;
  }

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      if (typeof io?.error === 'function') io.error(`[install] 参数错误: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }

  if (args.mode !== 'doctor') {
    return runCli({
      argv,
      platform,
      homeDir,
      repoRoot,
      io,
      fs,
      now,
      env,
      execPath,
      spawnSync,
      detectRuntimeBins: detectBins,
    });
  }

  try {
    const validated = validateInstallContext({ platform, homeDir, repoRoot, args });
    const runtimeBins =
      validated.args.target !== 'codex'
        ? detectBins({
            platform: validated.platform,
            homeDir: validated.normalizedHome,
            env,
            execPath,
            fs,
          })
        : {};
    const report = await runDoctor({
      platform: validated.platform,
      homeDir: validated.normalizedHome,
      repoRoot: validated.repoRoot,
      target: validated.args.target,
      fs,
      now,
      runtimeBins,
      probeWorker,
    });
    if (validated.args.json) {
      if (typeof io?.log === 'function') io.log(JSON.stringify(report, null, 2));
    } else if (typeof io?.log === 'function') {
      io.log(formatDoctorReport(report));
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof CliUsageError) {
      if (typeof io?.error === 'function') io.error(`[install] 参数错误: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}
