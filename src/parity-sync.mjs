// 双端增量同步核心引擎：负责账本校验、POSIX/Glob 路径匹配与审计体检。

import { spawnSync } from 'node:child_process';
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
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const UNSUPPORTED_GLOB_RE = /[?[\]{}]/;
const CONTROL_CHAR_RE = /[\0\r\n]/;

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
