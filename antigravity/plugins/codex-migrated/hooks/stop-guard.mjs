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
  /\bwhich\s+(?:option|approach|plan|way|mode|path|one)\b/i,
];

const DANGLING_CONFIRM_COLON_PATTERNS = [
  /(?:请|麻烦|烦请|帮我|帮忙|先跟你|需要你|待你|还请|可以先)[^。！？!\n]{0,18}(?:确认|核对|选择|选一下|选出|挑一下|决定|拍板|定一下|明确|回答)[^。！？!\n]{0,16}[:：]$/,
  /(?:^|[，,；;]\s*|接下来|下面|现在)(?:先)?(?:确认|选择|选一下|挑一下|定一下)(?:一下|以下|下面|如下|这)?[^。！？!\n]{0,16}[:：]$/,
  /(?:有|以下|下面|还有|先看)[^。！？!\n]{0,12}(?:问题|点|件事|项|方案|选项|方向|方式)[^。！？!\n]{0,12}(?:需要你|请你|待你|先)?(?:确认|选择|决定|拍板|明确|回答)[:：]$/,
  /\bplease\s+(?:confirm|choose|select|pick|clarify|decide)\b[^.!?\n]{0,40}:$/i,
];

const TRAILING_EMPHASIS_RE = /(?:\*{1,2}|_{1,2})+\s*$/;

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

  const hasInline = /(?:Inline(?:\s+Execution)?|内联执行|当前会话直接实现)/i.test(cleaned);
  const hasSubagent = /(?:Subagent(?:-Driven)?|子代理驱动|子代理执行)/i.test(cleaned);
  if (hasInline && hasSubagent) return true;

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

  return CHOICE_QUESTION_PATTERNS.some((re) => re.test(endingQuestion));
}

// 识别“请确认两点：”这类冒号悬空收尾，兜住漏弹 ask_question 的情况
function hasDanglingConfirmColon(rawContent, cleaned) {
  const rawTail = String(rawContent ?? '').trim().replace(TRAILING_EMPHASIS_RE, '');
  if (!/[:：]$/.test(rawTail)) return false;

  const cleanedTail = cleaned.replace(TRAILING_EMPHASIS_RE, '');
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

function classifyMissedAskQuestion(content) {
  const cleaned = stripIgnoredMarkdown(content);
  if (!cleaned) return null;
  if (hasMultipleChoiceOptions(cleaned) && hasChoiceEndingQuestion(cleaned)) {
    return 'choices';
  }
  if (hasDanglingConfirmColon(content, cleaned)) {
    return 'dangling_colon';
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
