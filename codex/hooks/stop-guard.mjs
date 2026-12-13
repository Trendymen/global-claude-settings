#!/usr/bin/env node
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

import {
  isDirectExecution,
  isSamePath,
  normalizeFsPath,
  parseDelegateJsonOutput,
  readHookInput,
  runCreatorFrameworkDelegate,
} from './creatorframework-root.mjs';
import {
  buildStopBlock,
  getSessionId,
  updateSessionState,
  writeJson,
} from './lib/hook-utils.mjs';

const DELEGATE_SCRIPT_PATH = 'agent-tools/hooks/cf-codex-hook.mjs';
const READ_CHUNK_BYTES = 256 * 1024;
const ENDING_SLICE_CHARS = 260;

const VALID_DOC_MODES = new Set(['SPEC_DOCUMENT', 'PLAN_DOCUMENT']);
const REVIEW_PHASE_RE_REVIEW_RE =
  /(?:(?<![A-Za-z0-9_])|\\[nrt])REVIEW_PHASE\s*:\s*RE_REVIEW(?![A-Za-z0-9_])/i;
const REVIEW_MODE_SPEC_RE =
  /(?:(?<![A-Za-z0-9_])|\\[nrt])REVIEW_MODE\s*:\s*SPEC_DOCUMENT(?![A-Za-z0-9_])/i;
const REVIEW_MODE_PLAN_RE =
  /(?:(?<![A-Za-z0-9_])|\\[nrt])REVIEW_MODE\s*:\s*PLAN_DOCUMENT(?![A-Za-z0-9_])/i;
const ASYNC_PROMPT_TOOL_NAME = 'request_user_input_async';
const ASYNC_PROMPT_TOOL_CALL_RE = /\brequest_user_input_async\s*\(/;
const ASYNC_PROMPT_TOOL_EXACT_RE = /^(?:functions\.)?request_user_input_async$/;
const EXEC_SEND_MESSAGE_CALL_RE = /\bsend_message\s*\(/;
const EXEC_SPAWN_AGENT_CALL_RE = /\bspawn_agent\s*\(/;
const EXEC_SPAWN_REVIEWER_ROLE_RE =
  /['"]?(?:agent_type|agentType|role|type)['"]?\s*:\s*['"`]reviewer['"`]/i;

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

function getTranscriptPath(input) {
  const raw = input?.transcript_path ?? input?.transcriptPath;
  return typeof raw === 'string' ? raw.trim() : '';
}

function getTurnId(input) {
  const raw = input?.turn_id ?? input?.turnId;
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

function getPermissionMode(input) {
  const raw = input?.permission_mode ?? input?.permissionMode;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

// 分块按换行流式遍历文件指定字节区间，避免大日志一次读入内存和 UTF-8 半行崩溃
function forEachTranscriptLineInRange(filePath, startOffset, onLine) {
  const normalized = normalizeFsPath(filePath);
  if (!normalized) return;

  let fd = -1;
  try {
    const fileStat = statSync(normalized);
    if (!fileStat.isFile() || fileStat.size <= 0) return;

    const safeStart =
      Number.isSafeInteger(startOffset) && startOffset >= 0 && startOffset <= fileStat.size
        ? startOffset
        : 0;
    if (safeStart >= fileStat.size) return;

    fd = openSync(normalized, 'r');
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pos = safeStart;
    let lineStartOffset = safeStart;
    let carryChunks = [];

    while (pos < fileStat.size) {
      const toRead = Math.min(READ_CHUNK_BYTES, fileStat.size - pos);
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;

      const slice = chunkBuf.subarray(0, bytesRead);
      let cursor = 0;

      while (cursor < slice.length) {
        const nlIdx = slice.indexOf(0x0a, cursor);
        if (nlIdx === -1) break;

        let lineBuf;
        if (carryChunks.length > 0) {
          carryChunks.push(slice.subarray(cursor, nlIdx));
          lineBuf = Buffer.concat(carryChunks);
          carryChunks = [];
        } else {
          lineBuf = slice.subarray(cursor, nlIdx);
        }

        const currentLineStart = lineStartOffset;
        lineStartOffset += lineBuf.length + 1;
        const shouldStop = onLine(lineBuf, currentLineStart);
        if (shouldStop === true) return;
        cursor = nlIdx + 1;
      }

      if (cursor < slice.length) {
        carryChunks.push(Buffer.from(slice.subarray(cursor)));
      }
    }

    if (carryChunks.length > 0) {
      const trailingBuf = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks);
      onLine(trailingBuf, lineStartOffset);
    }
  } catch {
    // 日志不存在或读取失败时静默放过
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

function extractTextFromCallArguments(rawArgs, { isSpawnAgent = false } = {}) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (!trimmed) return '';
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        args = parsed;
      }
    } catch {
      return isSpawnAgent ? '' : trimmed;
    }
  }

  if (typeof args === 'string') return isSpawnAgent ? '' : args;
  if (!args || typeof args !== 'object') return '';

  if (isSpawnAgent) {
    const rawRole = args.agent_type ?? args.agentType ?? args.role ?? args.type ?? '';
    const role = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : '';
    if (role !== 'reviewer') return '';
  }

  const parts = [];
  for (const key of ['message', 'Message', 'prompt', 'Prompt', 'input', 'text', 'content']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      parts.push(args[key]);
    }
  }
  if (parts.length > 0) return parts.join('\n');

  try {
    return JSON.stringify(args);
  } catch {
    return '';
  }
}

// 仅放行真正调用 send_message 或向 reviewer 调用 spawn_agent 的 exec 片段
function isExecReReviewDispatch(execText) {
  if (EXEC_SEND_MESSAGE_CALL_RE.test(execText)) return true;
  if (EXEC_SPAWN_AGENT_CALL_RE.test(execText)) {
    return EXEC_SPAWN_REVIEWER_ROLE_RE.test(execText);
  }
  return false;
}

function extractClearedModesFromRecord(record) {
  const matchedModes = [];
  if (!record || typeof record !== 'object') return matchedModes;
  const payload =
    record.type === 'response_item' && record.payload && typeof record.payload === 'object'
      ? record.payload
      : record;

  let text = '';
  if (payload.type === 'function_call') {
    const toolName = String(payload.name ?? '').trim().replace(/^functions\./i, '');
    if (toolName === 'send_message' || toolName === 'spawn_agent') {
      text = extractTextFromCallArguments(payload.arguments, {
        isSpawnAgent: toolName === 'spawn_agent',
      });
    }
  } else if (payload.type === 'custom_tool_call') {
    const toolName = String(payload.name ?? '').trim();
    if (toolName === 'exec' || toolName === 'functions.exec') {
      const rawExecText =
        typeof payload.input === 'string'
          ? payload.input
          : payload.input && typeof payload.input === 'object'
            ? extractTextFromCallArguments(payload.input)
            : '';
      if (rawExecText && isExecReReviewDispatch(rawExecText)) {
        text = rawExecText;
      }
    }
  }

  if (!text || !REVIEW_PHASE_RE_REVIEW_RE.test(text)) return matchedModes;
  if (REVIEW_MODE_SPEC_RE.test(text)) matchedModes.push('SPEC_DOCUMENT');
  if (REVIEW_MODE_PLAN_RE.test(text)) matchedModes.push('PLAN_DOCUMENT');
  return matchedModes;
}

// 按各模式各自写入偏移增量扫描日志，识别 SPEC_DOCUMENT / PLAN_DOCUMENT 复审核销
function scanClearedDocReviewModes(transcriptPath, pending, pendingModes) {
  const clearedModes = new Set();
  if (!transcriptPath || !Array.isArray(pendingModes) || pendingModes.length === 0) {
    return clearedModes;
  }

  const normalizedPath = normalizeFsPath(transcriptPath);
  if (!normalizedPath) return clearedModes;

  let fileSize = 0;
  try {
    const fileStat = statSync(normalizedPath);
    if (!fileStat.isFile()) return clearedModes;
    fileSize = fileStat.size;
  } catch {
    return clearedModes;
  }

  const savedPath = typeof pending?.transcriptPath === 'string' ? pending.transcriptPath : '';
  const pathChanged = Boolean(savedPath && !isSamePath(savedPath, normalizedPath));
  const fallbackOffset =
    !pathChanged &&
    Number.isSafeInteger(pending?.transcriptOffsetAtWrite) &&
    pending.transcriptOffsetAtWrite >= 0 &&
    pending.transcriptOffsetAtWrite <= fileSize
      ? pending.transcriptOffsetAtWrite
      : 0;
  const rawModeOffsets =
    pending?.modeOffsets && typeof pending.modeOffsets === 'object' ? pending.modeOffsets : null;

  const modeStartOffsets = new Map();
  let minStartOffset = fileSize;
  for (const mode of pendingModes) {
    const raw = rawModeOffsets ? rawModeOffsets[mode] : undefined;
    let candidate;
    if (pathChanged) {
      candidate = 0;
    } else if (raw !== undefined) {
      candidate = Number.isSafeInteger(raw) && raw >= 0 && raw <= fileSize ? raw : 0;
    } else {
      candidate = fallbackOffset;
    }
    modeStartOffsets.set(mode, candidate);
    if (candidate < minStartOffset) minStartOffset = candidate;
  }

  forEachTranscriptLineInRange(normalizedPath, minStartOffset, (lineBuf, lineStartOffset) => {
    if (!lineBuf || lineBuf.length === 0) return false;
    const rawLine = lineBuf.toString('utf8').trim();
    if (!rawLine || !/RE_REVIEW/i.test(rawLine)) return false;

    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return false;
    }
    const recordModes = extractClearedModesFromRecord(parsed);
    for (const mode of recordModes) {
      if (modeStartOffsets.has(mode) && lineStartOffset >= modeStartOffsets.get(mode)) {
        clearedModes.add(mode);
      }
    }
    return clearedModes.size >= pendingModes.length;
  });

  return clearedModes;
}

function filterPathsForModes(paths, modes) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const modeSet = new Set(modes);
  if (modeSet.has('SPEC_DOCUMENT') && modeSet.has('PLAN_DOCUMENT')) {
    return paths;
  }
  const filtered = paths.filter((item) => {
    const posix = String(item).replaceAll('\\', '/');
    if (modeSet.has('SPEC_DOCUMENT') && /(?:^|\/)docs\/superpowers\/specs\//i.test(posix)) {
      return true;
    }
    if (modeSet.has('PLAN_DOCUMENT') && /(?:^|\/)docs\/superpowers\/plans\//i.test(posix)) {
      return true;
    }
    return false;
  });
  return filtered.length > 0 ? filtered : paths;
}

// 递归检查扁平或命名空间嵌套的工具声明列表
function listContainsAsyncPromptTool(list, depth = 0) {
  if (!Array.isArray(list) || depth > 5) return false;
  for (const item of list) {
    if (typeof item === 'string' && ASYNC_PROMPT_TOOL_EXACT_RE.test(item.trim())) {
      return true;
    }
    if (item && typeof item === 'object') {
      const name = String(item.name ?? item.function?.name ?? '').trim();
      if (ASYNC_PROMPT_TOOL_EXACT_RE.test(name)) return true;
      if (Array.isArray(item.tools) && listContainsAsyncPromptTool(item.tools, depth + 1)) {
        return true;
      }
      if (
        Array.isArray(item.available_tools) &&
        listContainsAsyncPromptTool(item.available_tools, depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

function recordIndicatesAsyncPromptTool(record) {
  if (!record || typeof record !== 'object') return false;
  const recordType = String(record.type ?? '').trim();
  const innerPayload =
    record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
      ? record.payload
      : null;
  const payload = recordType === 'response_item' && innerPayload ? innerPayload : record;

  if (payload.type === 'message') return false;

  if (payload.type === 'function_call') {
    return ASYNC_PROMPT_TOOL_EXACT_RE.test(String(payload.name ?? '').trim());
  }

  if (payload.type === 'custom_tool_call') {
    const toolName = String(payload.name ?? '').trim();
    if (ASYNC_PROMPT_TOOL_EXACT_RE.test(toolName)) return true;
    if (toolName === 'exec' || toolName === 'functions.exec') {
      const text =
        typeof payload.input === 'string' ? payload.input : extractTextFromCallArguments(payload.input);
      return ASYNC_PROMPT_TOOL_CALL_RE.test(text);
    }
    return false;
  }

  // 仅检查结构化工具声明字段，不扫描 base_instructions 等静态提示文本
  return (
    listContainsAsyncPromptTool(record.tools) ||
    listContainsAsyncPromptTool(record.available_tools) ||
    listContainsAsyncPromptTool(innerPayload?.tools) ||
    listContainsAsyncPromptTool(innerPayload?.available_tools)
  );
}

function transcriptHasAsyncPromptTool(transcriptPath) {
  if (!transcriptPath) return false;
  const needle = Buffer.from(ASYNC_PROMPT_TOOL_NAME, 'utf8');
  let found = false;

  forEachTranscriptLineInRange(transcriptPath, 0, (lineBuf) => {
    if (!lineBuf || !lineBuf.includes(needle)) return false;
    let parsed;
    try {
      parsed = JSON.parse(lineBuf.toString('utf8'));
    } catch {
      return false;
    }
    if (recordIndicatesAsyncPromptTool(parsed)) {
      found = true;
      return true;
    }
    return false;
  });

  return found;
}

function hasAvailablePromptTool(input) {
  if (getPermissionMode(input) === 'plan') return true;
  const transcriptPath = getTranscriptPath(input);
  return transcriptHasAsyncPromptTool(transcriptPath);
}

// 剔除代码块和引用块，避免示例内容造成误报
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

// 识别“请确认以下两点：”这类冒号悬空收尾，避免残缺回复直接结束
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

/** 检测末条回复是否漏用提问工具或冒号悬空，未命中返回 null。 */
export function detectMissedPromptTool(content, input = {}) {
  if (typeof content !== 'string' || !content.trim()) return null;

  const cleaned = stripIgnoredMarkdown(content);
  if (!cleaned) return null;

  const isChoices = hasMultipleChoiceOptions(cleaned) && hasChoiceEndingQuestion(cleaned);
  const isDanglingColon = hasDanglingConfirmColon(content, cleaned);
  if (!isChoices && !isDanglingColon) return null;

  const hasPromptTool = hasAvailablePromptTool(input);
  if (isChoices && hasPromptTool) {
    return {
      kind: 'choices',
      hasPromptTool: true,
      reason:
        '[选项提问门禁提醒] 本轮回复列出了多个方案或选项并在末尾询问用户选择，但未调用提问工具。请直接调用 functions.request_user_input_async（Plan 模式下调用 functions.request_user_input）弹出选项卡片（推荐项置顶加 (Recommended)），不必重复前面的方案正文。',
    };
  }

  if (isDanglingColon) {
    const reason = hasPromptTool
      ? '[选项提问门禁提醒] 本轮回复以冒号引出待确认或待选择事项，但未附问题也未调用提问工具就结束了。若需用户抉择，请直接调用 functions.request_user_input_async（Plan 模式下调用 functions.request_user_input）弹出选项卡片（推荐项置顶加 (Recommended)）；若只需普通文本追问，请补全具体问题，不必重复前文。'
      : '[输出完整性提醒] 本轮回复以冒号引出待确认或待选择事项，但未附具体问题就结束了。请补全具体问题或选项后再结束本轮，不必重复前文。';

    return {
      kind: 'dangling_colon',
      hasPromptTool,
      reason,
    };
  }

  return null;
}

/** 处理 Stop 事件，按 P1 文档审查、P2 tscheck、P3 提问兜底顺序裁决。 */
export function handleStop(input, deps = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;

  if (input.stop_hook_active === true || input.stopHookActive === true) {
    return null;
  }

  const sessionId = getSessionId(input);
  const explicitTranscriptPath = getTranscriptPath(input);

  // P1: Superpowers Spec/Plan 写入后未审查门禁（最高优先级）
  const p1Decision = updateSessionState(sessionId, (state) => {
    const pending =
      state.pendingStopDocReview && typeof state.pendingStopDocReview === 'object'
        ? state.pendingStopDocReview
        : null;
    const rawModes = Array.isArray(pending?.modes) ? pending.modes : [];
    const modes = rawModes.filter((mode) => VALID_DOC_MODES.has(mode));
    if (modes.length === 0) {
      return { blocked: false };
    }

    const effectiveTranscriptPath =
      explicitTranscriptPath ||
      (typeof pending.transcriptPath === 'string' ? pending.transcriptPath : '');

    const clearedModes = scanClearedDocReviewModes(effectiveTranscriptPath, pending, modes);
    const remainingModes = modes.filter((mode) => !clearedModes.has(mode));

    state.pendingStopDocReview = null;

    if (remainingModes.length === 0) {
      return { blocked: false };
    }

    return {
      blocked: true,
      modes: remainingModes,
      paths: filterPathsForModes(pending.paths, remainingModes),
    };
  });

  if (p1Decision?.blocked) {
    const modeText = p1Decision.modes.map((mode) => `REVIEW_MODE: ${mode}`).join(' / ');
    const pathText =
      p1Decision.paths.length > 0 ? p1Decision.paths.join(', ') : 'docs/superpowers 文档';
    return buildStopBlock(
      `[Superpowers 文档审查未执行提醒] 本轮修改了 ${pathText}，尚未检测到派发只读 reviewer 审查或完成复审（${modeText}）。请按门禁要求派发 reviewer 审查（修复后复用原 reviewer 执行 RE_REVIEW）后再继续或结束。`,
    );
  }

  // P2: CreatorFramework 未执行 tscheck.mjs 门禁（次优先级）
  const delegateFn =
    typeof deps?.runDelegate === 'function' ? deps.runDelegate : runCreatorFrameworkDelegate;
  try {
    const delegateResult = delegateFn({
      input,
      rawInput: deps?.rawInput,
      homeDir: deps?.homeDir,
      cwd: deps?.cwd,
      env: deps?.env,
      execute: deps?.execute,
      relativeScriptPath: DELEGATE_SCRIPT_PATH,
      args: ['--event=stop'],
    });

    if (delegateResult?.delegated && delegateResult.status === 0) {
      const parsed = parseDelegateJsonOutput(delegateResult.stdout);
      if (parsed?.decision === 'block' && typeof parsed.reason === 'string' && parsed.reason.trim()) {
        return buildStopBlock(parsed.reason);
      }
    }
  } catch {
    // 委托异常时跳过 P2，继续进入 P3
  }

  // P3: 末条助手回复漏用提问工具或冒号悬空兜底
  const lastAssistantMessage = input.last_assistant_message ?? input.lastAssistantMessage ?? '';
  const detected = detectMissedPromptTool(lastAssistantMessage, input);
  if (!detected) return null;

  const turnId = getTurnId(input);
  if (turnId) {
    const shouldBlock = updateSessionState(sessionId, (state) => {
      if (state.lastPromptGuardTurnId === turnId) return false;
      state.lastPromptGuardTurnId = turnId;
      return true;
    });
    if (!shouldBlock) return null;
  }

  return buildStopBlock(detected.reason);
}

if (isDirectExecution(import.meta.url)) {
  try {
    const rawInput = readFileSync(0, 'utf8');
    if (rawInput.trim()) {
      const input = readHookInput(rawInput);
      const output = handleStop(input, { rawInput });
      if (output) writeJson(output);
    }
  } catch {
    // Stop 钩子异常时静默放行，避免阻塞正常结束
  }
}
