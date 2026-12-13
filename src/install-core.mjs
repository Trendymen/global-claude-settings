import path from 'node:path';

import {
  desanitizeAntigravityHooksEntry,
  desanitizeAntigravityMcpEntry,
  desanitizeHomeText,
  desanitizeSidecarConfig,
  desanitizeSidecarPrompt,
  isHomeTextFile,
  renderAntigravityHooksEntry,
  renderAntigravityMcpEntry,
  renderCodexConfig,
  renderHomeText,
  renderSidecarConfig,
  renderSidecarPrompt,
  toPosixPath,
} from './placeholders.mjs';
import {
  ConfigMergeError,
  LegacyMigrationError,
  diagnoseWhitelistedDrift,
  mergeFlatWhitelistedKeys,
  mergeNestedKey,
  mergeSkillsJson,
  mergeWhitelistedPaths,
  parseJsonObject,
  serializeJson,
} from './json-merge.mjs';
import {
  diagnoseCodexConfigTomlDrift,
  mergeCodexConfigToml,
  parseTomlBlocks,
} from './toml-merge.mjs';
import { SHARED_SKILLS, buildSharedEntries } from './targets/shared.mjs';
import { buildCodexDiagnosticEntries, buildCodexEntries } from './targets/codex.mjs';
import {
  buildAntigravityDiagnosticEntries,
  buildAntigravityEntries,
  getAntigravityLegacySkillsDir,
} from './targets/antigravity.mjs';
import { findMissingExternalSkills } from './external-skills.mjs';

export { ConfigMergeError, LegacyMigrationError, renderCodexConfig };

export const IGNORED_JUNK_NAMES = Object.freeze(new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']));

const VALID_MODES = new Set(['restore', 'pull', 'status', 'doctor']);
const VALID_TARGETS = new Set(['all', 'codex', 'antigravity']);

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
    this.exitCode = 2;
  }
}

function usageError(message) {
  return new CliUsageError(message);
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw usageError(`${name} 不能为空`);
  }
  return value;
}

function normalizeSkipList(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw usageError('--skip 至少需要指定一个受管条目 ID');
  }
  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw usageError('--skip 条目 ID 必须是字符串');
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.startsWith('-')) {
      throw usageError(`--skip 包含非法条目: ${item}`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function buildManagedEntries({ platform, homeDir, repoRoot, mode, target, creatorFrameworkPath }) {
  const includeCodex = target === 'all' || target === 'codex';
  const includeAntigravity = target === 'all' || target === 'antigravity';
  const entries = [
    ...buildSharedEntries({
      platform,
      homeDir,
      repoRoot,
      mode,
      creatorFrameworkPath: mode === 'restore' ? creatorFrameworkPath : undefined,
    }),
  ];
  if (includeCodex) {
    entries.push(...buildCodexEntries({ platform, homeDir, repoRoot, mode }));
  }
  if (includeAntigravity) {
    entries.push(...buildAntigravityEntries({ platform, homeDir, repoRoot, mode }));
  }
  return entries;
}

function normalizeWindowsAbsolutePath(value, name) {
  const isDriveAbsolute = /^[A-Za-z]:[\\/]/.test(value);
  const isUnc = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value);
  if (!isDriveAbsolute && !isUnc) {
    throw usageError(`${name} 必须是 Windows 盘符或 UNC 绝对路径`);
  }
  return path.win32.normalize(value);
}

function normalizeAbsolutePath(platform, value, name) {
  requireString(value, name);
  if (platform === 'win32') return normalizeWindowsAbsolutePath(value, name);
  if (platform === 'darwin') {
    if (!path.posix.isAbsolute(value)) {
      throw usageError(`${name} 必须是 macOS POSIX 绝对路径`);
    }
    return path.posix.normalize(value);
  }
  throw usageError(`仅支持 darwin 与 win32 平台，收到: ${platform}`);
}

function joinTargetPath(platform, ...segments) {
  const implementation = platform === 'win32' ? path.win32 : path.posix;
  return toPosixPath(implementation.join(...segments));
}

function validateInstallArgs(args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw usageError('args 必须是对象');
  }
  if (!VALID_MODES.has(args.mode)) {
    throw usageError('args.mode 必须是 restore、pull、status 或 doctor');
  }
  const target = args.target === undefined ? 'all' : args.target;
  if (!VALID_TARGETS.has(target)) {
    throw usageError('args.target 必须是 all、codex 或 antigravity');
  }
  if (typeof args.dryRun !== 'boolean') {
    throw usageError('args.dryRun 必须是 boolean');
  }
  if (typeof args.noOverwrite !== 'boolean') {
    throw usageError('args.noOverwrite 必须是 boolean');
  }
  if (args.json !== undefined && typeof args.json !== 'boolean') {
    throw usageError('args.json 必须是 boolean');
  }
  if (args.json === true && args.mode !== 'doctor') {
    throw usageError('--json 仅支持与 --doctor 同时使用');
  }
  if (args.creatorFrameworkPath !== undefined) {
    requireString(args.creatorFrameworkPath, 'args.creatorFrameworkPath');
  }
  if (args.nodeBin !== undefined) {
    requireString(args.nodeBin, 'args.nodeBin');
  }
  if (args.bunBin !== undefined) {
    requireString(args.bunBin, 'args.bunBin');
  }

  if (args.mode === 'pull' && args.creatorFrameworkPath !== undefined) {
    throw usageError('--creatorframework-path 不能与 --pull-from-home 同时使用');
  }
  if (args.mode === 'pull' && (args.nodeBin !== undefined || args.bunBin !== undefined)) {
    throw usageError('--node-bin / --bun-bin 不能与 --pull-from-home 同时使用');
  }
  if (args.mode === 'status') {
    if (args.dryRun) throw usageError('--status 不能与 --dry-run 同时使用');
    if (args.noOverwrite) throw usageError('--status 不能与 --no-overwrite 同时使用');
    if (args.skip !== undefined) throw usageError('--status 不能与 --skip 同时使用');
    if (args.creatorFrameworkPath !== undefined) {
      throw usageError('--status 不能与 --creatorframework-path 同时使用');
    }
  }
  if (args.mode === 'doctor') {
    if (args.dryRun) throw usageError('--doctor 不能与 --dry-run 同时使用');
    if (args.noOverwrite) throw usageError('--doctor 不能与 --no-overwrite 同时使用');
    if (args.skip !== undefined) throw usageError('--doctor 不能与 --skip 同时使用');
    if (args.creatorFrameworkPath !== undefined) {
      throw usageError('--doctor 不能与 --creatorframework-path 同时使用');
    }
    if (args.nodeBin !== undefined || args.bunBin !== undefined) {
      throw usageError('--doctor 不能与 --node-bin / --bun-bin 同时使用');
    }
  }
  if (target === 'codex' && (args.nodeBin !== undefined || args.bunBin !== undefined)) {
    throw usageError('--node-bin / --bun-bin 不能与 --target codex 同时使用');
  }

  const normalized = { ...args, target };
  if (args.skip !== undefined) {
    normalized.skip = normalizeSkipList(args.skip);
  }
  return normalized;
}

export function validateInstallContext({ platform, homeDir, repoRoot, args }) {
  const normalizedArgs = validateInstallArgs(args);
  if (platform !== 'darwin' && platform !== 'win32') {
    throw usageError(`仅支持 darwin 与 win32 平台，收到: ${platform}`);
  }
  requireString(repoRoot, 'repoRoot');
  const normalizedHome = normalizeAbsolutePath(platform, homeDir, 'homeDir');
  const normalizedCreatorFrameworkRoot =
    normalizedArgs.creatorFrameworkPath !== undefined
      ? normalizeAbsolutePath(platform, normalizedArgs.creatorFrameworkPath, '--creatorframework-path')
      : undefined;
  const normalizedNodeBin =
    normalizedArgs.nodeBin !== undefined
      ? normalizeAbsolutePath(platform, normalizedArgs.nodeBin, '--node-bin')
      : undefined;
  const normalizedBunBin =
    normalizedArgs.bunBin !== undefined
      ? normalizeAbsolutePath(platform, normalizedArgs.bunBin, '--bun-bin')
      : undefined;

  const entries =
    normalizedArgs.mode !== 'doctor'
      ? buildManagedEntries({
          platform,
          homeDir: normalizedHome,
          repoRoot,
          mode: normalizedArgs.mode,
          target: normalizedArgs.target,
          creatorFrameworkPath: normalizedCreatorFrameworkRoot,
        })
      : [];

  if (normalizedArgs.skip !== undefined) {
    const validIds = new Set(entries.map((entry) => entry.id));
    const invalidIds = normalizedArgs.skip.filter((id) => !validIds.has(id));
    if (invalidIds.length > 0) {
      throw usageError(`--skip 包含未知或不适用于当前模式/目标的条目: ${invalidIds.join(', ')}`);
    }
  }

  return {
    platform,
    args: normalizedArgs,
    repoRoot,
    normalizedHome,
    normalizedCreatorFrameworkRoot,
    normalizedNodeBin,
    normalizedBunBin,
    entries,
  };
}

function formatBackupTimestamp(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) {
    throw new TypeError('fileState.timestamp 必须是有效的 Date、ISO 时间或数字时间戳');
  }
  return date.toISOString().replace(/[-:.TZ]/g, '');
}

function getPathRecord(collection, key) {
  if (!collection) return undefined;
  if (collection instanceof Set) return collection.has(key) ? { exists: true } : undefined;
  if (Array.isArray(collection)) return collection.includes(key) ? { exists: true } : undefined;
  if (collection instanceof Map) {
    const val = collection.get(key);
    if (val === undefined) return undefined;
    return typeof val === 'object' && val !== null ? val : { exists: Boolean(val) };
  }
  if (typeof collection === 'object') {
    if (!Object.hasOwn(collection, key)) return undefined;
    const val = collection[key];
    return typeof val === 'object' && val !== null ? val : { exists: Boolean(val) };
  }
  return undefined;
}

function pathExists(fileState, target) {
  return Boolean(getPathRecord(fileState?.paths, target)?.exists);
}

function stripExtendedWindowsPrefix(value, platform) {
  if (platform !== 'win32') return value;
  if (/^(?:\\\\\?\\|\/\/\?\/)unc[\\/]/i.test(value)) {
    return `\\\\${value.slice(8)}`;
  }
  if (/^(?:\\\\\?\\|\/\/\?\/)/.test(value)) {
    return value.slice(4);
  }
  return value;
}

function stripTrailingSeparatorsForPlatform(value, platform) {
  if (platform === 'win32') {
    if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}\\`;
    return value.replace(/[\\/]+$/, '');
  }
  if (/^\/+$/.test(value)) return '/';
  return value.replace(/\/+$/, '');
}

function normalizeComparablePath(rawTarget, baseDir, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const stripped = stripTrailingSeparatorsForPlatform(
    stripExtendedWindowsPrefix(String(rawTarget ?? '').trim(), platform),
    platform,
  );
  if (!stripped) return '';
  const resolved = pathApi.resolve(baseDir, stripped);
  const cleaned = stripTrailingSeparatorsForPlatform(resolved, platform);
  return platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function evaluateLegacySymlinks(legacyState, { homeDir, platform }) {
  if (!legacyState || legacyState.kind === 'missing') {
    return { status: 'none', items: [] };
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const expectedSkillsRoot = normalizeComparablePath(pathApi.join(homeDir, '.agents', 'skills'), homeDir, platform);

  if (legacyState.kind === 'symlink') {
    const baseDir = pathApi.dirname(legacyState.path);
    const resolved = normalizeComparablePath(legacyState.linkTarget, baseDir, platform);
    if (resolved && resolved === expectedSkillsRoot) {
      return {
        status: 'cleanable-symlinks',
        items: [legacyState.path],
        removeSelf: 'symlink',
        symlinkPaths: [legacyState.path],
        dirPath: legacyState.path,
      };
    }
    return {
      status: 'conflict',
      items: [legacyState.path],
      conflictReason: `遗留路径是未指向 ~/.agents/skills 的符号链接: ${legacyState.path} -> ${legacyState.linkTarget ?? ''}`,
    };
  }

  if (legacyState.kind !== 'dir') {
    return {
      status: 'conflict',
      items: [legacyState.path],
      conflictReason: `遗留路径是普通文件或非目录项，拒绝自动清理: ${legacyState.path}`,
    };
  }

  const children = Array.isArray(legacyState.children) ? legacyState.children : [];
  const nonJunk = children.filter((child) => !IGNORED_JUNK_NAMES.has(child.name));

  if (nonJunk.length === 0) {
    return {
      status: 'cleanable-symlinks',
      items: [legacyState.path],
      removeSelf: 'empty-dir',
      symlinkPaths: [],
      dirPath: legacyState.path,
    };
  }

  const validSymlinkPaths = [];
  const conflicts = [];

  for (const child of nonJunk) {
    if (child.kind !== 'symlink') {
      conflicts.push({ path: child.path, reason: `包含真实文件或目录: ${child.path}` });
      continue;
    }
    const resolved = normalizeComparablePath(child.linkTarget, legacyState.path, platform);
    if (!resolved) {
      conflicts.push({ path: child.path, reason: `符号链接目标为空: ${child.path}` });
      continue;
    }
    const relative = pathApi.relative(expectedSkillsRoot, resolved);
    const isStrictlyInside =
      relative !== '' &&
      relative !== '..' &&
      !relative.startsWith(`..${pathApi.sep}`) &&
      !pathApi.isAbsolute(relative);

    if (!isStrictlyInside) {
      conflicts.push({
        path: child.path,
        reason: `符号链接未指向 ~/.agents/skills 下方: ${child.path} -> ${child.linkTarget ?? ''}`,
      });
      continue;
    }
    validSymlinkPaths.push(child.path);
  }

  if (conflicts.length > 0) {
    return {
      status: 'conflict',
      items: conflicts.map((c) => c.path),
      conflictReason: conflicts.map((c) => c.reason).join('; '),
    };
  }

  return {
    status: 'cleanable-symlinks',
    items: [...validSymlinkPaths, legacyState.path],
    removeSelf: 'dir-with-symlinks',
    symlinkPaths: validSymlinkPaths,
    dirPath: legacyState.path,
  };
}

function bytesEqual(left, right) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function toBytes(fileRecord) {
  if (!fileRecord) return null;
  if (fileRecord.text !== undefined) return Buffer.from(fileRecord.text, 'utf8');
  if (fileRecord.raw !== undefined) {
    return typeof fileRecord.raw === 'string' ? Buffer.from(fileRecord.raw, 'utf8') : fileRecord.raw;
  }
  return null;
}

function transformDirTree(sourceFiles, placeholderMode, direction, intent) {
  const out = {};
  for (const [relPath, fileData] of Object.entries(sourceFiles ?? {})) {
    const baseName = path.posix.basename(relPath);
    if (IGNORED_JUNK_NAMES.has(baseName)) continue;

    if (placeholderMode === 'home-text' && isHomeTextFile(relPath)) {
      const sourceText =
        fileData.text !== undefined
          ? fileData.text
          : Buffer.isBuffer(fileData.raw)
            ? fileData.raw.toString('utf8')
            : String(fileData.raw ?? '');
      const transformed =
        direction === 'pull'
          ? desanitizeHomeText(sourceText, { homeDir: intent.homeDir, platform: intent.platform })
          : renderHomeText(sourceText, { homeDir: intent.homeDir, platform: intent.platform });
      out[relPath] = { text: transformed, mode: fileData.mode };
    } else {
      out[relPath] = { raw: fileData.raw, mode: fileData.mode };
    }
  }
  return out;
}

function dirTreesEqual(renderedFiles, targetFiles) {
  if (!renderedFiles || !targetFiles) return false;
  const renderedKeys = Object.keys(renderedFiles)
    .filter((k) => !IGNORED_JUNK_NAMES.has(path.posix.basename(k)))
    .sort();
  const targetKeys = Object.keys(targetFiles)
    .filter((k) => !IGNORED_JUNK_NAMES.has(path.posix.basename(k)))
    .sort();
  if (renderedKeys.length !== targetKeys.length) return false;
  for (let idx = 0; idx < renderedKeys.length; idx += 1) {
    const key = renderedKeys[idx];
    if (key !== targetKeys[idx]) return false;
    const leftBytes = toBytes(renderedFiles[key]);
    const rightBytes = toBytes(targetFiles[key]);
    if (!bytesEqual(leftBytes, rightBytes)) return false;
  }
  return true;
}

function renderFileByMode(entry, sourceRaw, intent) {
  switch (entry.placeholderMode) {
    case 'codex-config':
      return renderCodexConfig(sourceRaw, intent.codexHome);
    case 'home-text':
      return renderHomeText(sourceRaw, { homeDir: intent.homeDir, platform: intent.platform });
    case 'sidecar-json': {
      const parsed = parseJsonObject(sourceRaw, entry.source);
      const rendered = renderSidecarConfig(parsed, {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        platform: intent.platform,
      });
      return serializeJson(rendered);
    }
    case 'sidecar-prompt':
      return renderSidecarPrompt(sourceRaw, {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        platform: intent.platform,
      });
    case 'none':
    case undefined:
      return sourceRaw;
    default:
      throw new Error(`未知占位符渲染模式: ${entry.placeholderMode}`);
  }
}

function desanitizeFileByMode(entry, sourceRaw, intent) {
  switch (entry.placeholderMode) {
    case 'home-text':
      return {
        missingKey: false,
        content: desanitizeHomeText(sourceRaw, { homeDir: intent.homeDir, platform: intent.platform }),
      };
    case 'sidecar-json': {
      const parsed = parseJsonObject(sourceRaw, entry.source);
      const desanitized = desanitizeSidecarConfig(parsed, {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        platform: intent.platform,
      });
      return { missingKey: false, content: serializeJson(desanitized) };
    }
    case 'sidecar-prompt':
      return {
        missingKey: false,
        content: desanitizeSidecarPrompt(sourceRaw, {
          homeDir: intent.homeDir,
          nodeBin: intent.runtimeBins.nodeBin,
          platform: intent.platform,
        }),
      };
    case 'antigravity-hooks': {
      const parsed = parseJsonObject(sourceRaw, entry.source);
      const entryKey = entry.mergeSpec?.entryKey ?? 'claude-mem';
      if (!Object.hasOwn(parsed, entryKey) || parsed[entryKey] === undefined) {
        return { missingKey: true };
      }
      if (!isPlainObject(parsed[entryKey])) {
        throw new ConfigMergeError(`配置字段 ${entryKey} 类型冲突，预期对象: ${entry.source}`);
      }
      const desanitized = desanitizeAntigravityHooksEntry(parsed[entryKey], {
        homeDir: intent.homeDir,
        bunBin: intent.runtimeBins.bunBin,
        platform: intent.platform,
      });
      return { missingKey: false, content: serializeJson({ [entryKey]: desanitized }) };
    }
    case 'antigravity-mcp': {
      const parsed = parseJsonObject(sourceRaw, entry.source);
      const containerKey = entry.mergeSpec?.containerKey ?? 'mcpServers';
      const entryKey = entry.mergeSpec?.entryKey ?? 'claude-mem';
      if (Object.hasOwn(parsed, containerKey) && parsed[containerKey] !== undefined && !isPlainObject(parsed[containerKey])) {
        throw new ConfigMergeError(`配置字段 ${containerKey} 类型冲突，预期对象: ${entry.source}`);
      }
      const container = parsed[containerKey];
      if (!container || !Object.hasOwn(container, entryKey) || container[entryKey] === undefined) {
        return { missingKey: true };
      }
      if (!isPlainObject(container[entryKey])) {
        throw new ConfigMergeError(`配置字段 ${containerKey}.${entryKey} 类型冲突，预期对象: ${entry.source}`);
      }
      const desanitized = desanitizeAntigravityMcpEntry(container[entryKey], {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        platform: intent.platform,
      });
      return { missingKey: false, content: serializeJson({ [containerKey]: { [entryKey]: desanitized } }) };
    }
    case 'none':
    case undefined:
      return { missingKey: false, content: sourceRaw };
    default:
      throw new Error(`未知占位符脱敏模式: ${entry.placeholderMode}`);
  }
}

function managedConfigKindLabel(mergeSpec) {
  return mergeSpec?.type === 'codex-toml' ? '受控 TOML' : '受控 JSON';
}

function runControlledJsonMerge(entry, existingRaw, repoRaw, intent) {
  const spec = entry.mergeSpec;
  const filePath = entry.homePath ?? entry.target;

  if (spec.type === 'whitelisted-paths') {
    const templateObj = parseJsonObject(repoRaw, entry.repoPath ?? entry.source);
    return mergeWhitelistedPaths(existingRaw, templateObj, spec.managedPaths, { filePath });
  }

  if (spec.type === 'flat-whitelisted-keys') {
    const templateObj = parseJsonObject(repoRaw, entry.repoPath ?? entry.source);
    return mergeFlatWhitelistedKeys(existingRaw, templateObj, spec.managedKeys, {
      filePath,
      requiredProjectEnvironments: spec.requiredProjectEnvironments,
    });
  }

  if (spec.type === 'skills-json') {
    return mergeSkillsJson(existingRaw, {
      homeDir: intent.homeDir,
      platform: intent.platform,
      filePath,
    });
  }

  if (spec.type === 'nested-key') {
    const repoObj = parseJsonObject(repoRaw, entry.repoPath ?? entry.source);
    let renderedValue;
    if (entry.placeholderMode === 'antigravity-hooks') {
      const rawEntry = repoObj[spec.entryKey];
      if (!isPlainObject(rawEntry)) {
        throw new ConfigMergeError(`模板键 ${spec.entryKey} 缺失或非对象: ${entry.repoPath ?? entry.source}`);
      }
      renderedValue = renderAntigravityHooksEntry(rawEntry, {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        bunBin: intent.runtimeBins.bunBin,
        platform: intent.platform,
      });
    } else if (entry.placeholderMode === 'antigravity-mcp') {
      const container = repoObj[spec.containerKey];
      if (!isPlainObject(container) || !isPlainObject(container[spec.entryKey])) {
        throw new ConfigMergeError(
          `模板键 ${spec.containerKey}.${spec.entryKey} 缺失或非对象: ${entry.repoPath ?? entry.source}`,
        );
      }
      renderedValue = renderAntigravityMcpEntry(container[spec.entryKey], {
        homeDir: intent.homeDir,
        nodeBin: intent.runtimeBins.nodeBin,
        platform: intent.platform,
      });
    } else {
      const container = spec.containerKey !== null ? repoObj[spec.containerKey] : repoObj;
      renderedValue = container?.[spec.entryKey];
    }
    return mergeNestedKey(existingRaw, spec.containerKey, spec.entryKey, renderedValue, { filePath });
  }

  throw new ConfigMergeError(`未知受控合并类型: ${String(spec?.type)}`);
}

function allocateBackupPath(entry, timestamp, fileState, reservedBackups) {
  let sequence = 1;
  let backup;
  do {
    if (entry.backupMode === 'out-of-band') {
      backup = `${entry.backupRoot}/${entry.backupName}.before-restore-${timestamp}-${sequence}`;
    } else {
      backup = `${entry.target}.before-restore-${timestamp}-${sequence}`;
    }
    sequence += 1;
  } while (pathExists(fileState, backup) || reservedBackups.has(backup));
  reservedBackups.add(backup);
  return backup;
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) throw usageError('参数必须是数组');

  const args = {
    mode: 'restore',
    target: 'all',
    dryRun: false,
    noOverwrite: false,
  };
  const seen = new Set();

  const readOptionValue = (index, flagName) => {
    const value = argv[index + 1];
    if (value === undefined) throw usageError(`${flagName} 缺少参数值`);
    if (typeof value !== 'string') throw usageError(`${flagName} 参数值必须是字符串`);
    if (value.trim().length === 0) throw usageError(`${flagName} 参数不能为空`);
    if (value.trim().startsWith('-')) throw usageError(`${flagName} 缺少参数值`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg !== 'string') throw usageError('参数必须是字符串');
    if (seen.has(arg)) throw usageError(`参数重复指定: ${arg}`);

    switch (arg) {
      case '--pull-from-home':
        seen.add(arg);
        if (seen.has('--status')) throw usageError('--pull-from-home 不能与 --status 同时使用');
        if (seen.has('--doctor')) throw usageError('--pull-from-home 不能与 --doctor 同时使用');
        args.mode = 'pull';
        break;
      case '--status':
        seen.add(arg);
        if (seen.has('--pull-from-home')) throw usageError('--status 不能与 --pull-from-home 同时使用');
        if (seen.has('--doctor')) throw usageError('--status 不能与 --doctor 同时使用');
        args.mode = 'status';
        break;
      case '--doctor':
        seen.add(arg);
        if (seen.has('--pull-from-home')) throw usageError('--doctor 不能与 --pull-from-home 同时使用');
        if (seen.has('--status')) throw usageError('--doctor 不能与 --status 同时使用');
        args.mode = 'doctor';
        break;
      case '--json':
        seen.add(arg);
        args.json = true;
        break;
      case '--target': {
        seen.add(arg);
        const value = readOptionValue(index, '--target');
        if (!VALID_TARGETS.has(value)) {
          throw usageError(`--target 仅支持 all、codex 或 antigravity，收到: ${value}`);
        }
        args.target = value;
        index += 1;
        break;
      }
      case '--dry-run':
        seen.add(arg);
        args.dryRun = true;
        break;
      case '--no-overwrite':
        seen.add(arg);
        args.noOverwrite = true;
        break;
      case '--skip': {
        const value = readOptionValue(index, '--skip');
        const parts = value.split(',').map((item) => item.trim());
        if (parts.some((item) => item.length === 0 || item.startsWith('-'))) {
          throw usageError(`--skip 包含非法条目: ${value}`);
        }
        args.skip = args.skip ? [...args.skip, ...parts] : parts;
        index += 1;
        break;
      }
      case '--creatorframework-path': {
        seen.add(arg);
        args.creatorFrameworkPath = readOptionValue(index, '--creatorframework-path');
        index += 1;
        break;
      }
      case '--node-bin': {
        seen.add(arg);
        args.nodeBin = readOptionValue(index, '--node-bin');
        index += 1;
        break;
      }
      case '--bun-bin': {
        seen.add(arg);
        args.bunBin = readOptionValue(index, '--bun-bin');
        index += 1;
        break;
      }
      default:
        throw usageError(`未知参数: ${arg}`);
    }
  }

  return validateInstallArgs(args);
}

export function buildInstallIntent({ platform, homeDir, repoRoot, args, runtimeBins = {} }) {
  const ctx = validateInstallContext({ platform, homeDir, repoRoot, args });
  const normalizedHomePosix = platform === 'win32' ? ctx.normalizedHome.replaceAll('\\', '/') : ctx.normalizedHome;

  const codexHome = joinTargetPath(platform, ctx.normalizedHome, '.codex');
  const antigravityHome = joinTargetPath(platform, ctx.normalizedHome, '.gemini', 'config');
  const claudeMemHome = joinTargetPath(platform, ctx.normalizedHome, '.claude-mem');
  const sharedSkillsDir = joinTargetPath(platform, ctx.normalizedHome, '.agents', 'skills');
  const sourceRoot = joinTargetPath(platform, repoRoot, 'codex');

  const includeCodex = ctx.args.target === 'all' || ctx.args.target === 'codex';
  const includeAntigravity = ctx.args.target === 'all' || ctx.args.target === 'antigravity';

  const defaultNodeBin =
    platform === 'win32'
      ? `${normalizedHomePosix}/AppData/Local/Volta/bin/node.exe`
      : `${normalizedHomePosix}/.volta/bin/node`;
  const defaultBunBin =
    platform === 'win32'
      ? `${normalizedHomePosix}/.bun/bin/bun.exe`
      : `${normalizedHomePosix}/.bun/bin/bun`;

  const effectiveNodeBin = ctx.normalizedNodeBin ?? runtimeBins.nodeBin ?? defaultNodeBin;
  const effectiveBunBin = ctx.normalizedBunBin ?? runtimeBins.bunBin ?? defaultBunBin;

  const entries = ctx.entries;

  const diagnosticEntries = [
    ...(includeCodex
      ? buildCodexDiagnosticEntries({ platform, homeDir: ctx.normalizedHome, repoRoot })
      : []),
    ...(includeAntigravity
      ? buildAntigravityDiagnosticEntries({ platform, homeDir: ctx.normalizedHome, repoRoot })
      : []),
  ];

  const legacySkillsDir = includeAntigravity
    ? getAntigravityLegacySkillsDir({ platform, homeDir: ctx.normalizedHome })
    : null;

  const creatorFrameworkPath =
    ctx.normalizedCreatorFrameworkRoot !== undefined
      ? joinTargetPath(platform, ctx.normalizedHome, '.agents', 'creatorframework.json')
      : undefined;

  return {
    platform,
    mode: ctx.args.mode,
    target: ctx.args.target,
    dryRun: ctx.args.dryRun,
    noOverwrite: ctx.args.noOverwrite,
    skipIds: Object.freeze(ctx.args.skip ? [...ctx.args.skip] : []),
    repoRoot,
    homeDir: normalizedHomePosix,
    codexHome,
    antigravityHome,
    claudeMemHome,
    sharedSkillsDir,
    legacySkillsDir,
    sourceRoot,
    targetRoot: codexHome,
    creatorFrameworkRoot: ctx.normalizedCreatorFrameworkRoot,
    creatorFrameworkPath,
    runtimeBins: {
      nodeBin: effectiveNodeBin,
      bunBin: effectiveBunBin,
      bunDetected: Boolean(runtimeBins.bunDetected),
      bunSource: runtimeBins.bunSource ?? (ctx.normalizedBunBin ? 'flag' : 'default'),
    },
    entries,
    diagnosticEntries,
  };
}

export function resolveFilePlan(intent, fileState = {}) {
  const plan = [];
  const timestamp = formatBackupTimestamp(fileState?.timestamp);
  const reservedBackups = new Set();
  const hasSourcesMap = fileState?.sources !== undefined;
  const skipSet = new Set(intent.skipIds ?? []);

  for (const entry of intent.entries) {
    if (skipSet.has(entry.id)) {
      const action = {
        type: 'skip',
        target: entry.target,
        reason: 'skipped-by-flag',
        note: entry.id,
      };
      if (entry.source !== null && entry.source !== undefined) {
        action.source = entry.source;
      }
      plan.push(action);
      continue;
    }

    const targetRecord = getPathRecord(fileState?.paths, entry.target);
    const targetExists = Boolean(targetRecord?.exists);

    // 1. 合成内容文件（例如 ~/.agents/creatorframework.json）
    if (entry.content !== undefined) {
      if (intent.noOverwrite && targetExists) {
        plan.push({ type: 'skip', target: entry.target, content: entry.content, reason: 'target-exists' });
        continue;
      }
      if (intent.mode === 'restore' && targetExists && targetRecord?.raw !== undefined && targetRecord.raw === entry.content) {
        plan.push({ type: 'skip', target: entry.target, reason: 'unchanged' });
        continue;
      }
      if (intent.mode === 'restore' && targetExists) {
        const backup = allocateBackupPath(entry, timestamp, fileState, reservedBackups);
        plan.push({ type: 'backup', from: entry.target, to: backup });
      }
      plan.push({ type: 'write', target: entry.target, content: entry.content });
      continue;
    }

    const sourceRecord = hasSourcesMap ? getPathRecord(fileState.sources, entry.source) : undefined;
    if (hasSourcesMap && !sourceRecord?.exists) {
      plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'source-missing' });
      continue;
    }

    if (sourceRecord?.exists) {
      if (sourceRecord.isDanglingSymlink) {
        throw new ConfigMergeError(`源路径是悬空符号链接: ${entry.source}`);
      }
      if (typeof sourceRecord.isDirectory === 'boolean') {
        if (entry.kind === 'file' && sourceRecord.isDirectory) {
          throw new ConfigMergeError(`源路径预期为文件但实际是目录: ${entry.source}`);
        }
        if (entry.kind === 'dir' && !sourceRecord.isDirectory) {
          throw new ConfigMergeError(`源路径预期为目录但实际是文件: ${entry.source}`);
        }
      }
    }

    // 2. restore 侧受控配置合并条目（禁止降级为整文件覆盖）
    if (intent.mode === 'restore' && entry.mergeSpec !== undefined) {
      if (intent.noOverwrite && targetExists) {
        plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'target-exists' });
        continue;
      }
      const configLabel = managedConfigKindLabel(entry.mergeSpec);
      if (targetExists && targetRecord?.isDirectory) {
        throw new ConfigMergeError(`${configLabel} 目标预期为文件但实际是目录: ${entry.target}`);
      }
      if (targetExists && targetRecord?.isDanglingSymlink) {
        throw new ConfigMergeError(`${configLabel} 目标是悬空符号链接: ${entry.target}`);
      }
      if (entry.mergeSpec.type !== 'skills-json' && typeof sourceRecord?.raw !== 'string') {
        throw new ConfigMergeError(`${configLabel} 合并缺少模板内容，拒绝降级为整文件覆盖: ${entry.source}`);
      }
      let mergeResult;
      if (entry.mergeSpec.type === 'codex-toml') {
        const templateRendered = renderCodexConfig(sourceRecord.raw, intent.codexHome);
        parseTomlBlocks(templateRendered, entry.repoPath ?? entry.source);
        mergeResult = mergeCodexConfigToml({
          existingRaw: targetExists ? targetRecord.raw : undefined,
          templateRendered,
          codexHome: intent.codexHome,
          tableKeys: entry.mergeSpec.tableKeys,
          mcpServers: entry.mergeSpec.mcpServers,
          filePath: entry.homePath ?? entry.target,
        });
      } else {
        mergeResult = runControlledJsonMerge(
          entry,
          targetExists ? targetRecord.raw : undefined,
          sourceRecord?.raw,
          intent,
        );
      }
      if (targetExists && !mergeResult.changed) {
        plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'unchanged' });
        continue;
      }
      if (targetExists) {
        const backup = allocateBackupPath(entry, timestamp, fileState, reservedBackups);
        plan.push({ type: 'backup', from: entry.target, to: backup });
      }
      plan.push({
        type: 'write',
        source: entry.source,
        target: entry.target,
        content: mergeResult.content,
        changedKeys: mergeResult.changedKeys,
      });
      continue;
    }

    // 3. pull 侧条目（包含 JSON 校验与缺键跳过，Spec 5.2）
    if (intent.mode === 'pull') {
      if (entry.kind === 'file') {
        let computedContent;
        if (sourceRecord?.raw !== undefined) {
          const desan = desanitizeFileByMode(entry, sourceRecord.raw, intent);
          if (desan.missingKey) {
            plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'source-missing' });
            continue;
          }
          computedContent = desan.content;
        }
        if (intent.noOverwrite && targetExists) {
          plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'target-exists' });
          continue;
        }
        const action = { type: 'write', source: entry.source, target: entry.target };
        if (computedContent !== undefined) action.content = computedContent;
        if (sourceRecord?.mode !== undefined) action.mode = sourceRecord.mode;
        plan.push(action);
        continue;
      }

      if (intent.noOverwrite && targetExists) {
        plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'target-exists' });
        continue;
      }
      const action = { type: 'write-dir', source: entry.source, target: entry.target };
      if (sourceRecord?.files !== undefined) {
        action.files = transformDirTree(sourceRecord.files, entry.placeholderMode, 'pull', intent);
      }
      plan.push(action);
      continue;
    }

    // 4. restore 侧普通文件与目录条目
    if (intent.noOverwrite && targetExists) {
      plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'target-exists' });
      continue;
    }

    if (entry.kind === 'dir') {
      const renderedFiles =
        sourceRecord?.files !== undefined
          ? transformDirTree(sourceRecord.files, entry.placeholderMode, 'restore', intent)
          : undefined;
      if (targetExists && renderedFiles !== undefined && targetRecord?.files !== undefined && dirTreesEqual(renderedFiles, targetRecord.files)) {
        plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'unchanged' });
        continue;
      }
      if (targetExists) {
        const backup = allocateBackupPath(entry, timestamp, fileState, reservedBackups);
        plan.push({ type: 'backup', from: entry.target, to: backup });
      }
      const action = { type: 'write-dir', source: entry.source, target: entry.target };
      if (renderedFiles !== undefined) action.files = renderedFiles;
      plan.push(action);
      continue;
    }

    // 普通文件（含 home-text / sidecar-json / sidecar-prompt / none；下方 transform 仅兼容无 mergeSpec 手动条目）
    const renderedContent =
      sourceRecord?.raw !== undefined ? renderFileByMode(entry, sourceRecord.raw, intent) : undefined;
    if (targetExists && renderedContent !== undefined && targetRecord?.raw !== undefined && targetRecord.raw === renderedContent) {
      plan.push({ type: 'skip', source: entry.source, target: entry.target, reason: 'unchanged' });
      continue;
    }
    if (targetExists) {
      const backup = allocateBackupPath(entry, timestamp, fileState, reservedBackups);
      plan.push({ type: 'backup', from: entry.target, to: backup });
    }
    const action = { type: 'write', source: entry.source, target: entry.target };
    if (renderedContent !== undefined) {
      action.content = renderedContent;
      if (sourceRecord?.mode !== undefined) action.mode = sourceRecord.mode;
    } else if (entry.placeholderMode === 'codex-config') {
      action.transform = 'render-codex-config';
    }
    plan.push(action);
  }

  // 5. Antigravity 遗留软链清理（Spec 6）
  if (intent.mode === 'restore' && intent.legacySkillsDir && fileState?.legacySymlinks && fileState.legacySymlinks.kind !== 'missing') {
    if (skipSet.has('antigravity:skills.json')) {
      plan.push({
        type: 'skip',
        target: intent.legacySkillsDir,
        reason: 'skipped-by-flag',
        note: '已跳过 antigravity:skills.json，遗留 codex-migrated/skills/ 未清理，请确认 ~/.gemini/config/skills.json 状态',
      });
    } else if (intent.noOverwrite) {
      plan.push({
        type: 'skip',
        target: intent.legacySkillsDir,
        reason: 'no-overwrite',
        note: '遗留 codex-migrated/skills/ 未清理，可能与 ~/.gemini/config/skills.json 重复加载',
      });
    } else {
      const evaluated = evaluateLegacySymlinks(fileState.legacySymlinks, {
        homeDir: intent.homeDir,
        platform: intent.platform,
      });
      if (evaluated.status === 'conflict') {
        throw new LegacyMigrationError(evaluated.conflictReason);
      }
      if (evaluated.status === 'cleanable-symlinks') {
        plan.push({
          type: 'prune-legacy-symlinks',
          target: intent.legacySkillsDir,
          removeSelf: evaluated.removeSelf,
          items: evaluated.items,
          symlinkPaths: evaluated.symlinkPaths ?? [],
          dirPath: evaluated.dirPath ?? intent.legacySkillsDir,
        });
      }
    }
  }

  return plan;
}

export function resolvePullDiagnostics(intent, fileState = {}) {
  const results = [];
  for (const diag of intent.diagnosticEntries ?? []) {
    const diagRecord = fileState?.diagnostics?.[diag.homePath];
    const homeRecord = diagRecord ?? getPathRecord(fileState?.paths, diag.homePath);
    if (!homeRecord?.exists) continue;
    const configLabel = managedConfigKindLabel(diag.mergeSpec);
    if (homeRecord.isDirectory) {
      throw new ConfigMergeError(`${configLabel} 目标预期为文件但实际是目录: ${diag.homePath}`);
    }
    if (homeRecord.isDanglingSymlink) {
      throw new ConfigMergeError(`${configLabel} 目标是悬空符号链接: ${diag.homePath}`);
    }

    const repoRaw =
      diagRecord?.repoRaw !== undefined
        ? diagRecord.repoRaw
        : getPathRecord(fileState?.sources, diag.repoPath)?.raw;

    if (diag.mergeSpec?.type === 'codex-toml') {
      // 先校验本机 TOML 合法性，即使仓库模板缺失也不漏拦损坏文件
      parseTomlBlocks(homeRecord.raw, diag.homePath);
      if (repoRaw === undefined) continue;
      if (typeof repoRaw !== 'string') {
        throw new ConfigMergeError(`${configLabel} 合并缺少模板内容: ${diag.repoPath}`);
      }
      const templateRendered = renderCodexConfig(repoRaw, intent.codexHome);
      parseTomlBlocks(templateRendered, diag.repoPath);
      const drift = diagnoseCodexConfigTomlDrift({
        existingRaw: homeRecord.raw,
        templateRendered,
        codexHome: intent.codexHome,
        tableKeys: diag.mergeSpec.tableKeys,
        mcpServers: diag.mergeSpec.mcpServers,
        filePath: diag.homePath,
      });
      results.push({
        id: diag.id,
        filePath: diag.homePath,
        differs: drift.differs,
        changedKeys: [...drift.changedKeys, ...drift.mcpDiffKeys],
        unknownKeys: [],
      });
      continue;
    }

    // 先校验本机 JSON 合法性，即使仓库模板缺失也不漏拦损坏文件
    parseJsonObject(homeRecord.raw, diag.homePath);

    if (repoRaw === undefined) continue;
    const templateObj = parseJsonObject(repoRaw, diag.repoPath);
    const drift = diagnoseWhitelistedDrift(homeRecord.raw, templateObj, diag.mergeSpec, {
      filePath: diag.homePath,
    });
    results.push({
      id: diag.id,
      filePath: diag.homePath,
      differs: drift.differs,
      changedKeys: drift.changedKeys,
      unknownKeys: drift.unknownKeys,
    });
  }
  return results;
}

export function resolveStatusReport(intent, statusState = {}) {
  const items = [];

  for (const entry of intent.entries) {
    if (!entry.repoPath) continue;
    const repoInfo = statusState?.repoEntries?.[entry.repoPath] ?? { exists: false };
    const homeInfo = statusState?.homeEntries?.[entry.homePath] ?? { exists: false };

    let state = 'in-sync';
    let changedKeys = [];
    let unknownKeys = [];

    if (!repoInfo.exists && !homeInfo.exists) {
      state = 'in-sync';
    } else if (repoInfo.exists && !homeInfo.exists) {
      state = 'repo-only';
    } else if (!repoInfo.exists && homeInfo.exists) {
      state = 'home-only';
    } else if (entry.mergeSpec !== undefined) {
      const configLabel = managedConfigKindLabel(entry.mergeSpec);
      if (homeInfo.isDirectory) {
        throw new ConfigMergeError(`${configLabel} 目标预期为文件但实际是目录: ${entry.homePath}`);
      }
      if (homeInfo.isDanglingSymlink) {
        throw new ConfigMergeError(`${configLabel} 目标是悬空符号链接: ${entry.homePath}`);
      }
      if (entry.mergeSpec.type === 'codex-toml') {
        if (repoInfo.isDirectory) {
          throw new ConfigMergeError(`${configLabel} 模板预期为文件但实际是目录: ${entry.repoPath}`);
        }
        if (repoInfo.isDanglingSymlink) {
          throw new ConfigMergeError(`${configLabel} 模板是悬空符号链接: ${entry.repoPath}`);
        }
        if (typeof repoInfo.raw !== 'string') {
          throw new ConfigMergeError(`${configLabel} 合并缺少模板内容: ${entry.repoPath}`);
        }
        const templateRendered = renderCodexConfig(repoInfo.raw, intent.codexHome);
        parseTomlBlocks(templateRendered, entry.repoPath);
        const mergeResult = mergeCodexConfigToml({
          existingRaw: homeInfo.raw,
          templateRendered,
          codexHome: intent.codexHome,
          tableKeys: entry.mergeSpec.tableKeys,
          mcpServers: entry.mergeSpec.mcpServers,
          filePath: entry.homePath,
        });
        changedKeys = mergeResult.changedKeys;
        state = mergeResult.changed ? 'diff' : 'in-sync';
      } else if (entry.mergeSpec.type === 'whitelisted-paths' || entry.mergeSpec.type === 'flat-whitelisted-keys') {
        const templateObj = parseJsonObject(repoInfo.raw, entry.repoPath);
        const drift = diagnoseWhitelistedDrift(homeInfo.raw, templateObj, entry.mergeSpec, {
          filePath: entry.homePath,
          includeRequiredProjectEnvironments: entry.mergeSpec.type === 'flat-whitelisted-keys',
        });
        changedKeys = drift.changedKeys;
        unknownKeys = drift.unknownKeys;
        state = changedKeys.length > 0 ? 'diff' : 'in-sync';
      } else {
        const mergeResult = runControlledJsonMerge(entry, homeInfo.raw, repoInfo.raw, intent);
        changedKeys = mergeResult.changedKeys;
        state = mergeResult.changed ? 'diff' : 'in-sync';
      }
    } else if (entry.kind === 'file') {
      if (entry.placeholderMode === 'sidecar-json') {
        if (homeInfo.isDirectory) {
          throw new ConfigMergeError(`受控 JSON 目标预期为文件但实际是目录: ${entry.homePath}`);
        }
        if (homeInfo.isDanglingSymlink) {
          throw new ConfigMergeError(`受控 JSON 目标是悬空符号链接: ${entry.homePath}`);
        }
        parseJsonObject(homeInfo.raw, entry.homePath);
      }
      const rendered = renderFileByMode(entry, repoInfo.raw, intent);
      state = !homeInfo.isDirectory && !homeInfo.isDanglingSymlink && rendered === homeInfo.raw ? 'in-sync' : 'diff';
    } else if (entry.kind === 'dir') {
      const renderedFiles = transformDirTree(repoInfo.files, entry.placeholderMode, 'restore', intent);
      state = homeInfo.isDirectory && dirTreesEqual(renderedFiles, homeInfo.files) ? 'in-sync' : 'diff';
    }

    items.push({
      id: entry.id,
      scope: entry.scope,
      repoPath: entry.repoPath,
      homePath: entry.homePath,
      state,
      changedKeys,
      unknownKeys,
      repoTime: repoInfo.time ?? null,
      homeTime: homeInfo.mtimeIso ?? null,
    });
  }

  const legacySymlinks = intent.legacySkillsDir
    ? evaluateLegacySymlinks(statusState?.legacySymlinks, {
        homeDir: intent.homeDir,
        platform: intent.platform,
      })
    : null;

  const externalSkills = statusState?.externalSkillsManifest
    ? findMissingExternalSkills(statusState.externalSkillsManifest, statusState.installedExternalSkills ?? [], {
        platform: intent.platform,
        selfManagedSkills: SHARED_SKILLS,
      })
    : { total: 0, installed: [], missing: [] };

  const prerequisites = statusState?.prerequisites ?? null;

  return {
    items,
    legacySymlinks,
    externalSkills,
    prerequisites,
  };
}
