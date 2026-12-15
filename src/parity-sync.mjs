// 双端增量同步核心引擎：负责账本校验、路径匹配、增量采集与原子标记。

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PARITY_SCHEMA_VERSION = 1;
export const DEFAULT_TRAILER_KEY = 'Sync-From';
export const PARITY_LEDGER_FILENAME = 'parity-sync.json';
export const DIRECTION_KEYS = Object.freeze([
  'antigravityToCodex',
  'codexToAntigravity',
  'sharedWatch',
]);

const PRESERVED_GIT_ENV_KEYS = new Set([
  'GIT_EXEC_PATH',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_TERMINAL_PROMPT',
]);

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'repoId',
  'trailerKey',
  'globalIgnorePaths',
  'tracks',
]);
const TRACK_KEYS = new Set([
  'id',
  'description',
  'antigravityPaths',
  'codexPaths',
  'sharedWatchPaths',
  'platformOnlyPaths',
  'ignorePaths',
  'directions',
]);
const PLATFORM_ONLY_KEYS = new Set(['antigravity', 'codex']);
const DIRECTION_KEY_SET = new Set(DIRECTION_KEYS);
const DIRECTION_ENTRY_KEYS = new Set(['watermarkCommit', 'deferred']);
const DEFERRED_ENTRY_KEYS = new Set(['sha', 'note']);

const REPO_ID_RE = /^[A-Za-z0-9._-]+$/;
const TRAILER_KEY_RE = /^[A-Za-z0-9-]+$/;
const TRACK_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA_PREFIX_RE = /^[0-9a-fA-F]{7,40}$/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const UNSUPPORTED_GLOB_RE = /[?[\]{}]/;
const CONTROL_CHAR_RE = /[\0\r\n]/;

const DIRECTION_ALIAS_MAP = Object.freeze({
  a2c: 'antigravityToCodex',
  antigravitytocodex: 'antigravityToCodex',
  c2a: 'codexToAntigravity',
  codextoantigravity: 'codexToAntigravity',
  shared: 'sharedWatch',
  sharedwatch: 'sharedWatch',
  both: 'both',
  all: 'all',
});

const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s*(\S.*)$/;
const SYNC_FROM_VALUE_RE = /^(antigravity|codex)@([0-9a-fA-F]{7,40})(?:\s+\(([a-z0-9][a-z0-9-]*)\))?$/i;
const DEFAULT_TEST_IGNORE_PATTERN = '**/*.test.mjs';

const POSIX_PERSONAL_PATH_RE = /\/(?:Users|home)\/([^/\s"'`()[\],;:、，。；：！？（）【】《》]+)/g;
const WIN_PERSONAL_PATH_RE = /[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`()[\],;:、，。；：！？（）【】《》]+)/gi;
const SAFE_PLACEHOLDER_SEGMENT_RE = /^(?:<[^<>]+>|\{\{[^{}]+\}\})[.!?]*$/;

const IGNORED_TREE_DIRS = new Set(['.git', 'node_modules']);
const IGNORED_JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export class ParityUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParityUsageError';
    this.exitCode = 2;
  }
}

export class ParityRuntimeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ParityRuntimeError';
    this.exitCode = 1;
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function makeFinding(ruleId, message, file = PARITY_LEDGER_FILENAME) {
  return { ruleId, message, file };
}

function safeLstat(fsImpl, targetPath) {
  try {
    return fsImpl.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw err;
  }
}

function formatGitFailure(res) {
  if (!res) return 'git 调用未返回结果';
  if (res.error) return res.error.message || String(res.error);
  const raw = String(res.stderr || res.stdout || '').trim();
  if (raw) {
    const firstLine = raw.split(/\r?\n/)[0].trim();
    return firstLine.length > 160 ? `${firstLine.slice(0, 160)}...` : firstLine;
  }
  return `exit=${res.status}`;
}

function containsPersonalPath(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  for (const match of text.matchAll(POSIX_PERSONAL_PATH_RE)) {
    if (!SAFE_PLACEHOLDER_SEGMENT_RE.test(match[1])) {
      return true;
    }
  }
  for (const match of text.matchAll(WIN_PERSONAL_PATH_RE)) {
    if (!SAFE_PLACEHOLDER_SEGMENT_RE.test(match[1])) {
      return true;
    }
  }
  return false;
}

/**
 * 清理会干扰子进程 Git 行为的环境变量。
 * 保留非 Git 变量以及执行与认证相关的白名单变量。
 *
 * @param {Record<string, string | undefined>} [baseEnv=process.env] 原始环境变量对象
 * @returns {Record<string, string>} 清理后的环境变量副本
 */
export function cleanGitEnv(baseEnv = process.env) {
  const cleaned = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    if (upperKey.startsWith('GIT_') && !PRESERVED_GIT_ENV_KEYS.has(upperKey)) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * 以统一安全参数调用本地 git 命令。
 *
 * @param {string[]} args 传给 git 的参数数组
 * @param {{ cwd?: string, env?: Record<string, string | undefined> }} [options={}] 运行选项
 * @returns {{ status: number, stdout: string, stderr: string, error: Error | null }} 执行结果
 */
export function defaultRunGit(args, options = {}) {
  const res = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: cleanGitEnv(options.env ?? process.env),
    cwd: options.cwd,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ?? null,
  };
}

/**
 * 将相对路径转为 POSIX 斜杠格式。
 *
 * @param {string} relPath 待处理的相对路径
 * @returns {string} 归一化后的相对路径
 */
export function normalizeRelPath(relPath) {
  if (typeof relPath !== 'string') return '';
  return relPath
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '');
}

/**
 * 校验账本路径表达式是否符合 POSIX 与受限 glob 语法。
 *
 * @param {string} pattern 待校验的路径表达式
 * @returns {{ ok: boolean, isGlob: boolean, isDirPrefix: boolean, staticPrefix: string, reason?: string }} 校验结果
 */
export function validatePathPattern(pattern) {
  const fail = (reason) => ({
    ok: false,
    isGlob: false,
    isDirPrefix: false,
    staticPrefix: '',
    reason,
  });

  if (typeof pattern !== 'string') {
    return fail('路径表达式必须是字符串');
  }
  if (pattern.length === 0 || pattern.trim().length === 0) {
    return fail('路径表达式不能为空');
  }
  if (CONTROL_CHAR_RE.test(pattern)) {
    return fail('路径表达式禁止包含换行或空字符');
  }
  if (pattern.includes('\\')) {
    return fail('路径表达式禁止使用反斜杠，请改用 /');
  }
  if (pattern.startsWith('/')) {
    return fail('路径表达式必须是相对路径，禁止以 / 开头');
  }
  if (DRIVE_PREFIX_RE.test(pattern)) {
    return fail('路径表达式禁止包含盘符前缀');
  }
  if (pattern.includes('//')) {
    return fail('路径表达式禁止包含空路径段 //');
  }
  if (UNSUPPORTED_GLOB_RE.test(pattern)) {
    return fail('不支持 ?、[...] 或 {...} 扩展 glob 语法');
  }
  if (containsPersonalPath(pattern)) {
    return fail('路径表达式禁止包含真实用户目录路径');
  }

  const isDirPrefix = pattern.endsWith('/');
  const trimmed = isDirPrefix ? pattern.slice(0, -1) : pattern;
  if (trimmed.length === 0) {
    return fail('路径表达式不能为空');
  }

  const segments = trimmed.split('/');
  let firstGlobIndex = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.length === 0) {
      return fail('路径表达式禁止包含空路径段');
    }
    if (seg === '.' || seg === '..') {
      return fail('路径表达式禁止包含 . 或 .. 路径段');
    }
    if (seg.includes('**') && seg !== '**') {
      return fail('** 仅允许作为独立路径段使用');
    }
    if (firstGlobIndex === -1 && seg.includes('*')) {
      firstGlobIndex = i;
    }
  }

  const isGlob = firstGlobIndex !== -1;
  const staticPrefix = isGlob ? segments.slice(0, firstGlobIndex).join('/') : trimmed;
  return { ok: true, isGlob, isDirPrefix, staticPrefix };
}

// 线性匹配单个路径段中的 * 通配符，不使用回溯正则
function matchSegment(text, pat) {
  if (!pat.includes('*')) return text === pat;
  if (pat === '*') return true;

  const parts = pat.split('*');
  const first = parts[0];
  let pos = 0;
  if (first.length > 0) {
    if (!text.startsWith(first)) return false;
    pos = first.length;
  }

  const last = parts[parts.length - 1];
  let endLimit = text.length;
  if (last.length > 0) {
    if (text.length - pos < last.length || !text.endsWith(last)) return false;
    endLimit = text.length - last.length;
  }

  for (let i = 1; i < parts.length - 1; i += 1) {
    const middle = parts[i];
    if (middle.length === 0) continue;
    const found = text.indexOf(middle, pos);
    if (found === -1 || found + middle.length > endLimit) return false;
    pos = found + middle.length;
  }
  return true;
}

// 用记忆化动态规划匹配路径段数组，支持独立段 ** 与段内 *
function matchSegments(pathSegs, patSegs) {
  const m = pathSegs.length;
  const n = patSegs.length;
  const stride = n + 1;
  const memo = new Uint8Array((m + 1) * stride);

  const dp = (pi, qi) => {
    if (qi === n) return pi === m;
    const idx = pi * stride + qi;
    if (memo[idx] !== 0) return memo[idx] === 2;

    let matched = false;
    if (patSegs[qi] === '**') {
      if (qi === n - 1) {
        matched = pi < m;
      } else {
        matched = dp(pi, qi + 1) || (pi < m && dp(pi + 1, qi));
      }
    } else if (pi < m && matchSegment(pathSegs[pi], patSegs[qi])) {
      matched = dp(pi + 1, qi + 1);
    }

    memo[idx] = matched ? 2 : 1;
    return matched;
  };

  return dp(0, 0);
}

/**
 * 判断相对路径是否命中给定的账本路径模式。
 *
 * @param {string} relPath 待匹配的仓库相对路径
 * @param {string} pattern 账本路径模式
 * @returns {boolean} 是否匹配
 */
export function matchPathPattern(relPath, pattern) {
  const info = validatePathPattern(pattern);
  if (!info.ok) return false;

  const normalized = normalizeRelPath(relPath);
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    DRIVE_PREFIX_RE.test(normalized)
  ) {
    return false;
  }

  const pathSegs = normalized.split('/');
  if (pathSegs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }

  if (!info.isGlob && info.isDirPrefix) {
    return normalized.startsWith(pattern) && normalized.length > pattern.length;
  }
  if (!info.isGlob) {
    return normalized === pattern;
  }

  const rawPat = info.isDirPrefix ? pattern.slice(0, -1) : pattern;
  const patSegs = rawPat.split('/');
  if (info.isDirPrefix) {
    return matchSegments(pathSegs, [...patSegs, '**']);
  }
  return matchSegments(pathSegs, patSegs);
}

// 递归列出仓库内普通文件（POSIX 相对路径），跳过系统垃圾文件与符号链接
function listRepoFiles(repoRoot, fsImpl) {
  const files = [];

  const walk = (absDir, relPrefix) => {
    const entries = fsImpl.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_TREE_DIRS.has(name)) continue;
        const nextRel = relPrefix ? `${relPrefix}/${name}` : name;
        walk(path.join(absDir, name), nextRel);
      } else if (entry.isFile()) {
        if (IGNORED_JUNK_FILES.has(name)) continue;
        files.push(relPrefix ? `${relPrefix}/${name}` : name);
      }
    }
  };

  walk(repoRoot, '');
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return files;
}

function checkAllowedKeys(obj, allowedKeys, location, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(
        makeFinding('parity-schema-unknown-key', `${location} 包含未允许的未知键: ${key}`),
      );
    }
  }
}

function validatePathArray(value, location, errors) {
  if (!Array.isArray(value)) {
    errors.push(makeFinding('parity-schema-path-list', `${location} 必须是字符串数组`));
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string') {
      errors.push(
        makeFinding('parity-schema-path-type', `${location}[${i}] 必须是字符串`),
      );
      continue;
    }
    if (containsPersonalPath(item)) {
      errors.push(
        makeFinding('parity-personal-path', `${location}[${i}] 包含真实用户目录路径`),
      );
      continue;
    }
    const check = validatePathPattern(item);
    if (!check.ok) {
      errors.push(
        makeFinding('parity-path-pattern-invalid', `${location}[${i}] 路径表达式非法 (${item}): ${check.reason}`),
      );
    }
  }
  return true;
}

function validateDirectionEntry(dirObj, location, errors) {
  if (!isPlainObject(dirObj)) {
    errors.push(makeFinding('parity-schema-direction-type', `${location} 必须是普通对象`));
    return;
  }
  checkAllowedKeys(dirObj, DIRECTION_ENTRY_KEYS, location, errors);

  if (typeof dirObj.watermarkCommit !== 'string' || !FULL_SHA_RE.test(dirObj.watermarkCommit)) {
    errors.push(
      makeFinding(
        'parity-schema-sha-invalid',
        `${location}.watermarkCommit 必须是 40 位小写十六进制提交 SHA`,
      ),
    );
  }

  if (!Array.isArray(dirObj.deferred)) {
    errors.push(makeFinding('parity-schema-deferred-invalid', `${location}.deferred 必须是数组`));
    return;
  }

  const seenShas = new Set();
  for (let i = 0; i < dirObj.deferred.length; i += 1) {
    const item = dirObj.deferred[i];
    const itemLoc = `${location}.deferred[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(makeFinding('parity-schema-deferred-invalid', `${itemLoc} 必须是普通对象`));
      continue;
    }
    checkAllowedKeys(item, DEFERRED_ENTRY_KEYS, itemLoc, errors);

    if (typeof item.sha !== 'string' || !FULL_SHA_RE.test(item.sha)) {
      errors.push(
        makeFinding('parity-schema-sha-invalid', `${itemLoc}.sha 必须是 40 位小写十六进制提交 SHA`),
      );
    } else if (seenShas.has(item.sha)) {
      errors.push(
        makeFinding('parity-schema-deferred-duplicate', `${itemLoc}.sha 在同一方向内重复: ${item.sha}`),
      );
    } else {
      seenShas.add(item.sha);
    }

    if (typeof item.note !== 'string' || item.note.trim().length === 0) {
      errors.push(makeFinding('parity-schema-deferred-note', `${itemLoc}.note 必须是非空字符串`));
    } else if (containsPersonalPath(item.note)) {
      errors.push(
        makeFinding('parity-personal-path', `${itemLoc}.note 包含真实用户目录路径`),
      );
    }
  }
}

/**
 * 校验账本对象的 Schema、白名单键、方向映射与防泄漏约束。
 *
 * @param {unknown} ledger 解析后的账本对象
 * @returns {{ ok: boolean, errors: Array<{ ruleId: string, message: string, file: string }> }} 校验结果
 */
export function validateLedgerSchema(ledger) {
  const errors = [];
  if (!isPlainObject(ledger)) {
    errors.push(makeFinding('parity-schema-root-type', '账本顶层必须是普通 JSON 对象'));
    return { ok: false, errors };
  }

  checkAllowedKeys(ledger, TOP_LEVEL_KEYS, '顶层', errors);

  if (!Number.isInteger(ledger.schemaVersion) || ledger.schemaVersion !== PARITY_SCHEMA_VERSION) {
    errors.push(
      makeFinding(
        'parity-schema-version',
        `schemaVersion 必须为整数 ${PARITY_SCHEMA_VERSION}，收到: ${String(ledger.schemaVersion)}`,
      ),
    );
  }

  if (typeof ledger.repoId !== 'string' || ledger.repoId.length === 0 || !REPO_ID_RE.test(ledger.repoId)) {
    errors.push(
      makeFinding('parity-schema-repo-id', 'repoId 必须是非空字符串且仅包含 [A-Za-z0-9._-]'),
    );
  }

  if (
    typeof ledger.trailerKey !== 'string' ||
    ledger.trailerKey.length === 0 ||
    !TRAILER_KEY_RE.test(ledger.trailerKey)
  ) {
    errors.push(
      makeFinding('parity-schema-trailer-key', 'trailerKey 必须是非空字符串且仅包含 [A-Za-z0-9-]'),
    );
  }

  if (ledger.globalIgnorePaths !== undefined) {
    validatePathArray(ledger.globalIgnorePaths, 'globalIgnorePaths', errors);
  }

  if (!Array.isArray(ledger.tracks) || ledger.tracks.length === 0) {
    errors.push(makeFinding('parity-schema-tracks', 'tracks 必须是非空数组'));
    return { ok: false, errors };
  }

  const seenTrackIds = new Set();
  for (let idx = 0; idx < ledger.tracks.length; idx += 1) {
    const track = ledger.tracks[idx];
    const trackLoc = `tracks[${idx}]`;
    if (!isPlainObject(track)) {
      errors.push(makeFinding('parity-schema-track-type', `${trackLoc} 必须是普通对象`));
      continue;
    }

    checkAllowedKeys(track, TRACK_KEYS, trackLoc, errors);

    let trackLabel = trackLoc;
    if (typeof track.id !== 'string' || !TRACK_ID_RE.test(track.id)) {
      errors.push(
        makeFinding('parity-schema-track-id', `${trackLoc}.id 必须满足 ^[a-z0-9][a-z0-9-]*$`),
      );
    } else if (seenTrackIds.has(track.id)) {
      errors.push(
        makeFinding('parity-schema-duplicate-track-id', `轨道 id 重复: ${track.id}`),
      );
      trackLabel = `tracks[${idx}](${track.id})`;
    } else {
      seenTrackIds.add(track.id);
      trackLabel = `tracks[${idx}](${track.id})`;
    }

    if (typeof track.description !== 'string' || track.description.trim().length === 0) {
      errors.push(
        makeFinding('parity-schema-track-description', `${trackLabel}.description 必须是非空字符串`),
      );
    } else if (containsPersonalPath(track.description)) {
      errors.push(
        makeFinding('parity-personal-path', `${trackLabel}.description 包含真实用户目录路径`),
      );
    }

    const agValid = validatePathArray(track.antigravityPaths, `${trackLabel}.antigravityPaths`, errors);
    const codexValid = validatePathArray(track.codexPaths, `${trackLabel}.codexPaths`, errors);

    let sharedValid = true;
    const sharedList = track.sharedWatchPaths === undefined ? [] : track.sharedWatchPaths;
    if (track.sharedWatchPaths !== undefined) {
      sharedValid = validatePathArray(track.sharedWatchPaths, `${trackLabel}.sharedWatchPaths`, errors);
    }

    if (track.ignorePaths !== undefined) {
      validatePathArray(track.ignorePaths, `${trackLabel}.ignorePaths`, errors);
    }

    if (track.platformOnlyPaths !== undefined) {
      const poLoc = `${trackLabel}.platformOnlyPaths`;
      if (!isPlainObject(track.platformOnlyPaths)) {
        errors.push(makeFinding('parity-schema-platform-only-type', `${poLoc} 必须是普通对象`));
      } else {
        checkAllowedKeys(track.platformOnlyPaths, PLATFORM_ONLY_KEYS, poLoc, errors);
        if (track.platformOnlyPaths.antigravity !== undefined) {
          validatePathArray(track.platformOnlyPaths.antigravity, `${poLoc}.antigravity`, errors);
        }
        if (track.platformOnlyPaths.codex !== undefined) {
          validatePathArray(track.platformOnlyPaths.codex, `${poLoc}.codex`, errors);
        }
      }
    }

    if (
      agValid &&
      codexValid &&
      sharedValid &&
      track.antigravityPaths.length + track.codexPaths.length + sharedList.length === 0
    ) {
      errors.push(
        makeFinding(
          'parity-schema-empty-track',
          `${trackLabel} 至少需在 antigravityPaths、codexPaths 或 sharedWatchPaths 中配置一条路径`,
        ),
      );
    }

    const dirLoc = `${trackLabel}.directions`;
    if (!isPlainObject(track.directions)) {
      errors.push(makeFinding('parity-schema-directions-type', `${dirLoc} 必须是普通对象`));
      continue;
    }

    checkAllowedKeys(track.directions, DIRECTION_KEY_SET, dirLoc, errors);

    const slotDirectionPairs = [
      ['antigravityToCodex', 'antigravityPaths', agValid ? track.antigravityPaths : null],
      ['codexToAntigravity', 'codexPaths', codexValid ? track.codexPaths : null],
      ['sharedWatch', 'sharedWatchPaths', sharedValid ? sharedList : null],
    ];

    for (const [dirKey, slotName, slotPaths] of slotDirectionPairs) {
      if (slotPaths === null) continue;
      const declared = Object.hasOwn(track.directions, dirKey);
      const shouldExist = slotPaths.length > 0;
      if (shouldExist && !declared) {
        errors.push(
          makeFinding(
            'parity-schema-direction-mismatch',
            `${trackLabel}.${slotName} 非空，必须声明 directions.${dirKey}`,
          ),
        );
      } else if (!shouldExist && declared) {
        errors.push(
          makeFinding(
            'parity-schema-direction-mismatch',
            `${trackLabel}.${slotName} 为空，禁止声明 directions.${dirKey}`,
          ),
        );
      }
    }

    for (const dirKey of Object.keys(track.directions)) {
      if (!DIRECTION_KEY_SET.has(dirKey)) continue;
      validateDirectionEntry(track.directions[dirKey], `${dirLoc}.${dirKey}`, errors);
    }
  }

  return { ok: errors.length === 0, errors };
}

function summarizeLedger(ledger) {
  if (!ledger || !Array.isArray(ledger.tracks)) {
    return { tracks: 0, directions: 0, deferredCount: 0 };
  }
  let directions = 0;
  let deferredCount = 0;
  for (const track of ledger.tracks) {
    for (const dirEntry of Object.values(track.directions ?? {})) {
      directions += 1;
      if (Array.isArray(dirEntry?.deferred)) {
        deferredCount += dirEntry.deferred.length;
      }
    }
  }
  return { tracks: ledger.tracks.length, directions, deferredCount };
}

// 执行第 1 至第 5 项静态磁盘校验（跳过第 6 项 Git 对象校验）
function validateLedgerStaticOnDisk({ repoRoot, fsImpl = fs }) {
  const errors = [];
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    errors.push(makeFinding('parity-repo-root-invalid', '缺少有效的仓库根目录路径'));
    return { ok: false, errors, ledger: null, ledgerPath: '', rawText: null };
  }

  const ledgerPath = path.join(repoRoot, PARITY_LEDGER_FILENAME);
  let ledgerStat = null;
  try {
    ledgerStat = safeLstat(fsImpl, ledgerPath);
  } catch (err) {
    errors.push(
      makeFinding('parity-fs-error', `访问 ${PARITY_LEDGER_FILENAME} 失败: ${err.message}`),
    );
    return { ok: false, errors, ledger: null, ledgerPath, rawText: null };
  }
  if (!ledgerStat || !ledgerStat.isFile()) {
    errors.push(
      makeFinding('parity-ledger-missing', `缺少双端同步账本文件: ${PARITY_LEDGER_FILENAME}`),
    );
    return { ok: false, errors, ledger: null, ledgerPath, rawText: null };
  }

  let rawText = '';
  try {
    rawText = fsImpl.readFileSync(ledgerPath, 'utf8');
  } catch (err) {
    errors.push(
      makeFinding('parity-ledger-read-failed', `读取 ${PARITY_LEDGER_FILENAME} 失败: ${err.message}`),
    );
    return { ok: false, errors, ledger: null, ledgerPath, rawText: null };
  }

  let ledger = null;
  try {
    ledger = JSON.parse(rawText);
  } catch (err) {
    errors.push(
      makeFinding('parity-ledger-invalid-json', `${PARITY_LEDGER_FILENAME} 不是合法 JSON: ${err.message}`),
    );
    return { ok: false, errors, ledger: null, ledgerPath, rawText };
  }

  const schemaRes = validateLedgerSchema(ledger);
  if (!schemaRes.ok) {
    return { ok: false, errors: schemaRes.errors, ledger: null, ledgerPath, rawText };
  }

  let repoFiles = [];
  try {
    repoFiles = listRepoFiles(repoRoot, fsImpl);
  } catch (err) {
    errors.push(makeFinding('parity-fs-error', `遍历仓库文件树失败: ${err.message}`));
    return { ok: false, errors, ledger, ledgerPath, rawText };
  }

  const tryLstat = (targetPath, slotLabel, pattern, failedPatterns) => {
    try {
      return { ok: true, stat: safeLstat(fsImpl, targetPath) };
    } catch (err) {
      errors.push(
        makeFinding('parity-fs-error', `${slotLabel} 访问路径失败 (${pattern}): ${err.message}`),
      );
      failedPatterns.add(pattern);
      return { ok: false, stat: null };
    }
  };

  const checkPositivePatterns = (patterns, slotLabel) => {
    const failedPatterns = new Set();
    for (const pattern of patterns) {
      const info = validatePathPattern(pattern);
      if (!info.isGlob && info.isDirPrefix) {
        const absDir = path.join(repoRoot, ...info.staticPrefix.split('/'));
        const { ok, stat } = tryLstat(absDir, slotLabel, pattern, failedPatterns);
        if (!ok) continue;
        if (!stat) {
          errors.push(
            makeFinding('parity-path-missing', `${slotLabel} 指定的目录不存在: ${pattern}`),
          );
          failedPatterns.add(pattern);
        } else if (!stat.isDirectory()) {
          errors.push(
            makeFinding(
              'parity-path-type-mismatch',
              `${slotLabel} 以 / 结尾但磁盘上不是目录: ${pattern}`,
            ),
          );
          failedPatterns.add(pattern);
        }
      } else if (!info.isGlob) {
        const absFile = path.join(repoRoot, ...pattern.split('/'));
        const { ok, stat } = tryLstat(absFile, slotLabel, pattern, failedPatterns);
        if (!ok) continue;
        if (!stat) {
          errors.push(
            makeFinding('parity-path-missing', `${slotLabel} 指定的文件不存在: ${pattern}`),
          );
          failedPatterns.add(pattern);
        } else if (!stat.isFile()) {
          errors.push(
            makeFinding(
              'parity-path-type-mismatch',
              `${slotLabel} 未以 / 结尾但磁盘上不是普通文件: ${pattern}`,
            ),
          );
          failedPatterns.add(pattern);
        }
      } else {
        let prefixOk = true;
        if (info.staticPrefix.length > 0) {
          const absPrefix = path.join(repoRoot, ...info.staticPrefix.split('/'));
          const { ok, stat } = tryLstat(absPrefix, slotLabel, pattern, failedPatterns);
          if (!ok) {
            prefixOk = false;
          } else if (!stat) {
            errors.push(
              makeFinding(
                'parity-glob-prefix-missing',
                `${slotLabel} 的 glob 静态目录前缀不存在 (${info.staticPrefix}): ${pattern}`,
              ),
            );
            prefixOk = false;
            failedPatterns.add(pattern);
          } else if (!stat.isDirectory()) {
            errors.push(
              makeFinding(
                'parity-glob-prefix-not-dir',
                `${slotLabel} 的 glob 静态前缀不是目录 (${info.staticPrefix}): ${pattern}`,
              ),
            );
            prefixOk = false;
            failedPatterns.add(pattern);
          }
        }
        if (prefixOk) {
          const matchedCount = repoFiles.reduce(
            (count, rel) => (matchPathPattern(rel, pattern) ? count + 1 : count),
            0,
          );
          if (matchedCount === 0) {
            errors.push(
              makeFinding(
                'parity-glob-no-match',
                `${slotLabel} 的 glob 未匹配到任何仓库文件: ${pattern}`,
              ),
            );
            failedPatterns.add(pattern);
          }
        }
      }
    }
    return failedPatterns;
  };

  for (const track of ledger.tracks) {
    const prefix = `轨道 ${track.id}`;
    const sharedWatchPaths = track.sharedWatchPaths ?? [];
    const poAntigravity = track.platformOnlyPaths?.antigravity ?? [];
    const poCodex = track.platformOnlyPaths?.codex ?? [];

    checkPositivePatterns(track.antigravityPaths, `${prefix} antigravityPaths`);
    checkPositivePatterns(track.codexPaths, `${prefix} codexPaths`);
    checkPositivePatterns(sharedWatchPaths, `${prefix} sharedWatchPaths`);
    const failedPoAg = checkPositivePatterns(poAntigravity, `${prefix} platformOnlyPaths.antigravity`);
    const failedPoCodex = checkPositivePatterns(poCodex, `${prefix} platformOnlyPaths.codex`);

    const agMatched = new Set(
      repoFiles.filter((rel) => track.antigravityPaths.some((pat) => matchPathPattern(rel, pat))),
    );
    const codexMatched = new Set(
      repoFiles.filter((rel) => track.codexPaths.some((pat) => matchPathPattern(rel, pat))),
    );

    const overlap = [...agMatched].filter((rel) => codexMatched.has(rel));
    if (overlap.length > 0) {
      const sample = overlap.slice(0, 5).join(', ');
      errors.push(
        makeFinding(
          'parity-track-side-overlap',
          `${prefix} 的 antigravityPaths 与 codexPaths 存在重叠文件 (${overlap.length} 个): ${sample}`,
        ),
      );
    }

    const checkPlatformOnlySubset = (patterns, failedSet, sideMatched, sideName) => {
      for (const pattern of patterns) {
        if (failedSet.has(pattern)) continue;
        const matched = repoFiles.filter((rel) => matchPathPattern(rel, pattern));
        if (matched.length === 0) {
          errors.push(
            makeFinding(
              'parity-platform-only-empty',
              `${prefix} 的 platformOnlyPaths.${sideName} 未匹配到任何文件: ${pattern}`,
            ),
          );
          continue;
        }
        const outOfBounds = matched.filter((rel) => !sideMatched.has(rel));
        if (outOfBounds.length > 0) {
          const sample = outOfBounds.slice(0, 5).join(', ');
          errors.push(
            makeFinding(
              'parity-platform-only-out-of-bounds',
              `${prefix} 的 platformOnlyPaths.${sideName} (${pattern}) 匹配到同侧路径外的文件: ${sample}`,
            ),
          );
        }
      }
    };

    checkPlatformOnlySubset(poAntigravity, failedPoAg, agMatched, 'antigravity');
    checkPlatformOnlySubset(poCodex, failedPoCodex, codexMatched, 'codex');
  }

  return { ok: errors.length === 0, errors, ledger, ledgerPath, rawText };
}

/**
 * 读取并校验账本的静态结构与磁盘路径映射。
 * 跳过 Git 对象与祖先检查，避免损坏的旧水位线阻断恢复命令。
 *
 * @param {{ repoRoot: string, fsImpl?: typeof fs }} options 读取选项
 * @returns {{ ledger: object, ledgerPath: string, rawText: string }} 校验通过的账本数据
 */
export function readParityLedger({ repoRoot, fsImpl = fs } = {}) {
  const res = validateLedgerStaticOnDisk({ repoRoot, fsImpl });
  if (!res.ok) {
    const details = res.errors.map((e) => `[${e.ruleId}] ${e.message}`).join('\n');
    throw new ParityRuntimeError(`双端同步账本静态校验失败:\n${details}`);
  }
  return {
    ledger: res.ledger,
    ledgerPath: res.ledgerPath,
    rawText: res.rawText,
  };
}

/**
 * 执行双端同步账本的全部 6 项静态与 Git 引用体检。
 *
 * @param {{ repoRoot?: string, fsImpl?: typeof fs, runGit?: typeof defaultRunGit }} [options={}] 体检选项
 * @returns {{
 *   ok: boolean,
 *   errors: Array<{ ruleId: string, message: string, file: string }>,
 *   warnings: Array<{ ruleId: string, message: string, file: string }>,
 *   infos: Array<{ ruleId: string, message: string, file: string }>,
 *   ledger: object | null,
 *   summary: { tracks: number, directions: number, deferredCount: number }
 * }} 体检报告
 */
export function auditParityLedger({ repoRoot = process.cwd(), fsImpl = fs, runGit } = {}) {
  const staticRes = validateLedgerStaticOnDisk({ repoRoot, fsImpl });
  const summary = summarizeLedger(staticRes.ledger);
  const warnings = [];
  const infos = [];

  if (!staticRes.ok) {
    return {
      ok: false,
      errors: staticRes.errors,
      warnings,
      infos,
      ledger: staticRes.ledger,
      summary,
    };
  }

  const hasCustomRunGit = typeof runGit === 'function';
  let hasGitEntry = false;
  try {
    hasGitEntry = safeLstat(fsImpl, path.join(repoRoot, '.git')) !== null;
  } catch (err) {
    return {
      ok: false,
      errors: [makeFinding('parity-fs-error', `访问 .git 条目失败: ${err.message}`)],
      warnings,
      infos,
      ledger: staticRes.ledger,
      summary,
    };
  }
  if (!hasGitEntry && !hasCustomRunGit) {
    infos.push(
      makeFinding(
        'parity-git-skipped-no-repo',
        '当前目录不存在 .git 条目，已跳过第 6 项 Git 对象与祖先校验',
      ),
    );
    return {
      ok: true,
      errors: [],
      warnings,
      infos,
      ledger: staticRes.ledger,
      summary,
    };
  }

  const gitRunner = hasCustomRunGit ? runGit : defaultRunGit;
  const shallowRes = gitRunner(['-C', repoRoot, 'rev-parse', '--is-shallow-repository']);
  if (!shallowRes || shallowRes.error || shallowRes.status !== 0) {
    return {
      ok: false,
      errors: [
        makeFinding(
          'parity-git-check-failed',
          `Git 仓库状态检查失败，无法校验账本提交引用: ${formatGitFailure(shallowRes)}`,
        ),
      ],
      warnings,
      infos,
      ledger: staticRes.ledger,
      summary,
    };
  }
  const isShallow = String(shallowRes.stdout ?? '').trim() === 'true';

  // 去重收集账本中全部提交引用，保留位置便于报错定位
  const shaRefs = new Map();
  const registerSha = (sha, refLabel) => {
    const list = shaRefs.get(sha);
    if (list) {
      list.push(refLabel);
    } else {
      shaRefs.set(sha, [refLabel]);
    }
  };

  for (const track of staticRes.ledger.tracks) {
    for (const [dirKey, dirEntry] of Object.entries(track.directions)) {
      registerSha(dirEntry.watermarkCommit, `${track.id}.${dirKey}.watermarkCommit`);
      for (let i = 0; i < dirEntry.deferred.length; i += 1) {
        registerSha(dirEntry.deferred[i].sha, `${track.id}.${dirKey}.deferred[${i}]`);
      }
    }
  }

  const errors = [];
  const shallowMissing = [];

  for (const [sha, refs] of shaRefs.entries()) {
    const existsRes = gitRunner(['-C', repoRoot, 'cat-file', '-e', `${sha}^{commit}`]);
    const commitExists = Boolean(existsRes && !existsRes.error && existsRes.status === 0);

    if (!commitExists) {
      if (!existsRes || existsRes.error) {
        errors.push(
          makeFinding(
            'parity-git-check-failed',
            `校验提交对象失败: ${sha}（引用: ${refs.join(', ')}；原因: ${formatGitFailure(existsRes)}）`,
          ),
        );
        continue;
      }
      if (isShallow) {
        shallowMissing.push(sha);
        continue;
      }
      errors.push(
        makeFinding(
          'parity-git-commit-missing',
          `提交对象在仓库中不存在: ${sha}（引用: ${refs.join(', ')}）`,
        ),
      );
      continue;
    }

    const ancRes = gitRunner(['-C', repoRoot, 'merge-base', '--is-ancestor', sha, 'HEAD']);
    const isAncestor = Boolean(ancRes && !ancRes.error && ancRes.status === 0);
    if (!isAncestor) {
      const abnormalAnc =
        !ancRes || Boolean(ancRes.error) || (typeof ancRes.status === 'number' && ancRes.status > 1);
      const reasonSuffix = abnormalAnc ? `；原因: ${formatGitFailure(ancRes)}` : '';
      errors.push(
        makeFinding(
          'parity-git-not-ancestor',
          `提交不是当前 HEAD 的祖先: ${sha}（引用: ${refs.join(', ')}${reasonSuffix}）`,
        ),
      );
    }
  }

  if (shallowMissing.length > 0) {
    const shortList = shallowMissing.map((sha) => sha.slice(0, 7)).join(', ');
    infos.push(
      makeFinding(
        'parity-git-skipped-shallow',
        `浅克隆仓库缺少 ${shallowMissing.length} 个历史提交对象 (${shortList})，已跳过对应祖先校验；如需完整检查请运行 git fetch --unshallow`,
      ),
    );
  }

  if (errors.length === 0) {
    infos.push(
      makeFinding(
        'parity-ledger-info',
        `双端同步账本校验通过：${summary.tracks} 条轨道，${summary.directions} 个方向，${summary.deferredCount} 条暂缓项`,
      ),
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    infos,
    ledger: staticRes.ledger,
    summary,
  };
}

/**
 * 将方向参数或简写别名归一化为标准方向名。
 *
 * @param {string} input 用户传入的方向字符串
 * @returns {'antigravityToCodex' | 'codexToAntigravity' | 'sharedWatch' | 'both' | 'all'} 归一化后的方向值
 */
export function normalizeDirectionInput(input) {
  if (typeof input !== 'string') {
    throw new ParityUsageError('方向参数 --dir 必须是字符串（可选: a2c, c2a, shared, both, all）');
  }
  const key = input.trim().toLowerCase();
  if (!key || !Object.hasOwn(DIRECTION_ALIAS_MAP, key)) {
    throw new ParityUsageError(
      `不支持的方向参数: ${input}（可选: a2c, antigravityToCodex, c2a, codexToAntigravity, shared, sharedWatch, both, all）`,
    );
  }
  return DIRECTION_ALIAS_MAP[key];
}

// 拆解并校验轨道参数列表，保证不出现空项或 all 与具体轨道混用
function normalizeTrackListInput(tracks, singleOnly) {
  let rawList;
  if (typeof tracks === 'string') {
    rawList = tracks.split(',');
  } else if (Array.isArray(tracks)) {
    rawList = [...tracks];
  } else {
    throw new ParityUsageError('轨道参数 --track 必须是字符串或字符串数组');
  }

  if (rawList.length === 0) {
    throw new ParityUsageError('轨道参数 --track 不能为空');
  }

  const trimmed = [];
  for (const item of rawList) {
    if (typeof item !== 'string') {
      throw new ParityUsageError('轨道参数 --track 中的每项都必须是字符串');
    }
    const clean = item.trim();
    if (!clean) {
      throw new ParityUsageError('轨道参数 --track 包含空项，请检查逗号分隔格式');
    }
    trimmed.push(clean);
  }

  const hasAll = trimmed.includes('all');
  if (hasAll && trimmed.length > 1) {
    throw new ParityUsageError('--track 不能将 all 与具体轨道 ID 混用');
  }

  if (singleOnly) {
    if (trimmed.length !== 1 || hasAll) {
      throw new ParityUsageError('当前动作仅支持指定单个精确轨道 ID，不能使用 all 或逗号多轨');
    }
    return trimmed;
  }

  if (hasAll) {
    return ['all'];
  }

  // 去重并保持传入顺序，避免同一轨道重复处理
  return [...new Set(trimmed)];
}

function getEnabledDirections(track) {
  return DIRECTION_KEYS.filter((dirKey) => Object.hasOwn(track.directions ?? {}, dirKey));
}

/**
 * 按账本轨道与非对称方向规则解析目标槽位列表。
 *
 * @param {object} ledger 校验通过的账本对象
 * @param {{ tracks?: string | string[], dir?: string, singleOnly?: boolean }} [options={}] 筛选选项
 * @returns {Array<{ track: object, direction: 'antigravityToCodex' | 'codexToAntigravity' | 'sharedWatch' }>} 目标轨道与方向对
 */
export function resolveTrackDirectionTargets(
  ledger,
  { tracks = ['all'], dir = 'all', singleOnly = false } = {},
) {
  if (!ledger || !Array.isArray(ledger.tracks) || ledger.tracks.length === 0) {
    throw new ParityRuntimeError('账本缺少有效的 tracks 列表');
  }

  const normalizedDir = normalizeDirectionInput(dir);
  if (singleOnly && (normalizedDir === 'all' || normalizedDir === 'both')) {
    throw new ParityUsageError('当前动作仅支持单个明确方向（a2c、c2a 或 shared），不能使用 both 或 all');
  }

  const trackIds = normalizeTrackListInput(tracks, singleOnly);
  const requestedDirs =
    normalizedDir === 'all'
      ? [...DIRECTION_KEYS]
      : normalizedDir === 'both'
        ? ['antigravityToCodex', 'codexToAntigravity']
        : [normalizedDir];

  const trackMap = new Map(ledger.tracks.map((track) => [track.id, track]));
  const targets = [];

  if (trackIds.length === 1 && trackIds[0] === 'all') {
    for (const track of ledger.tracks) {
      for (const dirKey of requestedDirs) {
        if (Object.hasOwn(track.directions, dirKey)) {
          targets.push({ track, direction: dirKey });
        }
      }
    }
    if (targets.length === 0) {
      const summary = ledger.tracks
        .map((t) => `${t.id}: [${getEnabledDirections(t).join(', ')}]`)
        .join('；');
      throw new ParityUsageError(`当前仓库没有任何轨道启用所选方向 (${normalizedDir})；各轨可用方向: ${summary}`);
    }
    return targets;
  }

  const availableIds = ledger.tracks.map((t) => t.id).join(', ');
  for (const id of trackIds) {
    if (!trackMap.has(id)) {
      throw new ParityUsageError(`未知的轨道 ID: ${id}（可用轨道: ${availableIds}）`);
    }
  }

  for (const id of trackIds) {
    const track = trackMap.get(id);
    const matchedDirs = requestedDirs.filter((dirKey) => Object.hasOwn(track.directions, dirKey));
    if (matchedDirs.length === 0) {
      const enabled = getEnabledDirections(track).join(', ');
      throw new ParityUsageError(
        `轨道 ${track.id} 未启用所选方向 (${normalizedDir})；该轨可用方向: [${enabled}]`,
      );
    }
    for (const dirKey of matchedDirs) {
      targets.push({ track, direction: dirKey });
    }
  }

  return targets;
}

/**
 * 解析 git log 的 -z --numstat 原始输出。
 * 保留中文与空格路径原貌，并识别二进制文件与合并提交。
 *
 * @param {string} stdout git log 标准输出文本
 * @returns {Array<{
 *   sha: string,
 *   parents: string[],
 *   isMerge: boolean,
 *   authorDate: string,
 *   subject: string,
 *   body: string,
 *   files: Array<{ path: string, added: number | null, deleted: number | null, binary: boolean }>
 * }>} 提交记录列表
 */
export function parseGitNumstatLog(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) {
    return [];
  }

  const commits = [];
  const rawRecords = stdout.split('\u001e');

  for (const record of rawRecords) {
    if (!record) continue;

    const sepIdx = record.indexOf('\u001d');
    const metaPart = sepIdx === -1 ? record : record.slice(0, sepIdx);
    const filePart = sepIdx === -1 ? '' : record.slice(sepIdx + 1);

    // 仅按前 4 个 \u001f 切分，避免正文异常含控制符时截断 body
    const f1 = metaPart.indexOf('\u001f');
    const f2 = f1 === -1 ? -1 : metaPart.indexOf('\u001f', f1 + 1);
    const f3 = f2 === -1 ? -1 : metaPart.indexOf('\u001f', f2 + 1);
    const f4 = f3 === -1 ? -1 : metaPart.indexOf('\u001f', f3 + 1);
    if (f4 === -1) continue;

    const sha = metaPart.slice(0, f1).trim();
    if (!sha) continue;
    const parentsRaw = metaPart.slice(f1 + 1, f2).trim();
    const authorDate = metaPart.slice(f2 + 1, f3).trim();
    const subject = metaPart.slice(f3 + 1, f4);
    const body = metaPart.slice(f4 + 1);
    const parents = parentsRaw ? parentsRaw.split(/\s+/).filter(Boolean) : [];

    // 剥离 %x1d 后的单个前导 \0 与单个换行，避免误改首条文件名
    let fileBlock = filePart;
    if (fileBlock.startsWith('\0')) {
      fileBlock = fileBlock.slice(1);
    }
    if (fileBlock.startsWith('\r\n')) {
      fileBlock = fileBlock.slice(2);
    } else if (fileBlock.startsWith('\n')) {
      fileBlock = fileBlock.slice(1);
    }

    const files = [];
    if (fileBlock.length > 0) {
      for (const entry of fileBlock.split('\0')) {
        if (entry.length === 0) continue;
        const tab1 = entry.indexOf('\t');
        if (tab1 === -1) continue;
        const tab2 = entry.indexOf('\t', tab1 + 1);
        if (tab2 === -1) continue;

        const addedStr = entry.slice(0, tab1);
        const deletedStr = entry.slice(tab1 + 1, tab2);
        const rawFilePath = entry.slice(tab2 + 1);
        if (rawFilePath.length === 0) continue;

        const binary = addedStr === '-' && deletedStr === '-';
        const addedNum = binary ? null : Number.parseInt(addedStr, 10);
        const deletedNum = binary ? null : Number.parseInt(deletedStr, 10);

        files.push({
          path: normalizeRelPath(rawFilePath),
          added: binary || Number.isNaN(addedNum) ? null : addedNum,
          deleted: binary || Number.isNaN(deletedNum) ? null : deletedNum,
          binary,
        });
      }
    }

    commits.push({
      sha,
      parents,
      isMerge: parents.length > 1,
      authorDate,
      subject,
      body,
      files,
    });
  }

  return commits;
}

/**
 * 从提交信息末尾严格提取 Sync-From 段落记录。
 * 拒绝无空行单段提交以及混入普通正文的末尾段落。
 *
 * @param {string} body 完整提交信息正文 (%B)
 * @param {string} [trailerKey=DEFAULT_TRAILER_KEY] 目标 trailer 键名
 * @returns {Array<{
 *   raw: string,
 *   valid: boolean,
 *   sourceSide?: 'antigravity' | 'codex',
 *   sha?: string,
 *   trackId?: string,
 *   reason?: string
 * }>} 解析出的 Sync-From 记录列表
 */
export function parseSyncFromTrailers(body, trailerKey = DEFAULT_TRAILER_KEY) {
  if (typeof body !== 'string' || body.length === 0) {
    return [];
  }

  const normalized = body.replace(/\r\n/g, '\n').replace(/(?:\n[ \t]*)+$/, '');
  if (!normalized.trim()) {
    return [];
  }

  const paragraphs = normalized.split(/\n(?:[ \t]*\n)+/).filter((para) => para.trim().length > 0);
  if (paragraphs.length < 2) {
    return [];
  }

  const lastParagraph = paragraphs[paragraphs.length - 1];
  const lines = lastParagraph.split('\n').filter((ln) => ln.trim().length > 0);
  if (lines.length === 0) {
    return [];
  }

  const parsedLines = [];
  for (const line of lines) {
    const match = TRAILER_LINE_RE.exec(line);
    if (!match) {
      return [];
    }
    parsedLines.push({ raw: line, key: match[1], value: match[2].trim() });
  }

  const expectedKey = String(trailerKey || DEFAULT_TRAILER_KEY).toLowerCase();
  const results = [];

  for (const item of parsedLines) {
    if (item.key.toLowerCase() !== expectedKey) continue;
    const valMatch = SYNC_FROM_VALUE_RE.exec(item.value);
    if (!valMatch) {
      results.push({
        raw: item.raw,
        valid: false,
        reason: `${trailerKey} 格式非法，应为 <antigravity|codex>@<7-40位hex> [(<trackId>)]`,
      });
      continue;
    }

    const entry = {
      raw: item.raw,
      valid: true,
      sourceSide: valMatch[1].toLowerCase(),
      sha: valMatch[2].toLowerCase(),
    };
    if (valMatch[3]) {
      entry.trackId = valMatch[3].toLowerCase();
    }
    results.push(entry);
  }

  return results;
}

// 检查仓库根目录是否存在 .git 条目（无自定义 runGit 时必须存在）
function ensureGitRepoPresent(repoRoot, fsImpl, hasCustomRunGit) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new ParityRuntimeError('缺少有效的仓库根目录路径');
  }
  let gitStat = null;
  try {
    gitStat = safeLstat(fsImpl, path.join(repoRoot, '.git'));
  } catch (err) {
    throw new ParityRuntimeError(`访问 .git 条目失败: ${err.message}`);
  }
  if (!gitStat && !hasCustomRunGit) {
    throw new ParityRuntimeError('当前目录不是 Git 仓库（缺少 .git 条目），无法执行该命令');
  }
}

function getEffectiveGlobalIgnores(ledger, includeTests) {
  const base = Array.isArray(ledger.globalIgnorePaths) ? ledger.globalIgnorePaths : [];
  if (!includeTests) return base;
  return base.filter((pat) => pat !== DEFAULT_TEST_IGNORE_PATTERN);
}

function matchesAnyPattern(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pat) => matchPathPattern(relPath, pat));
}

// 按优先级将提交文件归类到轨道各槽位：ignore > ag/codex > sharedWatch
function classifyCommitFilesForTrack(files, track, effectiveGlobalIgnores) {
  const ignorePatterns = [...effectiveGlobalIgnores, ...(track.ignorePaths ?? [])];
  const agPatterns = track.antigravityPaths ?? [];
  const codexPatterns = track.codexPaths ?? [];
  const sharedPatterns = track.sharedWatchPaths ?? [];
  const agPlatformOnly = track.platformOnlyPaths?.antigravity ?? [];
  const codexPlatformOnly = track.platformOnlyPaths?.codex ?? [];

  const agFiles = [];
  const codexFiles = [];
  const sharedFiles = [];

  for (const file of files) {
    if (matchesAnyPattern(file.path, ignorePatterns)) continue;

    const inAg = matchesAnyPattern(file.path, agPatterns);
    const inCodex = matchesAnyPattern(file.path, codexPatterns);

    if (inAg) {
      agFiles.push({
        ...file,
        platformOnly: matchesAnyPattern(file.path, agPlatformOnly),
      });
    }
    if (inCodex) {
      codexFiles.push({
        ...file,
        platformOnly: matchesAnyPattern(file.path, codexPlatformOnly),
      });
    }
    if (!inAg && !inCodex && matchesAnyPattern(file.path, sharedPatterns)) {
      sharedFiles.push({
        ...file,
        platformOnly: false,
      });
    }
  }

  return { agFiles, codexFiles, sharedFiles };
}

// 解析 git status --porcelain -z 的记录列表，完整保留重命名原路径
function parseGitPorcelainZ(stdout) {
  if (typeof stdout !== 'string' || stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = normalizeRelPath(token.slice(3));
    const item = { xy, path: filePath, origPath: null };
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const nextToken = tokens[i + 1];
      if (typeof nextToken === 'string' && nextToken.length > 0) {
        item.origPath = normalizeRelPath(nextToken);
        i += 1;
      }
    }
    entries.push(item);
  }
  return entries;
}

function isMergeConflictStatus(xy) {
  return xy.includes('U') || xy === 'AA' || xy === 'DD';
}

function getDirectionSides(direction) {
  if (direction === 'antigravityToCodex') {
    return { sourceSide: 'antigravity', targetSide: 'codex' };
  }
  if (direction === 'codexToAntigravity') {
    return { sourceSide: 'codex', targetSide: 'antigravity' };
  }
  return { sourceSide: 'shared', targetSide: 'both' };
}

function resolveCommitOnRepo(gitRunner, repoRoot, rev) {
  if (typeof rev !== 'string' || rev.length === 0 || rev.startsWith('-')) {
    return { ok: false, reason: '提交引用不能为空或以 - 开头' };
  }
  const res = gitRunner(['-C', repoRoot, 'rev-parse', '--verify', `${rev}^{commit}`]);
  if (!res || res.error || res.status !== 0) {
    return { ok: false, reason: formatGitFailure(res) };
  }
  const sha = String(res.stdout ?? '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(sha)) {
    return { ok: false, reason: `解析结果不是合法 40 位提交 SHA: ${sha}` };
  }
  return { ok: true, sha };
}

function isCommitAncestor(gitRunner, repoRoot, ancestorSha, descendantRef) {
  const res = gitRunner(['-C', repoRoot, 'merge-base', '--is-ancestor', ancestorSha, descendantRef]);
  if (!res || res.error) {
    return { ok: false, abnormal: true, reason: formatGitFailure(res) };
  }
  if (res.status === 0) {
    return { ok: true, abnormal: false, reason: '' };
  }
  return {
    ok: false,
    abnormal: res.status > 1,
    reason: res.status > 1 ? formatGitFailure(res) : '',
  };
}

/**
 * 采集并分类指定轨道与方向的双端增量提交。
 * 自动处理合并提交、重命名拆分、回声抑制、双端同改与暂缓队列位置查询。
 *
 * @param {{
 *   repoRoot?: string,
 *   tracks?: string | string[],
 *   dir?: string,
 *   patch?: boolean,
 *   includeTests?: boolean,
 *   fsImpl?: typeof fs,
 *   runGit?: typeof defaultRunGit
 * }} [options={}] 采集选项
 * @returns {{ ok: true, repoId: string, trailerKey: string, headSha: string, isShallow: boolean, entries: object[] }} 增量切片结果
 */
export function collectParityDiff({
  repoRoot = process.cwd(),
  tracks = ['all'],
  dir = 'all',
  patch = false,
  includeTests = false,
  fsImpl = fs,
  runGit,
} = {}) {
  const hasCustomRunGit = typeof runGit === 'function';
  ensureGitRepoPresent(repoRoot, fsImpl, hasCustomRunGit);

  const { ledger } = readParityLedger({ repoRoot, fsImpl });
  const targets = resolveTrackDirectionTargets(ledger, { tracks, dir, singleOnly: false });
  const gitRunner = hasCustomRunGit ? runGit : defaultRunGit;

  const headRes = resolveCommitOnRepo(gitRunner, repoRoot, 'HEAD');
  if (!headRes.ok) {
    throw new ParityRuntimeError(`无法解析当前 HEAD 提交: ${headRes.reason}`);
  }
  const headSha = headRes.sha;

  const shallowRes = gitRunner(['-C', repoRoot, 'rev-parse', '--is-shallow-repository']);
  if (!shallowRes || shallowRes.error || shallowRes.status !== 0) {
    throw new ParityRuntimeError(`无法检测 Git 浅克隆状态: ${formatGitFailure(shallowRes)}`);
  }
  const isShallow = String(shallowRes.stdout ?? '').trim() === 'true';

  // 去重校验全部目标槽位的水位线提交对象及 HEAD 祖先关系
  const wmRefs = new Map();
  for (const { track, direction } of targets) {
    const wm = track.directions[direction].watermarkCommit;
    const label = `${track.id}.${direction}`;
    const list = wmRefs.get(wm);
    if (list) list.push(label);
    else wmRefs.set(wm, [label]);
  }

  const commitsByWatermark = new Map();
  for (const [wm, refs] of wmRefs.entries()) {
    const existsRes = gitRunner(['-C', repoRoot, 'cat-file', '-e', `${wm}^{commit}`]);
    if (!existsRes || existsRes.error || existsRes.status !== 0) {
      const hint = isShallow
        ? '；当前为浅克隆仓库，请先执行 git fetch --unshallow 拉取完整历史后重试'
        : '；请检查分支历史或使用 parity:mark --force-rewind 重设水位线';
      throw new ParityRuntimeError(
        `水位线提交不存在或不可达: ${wm}（引用: ${refs.join(', ')}）${hint}`,
      );
    }

    const ancRes = isCommitAncestor(gitRunner, repoRoot, wm, 'HEAD');
    if (!ancRes.ok) {
      const hint = isShallow
        ? '；若因浅克隆导致历史截断请执行 git fetch --unshallow，否则请检查分支或使用 parity:mark --force-rewind 校正'
        : '；当前 HEAD 早于水位线或已分叉，请检查分支或使用 parity:mark --force-rewind 校正';
      const detail = ancRes.reason ? `（原因: ${ancRes.reason}）` : '';
      throw new ParityRuntimeError(
        `水位线提交不是当前 HEAD 的祖先: ${wm}（引用: ${refs.join(', ')}）${detail}${hint}`,
      );
    }

    if (wm === headSha) {
      commitsByWatermark.set(wm, []);
      continue;
    }

    const logRes = gitRunner([
      '-C',
      repoRoot,
      '-c',
      'core.quotepath=false',
      'log',
      '--format=%x1e%H%x1f%P%x1f%aI%x1f%s%x1f%B%x1d',
      '-m',
      '--first-parent',
      '--numstat',
      '--no-renames',
      '-z',
      '--reverse',
      `${wm}..HEAD`,
    ]);
    if (!logRes || logRes.error || logRes.status !== 0) {
      throw new ParityRuntimeError(`采集提交历史失败 (${wm}..HEAD): ${formatGitFailure(logRes)}`);
    }
    commitsByWatermark.set(wm, parseGitNumstatLog(logRes.stdout));
  }

  const effectiveGlobalIgnores = getEffectiveGlobalIgnores(ledger, includeTests);
  const allTrackIds = new Set(ledger.tracks.map((t) => t.id));
  const resolvedShaCache = new Map();
  const commitFilesCache = new Map();
  const commitSubjectCache = new Map();

  const getCachedResolvedSha = (rawSha) => {
    const key = rawSha.toLowerCase();
    if (!resolvedShaCache.has(key)) {
      resolvedShaCache.set(key, resolveCommitOnRepo(gitRunner, repoRoot, key));
    }
    return resolvedShaCache.get(key);
  };

  const getCachedCommitFiles = (fullSha) => {
    if (!commitFilesCache.has(fullSha)) {
      const showRes = gitRunner([
        '-C',
        repoRoot,
        '-c',
        'core.quotepath=false',
        'show',
        '-m',
        '--first-parent',
        '--name-only',
        '--no-renames',
        '--format=',
        '-z',
        fullSha,
      ]);
      if (!showRes || showRes.error || showRes.status !== 0) {
        commitFilesCache.set(fullSha, { ok: false, files: [], reason: formatGitFailure(showRes) });
      } else {
        const files = String(showRes.stdout ?? '')
          .split('\0')
          .filter((item) => item.length > 0)
          .map((item) => normalizeRelPath(item));
        commitFilesCache.set(fullSha, { ok: true, files, reason: '' });
      }
    }
    return commitFilesCache.get(fullSha);
  };

  const getCommitPatch = (sha, matchedFiles) => {
    const filePaths = matchedFiles.map((f) => f.path);
    if (filePaths.length === 0) return '';
    const patchRes = gitRunner([
      '-C',
      repoRoot,
      '-c',
      'core.quotepath=false',
      'show',
      '-m',
      '--first-parent',
      '--patch',
      '--stat',
      '--no-renames',
      sha,
      '--',
      ...filePaths,
    ]);
    if (!patchRes || patchRes.error || patchRes.status !== 0) {
      throw new ParityRuntimeError(`提取提交补丁失败 (${sha.slice(0, 7)}): ${formatGitFailure(patchRes)}`);
    }
    return String(patchRes.stdout ?? '');
  };

  const getCommitSubject = (sha) => {
    if (!commitSubjectCache.has(sha)) {
      const res = gitRunner(['-C', repoRoot, 'show', '-s', '--format=%s', sha]);
      if (!res || res.error || res.status !== 0) {
        commitSubjectCache.set(sha, null);
      } else {
        commitSubjectCache.set(sha, String(res.stdout ?? '').replace(/\r?\n$/, ''));
      }
    }
    return commitSubjectCache.get(sha);
  };

  const evaluateEchoTrailers = (commit, track, targetSide) => {
    const trailers = parseSyncFromTrailers(commit.body, ledger.trailerKey);
    if (trailers.length === 0) {
      return { suppressed: false, matches: [], anomalies: [] };
    }

    const anomalies = [];
    const validMatches = [];
    const dstPatterns = targetSide === 'antigravity' ? track.antigravityPaths : track.codexPaths;
    const dstIgnorePatterns = [...effectiveGlobalIgnores, ...(track.ignorePaths ?? [])];

    for (const tr of trailers) {
      if (!tr.valid) {
        anomalies.push(`提交 ${commit.sha.slice(0, 7)} 包含非法 ${ledger.trailerKey} 行 (${tr.raw}): ${tr.reason}`);
        continue;
      }
      if (tr.trackId && !allTrackIds.has(tr.trackId)) {
        anomalies.push(`提交 ${commit.sha.slice(0, 7)} 的 ${ledger.trailerKey} 引用了未知轨道: ${tr.trackId}`);
        continue;
      }

      const belongsToSlot = tr.sourceSide === targetSide && (!tr.trackId || tr.trackId === track.id);
      if (!belongsToSlot) continue;

      const resolved = getCachedResolvedSha(tr.sha);
      if (!resolved.ok) {
        anomalies.push(
          `提交 ${commit.sha.slice(0, 7)} 的 ${ledger.trailerKey} 引用了无效或歧义提交 ${tr.sha}: ${resolved.reason}`,
        );
        continue;
      }

      if (!tr.trackId) {
        const srcFilesRes = getCachedCommitFiles(resolved.sha);
        if (!srcFilesRes.ok) {
          anomalies.push(
            `提交 ${commit.sha.slice(0, 7)} 无法反查源提交 ${tr.sha} 改动路径: ${srcFilesRes.reason}`,
          );
          continue;
        }
        const hitDstTrack = srcFilesRes.files.some(
          (relPath) => !matchesAnyPattern(relPath, dstIgnorePatterns) && matchesAnyPattern(relPath, dstPatterns),
        );
        if (!hitDstTrack) {
          continue;
        }
      }

      validMatches.push({
        raw: tr.raw,
        sourceSide: tr.sourceSide,
        sha: resolved.sha,
        shortSha: resolved.sha.slice(0, 7),
        trackId: track.id,
        inferredTrack: !tr.trackId,
      });
    }

    return {
      suppressed: validMatches.length > 0 && anomalies.length === 0,
      matches: validMatches,
      anomalies,
    };
  };

  const entries = [];

  for (const { track, direction } of targets) {
    const dirConfig = track.directions[direction];
    const watermarkCommit = dirConfig.watermarkCommit;
    const { sourceSide, targetSide } = getDirectionSides(direction);
    const commits = commitsByWatermark.get(watermarkCommit) ?? [];
    const commitsBySha = new Map(commits.map((c) => [c.sha, c]));
    const deferredShaSet = new Set(dirConfig.deferred.map((d) => d.sha));

    const pending = [];
    const bothSides = [];
    const echoSuppressed = [];
    const platformOnly = [];
    const entryWarnings = [];

    for (const commit of commits) {
      const { agFiles, codexFiles, sharedFiles } = classifyCommitFilesForTrack(
        commit.files,
        track,
        effectiveGlobalIgnores,
      );

      if (direction === 'sharedWatch') {
        if (sharedFiles.length === 0) continue;
        const item = {
          sha: commit.sha,
          shortSha: commit.sha.slice(0, 7),
          parents: commit.parents,
          isMerge: commit.isMerge,
          authorDate: commit.authorDate,
          subject: commit.subject,
          files: sharedFiles,
          deferred: deferredShaSet.has(commit.sha),
        };
        if (patch) {
          item.patch = getCommitPatch(commit.sha, sharedFiles);
        }
        pending.push(item);
        continue;
      }

      const srcFiles = direction === 'antigravityToCodex' ? agFiles : codexFiles;
      const dstFiles = direction === 'antigravityToCodex' ? codexFiles : agFiles;
      if (srcFiles.length === 0) continue;

      const buildCommitItem = (extra = {}) => {
        const item = {
          sha: commit.sha,
          shortSha: commit.sha.slice(0, 7),
          parents: commit.parents,
          isMerge: commit.isMerge,
          authorDate: commit.authorDate,
          subject: commit.subject,
          files: srcFiles,
          deferred: deferredShaSet.has(commit.sha),
          ...extra,
        };
        if (patch) {
          item.patch = getCommitPatch(commit.sha, srcFiles);
        }
        return item;
      };

      // 优先级 1：同轨双端同改先隔离到 bothSides，不按回声静默折叠
      if (dstFiles.length > 0) {
        bothSides.push(
          buildCommitItem({
            otherSideFiles: dstFiles,
            antigravityFiles: agFiles,
            codexFiles,
          }),
        );
        continue;
      }

      // 优先级 2：Sync-From 回声判定，存在异常则拒绝抑制并保留到 pending
      const echoEval = evaluateEchoTrailers(commit, track, targetSide);
      if (echoEval.suppressed) {
        echoSuppressed.push(buildCommitItem({ syncFrom: echoEval.matches }));
        continue;
      }

      if (echoEval.anomalies.length > 0) {
        entryWarnings.push(...echoEval.anomalies);
        pending.push(
          buildCommitItem({
            suggestedTrailer: `${ledger.trailerKey}: ${sourceSide}@${commit.sha.slice(0, 7)} (${track.id})`,
            warnings: echoEval.anomalies,
          }),
        );
        continue;
      }

      // 优先级 3：纯单端特化改动折叠到 platformOnly
      if (srcFiles.every((f) => f.platformOnly)) {
        platformOnly.push(buildCommitItem());
        continue;
      }

      // 优先级 4：待同步增量进入 pending
      pending.push(
        buildCommitItem({
          suggestedTrailer: `${ledger.trailerKey}: ${sourceSide}@${commit.sha.slice(0, 7)} (${track.id})`,
        }),
      );
    }

    // 独立补查 deferred 队列的提交标题与相对水位线位置
    const deferred = [];
    for (const defItem of dirConfig.deferred) {
      const inRange = commitsBySha.get(defItem.sha);
      if (inRange) {
        deferred.push({
          sha: defItem.sha,
          shortSha: defItem.sha.slice(0, 7),
          note: defItem.note,
          subject: inRange.subject,
          relativePosition: 'after-watermark',
          shallowUnavailable: false,
        });
        continue;
      }

      const existsRes = gitRunner(['-C', repoRoot, 'cat-file', '-e', `${defItem.sha}^{commit}`]);
      const exists = Boolean(existsRes && !existsRes.error && existsRes.status === 0);
      if (!exists) {
        if (isShallow) {
          entryWarnings.push(
            `浅克隆仓库缺少暂缓提交 ${defItem.sha.slice(0, 7)} 的历史对象，如需查看完整标题与位置请运行 git fetch --unshallow`,
          );
          deferred.push({
            sha: defItem.sha,
            shortSha: defItem.sha.slice(0, 7),
            note: defItem.note,
            subject: null,
            relativePosition: 'unknown (shallow)',
            shallowUnavailable: true,
          });
        } else {
          entryWarnings.push(`暂缓提交 ${defItem.sha.slice(0, 7)} 在当前仓库对象库中不存在`);
          deferred.push({
            sha: defItem.sha,
            shortSha: defItem.sha.slice(0, 7),
            note: defItem.note,
            subject: null,
            relativePosition: 'missing',
            shallowUnavailable: false,
          });
        }
        continue;
      }

      const subject = getCommitSubject(defItem.sha);
      let relativePosition = 'non-ancestor';
      if (defItem.sha === watermarkCommit) {
        relativePosition = 'at-watermark';
      } else if (isCommitAncestor(gitRunner, repoRoot, defItem.sha, watermarkCommit).ok) {
        relativePosition = 'before-watermark';
      } else if (isCommitAncestor(gitRunner, repoRoot, defItem.sha, 'HEAD').ok) {
        relativePosition = 'after-watermark';
      }

      deferred.push({
        sha: defItem.sha,
        shortSha: defItem.sha.slice(0, 7),
        note: defItem.note,
        subject,
        relativePosition,
        shallowUnavailable: false,
      });
    }

    entries.push({
      trackId: track.id,
      description: track.description,
      direction,
      sourceSide,
      targetSide,
      watermarkCommit,
      watermarkShortSha: watermarkCommit.slice(0, 7),
      pending,
      bothSides,
      echoSuppressed,
      platformOnly,
      deferred,
      warnings: entryWarnings,
    });
  }

  return {
    ok: true,
    repoId: ledger.repoId,
    trailerKey: ledger.trailerKey,
    headSha,
    isShallow,
    entries,
  };
}

// 校验 parity:mark 的动作互斥、必填项与纯参数格式
function validateMarkOptions(options) {
  const hasExplicitTo = options.to !== undefined;
  const hasDefer = options.defer !== undefined;
  const hasResolve = options.resolve !== undefined;
  const hasNote = options.note !== undefined;
  const forceRewind = Boolean(options.forceRewind);
  const requireClean = Boolean(options.requireClean);
  const dryRun = Boolean(options.dryRun);

  let action = options.action;
  if (action === undefined) {
    const activeCount = [hasExplicitTo, hasDefer, hasResolve].filter(Boolean).length;
    if (activeCount > 1) {
      throw new ParityUsageError('--to、--defer、--resolve 三个动作参数互斥，不能同时传入');
    }
    if (hasDefer) action = 'defer';
    else if (hasResolve) action = 'resolve';
    else action = 'advance';
  } else if (action !== 'advance' && action !== 'defer' && action !== 'resolve') {
    throw new ParityUsageError(`未知的 mark 动作: ${String(action)}（可选: advance, defer, resolve）`);
  }

  if (options.tracks === undefined) {
    throw new ParityUsageError('parity:mark 必须提供 --track 参数');
  }
  if (options.dir === undefined) {
    throw new ParityUsageError('parity:mark 必须提供 --dir 参数');
  }

  // 提前校验 --dir 与 --track 基础格式，确保参数错一律报退出码 2
  const normalizedDir = normalizeDirectionInput(options.dir);
  const singleOnly = action !== 'advance';
  if (singleOnly && (normalizedDir === 'all' || normalizedDir === 'both')) {
    throw new ParityUsageError('当前动作仅支持单个明确方向（a2c、c2a 或 shared），不能使用 both 或 all');
  }
  normalizeTrackListInput(options.tracks, singleOnly);

  if (action === 'advance') {
    if (hasDefer || hasResolve || hasNote) {
      throw new ParityUsageError('推进水位线不能与 --defer、--resolve 或 --note 同时使用');
    }
    const effectiveTo = hasExplicitTo ? options.to : 'HEAD';
    if (typeof effectiveTo !== 'string' || effectiveTo.trim().length === 0) {
      throw new ParityUsageError('--to 必须是非空的提交引用');
    }
    return {
      action,
      to: effectiveTo.trim(),
      forceRewind,
      requireClean,
      dryRun,
    };
  }

  if (action === 'defer') {
    if (hasExplicitTo || hasResolve) {
      throw new ParityUsageError('--defer 不能与 --to 或 --resolve 同时使用');
    }
    if (forceRewind || requireClean) {
      throw new ParityUsageError('--defer 不能与 --force-rewind 或 --require-clean 同时使用');
    }
    if (typeof options.defer !== 'string' || options.defer.trim().length === 0) {
      throw new ParityUsageError('--defer 必须提供非空的提交引用');
    }
    if (typeof options.note !== 'string' || options.note.trim().length === 0) {
      throw new ParityUsageError('--defer 必须配合非空的 --note 说明暂缓原因');
    }
    return {
      action,
      defer: options.defer.trim(),
      note: options.note.trim(),
      forceRewind: false,
      requireClean: false,
      dryRun,
    };
  }

  // action === 'resolve'
  if (hasExplicitTo || hasDefer || hasNote) {
    throw new ParityUsageError('--resolve 不能与 --to、--defer 或 --note 同时使用');
  }
  if (forceRewind || requireClean) {
    throw new ParityUsageError('--resolve 不能与 --force-rewind 或 --require-clean 同时使用');
  }
  if (typeof options.resolve !== 'string' || !SHA_PREFIX_RE.test(options.resolve.trim())) {
    throw new ParityUsageError('--resolve 必须是 7 到 40 位十六进制提交 SHA 前缀');
  }
  return {
    action,
    resolve: options.resolve.trim().toLowerCase(),
    forceRewind: false,
    requireClean: false,
    dryRun,
  };
}

// 筛选命中某轨道与方向源端受管路径的脏文件列表
function findDirtySourceFiles(dirtyPaths, track, direction, globalIgnorePaths) {
  const ignorePatterns = [...(globalIgnorePaths ?? []), ...(track.ignorePaths ?? [])];
  const agPatterns = track.antigravityPaths ?? [];
  const codexPatterns = track.codexPaths ?? [];
  const sharedPatterns = track.sharedWatchPaths ?? [];

  const matched = [];
  for (const relPath of dirtyPaths) {
    if (matchesAnyPattern(relPath, ignorePatterns)) continue;

    if (direction === 'antigravityToCodex') {
      if (matchesAnyPattern(relPath, agPatterns)) matched.push(relPath);
    } else if (direction === 'codexToAntigravity') {
      if (matchesAnyPattern(relPath, codexPatterns)) matched.push(relPath);
    } else if (direction === 'sharedWatch') {
      if (
        !matchesAnyPattern(relPath, agPatterns) &&
        !matchesAnyPattern(relPath, codexPatterns) &&
        matchesAnyPattern(relPath, sharedPatterns)
      ) {
        matched.push(relPath);
      }
    }
  }
  return matched;
}

// 以同目录临时文件 + renameSync 原子写回账本，失败时清理临时文件
function writeLedgerAtomically(fsImpl, ledgerPath, nextLedger) {
  const serialized = `${JSON.stringify(nextLedger, null, 2)}\n`;
  const tmpName = `${PARITY_LEDGER_FILENAME}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(path.dirname(ledgerPath), tmpName);

  try {
    fsImpl.writeFileSync(tmpPath, serialized, 'utf8');
    fsImpl.renameSync(tmpPath, ledgerPath);
  } catch (err) {
    try {
      if (typeof fsImpl.rmSync === 'function') {
        fsImpl.rmSync(tmpPath, { force: true });
      } else if (typeof fsImpl.unlinkSync === 'function') {
        fsImpl.unlinkSync(tmpPath);
      }
    } catch {
      // 忽略清理失败，保留原始写入错误
    }
    throw new ParityRuntimeError(`原子写入 ${PARITY_LEDGER_FILENAME} 失败: ${err.message}`);
  }
}

/**
 * 原子更新账本水位线或暂缓队列。
 * 写盘前完成全量预检与 Schema 自检，避免部分写入或覆盖冲突文件。
 *
 * @param {{
 *   repoRoot?: string,
 *   action?: 'advance' | 'defer' | 'resolve',
 *   tracks: string | string[],
 *   dir: string,
 *   to?: string,
 *   forceRewind?: boolean,
 *   requireClean?: boolean,
 *   defer?: string,
 *   note?: string,
 *   resolve?: string,
 *   dryRun?: boolean,
 *   fsImpl?: typeof fs,
 *   runGit?: typeof defaultRunGit
 * }} [options={}] 标记选项
 * @returns {{
 *   ok: true,
 *   action: 'advance' | 'defer' | 'resolve',
 *   dryRun: boolean,
 *   changed: boolean,
 *   ledgerPath: string,
 *   changes: object[],
 *   warnings: string[]
 * }} 标记执行结果
 */
export function applyParityMark(options = {}) {
  const {
    repoRoot = process.cwd(),
    tracks,
    dir,
    fsImpl = fs,
    runGit,
  } = options;

  const validated = validateMarkOptions(options);
  const { action, dryRun } = validated;

  if (action === 'defer' && containsPersonalPath(validated.note)) {
    throw new ParityRuntimeError('暂缓备注 note 禁止包含真实用户目录路径，请改用占位符');
  }

  const hasCustomRunGit = typeof runGit === 'function';
  ensureGitRepoPresent(repoRoot, fsImpl, hasCustomRunGit);
  const gitRunner = hasCustomRunGit ? runGit : defaultRunGit;

  // 非 dryRun 时先拦截合并冲突态，防止覆盖尚未解决的冲突账本
  if (!dryRun) {
    const ledgerStatusRes = gitRunner([
      '-C',
      repoRoot,
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain',
      '-z',
      '--',
      PARITY_LEDGER_FILENAME,
    ]);
    if (!ledgerStatusRes || ledgerStatusRes.error || ledgerStatusRes.status !== 0) {
      throw new ParityRuntimeError(`检查 ${PARITY_LEDGER_FILENAME} Git 状态失败: ${formatGitFailure(ledgerStatusRes)}`);
    }
    const ledgerStatuses = parseGitPorcelainZ(ledgerStatusRes.stdout);
    if (ledgerStatuses.some((entry) => isMergeConflictStatus(entry.xy))) {
      throw new ParityRuntimeError(
        `${PARITY_LEDGER_FILENAME} 正处于 Git 合并冲突状态，请先手动解决冲突后再执行 parity:mark`,
      );
    }
  }

  // 仅执行第 1-5 项静态校验，保证坏旧水位线可用 --force-rewind 恢复
  const { ledger, ledgerPath } = readParityLedger({ repoRoot, fsImpl });
  const targets = resolveTrackDirectionTargets(ledger, {
    tracks,
    dir,
    singleOnly: action !== 'advance',
  });

  const nextLedger = structuredClone(ledger);
  const nextTrackMap = new Map(nextLedger.tracks.map((t) => [t.id, t]));
  const changes = [];
  const warnings = [];

  const verifyHeadAncestor = (rev, flagLabel) => {
    const resolved = resolveCommitOnRepo(gitRunner, repoRoot, rev);
    if (!resolved.ok) {
      throw new ParityRuntimeError(`${flagLabel} 指定的提交无效或不存在 (${rev}): ${resolved.reason}`);
    }
    const anc = isCommitAncestor(gitRunner, repoRoot, resolved.sha, 'HEAD');
    if (!anc.ok) {
      const detail = anc.reason ? `（原因: ${anc.reason}）` : '';
      throw new ParityRuntimeError(`${flagLabel} 指定的提交不是当前 HEAD 的祖先: ${resolved.sha}${detail}`);
    }
    return resolved.sha;
  };

  if (action === 'advance') {
    const headRes = resolveCommitOnRepo(gitRunner, repoRoot, 'HEAD');
    if (!headRes.ok) {
      throw new ParityRuntimeError(`无法解析当前 HEAD 提交: ${headRes.reason}`);
    }
    const headSha = headRes.sha;
    const newSha = verifyHeadAncestor(validated.to, '--to');

    const dirtyRes = gitRunner([
      '-C',
      repoRoot,
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain',
      '-z',
      '-uall',
    ]);
    if (!dirtyRes || dirtyRes.error || dirtyRes.status !== 0) {
      throw new ParityRuntimeError(`检查工作区未提交改动失败: ${formatGitFailure(dirtyRes)}`);
    }
    const dirtyPathSet = new Set();
    for (const item of parseGitPorcelainZ(dirtyRes.stdout)) {
      if (item.path) dirtyPathSet.add(item.path);
      if (item.origPath) dirtyPathSet.add(item.origPath);
    }
    const dirtyPaths = [...dirtyPathSet].sort();

    // 全量预检所有目标槽位，任一失败即抛错且零写入磁盘
    for (const { track, direction } of targets) {
      const nextTrack = nextTrackMap.get(track.id);
      const dirEntry = nextTrack.directions[direction];
      const oldSha = dirEntry.watermarkCommit;

      if (!validated.forceRewind && oldSha !== newSha) {
        const oldExistsRes = gitRunner(['-C', repoRoot, 'cat-file', '-e', `${oldSha}^{commit}`]);
        if (!oldExistsRes || oldExistsRes.error || oldExistsRes.status !== 0) {
          throw new ParityRuntimeError(
            `槽位 ${track.id}.${direction} 的旧水位线 ${oldSha} 不存在于仓库中；如确认重设请显式传入 --force-rewind`,
          );
        }
        const monoRes = isCommitAncestor(gitRunner, repoRoot, oldSha, newSha);
        if (!monoRes.ok) {
          throw new ParityRuntimeError(
            `槽位 ${track.id}.${direction} 禁止从 ${oldSha.slice(0, 7)} 回退或跨分叉跳到 ${newSha.slice(0, 7)}；如确认重设请显式传入 --force-rewind`,
          );
        }
      }

      const dirtySourceFiles = findDirtySourceFiles(
        dirtyPaths,
        track,
        direction,
        ledger.globalIgnorePaths,
      );
      if (dirtySourceFiles.length > 0) {
        const sample = dirtySourceFiles.slice(0, 5).join(', ');
        const suffix = dirtySourceFiles.length > 5 ? ` 等 ${dirtySourceFiles.length} 个文件` : '';
        if (validated.requireClean) {
          throw new ParityRuntimeError(
            `槽位 ${track.id}.${direction} 的源端受管路径存在未提交改动，已按 --require-clean 阻断推进: ${sample}${suffix}`,
          );
        }
        if (newSha === headSha) {
          warnings.push(
            `警告：槽位 ${track.id}.${direction} 的源端存在未提交改动（不包含在 HEAD 中）: ${sample}${suffix}`,
          );
        }
      }

      const slotChanged = oldSha !== newSha;
      if (slotChanged) {
        dirEntry.watermarkCommit = newSha;
      }
      changes.push({
        trackId: track.id,
        direction,
        action: 'advance',
        oldWatermark: oldSha,
        newWatermark: newSha,
        changed: slotChanged,
      });
    }
  } else if (action === 'defer') {
    const headRes = resolveCommitOnRepo(gitRunner, repoRoot, 'HEAD');
    if (!headRes.ok) {
      throw new ParityRuntimeError(`无法解析当前 HEAD 提交: ${headRes.reason}`);
    }
    const targetSha = verifyHeadAncestor(validated.defer, '--defer');
    const { track, direction } = targets[0];
    const dirEntry = nextTrackMap.get(track.id).directions[direction];
    const existing = dirEntry.deferred.find((item) => item.sha === targetSha);

    if (existing) {
      if (existing.note === validated.note) {
        changes.push({
          trackId: track.id,
          direction,
          action: 'defer',
          mode: 'unchanged',
          sha: targetSha,
          note: validated.note,
          changed: false,
        });
      } else {
        const previousNote = existing.note;
        existing.note = validated.note;
        changes.push({
          trackId: track.id,
          direction,
          action: 'defer',
          mode: 'updated',
          sha: targetSha,
          previousNote,
          note: validated.note,
          changed: true,
        });
      }
    } else {
      dirEntry.deferred.push({ sha: targetSha, note: validated.note });
      changes.push({
        trackId: track.id,
        direction,
        action: 'defer',
        mode: 'added',
        sha: targetSha,
        note: validated.note,
        changed: true,
      });
    }
  } else {
    const { track, direction } = targets[0];
    const dirEntry = nextTrackMap.get(track.id).directions[direction];
    const matches = dirEntry.deferred.filter((item) => item.sha.startsWith(validated.resolve));

    if (matches.length === 0) {
      throw new ParityRuntimeError(
        `槽位 ${track.id}.${direction} 的暂缓队列中未找到前缀为 ${validated.resolve} 的提交`,
      );
    }
    if (matches.length > 1) {
      const candidates = matches.map((m) => m.sha.slice(0, 12)).join(', ');
      throw new ParityRuntimeError(
        `槽位 ${track.id}.${direction} 的前缀 ${validated.resolve} 存在歧义，匹配到多条暂缓项 (${candidates})，请提供更长前缀`,
      );
    }

    const removed = matches[0];
    dirEntry.deferred = dirEntry.deferred.filter((item) => item.sha !== removed.sha);
    changes.push({
      trackId: track.id,
      direction,
      action: 'resolve',
      sha: removed.sha,
      note: removed.note,
      changed: true,
    });
  }

  const changed = changes.some((c) => c.changed);
  const schemaCheck = validateLedgerSchema(nextLedger);
  if (!schemaCheck.ok) {
    const details = schemaCheck.errors.map((e) => `[${e.ruleId}] ${e.message}`).join('\n');
    throw new ParityRuntimeError(`写回前账本 Schema 自检失败:\n${details}`);
  }

  if (!dryRun && changed) {
    writeLedgerAtomically(fsImpl, ledgerPath, nextLedger);
  }

  return {
    ok: true,
    action,
    dryRun,
    changed,
    ledgerPath,
    changes,
    warnings,
  };
}
