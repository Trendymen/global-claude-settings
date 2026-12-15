#!/usr/bin/env node
// 双端增量同步单入口 CLI：提供 diff、mark 与 check 三个子命令。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PARITY_LEDGER_FILENAME,
  ParityRuntimeError,
  ParityUsageError,
  applyParityMark,
  auditParityLedger,
  collectParityDiff,
  normalizeDirectionInput,
} from '../src/parity-sync.mjs';

const SHA_PREFIX_RE = /^[0-9a-fA-F]{7,40}$/;

const SUBCOMMANDS = new Set(['diff', 'mark', 'check']);

const DIFF_VALUE_FLAGS = new Set(['--track', '--dir']);
const DIFF_BOOL_FLAGS = new Set([
  '--patch',
  '--show-both',
  '--show-echo',
  '--show-platform-only',
  '--all',
  '--include-tests',
  '--json',
]);
const DIFF_KNOWN_FLAGS = new Set([...DIFF_VALUE_FLAGS, ...DIFF_BOOL_FLAGS, '-p', '--help', '-h']);

const MARK_VALUE_FLAGS = new Set(['--track', '--dir', '--to', '--defer', '--note', '--resolve']);
const MARK_FREE_TEXT_FLAGS = new Set(['--note']);
const MARK_BOOL_FLAGS = new Set(['--force-rewind', '--require-clean', '--dry-run', '--json']);
const MARK_KNOWN_FLAGS = new Set([...MARK_VALUE_FLAGS, ...MARK_BOOL_FLAGS, '--help', '-h']);

const CHECK_BOOL_FLAGS = new Set(['--json']);
const CHECK_KNOWN_FLAGS = new Set([...CHECK_BOOL_FLAGS, '--help', '-h']);

const DIRECTION_LABELS = Object.freeze({
  antigravityToCodex: 'Antigravity -> Codex',
  codexToAntigravity: 'Codex -> Antigravity',
  sharedWatch: '共享文件观察 (sharedWatch)',
});

const DIRECTION_SHORT_NAMES = Object.freeze({
  antigravityToCodex: 'a2c',
  codexToAntigravity: 'c2a',
  sharedWatch: 'shared',
});

// 解析逗号分隔的轨道列表，单轨动作下拒绝 all 与多轨
function parseTrackList(rawTrack, singleOnly) {
  if (typeof rawTrack !== 'string' || rawTrack.length === 0) {
    throw new ParityUsageError('轨道参数 --track 不能为空');
  }
  const parts = rawTrack.split(',');
  const cleaned = [];
  for (const part of parts) {
    const item = part.trim();
    if (!item) {
      throw new ParityUsageError('轨道参数 --track 包含空项，请检查逗号分隔格式');
    }
    cleaned.push(item);
  }

  const hasAll = cleaned.includes('all');
  if (hasAll && cleaned.length > 1) {
    throw new ParityUsageError('--track 不能将 all 与具体轨道 ID 混用');
  }

  if (singleOnly) {
    if (cleaned.length !== 1 || hasAll) {
      throw new ParityUsageError('当前动作仅支持指定单个精确轨道 ID，不能使用 all 或逗号多轨');
    }
    return cleaned;
  }

  if (hasAll) {
    return ['all'];
  }
  return [...new Set(cleaned)];
}

// 判断 token 是否命中当前子命令的已知选项（兼容 --flag=value 写法）
function isKnownFlagToken(token, knownFlags) {
  if (typeof token !== 'string' || !token.startsWith('-')) {
    return false;
  }
  const eqIdx = token.indexOf('=');
  const flagName = eqIdx === -1 ? token : token.slice(0, eqIdx);
  return knownFlags.has(flagName);
}

// 统一解析 --flag value 与 --flag=value 两种参数形式，并按词法识别独立 --help/-h
function parseOptionTokens(
  tokens,
  { valueFlags, freeTextValueFlags = new Set(), boolFlags, knownFlags, aliases = {} },
) {
  const seen = new Set();
  const values = new Map();
  const booleans = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      throw new ParityUsageError(`不接受多余的位置参数: ${token}`);
    }

    let rawFlag = token;
    let hasInlineValue = false;
    let inlineValue = '';

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        rawFlag = token.slice(0, eqIdx);
        inlineValue = token.slice(eqIdx + 1);
        hasInlineValue = true;
      }
    }

    if (rawFlag === '--help' || rawFlag === '-h') {
      if (hasInlineValue) {
        throw new ParityUsageError(`开关参数 ${rawFlag} 不接受赋值写法`);
      }
      if (tokens.length !== 1) {
        throw new ParityUsageError('--help / -h 不能与其他参数同时使用');
      }
      return { help: true, values, booleans };
    }

    const canonical = Object.hasOwn(aliases, rawFlag) ? aliases[rawFlag] : rawFlag;

    if (boolFlags.has(canonical)) {
      if (hasInlineValue) {
        throw new ParityUsageError(`开关参数 ${rawFlag} 不接受赋值写法`);
      }
      if (seen.has(canonical)) {
        throw new ParityUsageError(`参数重复指定: ${rawFlag}`);
      }
      seen.add(canonical);
      booleans.add(canonical);
      continue;
    }

    if (valueFlags.has(canonical)) {
      if (seen.has(canonical)) {
        throw new ParityUsageError(`参数重复指定: ${rawFlag}`);
      }
      seen.add(canonical);
      const isFreeText = freeTextValueFlags.has(canonical);
      if (hasInlineValue) {
        if (!isFreeText && inlineValue.trim().startsWith('-')) {
          throw new ParityUsageError(`参数 ${rawFlag} 的取值不能以 - 开头: ${inlineValue}`);
        }
        values.set(canonical, inlineValue);
        continue;
      }
      if (i + 1 >= tokens.length || isKnownFlagToken(tokens[i + 1], knownFlags)) {
        throw new ParityUsageError(`参数 ${rawFlag} 缺少取值`);
      }
      const nextToken = tokens[i + 1];
      if (!isFreeText && nextToken.trim().startsWith('-')) {
        throw new ParityUsageError(`参数 ${rawFlag} 缺少取值或不能以 - 开头: ${nextToken}`);
      }
      i += 1;
      values.set(canonical, nextToken);
      continue;
    }

    throw new ParityUsageError(`未知参数: ${rawFlag}`);
  }

  return { help: false, values, booleans };
}

function parseDiffArgs(rest) {
  const { help, values, booleans } = parseOptionTokens(rest, {
    valueFlags: DIFF_VALUE_FLAGS,
    boolFlags: DIFF_BOOL_FLAGS,
    knownFlags: DIFF_KNOWN_FLAGS,
    aliases: { '-p': '--patch' },
  });
  if (help) {
    return { command: 'help', topic: 'diff' };
  }

  const tracks = values.has('--track') ? parseTrackList(values.get('--track'), false) : ['all'];
  const dir = values.has('--dir') ? normalizeDirectionInput(values.get('--dir')) : 'all';
  const expandAll = booleans.has('--all');

  return {
    command: 'diff',
    tracks,
    dir,
    patch: booleans.has('--patch'),
    showBoth: expandAll || booleans.has('--show-both'),
    showEcho: expandAll || booleans.has('--show-echo'),
    showPlatformOnly: expandAll || booleans.has('--show-platform-only'),
    includeTests: booleans.has('--include-tests'),
    json: booleans.has('--json'),
  };
}

function parseMarkArgs(rest) {
  const { help, values, booleans } = parseOptionTokens(rest, {
    valueFlags: MARK_VALUE_FLAGS,
    freeTextValueFlags: MARK_FREE_TEXT_FLAGS,
    boolFlags: MARK_BOOL_FLAGS,
    knownFlags: MARK_KNOWN_FLAGS,
  });
  if (help) {
    return { command: 'help', topic: 'mark' };
  }

  if (!values.has('--track')) {
    throw new ParityUsageError('mark 子命令必须提供 --track 参数');
  }
  if (!values.has('--dir')) {
    throw new ParityUsageError('mark 子命令必须提供 --dir 参数');
  }

  const hasTo = values.has('--to');
  const hasDefer = values.has('--defer');
  const hasResolve = values.has('--resolve');
  const hasNote = values.has('--note');
  const forceRewind = booleans.has('--force-rewind');
  const requireClean = booleans.has('--require-clean');
  const dryRun = booleans.has('--dry-run');
  const json = booleans.has('--json');

  const activeActions = [hasTo, hasDefer, hasResolve].filter(Boolean).length;
  if (activeActions > 1) {
    throw new ParityUsageError('--to、--defer、--resolve 三个动作参数互斥，不能同时使用');
  }

  const action = hasDefer ? 'defer' : hasResolve ? 'resolve' : 'advance';
  const dir = normalizeDirectionInput(values.get('--dir'));

  if (action === 'advance') {
    if (hasNote) {
      throw new ParityUsageError('--note 只能与 --defer 配合使用');
    }
    const tracks = parseTrackList(values.get('--track'), false);
    const to = hasTo ? values.get('--to').trim() : 'HEAD';
    if (!to) {
      throw new ParityUsageError('--to 必须是非空的提交引用');
    }
    return {
      command: 'mark',
      action: 'advance',
      tracks,
      dir,
      to,
      forceRewind,
      requireClean,
      dryRun,
      json,
    };
  }

  if (forceRewind || requireClean) {
    throw new ParityUsageError(`--${action} 不能与 --force-rewind 或 --require-clean 同时使用`);
  }
  if (dir === 'all' || dir === 'both') {
    throw new ParityUsageError(`--${action} 仅支持单个明确方向（a2c、c2a 或 shared），不能使用 both 或 all`);
  }
  const tracks = parseTrackList(values.get('--track'), true);

  if (action === 'defer') {
    const deferRev = values.get('--defer').trim();
    if (!deferRev) {
      throw new ParityUsageError('--defer 必须提供非空的提交引用');
    }
    if (!hasNote || values.get('--note').trim().length === 0) {
      throw new ParityUsageError('--defer 必须配合非空的 --note 说明暂缓原因');
    }
    return {
      command: 'mark',
      action: 'defer',
      tracks,
      dir,
      defer: deferRev,
      note: values.get('--note').trim(),
      forceRewind: false,
      requireClean: false,
      dryRun,
      json,
    };
  }

  if (hasNote) {
    throw new ParityUsageError('--note 只能与 --defer 配合使用');
  }
  const resolveSha = values.get('--resolve').trim();
  if (!SHA_PREFIX_RE.test(resolveSha)) {
    throw new ParityUsageError('--resolve 必须是 7 到 40 位十六进制提交 SHA 前缀');
  }
  return {
    command: 'mark',
    action: 'resolve',
    tracks,
    dir,
    resolve: resolveSha.toLowerCase(),
    forceRewind: false,
    requireClean: false,
    dryRun,
    json,
  };
}

function parseCheckArgs(rest) {
  const { help, booleans } = parseOptionTokens(rest, {
    valueFlags: new Set(),
    boolFlags: CHECK_BOOL_FLAGS,
    knownFlags: CHECK_KNOWN_FLAGS,
  });
  if (help) {
    return { command: 'help', topic: 'check' };
  }

  return {
    command: 'check',
    json: booleans.has('--json'),
  };
}

/**
 * 解析双端增量同步 CLI 参数。
 * 校验子命令、别名、动作互斥与参数合法性，出错时抛 ParityUsageError。
 *
 * @param {string[]} argv 命令行参数数组
 * @returns {{ command: 'diff' | 'mark' | 'check' | 'help', [key: string]: unknown }} 解析后的命令选项
 */
export function parseParityCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new ParityUsageError('CLI 参数必须是数组');
  }
  for (const item of argv) {
    if (typeof item !== 'string') {
      throw new ParityUsageError('CLI 参数中的每一项都必须是字符串');
    }
  }
  if (argv.length === 0) {
    throw new ParityUsageError('缺少子命令，请指定 diff、mark 或 check（或使用 --help 查看用法）');
  }

  const [first, ...rest] = argv;

  if (first === '--help' || first === '-h') {
    if (rest.length > 0) {
      throw new ParityUsageError('--help / -h 不能与其他参数同时使用');
    }
    return { command: 'help', topic: null };
  }

  if (first === 'help') {
    if (rest.length === 0) {
      return { command: 'help', topic: null };
    }
    if (rest.length === 1 && SUBCOMMANDS.has(rest[0])) {
      return { command: 'help', topic: rest[0] };
    }
    throw new ParityUsageError(`未知帮助主题: ${rest.join(' ')}（可选: diff, mark, check）`);
  }

  if (!SUBCOMMANDS.has(first)) {
    throw new ParityUsageError(`未知子命令: ${first}（可选: diff, mark, check）`);
  }

  if (first === 'diff') {
    return parseDiffArgs(rest);
  }
  if (first === 'mark') {
    return parseMarkArgs(rest);
  }
  return parseCheckArgs(rest);
}

function formatCommitDate(authorDate) {
  if (typeof authorDate !== 'string' || authorDate.length < 10) {
    return 'unknown-date';
  }
  return authorDate.slice(0, 10);
}

function formatFileLine(file, indent = '      ') {
  const statText = file.binary
    ? '(binary)'
    : `(+${file.added ?? 0}/-${file.deleted ?? 0})`;
  const platformTag = file.platformOnly ? ' [platform-only]' : '';
  return `${indent}${file.path} ${statText}${platformTag}`;
}

function appendPatchLines(lines, patchText) {
  if (typeof patchText !== 'string' || patchText.length === 0) return;
  lines.push('      --- patch ---');
  for (const rawLine of patchText.replace(/\r?\n$/, '').split(/\r?\n/)) {
    lines.push(`      ${rawLine}`);
  }
}

function formatCommitHeader(commit) {
  const tags = [];
  if (commit.deferred) tags.push('[deferred]');
  if (commit.isMerge) tags.push('[merge]');
  const tagText = tags.length > 0 ? ` ${tags.join(' ')}` : '';
  return `  - ${commit.shortSha} ${formatCommitDate(commit.authorDate)}${tagText} ${commit.subject}`;
}

/**
 * 格式化双端增量切片报告。
 * 支持展开折叠分类与输出补丁，并附带建议的 Sync-From 提示。
 *
 * @param {object} result collectParityDiff 返回的增量结果
 * @param {{ showBoth?: boolean, showEcho?: boolean, showPlatformOnly?: boolean, patch?: boolean }} [displayOptions={}] 展示开关
 * @returns {string} 可直接打印的多行文本报告
 */
export function formatParityDiffReport(result, displayOptions = {}) {
  const showBoth = Boolean(displayOptions.showBoth);
  const showEcho = Boolean(displayOptions.showEcho);
  const showPlatformOnly = Boolean(displayOptions.showPlatformOnly);
  const allowPatch = displayOptions.patch !== false;

  const headShort = typeof result.headSha === 'string' ? result.headSha.slice(0, 7) : 'unknown';
  const shallowTag = result.isShallow ? ', shallow' : '';
  const lines = [
    `[parity-sync] 双端增量检查报告 (repo=${result.repoId}, HEAD=${headShort}${shallowTag})`,
  ];

  let totalPending = 0;
  let totalBoth = 0;
  let totalEcho = 0;
  let totalPlatformOnly = 0;
  let totalDeferred = 0;

  for (const entry of result.entries) {
    totalPending += entry.pending.length;
    totalBoth += entry.bothSides.length;
    totalEcho += entry.echoSuppressed.length;
    totalPlatformOnly += entry.platformOnly.length;
    totalDeferred += entry.deferred.length;

    const dirLabel = DIRECTION_LABELS[entry.direction] ?? entry.direction;
    const shortDir = DIRECTION_SHORT_NAMES[entry.direction] ?? entry.direction;

    lines.push('');
    lines.push(`=== 轨道 ${entry.trackId} | ${dirLabel} (${entry.direction}) ===`);
    if (entry.description) {
      lines.push(`说明: ${entry.description}`);
    }
    lines.push(`水位线: ${entry.watermarkShortSha}..${headShort}`);

    for (const warning of entry.warnings ?? []) {
      lines.push(`[WARN] ${warning}`);
    }

    if (entry.pending.length === 0) {
      lines.push('待同步增量 (pending): 0 笔');
    } else {
      if (entry.direction === 'sharedWatch') {
        lines.push(
          `待核查共享改动 (pending): ${entry.pending.length} 笔（请核查双端适配层与工具调用映射兼容性）`,
        );
      } else {
        lines.push(`待同步增量 (pending): ${entry.pending.length} 笔`);
      }

      const suggestedTrailers = [];
      for (const commit of entry.pending) {
        lines.push(formatCommitHeader(commit));
        for (const file of commit.files) {
          lines.push(formatFileLine(file));
        }
        if (commit.suggestedTrailer) {
          suggestedTrailers.push(commit.suggestedTrailer);
        }
        if (allowPatch && commit.patch) {
          appendPatchLines(lines, commit.patch);
        }
      }

      if (suggestedTrailers.length > 0) {
        lines.push('建议在目标端提交末尾添加 trailer:');
        for (const trailer of suggestedTrailers) {
          lines.push(`  ${trailer}`);
        }
      }
    }

    if (entry.bothSides.length > 0) {
      if (!showBoth) {
        lines.push(`双端同改: ${entry.bothSides.length} 笔，加 --show-both 或 --all 展开`);
      } else {
        lines.push(`双端同改 (bothSides): ${entry.bothSides.length} 笔`);
        for (const commit of entry.bothSides) {
          lines.push(formatCommitHeader(commit));
          lines.push('    antigravity:');
          for (const file of commit.antigravityFiles ?? []) {
            lines.push(formatFileLine(file));
          }
          lines.push('    codex:');
          for (const file of commit.codexFiles ?? []) {
            lines.push(formatFileLine(file));
          }
          if (allowPatch && commit.patch) {
            appendPatchLines(lines, commit.patch);
          }
        }
      }
    }

    if (entry.echoSuppressed.length > 0) {
      if (!showEcho) {
        lines.push(`回声提交: ${entry.echoSuppressed.length} 笔，加 --show-echo 或 --all 展开`);
      } else {
        lines.push(`回声提交 (echoSuppressed): ${entry.echoSuppressed.length} 笔`);
        for (const commit of entry.echoSuppressed) {
          lines.push(formatCommitHeader(commit));
          const refs = (commit.syncFrom ?? []).map((m) => `${m.sourceSide}@${m.shortSha}`).join(', ');
          if (refs) {
            lines.push(`    匹配来源: ${refs}`);
          }
          for (const file of commit.files) {
            lines.push(formatFileLine(file));
          }
          if (allowPatch && commit.patch) {
            appendPatchLines(lines, commit.patch);
          }
        }
      }
    }

    if (entry.platformOnly.length > 0) {
      if (!showPlatformOnly) {
        lines.push(
          `单端特化改动: ${entry.platformOnly.length} 笔，加 --show-platform-only 或 --all 展开`,
        );
      } else {
        lines.push(`单端特化改动 (platformOnly): ${entry.platformOnly.length} 笔`);
        for (const commit of entry.platformOnly) {
          lines.push(formatCommitHeader(commit));
          for (const file of commit.files) {
            lines.push(formatFileLine(file));
          }
          if (allowPatch && commit.patch) {
            appendPatchLines(lines, commit.patch);
          }
        }
      }
    }

    if (entry.deferred.length > 0) {
      lines.push(`暂缓队列 (deferred): ${entry.deferred.length} 笔`);
      for (const item of entry.deferred) {
        if (item.shallowUnavailable) {
          lines.push(
            `  - ${item.shortSha} [shallow-unavailable] (位置: ${item.relativePosition}) 标题未知 | 原因: ${item.note}`,
          );
        } else {
          const subject = item.subject ?? '(标题未知)';
          lines.push(`  - ${item.shortSha} (${item.relativePosition}) ${subject} | 原因: ${item.note}`);
        }
      }
    }

    const foldedCount =
      entry.bothSides.length + entry.echoSuppressed.length + entry.platformOnly.length;
    if (entry.pending.length === 0 && foldedCount > 0) {
      lines.push(
        `提示: 当前方向无待同步增量，但存在 ${foldedCount} 笔已分类提交，可执行以下命令顺推水位线:`,
      );
      lines.push(`  npm run parity:mark -- --track ${entry.trackId} --dir ${shortDir} --to HEAD`);
    }
  }

  lines.push('');
  lines.push(
    `[parity-sync] 汇总: 槽位=${result.entries.length}, pending=${totalPending}, bothSides=${totalBoth}, echoSuppressed=${totalEcho}, platformOnly=${totalPlatformOnly}, deferred=${totalDeferred}`,
  );
  return lines.join('\n');
}

/**
 * 格式化账本标记执行报告。
 * 逐条列出水位线推进或暂缓队列变更及告警信息。
 *
 * @param {object} result applyParityMark 返回的执行结果
 * @returns {string} 可直接打印的多行文本报告
 */
export function formatParityMarkReport(result) {
  const modeTag = result.dryRun ? ', dry-run 预演' : '';
  const lines = [`[parity-sync] 账本标记结果 (action=${result.action}${modeTag})`];

  for (const change of result.changes ?? []) {
    const slot = `${change.trackId}.${change.direction}`;
    if (change.action === 'advance') {
      const oldShort = change.oldWatermark.slice(0, 7);
      const newShort = change.newWatermark.slice(0, 7);
      if (change.changed) {
        const suffix = result.dryRun ? '（预演）' : '';
        lines.push(`  - ${slot}: 水位线 ${oldShort} -> ${newShort}${suffix}`);
      } else {
        lines.push(`  - ${slot}: 水位线已在 ${newShort}（无变化）`);
      }
    } else if (change.action === 'defer') {
      const shaShort = change.sha.slice(0, 7);
      if (change.mode === 'added') {
        lines.push(`  - ${slot}: 新增暂缓项 ${shaShort} | 原因: ${change.note}`);
      } else if (change.mode === 'updated') {
        lines.push(
          `  - ${slot}: 更新暂缓项 ${shaShort} 备注 (${change.previousNote} -> ${change.note})`,
        );
      } else {
        lines.push(`  - ${slot}: 暂缓项 ${shaShort} 已存在且备注相同（无变化）`);
      }
    } else if (change.action === 'resolve') {
      const shaShort = change.sha.slice(0, 7);
      lines.push(`  - ${slot}: 已核销暂缓项 ${shaShort} | 原备注: ${change.note}`);
    }
  }

  for (const warning of result.warnings ?? []) {
    lines.push(`  [WARN] ${warning}`);
  }

  if (result.dryRun) {
    lines.push(`[parity-sync] --dry-run 预演模式，未修改 ${PARITY_LEDGER_FILENAME}`);
  } else if (!result.changed) {
    lines.push(`[parity-sync] 无实际变更，未写入 ${PARITY_LEDGER_FILENAME}`);
  } else {
    lines.push(`[parity-sync] 已原子更新 ${PARITY_LEDGER_FILENAME}`);
  }

  return lines.join('\n');
}

/**
 * 格式化账本体检报告。
 * 依次汇总统计指标、错误、告警与提示信息。
 *
 * @param {object} result auditParityLedger 返回的体检结果
 * @returns {string} 可直接打印的多行文本报告
 */
export function formatParityCheckReport(result) {
  const summary = result.summary ?? { tracks: 0, directions: 0, deferredCount: 0 };
  const lines = [
    `[parity-sync] 双端同步账本体检报告 (${PARITY_LEDGER_FILENAME})`,
    `统计: 轨道=${summary.tracks}, 方向=${summary.directions}, 暂缓项=${summary.deferredCount}`,
  ];

  for (const item of result.errors ?? []) {
    lines.push(`  [ERROR] (${item.ruleId}) ${item.message}`);
  }
  for (const item of result.warnings ?? []) {
    lines.push(`  [WARN] (${item.ruleId}) ${item.message}`);
  }
  for (const item of result.infos ?? []) {
    lines.push(`  [INFO] (${item.ruleId}) ${item.message}`);
  }

  const statusText = result.ok ? 'PASS' : 'FAIL';
  lines.push(
    `[parity-sync] 结论: ${statusText} (error=${(result.errors ?? []).length}, warn=${(result.warnings ?? []).length}, info=${(result.infos ?? []).length})`,
  );
  return lines.join('\n');
}

/**
 * 输出双端增量同步 CLI 使用说明。
 *
 * @param {{ log?: Function }} [io=console] 日志输出对象
 * @param {'diff' | 'mark' | 'check' | null} [topic=null] 可选子命令主题
 */
export function printParityUsage(io = console, topic = null) {
  const sections = {
    diff: `  node scripts/parity-sync.mjs diff \\
    [--track <all|id[,id...]>] [--dir <a2c|c2a|shared|both|all>] \\
    [--patch | -p] [--show-both] [--show-echo] [--show-platform-only] [--all] \\
    [--include-tests] [--json] [--help]
    说明: 严格只读检查各轨道增量；--all 仅展开全部折叠分类，不包含 --patch 与 --include-tests。`,
    mark: `  node scripts/parity-sync.mjs mark \\
    --track <all|id[,id...]> --dir <a2c|c2a|shared|both|all> \\
    [--to <rev=HEAD>] [--force-rewind] [--require-clean] [--dry-run] [--json]
  node scripts/parity-sync.mjs mark \\
    --track <id> --dir <a2c|c2a|shared> \\
    --defer <rev> --note "<原因>" [--dry-run] [--json]
  node scripts/parity-sync.mjs mark \\
    --track <id> --dir <a2c|c2a|shared> \\
    --resolve <shaPrefix> [--dry-run] [--json]
    说明: 推进水位线、登记暂缓项或核销暂缓项（三个动作互斥）。`,
    check: `  node scripts/parity-sync.mjs check [--json] [--help]
    说明: 执行账本静态结构、路径存在性与 Git 引用体检。`,
  };

  const body =
    topic && Object.hasOwn(sections, topic)
      ? sections[topic]
      : [sections.diff, '', sections.mark, '', sections.check].join('\n');

  const usage = `Usage:
${body}

退出码:
  0  执行成功（diff 发现待同步提交或暂缓项时仍返回 0）
  1  账本校验失败或 Git / 工作区运行期错误
  2  命令行参数缺失、非法或互斥`;

  if (typeof io?.log === 'function') {
    io.log(usage);
  }
}

/**
 * 执行双端增量同步命令行入口。
 * 分派 diff、mark、check 或 help，并按约定返回 0、1 或 2 退出码。
 *
 * @param {{
 *   argv?: string[],
 *   repoRoot?: string,
 *   fsImpl?: typeof fs,
 *   runGit?: Function,
 *   io?: { log?: Function, error?: Function }
 * }} [options={}] 运行选项
 * @returns {0 | 1 | 2} 进程退出码
 */
export function runParityCli({
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
  fsImpl = fs,
  runGit,
  io = console,
} = {}) {
  let parsed;
  try {
    parsed = parseParityCliArgs(argv);
  } catch (err) {
    if (err instanceof ParityUsageError) {
      if (typeof io?.error === 'function') {
        io.error(`[parity-sync] 参数错误: ${err.message}`);
      }
      return err.exitCode;
    }
    throw err;
  }

  if (parsed.command === 'help') {
    printParityUsage(io, parsed.topic ?? null);
    return 0;
  }

  try {
    if (parsed.command === 'check') {
      const report = auditParityLedger({ repoRoot, fsImpl, runGit });
      if (typeof io?.log === 'function') {
        io.log(parsed.json ? JSON.stringify(report, null, 2) : formatParityCheckReport(report));
      }
      return report.ok ? 0 : 1;
    }

    if (parsed.command === 'diff') {
      const result = collectParityDiff({
        repoRoot,
        tracks: parsed.tracks,
        dir: parsed.dir,
        patch: parsed.patch,
        includeTests: parsed.includeTests,
        fsImpl,
        runGit,
      });
      if (typeof io?.log === 'function') {
        io.log(
          parsed.json
            ? JSON.stringify(result, null, 2)
            : formatParityDiffReport(result, {
                showBoth: parsed.showBoth,
                showEcho: parsed.showEcho,
                showPlatformOnly: parsed.showPlatformOnly,
                patch: parsed.patch,
              }),
        );
      }
      return 0;
    }

    const markOptions = {
      repoRoot,
      action: parsed.action,
      tracks: parsed.tracks,
      dir: parsed.dir,
      dryRun: parsed.dryRun,
      fsImpl,
      runGit,
    };
    if (parsed.action === 'advance') {
      markOptions.to = parsed.to;
      markOptions.forceRewind = parsed.forceRewind;
      markOptions.requireClean = parsed.requireClean;
    } else if (parsed.action === 'defer') {
      markOptions.defer = parsed.defer;
      markOptions.note = parsed.note;
    } else {
      markOptions.resolve = parsed.resolve;
    }

    const result = applyParityMark(markOptions);
    if (typeof io?.log === 'function') {
      const sanitizedResult = { ...result, ledgerPath: PARITY_LEDGER_FILENAME };
      io.log(
        parsed.json ? JSON.stringify(sanitizedResult, null, 2) : formatParityMarkReport(result),
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof ParityUsageError) {
      if (typeof io?.error === 'function') {
        io.error(`[parity-sync] 参数错误: ${err.message}`);
      }
      return err.exitCode;
    }
    if (err instanceof ParityRuntimeError) {
      if (typeof io?.error === 'function') {
        io.error(`[parity-sync] 执行失败: ${err.message}`);
      }
      return err.exitCode;
    }
    throw err;
  }
}

function resolveRealOrAbsPath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isDirectEntry(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = resolveRealOrAbsPath(fileURLToPath(importMetaUrl));
  const entryPath = resolveRealOrAbsPath(argv1);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectEntry(import.meta.url)) {
  process.exitCode = runParityCli();
}
