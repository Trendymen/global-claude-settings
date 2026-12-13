import path from 'node:path';

import { ConfigMergeError } from './errors.mjs';
import { toPosixPath } from './placeholders.mjs';

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const HOOK_GROUP_NAME_RE = /^hooks\.([^.]+)$/;
const SHELL_META_RE = /[|&;`<>\r\n]/;

function throwTomlError(detail, filePath, lineNo) {
  const target = filePath || '<toml>';
  const loc = typeof lineNo === 'number' ? ` (第 ${lineNo} 行)` : '';
  throw new ConfigMergeError(`TOML 格式错误${loc}，${detail}: ${target}`);
}

function isHorizontalSpace(ch) {
  return ch === ' ' || ch === '\t';
}

function skipHorizontalSpace(text, startIdx) {
  let idx = startIdx;
  while (idx < text.length && isHorizontalSpace(text[idx])) {
    idx += 1;
  }
  return idx;
}

function formatCanonicalSegment(segment) {
  return BARE_KEY_RE.test(segment) ? segment : JSON.stringify(segment);
}

function formatCanonicalPath(segments) {
  return segments.map(formatCanonicalSegment).join('.');
}

function decodeBasicEscape(text, idx, filePath, lineNo) {
  if (idx >= text.length) {
    throwTomlError('字符串转义未结束', filePath, lineNo);
  }
  const ch = text[idx];
  switch (ch) {
    case '"':
      return { value: '"', nextIdx: idx + 1 };
    case '\\':
      return { value: '\\', nextIdx: idx + 1 };
    case 'b':
      return { value: '\b', nextIdx: idx + 1 };
    case 't':
      return { value: '\t', nextIdx: idx + 1 };
    case 'n':
      return { value: '\n', nextIdx: idx + 1 };
    case 'f':
      return { value: '\f', nextIdx: idx + 1 };
    case 'r':
      return { value: '\r', nextIdx: idx + 1 };
    case 'u': {
      const hex = text.slice(idx + 1, idx + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throwTomlError('无效的 \\u 转义序列', filePath, lineNo);
      }
      return { value: String.fromCodePoint(parseInt(hex, 16)), nextIdx: idx + 5 };
    }
    case 'U': {
      const hex = text.slice(idx + 1, idx + 9);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
        throwTomlError('无效的 \\U 转义序列', filePath, lineNo);
      }
      const codePoint = parseInt(hex, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        throwTomlError('无效的 Unicode 码点', filePath, lineNo);
      }
      return { value: String.fromCodePoint(codePoint), nextIdx: idx + 9 };
    }
    default:
      throwTomlError('不支持的字符串转义序列', filePath, lineNo);
  }
}

function readSingleBasicString(text, startIdx, filePath, lineNo) {
  let idx = startIdx + 1;
  let value = '';
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '\r' || ch === '\n') {
      throwTomlError('单行双引号字符串未闭合', filePath, lineNo);
    }
    if (ch === '"') {
      return { value, nextIdx: idx + 1 };
    }
    if (ch === '\\') {
      const decoded = decodeBasicEscape(text, idx + 1, filePath, lineNo);
      value += decoded.value;
      idx = decoded.nextIdx;
      continue;
    }
    value += ch;
    idx += 1;
  }
  throwTomlError('单行双引号字符串未闭合', filePath, lineNo);
}

function readSingleLiteralString(text, startIdx, filePath, lineNo) {
  let idx = startIdx + 1;
  let value = '';
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '\r' || ch === '\n') {
      throwTomlError('单行单引号字符串未闭合', filePath, lineNo);
    }
    if (ch === "'") {
      return { value, nextIdx: idx + 1 };
    }
    value += ch;
    idx += 1;
  }
  throwTomlError('单行单引号字符串未闭合', filePath, lineNo);
}

function readKeyPath(line, startIdx, filePath, lineNo) {
  let idx = skipHorizontalSpace(line, startIdx);
  const segments = [];

  while (idx < line.length) {
    const ch = line[idx];
    if (ch === '"') {
      const parsed = readSingleBasicString(line, idx, filePath, lineNo);
      segments.push(parsed.value);
      idx = parsed.nextIdx;
    } else if (ch === "'") {
      const parsed = readSingleLiteralString(line, idx, filePath, lineNo);
      segments.push(parsed.value);
      idx = parsed.nextIdx;
    } else {
      const start = idx;
      while (idx < line.length && /[A-Za-z0-9_-]/.test(line[idx])) {
        idx += 1;
      }
      if (idx === start) {
        throwTomlError('键名或表名无效', filePath, lineNo);
      }
      segments.push(line.slice(start, idx));
    }

    idx = skipHorizontalSpace(line, idx);
    if (idx < line.length && line[idx] === '.') {
      idx = skipHorizontalSpace(line, idx + 1);
      if (idx >= line.length) {
        throwTomlError('点分键名结尾缺少子段', filePath, lineNo);
      }
      continue;
    }
    break;
  }

  if (segments.length === 0) {
    throwTomlError('键名或表名不能为空', filePath, lineNo);
  }

  return {
    segments,
    canonicalName: formatCanonicalPath(segments),
    nextIdx: idx,
  };
}

function parseTableHeader(line, startIdx, filePath, lineNo) {
  const isArrayTable = line.startsWith('[[', startIdx);
  const openLen = isArrayTable ? 2 : 1;
  const closeToken = isArrayTable ? ']]' : ']';

  const { canonicalName, nextIdx } = readKeyPath(line, startIdx + openLen, filePath, lineNo);
  const afterKey = skipHorizontalSpace(line, nextIdx);
  if (!line.startsWith(closeToken, afterKey)) {
    throwTomlError('表头括号未正确闭合', filePath, lineNo);
  }

  const afterClose = skipHorizontalSpace(line, afterKey + closeToken.length);
  if (afterClose < line.length && line[afterClose] !== '#') {
    throwTomlError('表头后存在非法字符', filePath, lineNo);
  }

  return {
    kind: isArrayTable ? 'array-table' : 'table',
    name: canonicalName,
    rawHeader: line,
  };
}

function countConsecutiveChars(text, startIdx, targetChar) {
  let idx = startIdx;
  while (idx < text.length && text[idx] === targetChar) {
    idx += 1;
  }
  return idx - startIdx;
}

// 扫描一行键值内容并更新多行引号与括号深度状态
function scanValueLine(line, startIdx, state, filePath, lineNo) {
  let idx = startIdx;
  while (idx < line.length) {
    if (state.multilineQuote === '"""') {
      const ch = line[idx];
      if (ch === '\\') {
        const afterSlash = skipHorizontalSpace(line, idx + 1);
        if (afterSlash >= line.length) {
          return;
        }
        idx += 2;
        continue;
      }
      if (ch === '"') {
        const run = countConsecutiveChars(line, idx, '"');
        if (run >= 6) {
          throwTomlError('多行双引号字符串结尾引号过多', filePath, lineNo);
        }
        if (run >= 3) {
          state.multilineQuote = null;
        }
        idx += run;
        continue;
      }
      idx += 1;
      continue;
    }

    if (state.multilineQuote === "'''") {
      if (line[idx] === "'") {
        const run = countConsecutiveChars(line, idx, "'");
        if (run >= 6) {
          throwTomlError('多行单引号字符串结尾引号过多', filePath, lineNo);
        }
        if (run >= 3) {
          state.multilineQuote = null;
        }
        idx += run;
        continue;
      }
      idx += 1;
      continue;
    }

    const ch = line[idx];
    if (ch === '#') {
      return;
    }
    if (line.startsWith('"""', idx)) {
      state.multilineQuote = '"""';
      idx += 3;
      continue;
    }
    if (line.startsWith("'''", idx)) {
      state.multilineQuote = "'''";
      idx += 3;
      continue;
    }
    if (ch === '"') {
      const parsed = readSingleBasicString(line, idx, filePath, lineNo);
      idx = parsed.nextIdx;
      continue;
    }
    if (ch === "'") {
      const parsed = readSingleLiteralString(line, idx, filePath, lineNo);
      idx = parsed.nextIdx;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth += 1;
      idx += 1;
      continue;
    }
    if (ch === ']') {
      state.bracketDepth -= 1;
      if (state.bracketDepth < 0) {
        throwTomlError('存在多余的右方括号', filePath, lineNo);
      }
      idx += 1;
      continue;
    }
    if (ch === '{') {
      state.braceDepth += 1;
      idx += 1;
      continue;
    }
    if (ch === '}') {
      state.braceDepth -= 1;
      if (state.braceDepth < 0) {
        throwTomlError('存在多余的右花括号', filePath, lineNo);
      }
      idx += 1;
      continue;
    }
    idx += 1;
  }

  if (state.multilineQuote === null && state.bracketDepth === 0 && state.braceDepth !== 0) {
    throwTomlError('内联表未在当前行闭合', filePath, lineNo);
  }
}

function splitLinesPreservingTrailingFlag(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  if (raw.length === 0) {
    return { allLines: [], eol, hasTrailingNewline: false };
  }
  if (raw.endsWith('\r\n')) {
    const body = raw.slice(0, -2);
    return {
      allLines: body.length === 0 ? [] : body.split(/\r?\n/),
      eol,
      hasTrailingNewline: true,
    };
  }
  if (raw.endsWith('\n')) {
    const body = raw.slice(0, -1);
    return {
      allLines: body.length === 0 ? [] : body.split(/\r?\n/),
      eol,
      hasTrailingNewline: true,
    };
  }
  return {
    allLines: raw.split(/\r?\n/),
    eol,
    hasTrailingNewline: false,
  };
}

function parseTomlDocument(raw, filePath = '<toml>') {
  if (typeof raw !== 'string') {
    throw new ConfigMergeError(`TOML 内容必须是字符串: ${filePath}`);
  }

  const { allLines, eol, hasTrailingNewline } = splitLinesPreservingTrailingFlag(raw);
  const headerLines = [];
  const blocks = [];
  const state = { multilineQuote: null, bracketDepth: 0, braceDepth: 0 };
  let currentBlock = null;

  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i];
    const lineNo = i + 1;
    const targetLines = currentBlock ? currentBlock.lines : headerLines;

    if (state.multilineQuote !== null || state.bracketDepth > 0 || state.braceDepth > 0) {
      targetLines.push(line);
      scanValueLine(line, 0, state, filePath, lineNo);
      continue;
    }

    const firstNonSpace = skipHorizontalSpace(line, 0);
    if (firstNonSpace >= line.length || line[firstNonSpace] === '#') {
      targetLines.push(line);
      continue;
    }

    if (line[firstNonSpace] === '[') {
      const header = parseTableHeader(line, firstNonSpace, filePath, lineNo);
      currentBlock = {
        kind: header.kind,
        name: header.name,
        rawHeader: header.rawHeader,
        lines: [],
      };
      blocks.push(currentBlock);
      continue;
    }

    const { nextIdx } = readKeyPath(line, firstNonSpace, filePath, lineNo);
    const eqIdx = skipHorizontalSpace(line, nextIdx);
    if (eqIdx >= line.length || line[eqIdx] !== '=') {
      throwTomlError('键值行缺少等号', filePath, lineNo);
    }

    const valueStart = skipHorizontalSpace(line, eqIdx + 1);
    if (valueStart >= line.length || line[valueStart] === '#') {
      throwTomlError('键值行缺少赋值内容', filePath, lineNo);
    }

    targetLines.push(line);
    scanValueLine(line, valueStart, state, filePath, lineNo);
  }

  if (state.multilineQuote !== null) {
    throwTomlError('多行字符串未闭合', filePath);
  }
  if (state.bracketDepth !== 0) {
    throwTomlError('数组括号未闭合', filePath);
  }
  if (state.braceDepth !== 0) {
    throwTomlError('内联表括号未闭合', filePath);
  }

  return { headerLines, blocks, eol, hasTrailingNewline };
}

function serializeTomlDocument(doc) {
  const lines = [...doc.headerLines];
  for (const block of doc.blocks) {
    lines.push(block.rawHeader, ...block.lines);
  }
  if (lines.length === 0) {
    return doc.hasTrailingNewline ? doc.eol : '';
  }
  return `${lines.join(doc.eol)}${doc.hasTrailingNewline ? doc.eol : ''}`;
}

function skipWsAndComments(text, startIdx) {
  let idx = startIdx;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      idx += 1;
      continue;
    }
    if (ch === '#') {
      while (idx < text.length && text[idx] !== '\n') {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return idx;
}

function readMultilineBasicString(text, startIdx, filePath) {
  let idx = startIdx + 3;
  if (text.startsWith('\r\n', idx)) {
    idx += 2;
  } else if (text[idx] === '\n') {
    idx += 1;
  }

  let value = '';
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '\\') {
      const afterWs = skipHorizontalSpace(text, idx + 1);
      if (text[afterWs] === '\n' || text.startsWith('\r\n', afterWs)) {
        idx = afterWs;
        while (idx < text.length && (text[idx] === ' ' || text[idx] === '\t' || text[idx] === '\r' || text[idx] === '\n')) {
          idx += 1;
        }
        continue;
      }
      const decoded = decodeBasicEscape(text, idx + 1, filePath);
      value += decoded.value;
      idx = decoded.nextIdx;
      continue;
    }
    if (ch === '"') {
      const run = countConsecutiveChars(text, idx, '"');
      if (run >= 6) {
        throwTomlError('多行双引号字符串结尾引号过多', filePath);
      }
      if (run >= 3) {
        value += '"'.repeat(run - 3);
        return { value, nextIdx: idx + run };
      }
      value += '"'.repeat(run);
      idx += run;
      continue;
    }
    value += ch;
    idx += 1;
  }
  throwTomlError('多行双引号字符串未闭合', filePath);
}

function readMultilineLiteralString(text, startIdx, filePath) {
  let idx = startIdx + 3;
  if (text.startsWith('\r\n', idx)) {
    idx += 2;
  } else if (text[idx] === '\n') {
    idx += 1;
  }

  let value = '';
  while (idx < text.length) {
    if (text[idx] === "'") {
      const run = countConsecutiveChars(text, idx, "'");
      if (run >= 6) {
        throwTomlError('多行单引号字符串结尾引号过多', filePath);
      }
      if (run >= 3) {
        value += "'".repeat(run - 3);
        return { value, nextIdx: idx + run };
      }
      value += "'".repeat(run);
      idx += run;
      continue;
    }
    value += text[idx];
    idx += 1;
  }
  throwTomlError('多行单引号字符串未闭合', filePath);
}

function parseScalarToken(token) {
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (/^[+-]?(?:inf|nan)$/.test(token)) {
    if (token.endsWith('nan')) return Number.NaN;
    return token.startsWith('-') ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  }
  if (/^0x[0-9a-fA-F_]+$/.test(token)) {
    return parseInt(token.slice(2).replaceAll('_', ''), 16);
  }
  if (/^0o[0-7_]+$/.test(token)) {
    return parseInt(token.slice(2).replaceAll('_', ''), 8);
  }
  if (/^0b[01_]+$/.test(token)) {
    return parseInt(token.slice(2).replaceAll('_', ''), 2);
  }
  if (/^[+-]?\d[\d_]*$/.test(token)) {
    return Number(token.replaceAll('_', ''));
  }
  if (/^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?$/.test(token)) {
    return Number(token.replaceAll('_', ''));
  }
  return { __tomlRaw: token };
}

function parseValueAt(text, startIdx, filePath) {
  const idx = skipWsAndComments(text, startIdx);
  if (idx >= text.length) {
    throwTomlError('缺少值表达式', filePath);
  }

  if (text.startsWith('"""', idx)) {
    return readMultilineBasicString(text, idx, filePath);
  }
  if (text.startsWith("'''", idx)) {
    return readMultilineLiteralString(text, idx, filePath);
  }
  if (text[idx] === '"') {
    return readSingleBasicString(text, idx, filePath);
  }
  if (text[idx] === "'") {
    return readSingleLiteralString(text, idx, filePath);
  }
  if (text[idx] === '[') {
    const items = [];
    let cursor = skipWsAndComments(text, idx + 1);
    while (cursor < text.length && text[cursor] !== ']') {
      const item = parseValueAt(text, cursor, filePath);
      items.push(item.value);
      cursor = skipWsAndComments(text, item.nextIdx);
      if (text[cursor] === ',') {
        cursor = skipWsAndComments(text, cursor + 1);
        continue;
      }
      if (text[cursor] !== ']') {
        throwTomlError('数组元素之间缺少逗号', filePath);
      }
    }
    if (text[cursor] !== ']') {
      throwTomlError('数组括号未闭合', filePath);
    }
    return { value: items, nextIdx: cursor + 1 };
  }
  if (text[idx] === '{') {
    const table = Object.create(null);
    let cursor = skipHorizontalSpace(text, idx + 1);
    while (cursor < text.length && text[cursor] !== '}') {
      const keyRes = readKeyPath(text, cursor, filePath);
      cursor = skipHorizontalSpace(text, keyRes.nextIdx);
      if (text[cursor] !== '=') {
        throwTomlError('内联表键值缺少等号', filePath);
      }
      const valRes = parseValueAt(text, cursor + 1, filePath);
      table[keyRes.canonicalName] = valRes.value;
      cursor = skipHorizontalSpace(text, valRes.nextIdx);
      if (text[cursor] === ',') {
        cursor = skipHorizontalSpace(text, cursor + 1);
        continue;
      }
      if (text[cursor] !== '}') {
        throwTomlError('内联表项之间缺少逗号', filePath);
      }
    }
    if (text[cursor] !== '}') {
      throwTomlError('内联表括号未闭合', filePath);
    }
    return { value: table, nextIdx: cursor + 1 };
  }

  let end = idx;
  while (end < text.length && !/[,\]}#\r\n]/.test(text[end])) {
    end += 1;
  }
  const rawToken = text.slice(idx, end).trim();
  return { value: parseScalarToken(rawToken), nextIdx: end };
}

function parseTomlValue(rawValueText, filePath) {
  try {
    const { value, nextIdx } = parseValueAt(rawValueText, 0, filePath);
    const tail = skipWsAndComments(rawValueText, nextIdx);
    if (tail === rawValueText.length) {
      return value;
    }
  } catch {
    // 非标准字面量回退到去空白原文比对
  }
  return { __tomlRaw: rawValueText.trim() };
}

function deepEqualTomlValues(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualTomlValues(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key)) return false;
      if (!deepEqualTomlValues(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function parseBlockEntries(lines, filePath) {
  const entries = [];
  const state = { multilineQuote: null, bracketDepth: 0, braceDepth: 0 };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const firstNonSpace = skipHorizontalSpace(line, 0);
    if (firstNonSpace >= line.length || line[firstNonSpace] === '#') {
      i += 1;
      continue;
    }

    const { canonicalName, nextIdx } = readKeyPath(line, firstNonSpace, filePath);
    const eqIdx = skipHorizontalSpace(line, nextIdx);
    const valueStart = skipHorizontalSpace(line, eqIdx + 1);
    const startLine = i;
    scanValueLine(line, valueStart, state, filePath);

    const valueChunks = [line.slice(valueStart)];
    while (state.multilineQuote !== null || state.bracketDepth > 0 || state.braceDepth > 0) {
      i += 1;
      if (i >= lines.length) {
        throwTomlError('多行值结构未闭合', filePath);
      }
      const contLine = lines[i];
      valueChunks.push(contLine);
      scanValueLine(contLine, 0, state, filePath);
    }

    const endLine = i;
    const rawValueText = valueChunks.join('\n');
    entries.push({
      key: canonicalName,
      startLine,
      endLine,
      rawLines: lines.slice(startLine, endLine + 1),
      parsedValue: parseTomlValue(rawValueText, filePath),
    });
    i += 1;
  }

  return entries;
}

function buildEntryMap(entries) {
  const map = new Map();
  for (const entry of entries) {
    map.set(entry.key, entry);
  }
  return map;
}

function findTableBlock(blocks, tableName) {
  return blocks.find((block) => block.kind === 'table' && block.name === tableName) ?? null;
}

function trimTrailingEmptyLines(lines) {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end -= 1;
  }
  return lines.slice(0, end);
}

function splitBlockContentAndTrailing(block, filePath) {
  const entries = parseBlockEntries(block.lines, filePath);
  if (entries.length === 0) {
    return { contentLines: [], trailingLines: [...block.lines] };
  }
  const lastEnd = entries[entries.length - 1].endLine;
  return {
    contentLines: block.lines.slice(0, lastEnd + 1),
    trailingLines: block.lines.slice(lastEnd + 1),
  };
}

function ensureTrailingBlankLineBeforeAppend(doc) {
  if (doc.blocks.length > 0) {
    const lastBlock = doc.blocks[doc.blocks.length - 1];
    if (lastBlock.lines.length === 0 || lastBlock.lines[lastBlock.lines.length - 1] !== '') {
      lastBlock.lines.push('');
    }
    return;
  }
  if (doc.headerLines.length > 0 && doc.headerLines[doc.headerLines.length - 1] !== '') {
    doc.headerLines.push('');
  }
}

function tokenizeHookCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (SHELL_META_RE.test(command) || command.includes('$(')) return null;

  const tokens = [];
  let idx = 0;

  while (idx < command.length) {
    while (idx < command.length && isHorizontalSpace(command[idx])) {
      idx += 1;
    }
    if (idx >= command.length) break;

    let token = '';
    while (idx < command.length && !isHorizontalSpace(command[idx])) {
      const ch = command[idx];
      if (ch === '"') {
        idx += 1;
        let closed = false;
        while (idx < command.length) {
          if (command[idx] === '\\' && idx + 1 < command.length) {
            const nextCh = command[idx + 1];
            if (nextCh === '"' || nextCh === '\\') {
              token += nextCh;
              idx += 2;
              continue;
            }
          }
          if (command[idx] === '"') {
            closed = true;
            idx += 1;
            break;
          }
          token += command[idx];
          idx += 1;
        }
        if (!closed) return null;
        continue;
      }

      if (ch === "'") {
        idx += 1;
        let closed = false;
        while (idx < command.length) {
          if (command[idx] === "'") {
            closed = true;
            idx += 1;
            break;
          }
          token += command[idx];
          idx += 1;
        }
        if (!closed) return null;
        continue;
      }

      token += ch;
      idx += 1;
    }

    tokens.push(token);
  }

  return tokens;
}

function normalizeComparablePosixPath(rawPath) {
  let posix = toPosixPath(rawPath.trim());
  if (/^[A-Za-z]:\//.test(posix)) {
    posix = `${posix.slice(0, 2)}${path.posix.normalize(posix.slice(2))}`;
  } else if (posix.startsWith('//') && !posix.startsWith('///')) {
    const rest = path.posix.normalize(posix.slice(2)).replace(/^\/+/, '');
    posix = `//${rest}`;
  } else {
    posix = path.posix.normalize(posix);
  }
  return posix.replace(/\/+$/, '').toLowerCase();
}

function isManagedHookCommand(command, codexHome) {
  if (typeof codexHome !== 'string' || !codexHome.trim()) return false;
  const tokens = tokenizeHookCommand(command);
  if (!tokens || tokens.length < 2) return false;
  if (!/^node(?:\.exe)?$/i.test(tokens[0])) return false;

  const normalizedHome = normalizeComparablePosixPath(codexHome);
  const hooksPrefix = `${normalizedHome}/hooks/`;
  const normalizedScript = normalizeComparablePosixPath(tokens[1]);
  if (!normalizedScript.startsWith(hooksPrefix)) return false;

  const relativeName = normalizedScript.slice(hooksPrefix.length);
  return relativeName.length > 4 && !relativeName.includes('/') && relativeName.endsWith('.mjs');
}

function extractHookGroups(blocks, codexHome, filePath) {
  const groups = [];
  let idx = 0;

  while (idx < blocks.length) {
    const block = blocks[idx];
    const match = block.kind === 'array-table' ? block.name.match(HOOK_GROUP_NAME_RE) : null;
    if (!match || match[1] === 'state') {
      idx += 1;
      continue;
    }

    const event = match[1];
    const childName = `hooks.${event}.hooks`;
    const hookBlocks = [];
    let cursor = idx + 1;
    while (
      cursor < blocks.length &&
      blocks[cursor].kind === 'array-table' &&
      blocks[cursor].name === childName
    ) {
      hookBlocks.push(blocks[cursor]);
      cursor += 1;
    }

    const managed =
      hookBlocks.length > 0 &&
      hookBlocks.every((hookBlock) => {
        const entryMap = buildEntryMap(parseBlockEntries(hookBlock.lines, filePath));
        const cmdEntry = entryMap.get('command');
        return cmdEntry !== undefined && isManagedHookCommand(cmdEntry.parsedValue, codexHome);
      });

    groups.push({
      event,
      startIndex: idx,
      endIndex: cursor - 1,
      headerBlock: block,
      hookBlocks,
      managed,
    });
    idx = cursor;
  }

  return groups;
}

function serializeHookGroupForCompare(group, filePath) {
  const headerObj = Object.create(null);
  for (const entry of parseBlockEntries(group.headerBlock.lines, filePath)) {
    headerObj[entry.key] = entry.parsedValue;
  }
  const hooks = group.hookBlocks.map((hookBlock) => {
    const itemObj = Object.create(null);
    for (const entry of parseBlockEntries(hookBlock.lines, filePath)) {
      itemObj[entry.key] = entry.parsedValue;
    }
    return itemObj;
  });
  return { event: group.event, header: headerObj, hooks };
}

function groupByEvent(groups, filePath) {
  const byEvent = new Map();
  for (const group of groups) {
    if (!byEvent.has(group.event)) {
      byEvent.set(group.event, []);
    }
    byEvent.get(group.event).push(serializeHookGroupForCompare(group, filePath));
  }
  return byEvent;
}

function diffManagedHookGroups(existingManaged, templateManaged, filePath) {
  const existingByEvent = groupByEvent(existingManaged, filePath);
  const templateByEvent = groupByEvent(templateManaged, filePath);

  const orderedEvents = [];
  const seen = new Set();
  for (const event of templateByEvent.keys()) {
    seen.add(event);
    orderedEvents.push(event);
  }
  for (const event of existingByEvent.keys()) {
    if (!seen.has(event)) {
      seen.add(event);
      orderedEvents.push(event);
    }
  }

  const changedHookKeys = [];
  for (const event of orderedEvents) {
    const existingList = existingByEvent.get(event) ?? [];
    const templateList = templateByEvent.get(event) ?? [];
    if (!deepEqualTomlValues(existingList, templateList)) {
      changedHookKeys.push(`hooks.${event}`);
    }
  }
  return changedHookKeys;
}

function buildReplacementHookBlocks(templateManagedGroups, filePath) {
  const result = [];
  for (let gIdx = 0; gIdx < templateManagedGroups.length; gIdx += 1) {
    const group = templateManagedGroups[gIdx];
    const headerContent = splitBlockContentAndTrailing(group.headerBlock, filePath).contentLines;
    result.push({
      kind: group.headerBlock.kind,
      name: group.headerBlock.name,
      rawHeader: group.headerBlock.rawHeader,
      lines: [...headerContent],
    });

    for (let hIdx = 0; hIdx < group.hookBlocks.length; hIdx += 1) {
      const hookBlock = group.hookBlocks[hIdx];
      const hookContent = splitBlockContentAndTrailing(hookBlock, filePath).contentLines;
      const clonedLines = [...hookContent];
      const isLastBlockInGroup = hIdx === group.hookBlocks.length - 1;
      const isLastGroup = gIdx === templateManagedGroups.length - 1;
      if (isLastBlockInGroup && !isLastGroup) {
        clonedLines.push('');
      }
      result.push({
        kind: hookBlock.kind,
        name: hookBlock.name,
        rawHeader: hookBlock.rawHeader,
        lines: clonedLines,
      });
    }
  }
  return result;
}

function replaceManagedHooksInDoc(doc, existingManagedGroups, templateManagedGroups, filePath) {
  const replacementBlocks = buildReplacementHookBlocks(templateManagedGroups, filePath);
  if (replacementBlocks.length === 0) return;

  if (existingManagedGroups.length === 0) {
    ensureTrailingBlankLineBeforeAppend(doc);
    doc.blocks.push(...replacementBlocks);
    return;
  }

  const firstGroup = existingManagedGroups[0];
  const firstLastBlock = doc.blocks[firstGroup.endIndex];
  const { trailingLines: firstTrailing } = splitBlockContentAndTrailing(firstLastBlock, filePath);
  const replacementLast = replacementBlocks[replacementBlocks.length - 1];

  const managedBlockIndices = new Set();
  for (const group of existingManagedGroups) {
    for (let bIdx = group.startIndex; bIdx <= group.endIndex; bIdx += 1) {
      managedBlockIndices.add(bIdx);
    }
  }
  const hasFollowingNonManaged = doc.blocks.some(
    (_, bIdx) => bIdx > firstGroup.endIndex && !managedBlockIndices.has(bIdx),
  );
  const hasNonEmptyFirstTrailing = firstTrailing.some((line) => line.trim() !== '');

  if (hasFollowingNonManaged) {
    if (firstTrailing.length > 0) {
      replacementLast.lines.push(...firstTrailing);
    } else {
      replacementLast.lines.push('');
    }
  } else if (hasNonEmptyFirstTrailing) {
    replacementLast.lines.push(...firstTrailing);
  }

  const managedByStart = new Map();
  for (const group of existingManagedGroups) {
    managedByStart.set(group.startIndex, group);
  }

  const nextBlocks = [];
  let idx = 0;
  while (idx < doc.blocks.length) {
    const group = managedByStart.get(idx);
    if (!group) {
      nextBlocks.push(doc.blocks[idx]);
      idx += 1;
      continue;
    }

    if (group === firstGroup) {
      nextBlocks.push(...replacementBlocks);
    } else {
      // 保留被移除旧组尾部紧贴下一块的非空注释行
      const removedLast = doc.blocks[group.endIndex];
      const { trailingLines } = splitBlockContentAndTrailing(removedLast, filePath);
      const preservedComments = trailingLines.filter((line) => line.trim() !== '');
      if (preservedComments.length > 0) {
        if (nextBlocks.length > 0) {
          const prevLines = nextBlocks[nextBlocks.length - 1].lines;
          if (prevLines.length > 0 && prevLines[prevLines.length - 1] !== '') {
            prevLines.push('');
          }
          prevLines.push(...preservedComments);
        } else {
          if (doc.headerLines.length > 0 && doc.headerLines[doc.headerLines.length - 1] !== '') {
            doc.headerLines.push('');
          }
          doc.headerLines.push(...preservedComments);
        }
      }
    }
    idx = group.endIndex + 1;
  }

  doc.blocks = nextBlocks;
}

function mergeTableKeysIntoDoc(doc, templateDoc, tableKeys, filePath, changedKeys) {
  for (const [tableName, keys] of Object.entries(tableKeys ?? {})) {
    if (!Array.isArray(keys) || keys.length === 0) continue;
    const templateBlock = findTableBlock(templateDoc.blocks, tableName);
    if (!templateBlock) continue;

    const templateEntryMap = buildEntryMap(parseBlockEntries(templateBlock.lines, filePath));
    const availableKeys = keys.filter((key) => templateEntryMap.has(key));
    if (availableKeys.length === 0) continue;

    const existingBlock = findTableBlock(doc.blocks, tableName);
    if (!existingBlock) {
      const newLines = [];
      for (const key of availableKeys) {
        newLines.push(...templateEntryMap.get(key).rawLines);
        changedKeys.push(`${tableName}.${key}`);
      }
      ensureTrailingBlankLineBeforeAppend(doc);
      doc.blocks.push({
        kind: 'table',
        name: tableName,
        rawHeader: `[${tableName}]`,
        lines: newLines,
      });
      continue;
    }

    for (const key of availableKeys) {
      const templateEntry = templateEntryMap.get(key);
      const currentEntries = parseBlockEntries(existingBlock.lines, filePath);
      const existingEntry = currentEntries.find((entry) => entry.key === key);

      if (existingEntry) {
        if (deepEqualTomlValues(existingEntry.parsedValue, templateEntry.parsedValue)) {
          continue;
        }
        const replaceCount = existingEntry.endLine - existingEntry.startLine + 1;
        existingBlock.lines.splice(existingEntry.startLine, replaceCount, ...templateEntry.rawLines);
        changedKeys.push(`${tableName}.${key}`);
      } else {
        const insertAt =
          currentEntries.length > 0 ? currentEntries[currentEntries.length - 1].endLine + 1 : 0;
        existingBlock.lines.splice(insertAt, 0, ...templateEntry.rawLines);
        changedKeys.push(`${tableName}.${key}`);
      }
    }
  }
}

function mergeMcpServersIntoDoc(doc, templateDoc, mcpServers, filePath, changedKeys) {
  for (const mcpTableName of mcpServers ?? []) {
    const templateBlock = findTableBlock(templateDoc.blocks, mcpTableName);
    if (!templateBlock) continue;
    if (findTableBlock(doc.blocks, mcpTableName)) continue;

    const contentLines = trimTrailingEmptyLines(
      splitBlockContentAndTrailing(templateBlock, filePath).contentLines,
    );
    ensureTrailingBlankLineBeforeAppend(doc);
    doc.blocks.push({
      kind: 'table',
      name: templateBlock.name,
      rawHeader: templateBlock.rawHeader,
      lines: contentLines,
    });
    changedKeys.push(mcpTableName);
  }
}

function buildTableValueObject(block, filePath) {
  const obj = Object.create(null);
  for (const entry of parseBlockEntries(block.lines, filePath)) {
    obj[entry.key] = entry.parsedValue;
  }
  return obj;
}

function collectFreshChangedKeys(templateDoc, codexHome, tableKeys, mcpServers, filePath) {
  const keys = [];
  for (const [tableName, managedKeys] of Object.entries(tableKeys ?? {})) {
    if (!Array.isArray(managedKeys)) continue;
    const templateBlock = findTableBlock(templateDoc.blocks, tableName);
    if (!templateBlock) continue;
    const entryMap = buildEntryMap(parseBlockEntries(templateBlock.lines, filePath));
    for (const key of managedKeys) {
      if (entryMap.has(key)) {
        keys.push(`${tableName}.${key}`);
      }
    }
  }

  const templateManagedGroups = extractHookGroups(templateDoc.blocks, codexHome, filePath).filter(
    (group) => group.managed,
  );
  const seenEvents = new Set();
  for (const group of templateManagedGroups) {
    if (!seenEvents.has(group.event)) {
      seenEvents.add(group.event);
      keys.push(`hooks.${group.event}`);
    }
  }

  for (const mcpTableName of mcpServers ?? []) {
    if (findTableBlock(templateDoc.blocks, mcpTableName)) {
      keys.push(mcpTableName);
    }
  }
  return keys;
}

/**
 * 解析 TOML 文本为顶层行与节块列表。
 * 同步校验引号、多行数组和表头结构，损坏时抛出 ConfigMergeError。
 *
 * @param {string} raw TOML 原文。
 * @param {string} [filePath] 用于报错定位的文件路径。
 * @returns {{ headerLines: string[], blocks: Array<{ kind: 'table' | 'array-table', name: string, rawHeader: string, lines: string[] }>, eol: '\n' | '\r\n' }}
 */
export function parseTomlBlocks(raw, filePath = '<toml>') {
  const { headerLines, blocks, eol } = parseTomlDocument(raw, filePath);
  return { headerLines, blocks, eol };
}

/**
 * 按白名单无损合并 Codex config.toml 受控段。
 * 保留全部非受控段与本机定制参数，受控 MCP 仅缺失补齐。
 *
 * @param {object} options 合并参数。
 * @param {string} [options.existingRaw] 本机现有配置文本；未提供时视为新机直接写入模板。
 * @param {string} options.templateRendered 已渲染占位符的模板文本。
 * @param {string} options.codexHome 本机 Codex 配置目录路径。
 * @param {Record<string, readonly string[]>} options.tableKeys 受控表与键名白名单。
 * @param {readonly string[]} options.mcpServers 受控 MCP 表名列表。
 * @param {string} [options.filePath] 用于报错定位的文件路径。
 * @returns {{ content: string, changed: boolean, changedKeys: string[] }}
 */
export function mergeCodexConfigToml({
  existingRaw,
  templateRendered,
  codexHome,
  tableKeys,
  mcpServers,
  filePath = '<toml>',
}) {
  const templateDoc = parseTomlDocument(templateRendered, filePath);

  if (existingRaw === undefined) {
    return {
      content: templateRendered,
      changed: true,
      changedKeys: collectFreshChangedKeys(templateDoc, codexHome, tableKeys, mcpServers, filePath),
    };
  }

  const doc = parseTomlDocument(existingRaw, filePath);
  const changedKeys = [];

  mergeTableKeysIntoDoc(doc, templateDoc, tableKeys, filePath, changedKeys);

  const templateManagedGroups = extractHookGroups(templateDoc.blocks, codexHome, filePath).filter(
    (group) => group.managed,
  );
  if (templateManagedGroups.length > 0) {
    const existingManagedGroups = extractHookGroups(doc.blocks, codexHome, filePath).filter(
      (group) => group.managed,
    );
    const changedHookKeys = diffManagedHookGroups(
      existingManagedGroups,
      templateManagedGroups,
      filePath,
    );
    if (changedHookKeys.length > 0) {
      replaceManagedHooksInDoc(doc, existingManagedGroups, templateManagedGroups, filePath);
      changedKeys.push(...changedHookKeys);
    }
  }

  mergeMcpServersIntoDoc(doc, templateDoc, mcpServers, filePath, changedKeys);

  if (changedKeys.length === 0) {
    return {
      content: existingRaw,
      changed: false,
      changedKeys: [],
    };
  }

  if (existingRaw.length === 0) {
    doc.hasTrailingNewline = true;
  }

  return {
    content: serializeTomlDocument(doc),
    changed: true,
    changedKeys,
  };
}

/**
 * 诊断本机 Codex config.toml 与模板之间的受控段漂移。
 * 区分会主动合并的 changedKeys 与已存在但参数不同的 mcpDiffKeys。
 *
 * @param {object} options 诊断参数。
 * @param {string} options.existingRaw 本机现有配置文本。
 * @param {string} options.templateRendered 已渲染占位符的模板文本。
 * @param {string} options.codexHome 本机 Codex 配置目录路径。
 * @param {Record<string, readonly string[]>} options.tableKeys 受控表与键名白名单。
 * @param {readonly string[]} options.mcpServers 受控 MCP 表名列表。
 * @param {string} [options.filePath] 用于报错定位的文件路径。
 * @returns {{ differs: boolean, changedKeys: string[], mcpDiffKeys: string[], unknownKeys: string[] }}
 */
export function diagnoseCodexConfigTomlDrift({
  existingRaw,
  templateRendered,
  codexHome,
  tableKeys,
  mcpServers,
  filePath = '<toml>',
}) {
  const existingDoc = parseTomlDocument(existingRaw, filePath);
  const templateDoc = parseTomlDocument(templateRendered, filePath);

  const changedKeys = [];
  const mcpDiffKeys = [];

  for (const [tableName, keys] of Object.entries(tableKeys ?? {})) {
    if (!Array.isArray(keys) || keys.length === 0) continue;
    const templateBlock = findTableBlock(templateDoc.blocks, tableName);
    if (!templateBlock) continue;

    const templateEntryMap = buildEntryMap(parseBlockEntries(templateBlock.lines, filePath));
    const existingBlock = findTableBlock(existingDoc.blocks, tableName);
    const existingEntryMap = existingBlock
      ? buildEntryMap(parseBlockEntries(existingBlock.lines, filePath))
      : null;

    for (const key of keys) {
      const templateEntry = templateEntryMap.get(key);
      if (!templateEntry) continue;
      const existingEntry = existingEntryMap?.get(key);
      if (!existingEntry || !deepEqualTomlValues(existingEntry.parsedValue, templateEntry.parsedValue)) {
        changedKeys.push(`${tableName}.${key}`);
      }
    }
  }

  const templateManagedGroups = extractHookGroups(templateDoc.blocks, codexHome, filePath).filter(
    (group) => group.managed,
  );
  if (templateManagedGroups.length > 0) {
    const existingManagedGroups = extractHookGroups(existingDoc.blocks, codexHome, filePath).filter(
      (group) => group.managed,
    );
    changedKeys.push(...diffManagedHookGroups(existingManagedGroups, templateManagedGroups, filePath));
  }

  for (const mcpTableName of mcpServers ?? []) {
    const templateBlock = findTableBlock(templateDoc.blocks, mcpTableName);
    if (!templateBlock) continue;
    const existingBlock = findTableBlock(existingDoc.blocks, mcpTableName);
    if (!existingBlock) {
      changedKeys.push(mcpTableName);
      continue;
    }
    const existingValues = buildTableValueObject(existingBlock, filePath);
    const templateValues = buildTableValueObject(templateBlock, filePath);
    if (!deepEqualTomlValues(existingValues, templateValues)) {
      mcpDiffKeys.push(mcpTableName);
    }
  }

  return {
    differs: changedKeys.length > 0 || mcpDiffKeys.length > 0,
    changedKeys,
    mcpDiffKeys,
    unknownKeys: [],
  };
}

/**
 * 校验 Codex config.toml 模板是否包含全部受控表、键与 MCP。
 * 只做单向存在性检查，不限制模板中的非受控默认段。
 *
 * @param {object} options 校验参数。
 * @param {string} options.templateRaw 模板原文。
 * @param {Record<string, readonly string[]>} options.tableKeys 受控表与键名白名单。
 * @param {readonly string[]} options.mcpServers 受控 MCP 表名列表。
 * @param {string} [options.filePath] 用于报错定位的文件路径。
 * @returns {{ missingTables: string[], missingKeys: string[], missingMcpServers: string[] }}
 */
export function validateCodexConfigTomlTemplate({
  templateRaw,
  tableKeys,
  mcpServers,
  filePath = '<toml>',
}) {
  const templateDoc = parseTomlDocument(templateRaw, filePath);
  const missingTables = [];
  const missingKeys = [];
  const missingMcpServers = [];

  for (const [tableName, keys] of Object.entries(tableKeys ?? {})) {
    const templateBlock = findTableBlock(templateDoc.blocks, tableName);
    if (!templateBlock) {
      missingTables.push(tableName);
      continue;
    }
    const entryMap = buildEntryMap(parseBlockEntries(templateBlock.lines, filePath));
    for (const key of keys ?? []) {
      if (!entryMap.has(key)) {
        missingKeys.push(`${tableName}.${key}`);
      }
    }
  }

  for (const mcpTableName of mcpServers ?? []) {
    if (!findTableBlock(templateDoc.blocks, mcpTableName)) {
      missingMcpServers.push(mcpTableName);
    }
  }

  return { missingTables, missingKeys, missingMcpServers };
}
