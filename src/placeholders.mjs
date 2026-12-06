import path from 'node:path';

import { ConfigMergeError } from './errors.mjs';

export const HOME_TEXT_EXTENSIONS = new Set(['.md', '.toml', '.yaml', '.yml', '.json', '.txt']);

const WORKER_SCRIPT_SUFFIX = '/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs';
const WRAPPER_SCRIPT_SUFFIX = '/.claude-mem/scripts/antigravity-hook-wrapper.mjs';
const DISTILL_SCRIPT_SUFFIX = '/.claude-mem/scripts/collect-personal-distill.mjs';
const PATH_RIGHT_BOUNDARY = `[\\\\/"'\\s),;>\`\\]}），。、；：】》”’！？]|$`;
const TOKEN_RIGHT_BOUNDARY = `["'\\s),;>\`\\]}），。、；：】》”’！？]|$`;
const NON_QUOTED_STOP_RE = /["'\s),;>`\]}），。、；：】》”’！？\r\n]/;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingSeparators(value) {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}/`;
  if (/^[\\/]+$/.test(value)) return '/';
  return value.replace(/[\\/]+$/, '');
}

function buildFlexiblePathPattern(rawPath) {
  const normalized = stripTrailingSeparators(toPosixPath(rawPath));
  return normalized
    .split('/')
    .map((segment) => escapeRegex(segment))
    .join('[\\\\/]');
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quoteIfHasSpace(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

function replaceLiteral(text, token, value) {
  return text.replaceAll(token, () => value);
}

function hasPathSeparator(value) {
  return value.includes('/') || value.includes('\\');
}

function isBareNodeCommand(value) {
  return /^node(?:\.exe)?$/i.test(value);
}

function isNodeExecutableName(value) {
  const normalized = stripTrailingSeparators(toPosixPath(value));
  const base = path.posix.basename(normalized);
  return /^node(?:js|\d+)?(?:\.(?:exe|cmd|bat))?$/i.test(base);
}

function findQuotedPathTailEnd(text, start, quoteLimit) {
  let cursor = start;
  while (cursor < quoteLimit) {
    const ch = text[cursor];
    if (ch === '\r' || ch === '\n') break;
    if (!/\s/.test(ch)) {
      cursor += 1;
      continue;
    }

    let afterSpaces = cursor;
    while (afterSpaces < quoteLimit && /[^\S\r\n]/.test(text[afterSpaces])) {
      afterSpaces += 1;
    }
    if (afterSpaces <= cursor || afterSpaces >= quoteLimit) break;

    const rest = text.slice(afterSpaces, quoteLimit);
    if (rest.startsWith('-') || /^\\[a-zA-Z]/.test(rest)) break;
    if (/^(?:[A-Za-z]:[\\/]|\\\\|\/\/|&&|\|\|)/.test(rest)) break;
    if (!/[\\/]/.test(rest)) break;

    const nextSpaceIdx = rest.search(/\s/);
    const firstWord = nextSpaceIdx === -1 ? rest : rest.slice(0, nextSpaceIdx);
    const afterFirstWord = nextSpaceIdx === -1 ? '' : rest.slice(nextSpaceIdx);
    if (!/[\\/]/.test(firstWord) && /\s(?:[A-Za-z]:[\\/]|\\\\|\/\/|&&|\|\|)/.test(afterFirstWord)) {
      break;
    }

    cursor = afterSpaces;
  }
  return cursor;
}

export function isHomeTextFile(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  const ext = path.posix.extname(toPosixPath(relativePath)).toLowerCase();
  return HOME_TEXT_EXTENSIONS.has(ext);
}

export function toPosixPath(value) {
  if (typeof value !== 'string') return '';
  const replaced = value.replaceAll('\\', '/');
  if (replaced.startsWith('//') && !replaced.startsWith('///')) {
    return `//${replaced.slice(2).replace(/\/{2,}/g, '/')}`;
  }
  return replaced.replace(/\/{2,}/g, '/');
}

export function normalizePlatformPath(platform, value) {
  if (platform === 'win32') {
    return path.win32.normalize(value);
  }
  return path.posix.normalize(toPosixPath(value));
}

export function renderCodexConfig(template, codexHome) {
  return replaceLiteral(template, '{{CODEX_HOME}}', toPosixPath(codexHome));
}

export function renderHomeText(text, { homeDir, platform }) {
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  void platform;
  return replaceLiteral(text, '{{HOME}}', posixHome);
}

export function desanitizeHomeText(text, { homeDir, platform }) {
  if (typeof text !== 'string' || !text || !homeDir) return text;
  const homePattern = buildFlexiblePathPattern(homeDir);
  const flags = platform === 'win32' ? 'gi' : 'g';
  const regex = new RegExp(`(?<![A-Za-z0-9_./\\\\-])(${homePattern})(?=${PATH_RIGHT_BOUNDARY})`, flags);
  const matches = [...text.matchAll(regex)];
  if (matches.length === 0) return text;

  let result = '';
  let lastIndex = 0;

  for (let idx = 0; idx < matches.length; idx += 1) {
    const match = matches[idx];
    const start = match.index;
    const end = start + match[0].length;
    if (start < lastIndex) continue;

    result += text.slice(lastIndex, start);
    result += '{{HOME}}';

    const nextMatchStart = idx + 1 < matches.length ? matches[idx + 1].index : text.length;
    const prevChar = start > 0 ? text[start - 1] : '';
    let nextIndex = end;

    if (end < nextMatchStart && (text[end] === '\\' || text[end] === '/')) {
      if (prevChar === '"' || prevChar === "'" || prevChar === '`') {
        const closingPos = text.indexOf(prevChar, end);
        const newlineIndex = text.slice(end, nextMatchStart).search(/[\r\n]/);
        const newlinePos = newlineIndex === -1 ? nextMatchStart : end + newlineIndex;
        const quoteLimit = Math.min(
          nextMatchStart,
          closingPos === -1 ? nextMatchStart : closingPos,
          newlinePos,
        );
        const tailEnd = findQuotedPathTailEnd(text, end, quoteLimit);
        result += text.slice(end, tailEnd).replaceAll('\\', '/');
        nextIndex = tailEnd;
      } else {
        let cursor = end;
        while (cursor < nextMatchStart && !NON_QUOTED_STOP_RE.test(text[cursor])) {
          cursor += 1;
        }
        result += text.slice(end, cursor).replaceAll('\\', '/');
        nextIndex = cursor;
      }
    }

    lastIndex = nextIndex;
  }

  result += text.slice(lastIndex);
  return result;
}

export function renderAntigravityMcpEntry(templateEntry, { homeDir, nodeBin, platform }) {
  const clone = structuredClone(templateEntry);
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixNode = stripTrailingSeparators(toPosixPath(nodeBin));

  if (typeof clone.command === 'string') {
    let replaced = replaceLiteral(clone.command, '{{NODE_BIN}}', posixNode);
    replaced = replaceLiteral(replaced, '{{HOME}}', posixHome);
    clone.command = normalizePlatformPath(platform, replaced);
  }

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      if (!arg.includes('{{NODE_BIN}}') && !arg.includes('{{HOME}}')) return arg;
      let replaced = replaceLiteral(arg, '{{NODE_BIN}}', posixNode);
      replaced = replaceLiteral(replaced, '{{HOME}}', posixHome);
      return normalizePlatformPath(platform, replaced);
    });
  }

  return clone;
}

function buildFullHomePathRegex(homeDir, platform) {
  const homePattern = buildFlexiblePathPattern(homeDir);
  return new RegExp(`^(${homePattern})(?=[\\\\/]|$)`, platform === 'win32' ? 'i' : '');
}

function desanitizeHomePathOrText(
  value,
  { homeDir, platform, fullPathRegex = homeDir ? buildFullHomePathRegex(homeDir, platform) : null },
) {
  if (typeof value !== 'string' || !value || !homeDir || !fullPathRegex) return value;
  const fullMatch = value.match(fullPathRegex);
  if (fullMatch) {
    const tail = value.slice(fullMatch[0].length).replaceAll('\\', '/');
    return `{{HOME}}${tail}`;
  }
  return desanitizeHomeText(value, { homeDir, platform });
}

export function desanitizeAntigravityMcpEntry(homeEntry, { homeDir, platform }) {
  const clone = structuredClone(homeEntry);
  const fullPathRegex = homeDir ? buildFullHomePathRegex(homeDir, platform) : null;

  if (typeof clone.command === 'string') {
    clone.command = '{{NODE_BIN}}';
  }
  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) =>
      desanitizeHomePathOrText(arg, { homeDir, platform, fullPathRegex }),
    );
  }
  return clone;
}

function mapHookCommands(entryObj, transformCommand) {
  const clone = structuredClone(entryObj);
  for (const value of Object.values(clone)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (!isPlainObject(item)) continue;
      if (typeof item.command === 'string') {
        item.command = transformCommand(item.command);
      }
      if (Array.isArray(item.hooks)) {
        for (const nested of item.hooks) {
          if (isPlainObject(nested) && typeof nested.command === 'string') {
            nested.command = transformCommand(nested.command);
          }
        }
      }
    }
  }
  return clone;
}

function requirePlaceholderValue(value, placeholder, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ConfigMergeError(`渲染 ${placeholder} 缺少非空 ${label}`);
  }
  return stripTrailingSeparators(toPosixPath(value));
}

function renderHookCommand(command, { homeDir, nodeBin, bunBin, platform } = {}) {
  const posixHome = command.includes('{{HOME}}')
    ? requirePlaceholderValue(homeDir, '{{HOME}}', 'homeDir')
    : '';
  const posixNode = command.includes('{{NODE_BIN}}')
    ? requirePlaceholderValue(nodeBin, '{{NODE_BIN}}', 'nodeBin')
    : '';
  const posixBun = command.includes('{{BUN_BIN}}')
    ? requirePlaceholderValue(bunBin, '{{BUN_BIN}}', 'bunBin')
    : '';

  return command.replace(/"([^"]+)"|(\{\{NODE_BIN\}\}|\{\{BUN_BIN\}\}|\{\{HOME\}\}[^\s"']*)/g, (full, quoted, bare) => {
    const inner = quoted ?? bare;
    if (!inner.includes('{{NODE_BIN}}') && !inner.includes('{{BUN_BIN}}') && !inner.includes('{{HOME}}')) {
      return full;
    }
    let replaced = replaceLiteral(inner, '{{NODE_BIN}}', posixNode);
    replaced = replaceLiteral(replaced, '{{BUN_BIN}}', posixBun);
    replaced = replaceLiteral(replaced, '{{HOME}}', posixHome);
    const normalized = normalizePlatformPath(platform, replaced);
    return `"${normalized}"`;
  });
}

function desanitizeHookCommand(command, { homeDir, platform }) {
  const homePattern = buildFlexiblePathPattern(homeDir);
  const wrapperSuffixPattern = buildFlexiblePathPattern(WRAPPER_SCRIPT_SUFFIX);
  const workerSuffixPattern = buildFlexiblePathPattern(WORKER_SCRIPT_SUFFIX);
  const flags = platform === 'win32' ? 'i' : '';

  const wrapperRegex = new RegExp(
    `^\\s*(.+?)\\s+("?${homePattern}${wrapperSuffixPattern}"?)\\s+(.+?)\\s+("?${homePattern}${workerSuffixPattern}"?)(\\s+.*)?$`,
    flags,
  );
  const wrapperMatch = command.match(wrapperRegex);
  if (wrapperMatch) {
    const rest = wrapperMatch[5] ? desanitizeHomeText(wrapperMatch[5], { homeDir, platform }) : '';
    return `"{{NODE_BIN}}" "{{HOME}}${WRAPPER_SCRIPT_SUFFIX}" "{{BUN_BIN}}" "{{HOME}}${WORKER_SCRIPT_SUFFIX}"${rest}`;
  }

  const anchoredRegex = new RegExp(
    `^\\s*(.+?)\\s+("?${homePattern}${workerSuffixPattern}"?)(\\s+.*)?$`,
    flags,
  );
  const anchoredMatch = command.match(anchoredRegex);
  if (anchoredMatch) {
    const rest = anchoredMatch[3] ? desanitizeHomeText(anchoredMatch[3], { homeDir, platform }) : '';
    return `"{{BUN_BIN}}" "{{HOME}}${WORKER_SCRIPT_SUFFIX}"${rest}`;
  }

  const trimmed = command.trim();
  const quotedFirst = trimmed.match(/^"([^"]+)"(.*)$/);
  if (quotedFirst) {
    const rest = desanitizeHomeText(quotedFirst[2], { homeDir, platform });
    return `"{{BUN_BIN}}"${rest}`;
  }

  const bareFirst = trimmed.match(/^(\S+)(.*)$/);
  if (bareFirst) {
    const rest = desanitizeHomeText(bareFirst[2], { homeDir, platform });
    return `"{{BUN_BIN}}"${rest}`;
  }

  return desanitizeHomeText(command, { homeDir, platform });
}

export function renderAntigravityHooksEntry(templateEntry, { homeDir, nodeBin, bunBin, platform } = {}) {
  return mapHookCommands(templateEntry, (command) =>
    renderHookCommand(command, { homeDir, nodeBin, bunBin, platform }),
  );
}

export function desanitizeAntigravityHooksEntry(homeEntry, { homeDir, platform }) {
  return mapHookCommands(homeEntry, (command) =>
    desanitizeHookCommand(command, { homeDir, platform }),
  );
}

function renderSidecarArgString(value, { posixHome, posixNode }) {
  const renderedScript = `${posixHome}${DISTILL_SCRIPT_SUFFIX}`;
  const quotedNode = quoteIfHasSpace(posixNode);
  const quotedScript = quoteIfHasSpace(renderedScript);

  let result = replaceLiteral(
    value,
    `{{NODE_BIN}} {{HOME}}${DISTILL_SCRIPT_SUFFIX}`,
    `${quotedNode} ${quotedScript}`,
  );
  result = replaceLiteral(result, '{{NODE_BIN}}', posixNode);
  result = replaceLiteral(result, '{{HOME}}', posixHome);
  return result;
}

function stripOuterQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractTrailingExecutableCandidate(prefix) {
  const trimmed = prefix.trimEnd();
  if (!trimmed) return null;

  if (trimmed.endsWith('"')) {
    const openIdx = trimmed.lastIndexOf('"', trimmed.length - 2);
    if (openIdx >= 0) {
      const inner = trimmed.slice(openIdx + 1, -1).trim();
      if (inner && !/[`\r\n]/.test(inner) && isNodeExecutableName(inner)) {
        return inner;
      }
    }
    return null;
  }

  const bareMatch = trimmed.match(/(?:^|[\s`\-:;（(：])(node(?:\.exe)?)$/i);
  if (bareMatch) return bareMatch[1];

  const winStarts = [...trimmed.matchAll(/(?:^|[\s`\-:;（(：])([A-Za-z]:[\\/])/g)];
  if (winStarts.length > 0) {
    const last = winStarts[winStarts.length - 1];
    const startIdx = last.index + last[0].length - last[1].length;
    const candidate = trimmed.slice(startIdx).trim();
    if (!/[\r\n`"'()）），。；：]/.test(candidate) && isNodeExecutableName(candidate)) {
      return candidate;
    }
  }

  const uncStarts = [...trimmed.matchAll(/(?:^|[\s`\-:;（(：])((?:\\\\|\/\/))/g)];
  if (uncStarts.length > 0) {
    const last = uncStarts[uncStarts.length - 1];
    const startIdx = last.index + last[0].length - last[1].length;
    const candidate = trimmed.slice(startIdx).trim();
    if (!/[\r\n`"'()）），。；：]/.test(candidate) && isNodeExecutableName(candidate)) {
      return candidate;
    }
  }

  const posixAbsMatch = trimmed.match(/(?:^|[\s`\-:;（(：])(\/[^\r\n`"'()\s]+)$/);
  if (posixAbsMatch) {
    const candidate = posixAbsMatch[1].trim();
    if (isNodeExecutableName(candidate)) return candidate;
  }

  return null;
}

function addSidecarCandidate(rawCandidate, pathCandidates, bareCandidates) {
  const cleaned = stripOuterQuotes(rawCandidate);
  if (!cleaned) return;
  if (hasPathSeparator(cleaned)) {
    pathCandidates.add(stripTrailingSeparators(toPosixPath(cleaned)));
  } else if (isBareNodeCommand(cleaned)) {
    bareCandidates.add(cleaned);
  }
}

function normalizeComparableCommand(value, platform) {
  if (typeof value !== 'string') return '';
  const cleaned = stripOuterQuotes(value).trim();
  if (!cleaned) return '';
  const normalized = stripTrailingSeparators(toPosixPath(cleaned));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSidecarNodeCommand(rawCommand, { nodeBin, platform } = {}) {
  if (typeof rawCommand !== 'string') return false;
  const cmd = stripOuterQuotes(rawCommand).trim();
  if (!cmd) return false;
  if (isBareNodeCommand(cmd) || isNodeExecutableName(cmd)) return true;
  const normalizedCmd = normalizeComparableCommand(cmd, platform);
  const normalizedNodeBin = normalizeComparableCommand(nodeBin, platform);
  return Boolean(normalizedNodeBin) && normalizedCmd === normalizedNodeBin;
}

function buildSidecarLineScriptRegex(homeDir, platform) {
  const suffixPattern = buildFlexiblePathPattern(DISTILL_SCRIPT_SUFFIX);
  const homePattern = buildFlexiblePathPattern(homeDir);
  const flags = platform === 'win32' ? 'i' : '';
  return new RegExp(
    `^(.*?)\\s+("?${homePattern}${suffixPattern}"?)(?:[\\s\`"'),;>]|$)`,
    flags,
  );
}

function collectSidecarTextLineCandidates(text, lineScriptRegex, pathCandidates, bareCandidates) {
  if (typeof text !== 'string' || !text) return;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(lineScriptRegex);
    if (!match) continue;
    const candidate = extractTrailingExecutableCandidate(match[1]);
    if (candidate) {
      addSidecarCandidate(candidate, pathCandidates, bareCandidates);
    }
  }
}

function finalizeSidecarCandidates(pathCandidates, bareCandidates, nodeBin) {
  if (typeof nodeBin === 'string' && nodeBin.trim()) {
    addSidecarCandidate(nodeBin.trim(), pathCandidates, bareCandidates);
  }

  return {
    pathCandidates: [...pathCandidates].sort((a, b) => b.length - a.length),
    bareCandidates: [...bareCandidates].sort((a, b) => b.length - a.length),
  };
}

function collectSidecarNodeCandidates(homeObj, { homeDir, nodeBin, platform }) {
  const pathCandidates = new Set();
  const bareCandidates = new Set();
  const suffixPattern = buildFlexiblePathPattern(DISTILL_SCRIPT_SUFFIX);
  const homePattern = buildFlexiblePathPattern(homeDir);
  const flags = platform === 'win32' ? 'i' : '';

  const accessGrantRegex = new RegExp(
    `^command\\((.+?)\\s+("?${homePattern}${suffixPattern}"?)\\)$`,
    flags,
  );
  const lineScriptRegex = buildSidecarLineScriptRegex(homeDir, platform);

  if (typeof homeObj?.command === 'string' && isSidecarNodeCommand(homeObj.command, { nodeBin, platform })) {
    addSidecarCandidate(homeObj.command, pathCandidates, bareCandidates);
  }

  const grants = homeObj?.agent_permissions?.access_grants;
  if (Array.isArray(grants)) {
    for (const grant of grants) {
      if (typeof grant !== 'string') continue;
      const match = grant.match(accessGrantRegex);
      if (match) {
        addSidecarCandidate(match[1], pathCandidates, bareCandidates);
      }
    }
  }

  if (Array.isArray(homeObj?.args)) {
    for (const arg of homeObj.args) {
      collectSidecarTextLineCandidates(arg, lineScriptRegex, pathCandidates, bareCandidates);
    }
  }

  return finalizeSidecarCandidates(pathCandidates, bareCandidates, nodeBin);
}

function desanitizeSidecarText(value, { pathCandidates, bareCandidates, homeDir, platform, isArgText }) {
  const flags = platform === 'win32' ? 'gi' : 'g';
  const homePattern = buildFlexiblePathPattern(homeDir);
  const suffixPattern = buildFlexiblePathPattern(DISTILL_SCRIPT_SUFFIX);
  let result = value;

  for (const candidate of pathCandidates) {
    const candidatePattern = buildFlexiblePathPattern(candidate);
    if (isArgText) {
      const quotedRegex = new RegExp(`"${candidatePattern}"`, flags);
      result = result.replace(quotedRegex, () => '{{NODE_BIN}}');
    }
    const bareRegex = new RegExp(`(?<![A-Za-z0-9_./\\\\-])(${candidatePattern})(?=${TOKEN_RIGHT_BOUNDARY})`, flags);
    result = result.replace(bareRegex, () => '{{NODE_BIN}}');
  }

  for (const bare of bareCandidates) {
    const barePattern = escapeRegex(bare);
    if (isArgText) {
      const anchoredArgBareRegex = new RegExp(
        `(?<![A-Za-z0-9_./\\\\-])(${barePattern})(\\s+"?${homePattern}${suffixPattern}"?)`,
        flags,
      );
      result = result.replace(anchoredArgBareRegex, (_full, _cmd, scriptPart) => `{{NODE_BIN}}${scriptPart}`);
    } else {
      const anchoredGrantBareRegex = new RegExp(
        `^command\\((${barePattern})(\\s+"?${homePattern}${suffixPattern}"?\\))$`,
        platform === 'win32' ? 'i' : '',
      );
      result = result.replace(anchoredGrantBareRegex, (_full, _cmd, tail) => `command({{NODE_BIN}}${tail}`);
    }
  }

  if (isArgText) {
    const quotedScriptRegex = new RegExp(`"(${homePattern}${suffixPattern})"`, flags);
    result = result.replace(quotedScriptRegex, () => `{{HOME}}${DISTILL_SCRIPT_SUFFIX}`);
  }

  return desanitizeHomeText(result, { homeDir, platform });
}

export function renderSidecarConfig(templateObj, { homeDir, nodeBin, platform }) {
  const clone = structuredClone(templateObj);
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixNode = stripTrailingSeparators(toPosixPath(nodeBin));

  if (
    typeof clone.command === 'string' &&
    (clone.command.includes('{{NODE_BIN}}') || clone.command.includes('{{HOME}}'))
  ) {
    let replaced = replaceLiteral(clone.command, '{{NODE_BIN}}', posixNode);
    replaced = replaceLiteral(replaced, '{{HOME}}', posixHome);
    clone.command = normalizePlatformPath(platform, replaced);
  }

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) =>
      typeof arg === 'string' ? renderSidecarArgString(arg, { posixHome, posixNode }) : arg,
    );
  }

  if (Array.isArray(clone.agent_permissions?.access_grants)) {
    clone.agent_permissions.access_grants = clone.agent_permissions.access_grants.map((grant) => {
      if (typeof grant !== 'string') return grant;
      let replaced = replaceLiteral(grant, '{{NODE_BIN}}', posixNode);
      replaced = replaceLiteral(replaced, '{{HOME}}', posixHome);
      return replaced;
    });
  }

  return clone;
}

export function desanitizeSidecarConfig(homeObj, { homeDir, nodeBin, platform }) {
  const clone = structuredClone(homeObj);
  const { pathCandidates, bareCandidates } = collectSidecarNodeCandidates(clone, {
    homeDir,
    nodeBin,
    platform,
  });

  if (typeof clone.command === 'string') {
    if (isSidecarNodeCommand(clone.command, { nodeBin, platform })) {
      clone.command = '{{NODE_BIN}}';
    } else {
      clone.command = desanitizeHomePathOrText(clone.command, { homeDir, platform });
    }
  }

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) =>
      typeof arg === 'string'
        ? desanitizeSidecarText(arg, { pathCandidates, bareCandidates, homeDir, platform, isArgText: true })
        : arg,
    );
  }

  if (Array.isArray(clone.agent_permissions?.access_grants)) {
    clone.agent_permissions.access_grants = clone.agent_permissions.access_grants.map((grant) =>
      typeof grant === 'string'
        ? desanitizeSidecarText(grant, { pathCandidates, bareCandidates, homeDir, platform, isArgText: false })
        : grant,
    );
  }

  return clone;
}

export function renderSidecarPrompt(templateText, { homeDir, nodeBin, platform }) {
  if (typeof templateText !== 'string' || !templateText) return templateText;
  void platform;
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixNode = stripTrailingSeparators(toPosixPath(nodeBin));
  return renderSidecarArgString(templateText, { posixHome, posixNode });
}

export function desanitizeSidecarPrompt(homeText, { homeDir, nodeBin, platform }) {
  if (typeof homeText !== 'string' || !homeText || !homeDir) return homeText;
  const pathCandidates = new Set();
  const bareCandidates = new Set();
  const lineScriptRegex = buildSidecarLineScriptRegex(homeDir, platform);
  collectSidecarTextLineCandidates(homeText, lineScriptRegex, pathCandidates, bareCandidates);
  const { pathCandidates: sortedPaths, bareCandidates: sortedBares } = finalizeSidecarCandidates(
    pathCandidates,
    bareCandidates,
    nodeBin,
  );
  return desanitizeSidecarText(homeText, {
    pathCandidates: sortedPaths,
    bareCandidates: sortedBares,
    homeDir,
    platform,
    isArgText: true,
  });
}
