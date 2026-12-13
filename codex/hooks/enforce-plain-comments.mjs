#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildPreToolDeny,
  extractPatchText,
  extractToolName,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const EDIT_TOOL_NAMES = new Set([
  'apply_patch',
  'write',
  'edit',
  'write_file',
  'edit_file',
  'create_file_code',
  'replace_lines_code',
  'copy_file_code',
  'move_file_code',
  'rename_file_code',
]);

const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const SKIP_PATH_RE =
  /(?:^|\/)(?:codex\/hooks|codex-migrated\/hooks|agent-tools\/hooks)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const PATCH_MARKER_RE = /(?:^|\r?\n)\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/;

const CJK_RE = /[\u4e00-\u9fff]/g;
const POINTLESS_RETURNS_RE =
  /@returns?\s+(?:\{\s*void\s*\}(?:\s*(?:无返回值|没有返回值|无)?\s*[。.]?)?|(?:无返回值|没有返回值|无|void)\s*[。.]?)$/i;

const JARGON_RULES = [
  { pattern: /在途/, label: '在途', hint: '改用“正在播的 / 进行中的 / 未完成的”' },
  { pattern: /缩收/, label: '缩收', hint: '改用“缩小 / 收缩”' },
  { pattern: /落位/, label: '落位', hint: '改用“定位 / 摆好位置 / 放到目标位置”' },
  { pattern: /收口/, label: '收口', hint: '改用“统一处理 / 集中处理”' },
  { pattern: /回写/, label: '回写', hint: '改用“写回 / 恢复 / 更新”' },
  { pattern: /回调逻辑层/, label: '回调逻辑层', hint: '改用“通知上层 / 调用对应回调”' },
  {
    pattern: /(?<!点击|触摸|事件|输入)透传/,
    label: '透传',
    hint: '改用“原样传给 / 直接传给”（点击/触摸/事件/输入透传除外）',
  },
  { pattern: /抓手|赋能/, label: '抓手/赋能', hint: '去掉空词，直接写具体动作' },
];

const NON_CONJUNCTION_WORDS_RE =
  /合并|并行|并发|并列|参与|给予|赋予|及时|涉及|普及|提及|触及|波及|企及|不及/g;
const CONJUNCTION_TOKEN_RE = /(?:并且|而且|以及|[与并及且])/g;
const REGEX_PRECEDING_WORD_RE =
  /^(?:return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/;
const REGEX_PRECEDING_CHAR_SET = new Set([
  '(', '[', '{', ':', ';', ',', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
]);

function normalizePosixPath(filePath) {
  return String(filePath ?? '').replaceAll('\\', '/').trim();
}

function isInspectableCodePath(filePath) {
  const posixPath = normalizePosixPath(filePath);
  if (!posixPath) return false;
  return CODE_FILE_RE.test(posixPath) && !SKIP_PATH_RE.test(posixPath);
}

function getToolArgs(input) {
  const args = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args;
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function countCjk(text) {
  const matches = String(text ?? '').match(CJK_RE);
  return matches ? matches.length : 0;
}

function stripBackticks(text) {
  return String(text ?? '').replace(/`[^`]*`/g, '');
}

function countConjunctions(clause) {
  const cleaned = clause.replace(NON_CONJUNCTION_WORDS_RE, '');
  const matches = cleaned.match(CONJUNCTION_TOKEN_RE);
  return matches ? matches.length : 0;
}

function canStartRegex(prevChar, prevWord, prevOp, prevImmediateChar) {
  if (prevImmediateChar === '<') return false;
  if (prevOp === '++' || prevOp === '--') return false;
  if (!prevChar) return true;
  if (REGEX_PRECEDING_CHAR_SET.has(prevChar)) return true;
  return Boolean(prevWord && REGEX_PRECEDING_WORD_RE.test(prevWord));
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

// 读取局部编辑片段开头的块注释续行，避免符号干扰后续词法状态
function consumeLeadingBlockFragment(source) {
  const len = source.length;
  let pos = 0;
  let line = 0;

  while (pos < len) {
    const nl = source.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const rawLine = source.slice(pos, lineEnd).replace(/\r$/, '');
    if (rawLine.trim().length > 0) break;
    pos = nl === -1 ? len : nl + 1;
    if (nl !== -1) line += 1;
  }

  if (pos >= len) {
    return { comment: null, nextIndex: pos, nextLine: line };
  }

  const firstNl = source.indexOf('\n', pos);
  const firstLineEnd = firstNl === -1 ? len : firstNl;
  const firstLine = source.slice(pos, firstLineEnd).replace(/\r$/, '');

  // 片段以单独闭合行开头时跳过该闭合标记
  if (/^\s*\*\//.test(firstLine)) {
    const closeOffset = firstLine.indexOf('*/') + 2;
    return { comment: null, nextIndex: pos + closeOffset, nextLine: line };
  }

  if (!/^\s*\*(?!\/)(?:\s|$)/.test(firstLine)) {
    return { comment: null, nextIndex: pos, nextLine: line };
  }

  const startLine = line;
  const fragmentLines = [];
  let hasClosing = false;
  let cursor = pos;

  while (cursor < len) {
    const nl = source.indexOf('\n', cursor);
    const lineEnd = nl === -1 ? len : nl;
    const rawLine = source.slice(cursor, lineEnd).replace(/\r$/, '');

    if (/^\s*\*\//.test(rawLine)) {
      const closeOffset = rawLine.indexOf('*/') + 2;
      fragmentLines.push(rawLine.slice(0, closeOffset));
      cursor += closeOffset;
      hasClosing = true;
      break;
    }

    if (!/^\s*\*(?!\/)(?:\s|$)/.test(rawLine)) {
      break;
    }

    const closeIdx = rawLine.indexOf('*/');
    if (closeIdx !== -1) {
      fragmentLines.push(rawLine.slice(0, closeIdx + 2));
      cursor += closeIdx + 2;
      hasClosing = true;
      break;
    }

    fragmentLines.push(rawLine);
    cursor = nl === -1 ? len : nl + 1;
    if (nl !== -1) line += 1;
  }

  // 无闭合标记且形如跨行乘法续行时，不按注释处理
  const looksLikeMultiplication =
    !hasClosing &&
    fragmentLines.every((ln) => {
      const match = ln.match(/^\s*\*\s+([^\s@][^，。！？：]*?)[;,]\s*$/);
      return Boolean(match && !/\s/.test(match[1]));
    });

  if (looksLikeMultiplication || fragmentLines.length === 0) {
    return { comment: null, nextIndex: pos, nextLine: startLine };
  }

  return {
    comment: {
      kind: 'block-fragment',
      raw: fragmentLines.join('\n'),
      startLine,
    },
    nextIndex: cursor,
    nextLine: line,
  };
}

/** 提取代码中的所有注释片段，跳过字符串与正则字面量。 */
export function extractComments(source) {
  if (typeof source !== 'string' || !source) return [];

  const comments = [];
  const len = source.length;
  const templateBraceDepths = [];

  const leading = consumeLeadingBlockFragment(source);
  if (leading.comment) {
    comments.push(leading.comment);
  }

  let i = leading.nextIndex;
  let line = leading.nextLine;
  let mode = 'code';
  let prevChar = '';
  let prevWord = '';
  let prevOp = '';
  let currentWord = '';

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1] ?? '';

    if (mode === 'code') {
      if (ch === '\n') {
        if (currentWord) {
          prevWord = currentWord;
          currentWord = '';
        }
        line += 1;
        i += 1;
        continue;
      }

      if (/\s/.test(ch)) {
        if (currentWord) {
          prevWord = currentWord;
          currentWord = '';
        }
        i += 1;
        continue;
      }

      // 单行注释
      if (ch === '/' && next === '/') {
        const start = i;
        const startLine = line;
        i += 2;
        while (i < len && source[i] !== '\n') {
          i += 1;
        }
        comments.push({
          kind: 'line',
          raw: source.slice(start, i),
          startLine,
        });
        continue;
      }

      // 块注释与 JSDoc
      if (ch === '/' && next === '*') {
        const start = i;
        const startLine = line;
        const isJsDoc = source[i + 2] === '*' && source[i + 3] !== '/';
        i += 2;
        while (i < len) {
          if (source[i] === '\n') line += 1;
          if (source[i] === '*' && source[i + 1] === '/') {
            i += 2;
            break;
          }
          i += 1;
        }
        comments.push({
          kind: isJsDoc ? 'jsdoc' : 'block',
          raw: source.slice(start, i),
          startLine,
        });
        continue;
      }

      // 单双引号字符串遇到未转义换行时终止，避免 JSX 撇号错位
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < len) {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') {
              line += 1;
              i += 2;
              continue;
            }
            if (source[i + 1] === '\r' && source[i + 2] === '\n') {
              line += 1;
              i += 3;
              continue;
            }
            i += 2;
            continue;
          }
          if (source[i] === '\n') {
            break;
          }
          if (source[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        prevChar = quote;
        prevWord = '';
        prevOp = '';
        currentWord = '';
        continue;
      }

      // 模板字符串起点
      if (ch === '`') {
        mode = 'template';
        prevChar = '`';
        prevWord = '';
        prevOp = '';
        currentWord = '';
        i += 1;
        continue;
      }

      // 自增自减后的斜杠一定是除法而不是正则
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        prevOp = `${ch}${next}`;
        prevChar = ch;
        prevWord = '';
        currentWord = '';
        i += 2;
        continue;
      }

      // 正则字面量
      if (ch === '/' && canStartRegex(prevChar, prevWord, prevOp, source[i - 1] ?? '')) {
        let inCharClass = false;
        let closed = false;
        let j = i + 1;
        while (j < len && source[j] !== '\n') {
          if (source[j] === '\\') {
            j += 2;
            continue;
          }
          if (source[j] === '[') {
            inCharClass = true;
          } else if (source[j] === ']') {
            inCharClass = false;
          } else if (source[j] === '/' && !inCharClass) {
            j += 1;
            while (j < len && /[a-z]/i.test(source[j])) j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          i = j;
          prevChar = '/';
          prevWord = '';
          prevOp = '';
          currentWord = '';
          continue;
        }
      }

      // 模板插值花括号配对
      if (ch === '{' && templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      } else if (ch === '}' && templateBraceDepths.length > 0) {
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          mode = 'template';
          prevChar = '}';
          prevWord = '';
          prevOp = '';
          currentWord = '';
          i += 1;
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
      }

      if (isIdentChar(ch)) {
        currentWord += ch;
        prevChar = ch;
        prevOp = '';
      } else {
        if (currentWord) {
          prevWord = currentWord;
          currentWord = '';
        } else {
          prevWord = '';
        }
        prevChar = ch;
        prevOp = '';
      }
      i += 1;
      continue;
    }

    // 模板字符串内部
    if (ch === '\\') {
      if (next === '\n') line += 1;
      i += 2;
      continue;
    }
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '`') {
      mode = 'code';
      prevChar = '`';
      prevWord = '';
      prevOp = '';
      currentWord = '';
      i += 1;
      continue;
    }
    if (ch === '$' && next === '{') {
      templateBraceDepths.push(0);
      mode = 'code';
      prevChar = '{';
      prevWord = '';
      prevOp = '';
      currentWord = '';
      i += 2;
      continue;
    }
    i += 1;
  }

  return comments;
}

function toCommentLineEntries(comment) {
  let body = comment.raw;
  if (comment.kind === 'line') {
    body = body.replace(/^\/\//, '');
    return [{ text: body.trim(), lineNum: comment.startLine }];
  }
  if (comment.kind === 'jsdoc' || comment.kind === 'block') {
    body = body.replace(/^\/\*\*?/, '').replace(/\*\/$/, '');
  } else if (comment.kind === 'block-fragment') {
    body = body.replace(/\*\/$/, '');
  }
  return body.split(/\r?\n/).map((ln, idx) => ({
    text: ln.replace(/^\s*\*\s?/, '').trim(),
    lineNum: comment.startLine + idx,
  }));
}

function normalizeCommentBody(comment) {
  return toCommentLineEntries(comment)
    .map((entry) => entry.text)
    .filter(Boolean)
    .join('\n');
}

function clipSnippet(text, maxLen = 42) {
  const clean = String(text ?? '').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function lintComment(comment, existingLines, addedLineNums = null) {
  const issues = [];
  const entries = toCommentLineEntries(comment);
  const isLineAdded = (lineNum) => !addedLineNums || addedLineNums.has(lineNum);

  // 1. 逐行检查无意义 @returns 与书面黑话
  for (const { text: line, lineNum } of entries) {
    if (!line || !isLineAdded(lineNum) || existingLines.has(line)) continue;

    if (POINTLESS_RETURNS_RE.test(line)) {
      issues.push({
        rule: '无意义 @returns',
        detail: `禁止写“${clipSnippet(line)}”，返回 void 的方法直接删掉 @returns`,
      });
    }

    // 跳过文件头路径和作者元信息行
    if (/^@(?:FileName|ClassName|Author|CreateDate|FilePath)\b/i.test(line)) {
      continue;
    }

    const prose = stripBackticks(line);
    for (const rule of JARGON_RULES) {
      if (rule.pattern.test(prose)) {
        issues.push({
          rule: `黑话「${rule.label}」`,
          detail: `“${clipSnippet(line)}”含「${rule.label}」，请${rule.hint}`,
        });
      }
    }
  }

  // 2. 仅在新增完整 JSDoc 起始块时检查首句长度与定语堆叠
  const jsdocStartAdded = comment.kind === 'jsdoc' && isLineAdded(comment.startLine);
  if (jsdocStartAdded) {
    const firstEntry = entries.find((entry) => entry.text.length > 0) ?? null;
    if (
      firstEntry &&
      isLineAdded(firstEntry.lineNum) &&
      !firstEntry.text.startsWith('@') &&
      !existingLines.has(firstEntry.text)
    ) {
      const firstSentence = stripBackticks(firstEntry.text).split(/[。！？]/)[0] ?? '';
      const totalCjk = countCjk(firstSentence);
      const clauses = firstSentence
        .split(/[，。；：、！？,.;:!?（）()—\-]+/)
        .map((c) => c.trim())
        .filter(Boolean);

      const longClause = clauses.find((c) => countCjk(c) >= 26);
      const stackedClause = clauses.find(
        (c) => countCjk(c) >= 18 && countConjunctions(c) >= 2,
      );

      if (longClause) {
        issues.push({
          rule: 'JSDoc 首句过长',
          detail: `“${clipSnippet(firstEntry.text)}”存在 ${countCjk(longClause)} 字无停顿长句，请拆成短白话句子`,
        });
      } else if (stackedClause) {
        issues.push({
          rule: 'JSDoc 长定语堆叠',
          detail: `“${clipSnippet(firstEntry.text)}”在单个分句里连用多个“与/并/及/且”，请拆成短句直述`,
        });
      } else if (totalCjk >= 36) {
        issues.push({
          rule: 'JSDoc 首句偏长',
          detail: `“${clipSnippet(firstEntry.text)}”首句达 ${totalCjk} 字，第一句只说明“做什么”，细节请换行分句`,
        });
      }
    }
  }

  return issues;
}

/** 从补丁文本中提取各代码文件及其新增行区块。 */
export function extractPatchAddedCodeFiles(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];

  const lines = patchText.split(/\r?\n/);
  const files = [];
  let currentFile = null;
  let currentHunk = null;

  function createHunk() {
    return {
      beforeLines: [],
      afterLines: [],
      addedLines: [],
      addedLineNums: new Set(),
    };
  }

  function flushHunk() {
    if (currentFile && currentHunk && currentHunk.addedLines.length > 0) {
      currentFile.hunks.push({
        beforeCode: currentHunk.beforeLines.join('\n'),
        afterCode: currentHunk.afterLines.join('\n'),
        addedLines: currentHunk.addedLines,
        addedLineNums: currentHunk.addedLineNums,
      });
    }
    currentHunk = null;
  }

  function flushFile() {
    flushHunk();
    if (
      currentFile &&
      currentFile.action !== 'delete' &&
      isInspectableCodePath(currentFile.filePath) &&
      currentFile.hunks.length > 0
    ) {
      files.push({
        filePath: currentFile.filePath,
        action: currentFile.action,
        addedContent: currentFile.hunks.flatMap((hunk) => hunk.addedLines).join('\n'),
        hunks: currentFile.hunks,
      });
    }
    currentFile = null;
  }

  for (const rawLine of lines) {
    const trimmedEnd = rawLine.trimEnd();
    if (trimmedEnd === '*** Begin Patch') {
      flushFile();
      continue;
    }
    if (trimmedEnd === '*** End Patch') {
      flushFile();
      break;
    }

    const addMatch = rawLine.match(/^\*\*\* Add File:\s*(.+)$/);
    if (addMatch) {
      flushFile();
      currentFile = {
        filePath: normalizePosixPath(addMatch[1]),
        action: 'add',
        hunks: [],
      };
      currentHunk = createHunk();
      continue;
    }

    const updateMatch = rawLine.match(/^\*\*\* Update File:\s*(.+)$/);
    if (updateMatch) {
      flushFile();
      currentFile = {
        filePath: normalizePosixPath(updateMatch[1]),
        action: 'update',
        hunks: [],
      };
      continue;
    }

    const deleteMatch = rawLine.match(/^\*\*\* Delete File:\s*(.+)$/);
    if (deleteMatch) {
      flushFile();
      currentFile = {
        filePath: normalizePosixPath(deleteMatch[1]),
        action: 'delete',
        hunks: [],
      };
      continue;
    }

    const moveMatch = rawLine.match(/^\*\*\* Move to:\s*(.+)$/);
    if (moveMatch && currentFile) {
      currentFile.filePath = normalizePosixPath(moveMatch[1]);
      continue;
    }

    if (trimmedEnd === '*** End of File') {
      continue;
    }

    if (!currentFile || currentFile.action === 'delete') {
      continue;
    }

    if (currentFile.action === 'add') {
      if (rawLine.startsWith('+')) {
        if (!currentHunk) currentHunk = createHunk();
        const codeLine = rawLine.slice(1);
        currentHunk.addedLineNums.add(currentHunk.afterLines.length);
        currentHunk.afterLines.push(codeLine);
        currentHunk.addedLines.push(codeLine);
      }
      continue;
    }

    if (rawLine.startsWith('@@')) {
      flushHunk();
      currentHunk = createHunk();
      continue;
    }

    if (!currentHunk) {
      currentHunk = createHunk();
    }

    if (rawLine.startsWith('+')) {
      const codeLine = rawLine.slice(1);
      currentHunk.addedLineNums.add(currentHunk.afterLines.length);
      currentHunk.afterLines.push(codeLine);
      currentHunk.addedLines.push(codeLine);
    } else if (rawLine.startsWith('-')) {
      currentHunk.beforeLines.push(rawLine.slice(1));
    } else if (rawLine.startsWith(' ')) {
      const ctxLine = rawLine.slice(1);
      currentHunk.beforeLines.push(ctxLine);
      currentHunk.afterLines.push(ctxLine);
    } else if (rawLine === '') {
      currentHunk.beforeLines.push('');
      currentHunk.afterLines.push('');
    }
  }

  flushFile();
  return files;
}

function lintPatchHunk(hunk) {
  const beforeComments = hunk.beforeCode ? extractComments(hunk.beforeCode) : [];
  const beforeLines = new Set();
  for (const comment of beforeComments) {
    for (const entry of toCommentLineEntries(comment)) {
      if (entry.text) beforeLines.add(entry.text);
    }
  }

  const issues = [];
  const afterComments = extractComments(hunk.afterCode);
  for (const comment of afterComments) {
    const commentIssues = lintComment(comment, beforeLines, hunk.addedLineNums);
    for (const issue of commentIssues) {
      issues.push(issue);
    }
  }
  return issues;
}

function collectDirectEditPairs(args) {
  const edits = args.Edits ?? args.edits;
  if (Array.isArray(edits) && edits.length > 0) {
    return edits
      .map((item) => ({
        target: String(item?.Target ?? item?.target ?? item?.old_string ?? item?.oldString ?? ''),
        replacement: String(
          item?.Replacement ?? item?.replacement ?? item?.new_string ?? item?.newString ?? '',
        ),
      }))
      .filter((pair) => pair.replacement.length > 0);
  }

  const replacement =
    args.Replacement ??
    args.replacement ??
    args.new_string ??
    args.newString ??
    args.content ??
    args.Content ??
    args.new_content ??
    args.newContent ??
    '';
  const target = args.Target ?? args.target ?? args.old_string ?? args.oldString ?? '';

  if (typeof replacement === 'string' && replacement.length > 0) {
    return [{ target: typeof target === 'string' ? target : '', replacement }];
  }
  return [];
}

function lintDirectPairs(pairs) {
  const issues = [];
  for (const { target, replacement } of pairs) {
    const targetComments = target ? extractComments(target) : [];
    const targetBodies = new Set(targetComments.map(normalizeCommentBody).filter(Boolean));
    const targetLines = new Set();
    for (const tc of targetComments) {
      for (const entry of toCommentLineEntries(tc)) {
        if (entry.text) targetLines.add(entry.text);
      }
    }

    const replacementComments = extractComments(replacement);
    for (const rc of replacementComments) {
      const body = normalizeCommentBody(rc);
      if (!body || targetBodies.has(body)) continue;
      const commentIssues = lintComment(rc, targetLines, null);
      for (const issue of commentIssues) {
        issues.push(issue);
      }
    }
  }
  return issues;
}

/** 处理 PreToolUse，拦截不合规的新增代码注释。 */
export function handleEnforcePlainComments(input) {
  if (!input || typeof input !== 'object') return null;

  const toolName = extractToolName(input).replace(/^functions\./, '').trim().toLowerCase();
  if (toolName && !EDIT_TOOL_NAMES.has(toolName)) {
    return null;
  }

  const allIssues = [];
  const args = getToolArgs(input);
  const directFilePath =
    args.file_path ??
    args.filePath ??
    args.path ??
    args.Path ??
    args.target_path ??
    args.targetPath ??
    '';
  const patchText = extractPatchText(input);
  const isPatchPayload =
    Boolean(patchText && PATCH_MARKER_RE.test(patchText)) &&
    (toolName === 'apply_patch' || !directFilePath);

  if (isPatchPayload) {
    const codeFiles = extractPatchAddedCodeFiles(patchText);
    for (const file of codeFiles) {
      for (const hunk of file.hunks) {
        for (const issue of lintPatchHunk(hunk)) {
          allIssues.push(issue);
        }
      }
    }
  } else {
    if (!isInspectableCodePath(directFilePath)) return null;

    const pairs = collectDirectEditPairs(args);
    if (pairs.length === 0) return null;

    for (const issue of lintDirectPairs(pairs)) {
      allIssues.push(issue);
    }
  }

  if (allIssues.length === 0) return null;

  const summary = allIssues
    .slice(0, 4)
    .map((item, idx) => `${idx + 1}. [${item.rule}] ${item.detail}`)
    .join('\n');
  const extra =
    allIssues.length > 4 ? `\n（其余 ${allIssues.length - 4} 处请一并按同样标准精简）` : '';

  return buildPreToolDeny(
    `代码注释说人话拦截：检测到不规范的新增/改动注释，请先改成大白话再写入：\n${summary}${extra}`,
  );
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handleEnforcePlainComments(input);
    if (output) writeJson(output);
  } catch {
    // 输入异常时静默退出，不阻断编辑操作
  }
}
