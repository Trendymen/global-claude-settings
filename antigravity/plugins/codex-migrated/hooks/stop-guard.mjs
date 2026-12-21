#!/usr/bin/env node
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import {
  getConversationId,
  isDirectExecution,
  readStdinJson,
  updateConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

const TAIL_WINDOW_BYTES = [64 * 1024, 256 * 1024];
const ENDING_SLICE_CHARS = 260;
const DECISION_TAIL_CHARS = 3000;
const HR_TRAIL_MAX_LINES = 3;
const HR_TRAIL_MAX_CHARS = 200;
const TRAILING_PLAIN_MAX_CHARS = 400;
const MAX_LEADING_CONTEXT_LINES = 6;
const MAX_LEADING_CONTEXT_CHARS = 500;

const IGNORED_TAIL_TYPES = new Set([
  'SYSTEM_MESSAGE',
  'EPHEMERAL_MESSAGE',
  'CHECKPOINT',
]);

const NAMED_OPTION_RE =
  /(方案|选项|方式|路径|策略|模式|路线|做法|Option|Approach)\s*([A-Fa-f]|[1-6]|[一二三四五六])(?![A-Za-z0-9_])/gi;

const LETTER_LIST_RE =
  /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?([A-D])(?:\*\*)?\s*[.)、:：](?:\*\*)?/g;

const CHOICE_QUESTION_PATTERNS = [
  /(?:按|选|选择|走|用|采纳|采用|倾向|偏好|决定|看你|希望|优先|先做|先看|执行|推进|保留|改用|使用)[^。！？!\n]{0,18}(?:哪套|哪个|哪一[个种套条项步路]|哪种|哪边)/,
  /(?:哪套|哪个|哪一[个种套条项步路]|哪种|哪边)[^。！？!\n]{0,16}(?:方案|方式|选项|路线|路径|策略|模式|做法|推进|继续|实现|执行|更合适|更好|优先|为主)/,
  /(?:(?:方案|选项|方式|路径|策略|模式|路线|做法|Option|Approach)\s*[A-Fa-f1-6一二三四]|(?:^|[^A-Za-z0-9_])[A-D](?=(?:[\s，,）)/]|还是|或者))|前者|Inline(?:\s+Execution)?|内联执行|Subagent(?:-Driven)?|子代理(?:驱动|执行))[^。！？!\n]{0,18}(?:还是|或者|\/|\bor\b)[^。！？!\n]{0,18}(?:(?:方案|选项|方式|路径|策略|模式|路线|做法|Option|Approach)?\s*[A-Fa-f1-6一二三四]|[A-D](?=[？?\s，,）)])|后者|Inline(?:\s+Execution)?|内联执行|Subagent(?:-Driven)?|子代理(?:驱动|执行))/i,
  /\bwhich\s+(?:execution\s+)?(?:option|approach|plan|way|mode|path|one)\b/i,
];

const EXEC_INLINE_RE = /(?:Inline(?:\s+Execution)?|内联执行|当前会话直接实现)/i;
const EXEC_SUBAGENT_RE = /(?:Subagent(?:-Driven)?|子代理(?:驱动|执行))/i;
const EXEC_ALT_SEP_RE = /(?:还是|或者|\/|\bor\b|\bvs\.?\b)/gi;
const NATIVE_WORD_RE = /\bNative\b/gi;
const NATIVE_EXEC_PREV_WORDS = new Set([
  'or',
  'and',
  'vs',
  'versus',
  'use',
  'using',
  'choose',
  'choosing',
  'pick',
  'picking',
  'select',
  'selecting',
  'prefer',
  'preferring',
  'run',
  'running',
  'try',
  'trying',
  'recommend',
  'recommended',
  'want',
  'between',
  'either',
  'neither',
  'option',
  'approach',
  'mode',
  'way',
  'execution',
  'method',
]);
const NATIVE_EXEC_NEXT_WORDS = new Set([
  'execution',
  'mode',
  'approach',
  'way',
  'method',
  'option',
  'or',
  'and',
  'vs',
  'versus',
]);
const NATIVE_EXEC_PAREN_RE =
  /^[（(][^（()）\n]{0,24}(?:Inline|内联|会话|主线程|主代理|直接|直跑|本地|推荐|Recommended|默认|Default|执行|Execution)[^（()）\n]{0,24}[）)]/i;
const NATIVE_EXEC_CN_NEXT_RE = /^(?:还是|或者|或|与|和|执行|模式|方式|方案|路径|路线|流程)/;

const DANGLING_CONFIRM_COLON_PATTERNS = [
  /(?:请|麻烦|烦请|帮我|帮忙|先跟你|需要你|待你|还请|可以先)[^。！？!\n]{0,18}(?:确认|核对|选择|选一下|选出|挑一下|决定|拍板|定一下|明确|回答)[^。！？!\n]{0,16}[:：]$/,
  /(?:^|[，,；;]\s*|接下来|下面|现在)(?:先)?(?:确认|选择|选一下|挑一下|定一下)(?:一下|以下|下面|如下|这)?[^。！？!\n]{0,16}[:：]$/,
  /(?:有|以下|下面|还有|先看)[^。！？!\n]{0,12}(?:问题|点|件事|项|方案|选项|方向|方式)[^。！？!\n]{0,12}(?:需要你|请你|待你|先)?(?:确认|选择|决定|拍板|明确|回答)[:：]$/,
  /\bplease\s+(?:confirm|choose|select|pick|clarify|decide)\b[^.!?\n]{0,40}:$/i,
];

const TRAILING_QUESTION_RE = /[？?](?:\s*[（(][^（()）\n]{1,30}[）)])?$/;

const HR_LINE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const HEADING_LINE_RE = /^\s*#{1,6}\s+\S/;
const LIST_ITEM_PREFIX_RE = /^(\s*)(?:[-*+]|\d+[.)、])\s+/;
const TABLE_ROW_RE = /^\s*\|/;
const TABLE_SEP_RE = /^\s*\|[\s:|-]+$/;

const NAMED_OR_EXEC_OPTION_BODY_RE =
  /^(?:(?:方案|选项|方式|路径|策略|模式|路线|做法|Option|Approach)\s*(?:[A-Fa-f]|[1-6]|[一二三四五六])(?![A-Za-z0-9_])|(?:(?:(?:用|使用|采用|选择|走)\s{0,4}(?:`|\*\*|__){0,2})?(?:Inline(?:\s+Execution)?|内联执行|当前会话直接实现|Subagent(?:-Driven)?|子代理(?:驱动|执行)))(?=$|[\s:：—–\-（(*_`])|(?:(?:(?:用|使用|采用|选择|走)\s{0,4}(?:`|\*\*|__){0,2})?Native(?:\s*(?:Execution|Mode|执行|模式|方式))?)(?=(?:`|\*\*|__){0,2}(?:$|[ \t]*(?:[:：、—–/]|-(?=\s|$)|(?:执行|模式|方式)|[（(][^（()）\n]{0,24}(?:Inline|内联|会话|主线程|主代理|直接|直跑|本地|推荐|Recommended|默认|Default|执行|Execution)[^（()）\n]{0,24}[）)]))))/i;
const PLAIN_OPTION_AFTER_RE =
  /^(?:`|\*\*|__){0,2}(?:\s*[（(][^（()）\n]{1,24}[）)])?(?:`|\*\*|__){0,2}\s*(?:[:：、—–]|-(?=\s|$)|\.(?=\s|$)|$)/;
const LETTER_OPTION_BODY_RE = /^[A-D](?:\*\*|__)?\s*[.)、:：]/;

const STRONG_OPTION_DETAIL_PREFIX_RE =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:优点|缺点|利弊|代价|风险|影响|适用|范围|原理|做法|差异|Pros?|Cons?)(?:\*\*|__)?\s*[:：]/i;
const GENERIC_NOTE_PREFIX_RE =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(?:说明|备注)(?:\*\*|__)?\s*[:：]/i;

const STRONG_DECISION_PROMPT_PATTERNS = [
  /(?:拍板点|决策点|待拍板|待决策|待选方案|待确认项|待确认点|待抉择)/,
  /(?:先|需要(?:你)?先?|请(?:你)?先?|待你先?)对齐(?:这一项|这项|这[一二三四五六\d]项|以下|下面|如下|第\s{0,2}[一二三四五六\d]{1,3}\s{0,2}[项点步])/,
  /(?:需要你|请(?:你|先|再)?|待你|等待(?:你)?|麻烦(?:你)?|烦请|还请|由你)[^。！？?!\n]{0,20}(?:拍板|抉择|定夺|做决定|选定|选出|选一下|挑一下|选择|确认(?:执行方式|方案|选项|方式|路线|路径|策略|方向|基线|边界|以下|下面|如下|这一项|这项))/,
  /(?:以下|下面|如下|上述|以上|这[两二三四五六\d][个套种项条]?|可选)[^。！？?!\n]{0,14}(?:方案|选项|方式|路径|路线|策略|执行方式|方向|做法|候选)[^。！？?!\n]{0,10}(?:供(?:你)?(?:选择|拍板|决策|参考选择)|请(?:你|先)?(?:拍板|选择|确认|决定|抉择)|待(?:你)?(?:拍板|确认|选择|决策|定夺)|需要(?:你)?(?:拍板|选择|确认|决定))/,
  /(?:^(?:#{1,6}\s+)?|(?:先|请|需要|待|下面|接下来|现在|这一步)[^。！？?!\n]{0,6})(?:确认|选择|决定|选定)(?:一下)?(?:本次|当前|接下来的?)?(?:执行方式|实施方案|实现方式|同步方案|推进方案|落地方式)(?=$|[:：。！!，,）)\s])/,
  /\b(?:decision\s+point|key\s+decision|pending\s+decision|options?\s+to\s+decide|choose\s+(?:between|from|an?\s+(?:option|approach|path|way|mode)))\b/i,
  /\b(?:please|need\s+(?:you|your\s+input)\s+to|waiting\s+(?:for\s+you\s+)?to)\s+(?:choose|select|pick|decide|confirm|align\s+on)\b[^.!?\n]{0,36}\b(?:option|options|approach|approaches|plan|plans|mode|modes|path|paths|track|tracks|one|way|direction|execution)\b/i,
  /\bplease\s+(?:choose|select|pick|decide)\b(?:\s+(?:one|between\s+them|below|above))?[.!:：]?$/i,
];

const RESOLVED_OR_RECAP_RE =
  /(?:已确认|已拍板|已选定|已决定|已敲定|已定案|已定稿|已完成|已落地|已实现|已提交|已合并|已通过|已采用|已采纳|已选择|已关闭|已解决|达成一致|最终选定|最终采用|最终决定|最终拍板|回顾|复盘|备查|归档|历史记录|\b(?:decided|confirmed|completed|resolved|finalized|adopted|archived|recap|retrospective)\b|\b(?:already|was|were|is|are)\s+(?:selected|chosen)\b)/i;

const DECISION_FINALIZED_RE =
  /(?:最终选定|最终采用|最终决定|最终拍板|已选定|已拍板|已决定|已敲定|已定案|已定稿|已采用|已采纳|已选择|达成一致|回顾|复盘|备查|归档|历史记录|(?:结论|方案|选项|结果)[^。！？?!\n]{0,6}已确认|\b(?:decided|finalized|adopted|archived|recap|retrospective)\b|\b(?:already|was|were|is|are)\s+(?:selected|chosen)\b)/i;

const TRAILING_RESOLVED_RE =
  /(?:最终选定|最终采用|最终决定|最终拍板|已确认|已拍板|已选定|已决定|已敲定|已定案|已定稿|已采用|已采纳|已选择|已落地|已完成|已实现|已提交|已合并|已通过|已修复|已关闭|已解决|已验证|达成一致|\b(?:decided|confirmed|completed|implemented|committed|merged|verified|resolved|finalized|adopted)\b|\b(?:already|was|were|is|are)\s+(?:selected|chosen)\b)/i;

const TRAILING_REPORT_ONLY_RE =
  /(?:(?:以上|综上|上述|本轮|本次)[^。！？!\n]{0,14}(?:调研|分析|对比|总结|结论|汇报|现状|说明|参考|备查|回顾|复盘)|(?:仅供参考|留作备查|先同步现状|暂不需要操作)|\b(?:for\s+reference\s+only|summary\s+only|analysis\s+only|research\s+conclusion)\b)/i;

const CN_DIGIT_MAP = {
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
};

// 从日志尾部读取指定字节窗口，避开开头半行和 UTF-8 截断
function readTailLines(filePath, maxBytes) {
  let fd = null;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return { lines: [], truncated: false };
    const readSize = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, readSize, startOffset);
    let slice = buf.subarray(0, bytesRead);
    if (startOffset > 0) {
      const firstNewline = slice.indexOf(0x0a);
      if (firstNewline === -1) return { lines: null, truncated: true };
      slice = slice.subarray(firstNewline + 1);
    }
    return { lines: slice.toString('utf8').split(/\r?\n/), truncated: startOffset > 0 };
  } catch {
    return { lines: [], truncated: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 读取当前轮次最后一条模型纯文本回复
 * @param {string} transcriptPath 会话日志路径
 * @returns {{ content: string, stepIndex: number | null } | null} 末条回复及步号；非纯文本收尾或不可读时返回 null
 */
export function readLatestPlannerResponse(transcriptPath) {
  const trimmed = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (!trimmed) return null;

  for (const windowBytes of TAIL_WINDOW_BYTES) {
    const { lines, truncated } = readTailLines(trimmed, windowBytes);
    if (lines === null) continue;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const type = String(entry.type ?? '');
      if (IGNORED_TAIL_TYPES.has(type)) continue;
      if (type === 'PLANNER_RESPONSE') {
        const content = typeof entry.content === 'string' ? entry.content : '';
        const stepIndex = Number.isInteger(entry.step_index) ? entry.step_index : null;
        return { content, stepIndex };
      }
      // 遇到用户输入或工具执行结果，说明末步不是纯文本收尾
      return null;
    }

    // 窗口从文件中间切入且只看到被忽略的系统事件时，扩大窗口继续查找
    if (truncated) continue;
    return null;
  }

  return null;
}

// 剔除代码块和引用块，避免代码注释或引文造成误报
function stripIgnoredMarkdown(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .replace(/^\s*>.*$/gm, '')
    .trim();
}

function normalizeOptionId(raw) {
  const upper = String(raw ?? '').toUpperCase();
  return CN_DIGIT_MAP[upper] ?? upper;
}

// 判断指定位置的 Native 是否指执行方式，排除常见技术词
function isNativeExecutionAt(text, startIdx, endIdx) {
  const beforeRaw = text.slice(0, startIdx);
  if (/[A-Za-z0-9_]-$/.test(beforeRaw)) {
    return false;
  }

  let before = beforeRaw;
  while (before.length > 0) {
    if (before.endsWith('**') || before.endsWith('__')) {
      before = before.slice(0, -2);
    } else if (/[ \t`"'“「【([]/.test(before[before.length - 1])) {
      before = before.slice(0, -1);
    } else {
      break;
    }
  }
  if (/原生$/.test(before)) {
    return false;
  }
  const prevWordMatch = /([A-Za-z]+)$/.exec(before);
  if (prevWordMatch && !NATIVE_EXEC_PREV_WORDS.has(prevWordMatch[1].toLowerCase())) {
    return false;
  }

  const afterRaw = text.slice(endIdx);
  if (/^-[A-Za-z0-9_]/.test(afterRaw)) {
    return false;
  }

  let after = afterRaw;
  while (after.length > 0) {
    if (after.startsWith('**') || after.startsWith('__')) {
      after = after.slice(2);
    } else if (/[`"'”」】\]]/.test(after[0])) {
      after = after.slice(1);
    } else {
      break;
    }
  }

  const rest = after.replace(/^[ \t]+/, '');
  if (!rest || rest[0] === '\n' || rest[0] === '\r') {
    return true;
  }
  if (/^[:：,，.。;；!?！？/|—–)）]/.test(rest) || /^-(?=\s|$)/.test(rest)) {
    return true;
  }
  if (NATIVE_EXEC_PAREN_RE.test(rest)) {
    return true;
  }
  if (NATIVE_EXEC_CN_NEXT_RE.test(rest)) {
    return true;
  }
  const nextWordMatch = /^([A-Za-z]+)/.exec(rest);
  if (nextWordMatch) {
    return NATIVE_EXEC_NEXT_WORDS.has(nextWordMatch[1].toLowerCase());
  }
  return false;
}

// 检查文本中是否包含作为执行方式使用的 Native
function hasNativeExecutionMention(text) {
  NATIVE_WORD_RE.lastIndex = 0;
  let match;
  while ((match = NATIVE_WORD_RE.exec(text)) !== null) {
    if (isNativeExecutionAt(text, match.index, match.index + match[0].length)) {
      return true;
    }
  }
  return false;
}

// 识别问句中 Subagent 与 Inline/Native 的二选一表达
function hasExecModeAlternativeQuestion(endingQuestion) {
  EXEC_ALT_SEP_RE.lastIndex = 0;
  let sepMatch;
  while ((sepMatch = EXEC_ALT_SEP_RE.exec(endingQuestion)) !== null) {
    const sepStart = sepMatch.index;
    const sepEnd = sepStart + sepMatch[0].length;
    const leftWindow = endingQuestion.slice(Math.max(0, sepStart - 24), sepStart);
    const rightWindow = endingQuestion.slice(sepEnd, Math.min(endingQuestion.length, sepEnd + 24));

    const leftHasSubagent = EXEC_SUBAGENT_RE.test(leftWindow);
    const rightHasSubagent = EXEC_SUBAGENT_RE.test(rightWindow);
    if (!leftHasSubagent && !rightHasSubagent) continue;

    let leftHasLocal = EXEC_INLINE_RE.test(leftWindow);
    let rightHasLocal = EXEC_INLINE_RE.test(rightWindow);
    if (!leftHasLocal || !rightHasLocal) {
      NATIVE_WORD_RE.lastIndex = 0;
      let nativeMatch;
      while ((nativeMatch = NATIVE_WORD_RE.exec(endingQuestion)) !== null) {
        const nStart = nativeMatch.index;
        const nEnd = nStart + nativeMatch[0].length;
        if (!isNativeExecutionAt(endingQuestion, nStart, nEnd)) continue;
        if (nEnd <= sepStart && sepStart - nEnd <= 24) {
          leftHasLocal = true;
        } else if (nStart >= sepEnd && nStart - sepEnd <= 24) {
          rightHasLocal = true;
        }
      }
    }

    if ((leftHasSubagent && rightHasLocal) || (leftHasLocal && rightHasSubagent)) {
      return true;
    }
  }
  return false;
}

function hasMultipleChoiceOptions(cleaned) {
  const groups = new Map();
  NAMED_OPTION_RE.lastIndex = 0;
  let match;
  while ((match = NAMED_OPTION_RE.exec(cleaned)) !== null) {
    const kind = match[1].toLowerCase();
    const id = normalizeOptionId(match[2]);
    if (!groups.has(kind)) groups.set(kind, new Set());
    groups.get(kind).add(id);
    if (groups.get(kind).size >= 2) return true;
  }

  const hasLocalExec = EXEC_INLINE_RE.test(cleaned) || hasNativeExecutionMention(cleaned);
  const hasSubagent = EXEC_SUBAGENT_RE.test(cleaned);
  if (hasLocalExec && hasSubagent) return true;

  const letters = new Set();
  LETTER_LIST_RE.lastIndex = 0;
  while ((match = LETTER_LIST_RE.exec(cleaned)) !== null) {
    letters.add(match[1].toUpperCase());
  }
  if (letters.has('A') && letters.has('B')) return true;

  return false;
}

function hasChoiceEndingQuestion(cleaned) {
  const tail = cleaned.slice(-ENDING_SLICE_CHARS).trim();
  if (!/[？?]/.test(tail)) return false;

  // 问号必须位于回复结尾，避免前文设问句后接长陈述句被误判
  const lastQuestionIdx = Math.max(tail.lastIndexOf('？'), tail.lastIndexOf('?'));
  const afterQuestion = tail.slice(lastQuestionIdx + 1).trim();
  if (afterQuestion.length > 24 || /[。\n]/.test(afterQuestion)) {
    return false;
  }

  const beforeQuestion = tail.slice(0, lastQuestionIdx + 1);
  const segStart = Math.max(
    beforeQuestion.lastIndexOf('\n'),
    beforeQuestion.lastIndexOf('。'),
    beforeQuestion.lastIndexOf('！'),
    beforeQuestion.lastIndexOf('!'),
  );
  const endingQuestion = beforeQuestion.slice(segStart + 1).trim();
  if (!endingQuestion) return false;

  return (
    CHOICE_QUESTION_PATTERNS.some((re) => re.test(endingQuestion)) ||
    hasExecModeAlternativeQuestion(endingQuestion)
  );
}

// 线性剥离文本末尾空白与 */_ 强调符，避免正则回溯
function stripTrailingEmphasis(text) {
  const str = String(text ?? '');
  let end = str.length;
  while (end > 0 && /\s/.test(str[end - 1])) {
    end -= 1;
  }
  while (end > 0 && (str[end - 1] === '*' || str[end - 1] === '_')) {
    end -= 1;
  }
  while (end > 0 && /\s/.test(str[end - 1])) {
    end -= 1;
  }
  return str.slice(0, end);
}

// 识别“请确认两点：”这类冒号悬空收尾，兜住漏弹 ask_question 的情况
function hasDanglingConfirmColon(rawContent, cleaned) {
  const rawTail = stripTrailingEmphasis(rawContent);
  if (!/[:：]$/.test(rawTail)) return false;

  const cleanedTail = stripTrailingEmphasis(cleaned);
  if (!/[:：]$/.test(cleanedTail)) return false;

  const tail = cleanedTail.slice(-ENDING_SLICE_CHARS);
  const segStart = Math.max(
    tail.lastIndexOf('\n'),
    tail.lastIndexOf('。'),
    tail.lastIndexOf('！'),
    tail.lastIndexOf('!'),
    tail.lastIndexOf('？'),
    tail.lastIndexOf('?'),
  );
  const endingLine = tail.slice(segStart + 1).trim();
  if (!endingLine || endingLine.length > 100) return false;

  return DANGLING_CONFIRM_COLON_PATTERNS.some((re) => re.test(endingLine));
}

// 去掉行首空白与外层粗体或反引号，便于识别选项行
function stripLeadingEmphasis(text) {
  let rest = text.trimStart();
  while (rest.startsWith('**') || rest.startsWith('__') || rest.startsWith('`')) {
    rest = rest.slice(rest.startsWith('`') ? 1 : 2).trimStart();
  }
  return rest;
}

function isOptionHeadingLine(line) {
  const match = /^\s*#{1,6}\s+(.+)$/.exec(line);
  if (!match) return false;
  const body = stripLeadingEmphasis(match[1]);
  return NAMED_OR_EXEC_OPTION_BODY_RE.test(body);
}

function isNonOptionHeadingLine(line) {
  return HEADING_LINE_RE.test(line) && !isOptionHeadingLine(line);
}

function getIndentWidth(line) {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 2;
    else break;
  }
  return width;
}

// 识别选项起始行及其排版形态，避免把缩进子项里的提及误当新选项
function parseOptionStartLine(line) {
  if (!line.trim()) return null;
  if (isOptionHeadingLine(line)) {
    return { kind: 'heading', indent: getIndentWidth(line) };
  }
  if (TABLE_ROW_RE.test(line) && !TABLE_SEP_RE.test(line)) {
    NAMED_OPTION_RE.lastIndex = 0;
    const hasNamed = NAMED_OPTION_RE.test(line);
    const hasExec =
      EXEC_INLINE_RE.test(line) || EXEC_SUBAGENT_RE.test(line) || hasNativeExecutionMention(line);
    if (hasNamed || hasExec) {
      return { kind: 'table', indent: getIndentWidth(line) };
    }
    return null;
  }

  const listMatch = LIST_ITEM_PREFIX_RE.exec(line);
  if (listMatch) {
    const indent = getIndentWidth(listMatch[1]);
    const body = stripLeadingEmphasis(line.slice(listMatch[0].length));
    if (NAMED_OR_EXEC_OPTION_BODY_RE.test(body) || LETTER_OPTION_BODY_RE.test(body)) {
      return { kind: 'list', indent };
    }
    return null;
  }

  const indent = getIndentWidth(line);
  if (indent === 0) {
    const body = stripLeadingEmphasis(line);
    if (LETTER_OPTION_BODY_RE.test(body)) {
      return { kind: 'plain', indent: 0 };
    }
    const namedMatch = NAMED_OR_EXEC_OPTION_BODY_RE.exec(body);
    if (namedMatch && PLAIN_OPTION_AFTER_RE.test(body.slice(namedMatch[0].length))) {
      return { kind: 'plain', indent: 0 };
    }
  }
  return null;
}

// 规整结构化选项列表，防止选项内部的缩进子项或尾段陈述句覆盖外层选项边界
function normalizeOptionEntries(rawEntries, mainLines) {
  let entries = rawEntries;
  const headingEntries = entries.filter((e) => e.kind === 'heading');
  if (headingEntries.length >= 2) {
    return headingEntries;
  }
  if (headingEntries.length > 0) {
    entries = entries.filter((e) => !(e.kind === 'list' && e.indent > 0));
  }
  const listEntries = entries.filter((e) => e.kind === 'list');
  if (listEntries.length > 0) {
    let topListIndent = listEntries[0].indent;
    for (const item of listEntries) {
      if (item.indent < topListIndent) topListIndent = item.indent;
    }
    entries = entries.filter((e) => !(e.kind === 'list' && e.indent > topListIndent));
  }
  const topListCount = entries.filter((e) => e.kind === 'list').length;
  const tableEntries = entries.filter((e) => e.kind === 'table');
  const hasSingleMultiTableHeader =
    tableEntries.length === 1 && hasMultipleChoiceOptions(mainLines[tableEntries[0].index]);
  if (topListCount >= 2 || tableEntries.length >= 2 || hasSingleMultiTableHeader) {
    entries = entries.filter((e) => e.kind !== 'plain');
  }
  return entries;
}

// 判断单句内是否存在未决强决策引导，并支持跨逗号的连续未决片段
function sentenceHasUnresolvedDecisionPrompt(sentence) {
  if (
    !RESOLVED_OR_RECAP_RE.test(sentence) &&
    !DECISION_FINALIZED_RE.test(sentence) &&
    !TRAILING_RESOLVED_RE.test(sentence)
  ) {
    return STRONG_DECISION_PROMPT_PATTERNS.some((re) => re.test(sentence));
  }

  const clauses = sentence
    .split(/[，,；;]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  let idx = 0;
  while (idx < clauses.length) {
    if (RESOLVED_OR_RECAP_RE.test(clauses[idx])) {
      idx += 1;
      continue;
    }
    let end = idx;
    while (end < clauses.length && !RESOLVED_OR_RECAP_RE.test(clauses[end])) {
      end += 1;
    }
    const spanText = clauses.slice(idx, end).join('，');
    if (STRONG_DECISION_PROMPT_PATTERNS.some((re) => re.test(spanText))) {
      const laterFinalized = clauses.slice(end).some((c) => DECISION_FINALIZED_RE.test(c));
      if (!laterFinalized) return true;
    }
    idx = end;
  }
  return false;
}

// 按句检查是否包含未决的强决策引导语，并防止前句引导被后句已定结案推翻
function hasStrongDecisionPrompt(text) {
  const sentences = String(text ?? '')
    .split(/(?:\.\s+|[。！？?!\n]+)/)
    .map((s) => s.trim())
    .filter(Boolean);

  let hasPrompt = false;
  for (const sentence of sentences) {
    if (sentenceHasUnresolvedDecisionPrompt(sentence)) {
      hasPrompt = true;
    } else if (DECISION_FINALIZED_RE.test(sentence)) {
      hasPrompt = false;
    }
  }
  return hasPrompt;
}

// 判断尾段是否属于已决结案，允许前半句交代已完成背景后紧跟未决强引导
function isTrailingResolved(trailingText, trailingHasStrongPrompt) {
  if (!trailingHasStrongPrompt) {
    return TRAILING_RESOLVED_RE.test(trailingText);
  }
  if (DECISION_FINALIZED_RE.test(trailingText)) {
    return true;
  }
  const sentences = String(trailingText ?? '')
    .split(/(?:\.\s+|[。！？?!\n]+)/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] ?? '';
  return (
    lastSentence.length > 0 &&
    !sentenceHasUnresolvedDecisionPrompt(lastSentence) &&
    TRAILING_RESOLVED_RE.test(lastSentence)
  );
}

// 判断待吸收行是否属于独立决策引导、结案声明或纯调研结论
function isTrailingControlLine(line) {
  return (
    TRAILING_RESOLVED_RE.test(line) ||
    TRAILING_REPORT_ONLY_RE.test(line) ||
    hasStrongDecisionPrompt(line)
  );
}

// 在末尾窗口内按分割线和非选项标题切分，定位最后一个待评估区块
function extractTrailingDecisionSection(cleaned) {
  const windowText = cleaned.slice(-DECISION_TAIL_CHARS);
  const lines = windowText.split(/\r?\n/);

  const sections = [];
  let currentLines = [];
  let currentBoundary = 'start';

  for (const line of lines) {
    if (HR_LINE_RE.test(line)) {
      if (currentLines.some((l) => l.trim())) {
        sections.push({ boundary: currentBoundary, lines: currentLines });
      }
      currentLines = [];
      currentBoundary = 'hr';
      continue;
    }
    if (isNonOptionHeadingLine(line)) {
      if (currentLines.some((l) => l.trim())) {
        sections.push({ boundary: currentBoundary, lines: currentLines });
      }
      currentLines = [line];
      currentBoundary = 'heading';
      continue;
    }
    currentLines.push(line);
  }
  if (currentLines.some((l) => l.trim())) {
    sections.push({ boundary: currentBoundary, lines: currentLines });
  }

  if (sections.length === 0) return null;

  const last = sections[sections.length - 1];
  // 兼容“方案列表在前 + 分割线 + 简短待拍板收尾（≤3行且≤200字）”
  if (last.boundary === 'hr' && sections.length >= 2) {
    const nonEmpty = last.lines.map((l) => l.trim()).filter(Boolean);
    const tailText = nonEmpty.join('\n');
    const prevText = sections[sections.length - 2].lines.join('\n');
    const hasHeading = nonEmpty.some((l) => HEADING_LINE_RE.test(l));
    const tailHasPrompt = hasStrongDecisionPrompt(tailText);
    if (
      !hasHeading &&
      nonEmpty.length > 0 &&
      nonEmpty.length <= HR_TRAIL_MAX_LINES &&
      tailText.length <= HR_TRAIL_MAX_CHARS &&
      !hasMultipleChoiceOptions(tailText) &&
      hasMultipleChoiceOptions(prevText) &&
      tailHasPrompt &&
      !isTrailingResolved(tailText, tailHasPrompt)
    ) {
      return {
        mainLines: sections[sections.length - 2].lines,
        hrTrailingLines: nonEmpty,
      };
    }
  }

  return {
    mainLines: last.lines,
    hrTrailingLines: [],
  };
}

// 计算最后一个选项展开说明块之后的首行位置，避免把选项内部说明误当收尾段
function findTrailingStartIndex(lines, optionEntries, lastOption) {
  let idx = lastOption.index + 1;

  if (lastOption.kind === 'list') {
    let sawBlank = false;
    while (idx < lines.length) {
      const raw = lines[idx];
      if (!raw.trim()) {
        sawBlank = true;
        idx += 1;
        continue;
      }
      const indent = getIndentWidth(raw);
      if (indent > lastOption.indent) {
        sawBlank = false;
        idx += 1;
        continue;
      }
      if (!sawBlank) {
        if (STRONG_OPTION_DETAIL_PREFIX_RE.test(raw)) {
          idx += 1;
          continue;
        }
        if (GENERIC_NOTE_PREFIX_RE.test(raw)) {
          if (isTrailingControlLine(raw)) break;
          idx += 1;
          continue;
        }
      }
      break;
    }
    return idx;
  }

  if (lastOption.kind === 'heading') {
    const prevOption = optionEntries.length >= 2 ? optionEntries[optionEntries.length - 2] : null;
    const prevHasBody =
      prevOption && prevOption.kind === 'heading'
        ? lines.slice(prevOption.index + 1, lastOption.index).some((l) => l.trim().length > 0)
        : true;

    if (!prevHasBody) {
      return idx;
    }

    while (idx < lines.length && !lines[idx].trim()) {
      idx += 1;
    }
    while (idx < lines.length && lines[idx].trim()) {
      idx += 1;
    }
    while (idx < lines.length) {
      let probe = idx;
      while (probe < lines.length && !lines[probe].trim()) {
        probe += 1;
      }
      if (probe >= lines.length) {
        idx = probe;
        break;
      }
      const nextLine = lines[probe];
      const isStrongDetail = STRONG_OPTION_DETAIL_PREFIX_RE.test(nextLine);
      const isGenericOrList =
        GENERIC_NOTE_PREFIX_RE.test(nextLine) || LIST_ITEM_PREFIX_RE.test(nextLine);
      if (isStrongDetail || isGenericOrList) {
        if (!isStrongDetail && isTrailingControlLine(nextLine)) break;
        idx = probe + 1;
        let stoppedEarly = false;
        while (idx < lines.length && lines[idx].trim()) {
          const lineInBlock = lines[idx];
          if (!STRONG_OPTION_DETAIL_PREFIX_RE.test(lineInBlock) && isTrailingControlLine(lineInBlock)) {
            stoppedEarly = true;
            break;
          }
          idx += 1;
        }
        if (stoppedEarly) break;
        continue;
      }
      break;
    }
    return idx;
  }

  if (lastOption.kind === 'table') {
    while (idx < lines.length && TABLE_ROW_RE.test(lines[idx])) {
      idx += 1;
    }
    return idx;
  }

  if (lastOption.kind === 'plain') {
    while (idx < lines.length) {
      const raw = lines[idx];
      if (!raw.trim()) break;
      const indent = getIndentWidth(raw);
      if (indent > lastOption.indent) {
        idx += 1;
        continue;
      }
      if (STRONG_OPTION_DETAIL_PREFIX_RE.test(raw)) {
        idx += 1;
        continue;
      }
      if (LIST_ITEM_PREFIX_RE.test(raw) || GENERIC_NOTE_PREFIX_RE.test(raw)) {
        if (isTrailingControlLine(raw)) break;
        idx += 1;
        continue;
      }
      break;
    }
    return idx;
  }

  return idx;
}

// 识别含强决策引导语、多方案列表且无问号结尾的漏弹场景
function hasDecisionOptionsWithoutQuestion(cleaned) {
  const cleanedTail = stripTrailingEmphasis(cleaned);
  if (!cleanedTail || TRAILING_QUESTION_RE.test(cleanedTail)) {
    return false;
  }

  const extracted = extractTrailingDecisionSection(cleaned);
  if (!extracted) return false;

  const { mainLines, hrTrailingLines } = extracted;
  const mainText = mainLines.join('\n').trim();
  if (!mainText || !hasMultipleChoiceOptions(mainText)) {
    return false;
  }

  const firstNonEmpty = mainLines.find((l) => l.trim().length > 0);
  if (firstNonEmpty && HEADING_LINE_RE.test(firstNonEmpty) && RESOLVED_OR_RECAP_RE.test(firstNonEmpty)) {
    return false;
  }

  const rawOptionEntries = [];
  for (let i = 0; i < mainLines.length; i++) {
    const parsed = parseOptionStartLine(mainLines[i]);
    if (parsed) {
      rawOptionEntries.push({ index: i, ...parsed });
    }
  }
  const optionEntries = normalizeOptionEntries(rawOptionEntries, mainLines);

  // 仅在结构化选项不足 2 项时启用单项多方案或单行内联回退路径
  const inlineMultiIndices = [];
  let singleMultiOptionEntry = null;
  if (optionEntries.length < 2) {
    if (
      optionEntries.length === 1 &&
      hasMultipleChoiceOptions(mainLines[optionEntries[0].index])
    ) {
      singleMultiOptionEntry = optionEntries[0];
    } else {
      const optionIdxSet = new Set(optionEntries.map((o) => o.index));
      for (let i = 0; i < mainLines.length; i++) {
        if (optionIdxSet.has(i)) continue;
        const line = mainLines[i];
        if (
          line.trim() &&
          getIndentWidth(line) === 0 &&
          !HEADING_LINE_RE.test(line) &&
          !TABLE_ROW_RE.test(line) &&
          hasMultipleChoiceOptions(line)
        ) {
          inlineMultiIndices.push(i);
        }
      }
    }
  }

  if (optionEntries.length < 2 && !singleMultiOptionEntry && inlineMultiIndices.length === 0) {
    return false;
  }

  let firstOptionIdx;
  let lastOption;
  if (optionEntries.length >= 2) {
    firstOptionIdx = optionEntries[0].index;
    lastOption = optionEntries[optionEntries.length - 1];
  } else if (singleMultiOptionEntry) {
    firstOptionIdx = singleMultiOptionEntry.index;
    lastOption = singleMultiOptionEntry;
  } else {
    const allIndices = [...optionEntries.map((o) => o.index), ...inlineMultiIndices];
    firstOptionIdx = Math.min(...allIndices);
    const lastIdx = Math.max(...allIndices);
    const matchedOpt = optionEntries.find((o) => o.index === lastIdx);
    lastOption = matchedOpt ?? { index: lastIdx, kind: 'inline', indent: 0 };
  }

  const rawLeading = mainLines
    .slice(0, firstOptionIdx)
    .map((l) => l.trim())
    .filter(Boolean);
  const leadingCandidates = [];
  let leadingBudget = MAX_LEADING_CONTEXT_CHARS;
  const hasLeadingHeading = rawLeading.length > 0 && HEADING_LINE_RE.test(rawLeading[0]);
  const leadingBody = hasLeadingHeading ? rawLeading.slice(1) : rawLeading;

  // 标题下正文已明确声明结案或回顾且无未决强引导时，仅屏蔽标题，不阻断后置强引导
  const leadingBodyText = leadingBody.join('\n');
  const suppressLeadingHeading =
    hasLeadingHeading &&
    leadingBody.length > 0 &&
    !hasStrongDecisionPrompt(leadingBodyText) &&
    DECISION_FINALIZED_RE.test(leadingBodyText);

  for (let i = leadingBody.length - 1; i >= 0 && leadingCandidates.length < MAX_LEADING_CONTEXT_LINES; i--) {
    const line = leadingBody[i];
    if (leadingCandidates.length > 0 && leadingBudget - line.length < 0) break;
    leadingCandidates.unshift(line);
    leadingBudget -= line.length;
  }
  if (hasLeadingHeading && !suppressLeadingHeading) {
    leadingCandidates.unshift(rawLeading[0]);
  }
  const leadingHasStrongPrompt = hasStrongDecisionPrompt(leadingCandidates.join('\n'));

  const inlineCheckIndices =
    singleMultiOptionEntry && singleMultiOptionEntry.kind !== 'table'
      ? [singleMultiOptionEntry.index]
      : inlineMultiIndices;

  let inlineHasStrongPrompt = false;
  for (const idx of inlineCheckIndices) {
    const line = mainLines[idx].trim();
    const lineHasStrongPrompt = hasStrongDecisionPrompt(line);
    if (lineHasStrongPrompt) {
      inlineHasStrongPrompt = true;
    } else if (TRAILING_RESOLVED_RE.test(line) || TRAILING_REPORT_ONLY_RE.test(line)) {
      return false;
    }
  }

  const trailingStartIdx = findTrailingStartIndex(mainLines, optionEntries, lastOption);
  const trailingLines = [
    ...mainLines
      .slice(trailingStartIdx)
      .map((l) => l.trim())
      .filter(Boolean),
    ...hrTrailingLines,
  ];

  let trailingHasStrongPrompt = false;
  if (trailingLines.length > 0) {
    const trailingText = trailingLines.join('\n');
    trailingHasStrongPrompt = hasStrongDecisionPrompt(trailingText);
    if (isTrailingResolved(trailingText, trailingHasStrongPrompt)) {
      return false;
    }
    if (!trailingHasStrongPrompt) {
      if (TRAILING_REPORT_ONLY_RE.test(trailingText)) {
        return false;
      }
      if (trailingText.length > TRAILING_PLAIN_MAX_CHARS) {
        return false;
      }
    }
  }

  return leadingHasStrongPrompt || inlineHasStrongPrompt || trailingHasStrongPrompt;
}

function classifyMissedAskQuestion(content) {
  const cleaned = stripIgnoredMarkdown(content);
  if (!cleaned) return null;
  if (hasMultipleChoiceOptions(cleaned) && hasChoiceEndingQuestion(cleaned)) {
    return 'choices';
  }
  if (hasDanglingConfirmColon(content, cleaned)) {
    return 'dangling_colon';
  }
  if (hasDecisionOptionsWithoutQuestion(cleaned)) {
    return 'decision_options';
  }
  return null;
}

/**
 * 判断纯文本回复是否漏弹了选项卡片
 * @param {string} content 模型回复正文
 * @returns {boolean} 命中漏弹 ask_question 特征时返回 true
 */
export function detectMissedAskQuestion(content) {
  return classifyMissedAskQuestion(content) !== null;
}

export function handleStop(input) {
  if (!input || typeof input !== 'object') return {};

  // 仅在正常无工具调用结束时介入；USER_CANCELED / ERROR / MAX_INVOCATIONS 等一律直接放行
  if (input.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }

  // 防死循环：若本轮已由 Stop hook 续跑，直接放行
  if (input.continuationActive === true) {
    return {};
  }

  const conversationId = getConversationId(input);
  let computedDecision;
  const lockedDecision = updateConversationState(conversationId, (state) => {
    const pendingDoc = state.pendingStopDocReview;
    const hasDoc = Array.isArray(pendingDoc?.modes) && pendingDoc.modes.length > 0;
    if (hasDoc) {
      // 消费并清除待办，作为防死循环的双重保障
      state.pendingStopDocReview = null;

      const modeText = pendingDoc.modes.map((m) => `REVIEW_MODE: ${m}`).join(' / ');
      const pathText = Array.isArray(pendingDoc.paths) ? pendingDoc.paths.join(', ') : '';

      computedDecision = {
        decision: 'continue',
        reason: `[Superpowers 文档审查未执行提醒] 本轮修改了 ${pathText}，尚未检测到派发只读 reviewer 审查（${modeText}）。请按门禁要求派发 reviewer 审查后再继续或结束。`,
      };
      return computedDecision;
    }

    const latest = readLatestPlannerResponse(input.transcriptPath);
    if (!latest || !latest.content) {
      computedDecision = {};
      return computedDecision;
    }

    if (latest.stepIndex !== null && state.lastAskQuestionGuardStep === latest.stepIndex) {
      computedDecision = {};
      return computedDecision;
    }

    const missedKind = classifyMissedAskQuestion(latest.content);
    if (!missedKind) {
      computedDecision = {};
      return computedDecision;
    }

    if (latest.stepIndex !== null) {
      state.lastAskQuestionGuardStep = latest.stepIndex;
    }

    const reason =
      missedKind === 'dangling_colon'
        ? '[选项提问门禁提醒] 本轮回复以冒号引出待确认或待选择事项，但未附问题也未调用 ask_question 就结束了。若需用户抉择，请直接调用 ask_question 弹出选项卡片（推荐项置顶加 (Recommended)）；若只需普通文本追问，请补全具体问题，不必重复前文。'
        : missedKind === 'decision_options'
          ? '[选项提问门禁提醒] 本轮回复引出了待拍板或待确认事项并列出了多个方案，但未调用 ask_question 就结束了。请直接调用 ask_question 弹出选项卡片（推荐项置顶加 (Recommended)），不必重复前面的方案正文。'
          : '[选项提问门禁提醒] 本轮回复列出了多个方案或选项并在末尾询问用户选择，但未调用 ask_question。请直接调用 ask_question 弹出选项卡片（推荐项置顶加 (Recommended)），不必重复前面的方案正文。';

    computedDecision = {
      decision: 'continue',
      reason,
    };
    return computedDecision;
  });

  return lockedDecision ?? computedDecision ?? {};
}

if (isDirectExecution(import.meta.url)) {
  try {
    writeJson(handleStop(readStdinJson()));
  } catch {
    writeJson({});
  }
}
