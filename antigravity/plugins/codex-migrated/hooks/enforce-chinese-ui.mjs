#!/usr/bin/env node
import {
  extractToolName,
  isDirectExecution,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const HAS_CJK_RE = /[\u4e00-\u9fff]/;
const HAS_LATIN_RE = /[A-Za-z]/;
const USER_WANTS_ENGLISH_RE =
  /(?:用英文|用英语|英文回答|英文回复|英语回答|英语回复|in\s+english|reply\s+in\s+english|respond\s+in\s+english|speak\s+english)/i;

function isPureEnglishText(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return HAS_LATIN_RE.test(trimmed) && !HAS_CJK_RE.test(trimmed);
}

function getToolArgs(input) {
  const args = input?.toolCall?.args ?? input?.tool_input ?? input?.args;
  return args && typeof args === 'object' ? args : {};
}

export function handleEnforceChineseUi(input) {
  if (!input || typeof input !== 'object') {
    return { decision: 'allow' };
  }

  if (
    typeof input.lastUserInput === 'string' &&
    USER_WANTS_ENGLISH_RE.test(input.lastUserInput)
  ) {
    return { decision: 'allow' };
  }

  const toolName = extractToolName(input);
  const args = getToolArgs(input);
  const violations = [];

  if (toolName === 'update_focus') {
    if (isPureEnglishText(args.focus)) {
      violations.push(`focus="${args.focus}"`);
    }
  } else if (toolName === 'update_steps') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    for (let i = 0; i < steps.length; i += 1) {
      const title = steps[i]?.title;
      if (isPureEnglishText(title)) {
        violations.push(`steps[${i}].title="${title}"`);
      }
    }
  } else if (toolName === 'run_command') {
    if (isPureEnglishText(args.toolSummary)) {
      violations.push(`toolSummary="${args.toolSummary}"`);
    }
  } else if (toolName === 'ask_question') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i]?.question;
      if (isPureEnglishText(q)) {
        violations.push(`questions[${i}].question="${q}"`);
      }
    }
  }

  if (violations.length > 0) {
    return {
      decision: 'deny',
      reason: `语言硬约束拦截：${toolName} 包含纯英文用户可见文本（${violations.slice(0, 3).join(', ')}）。请改用中文简体重写后再调用（代码标识符、命令与路径可保留英文）。`,
    };
  }

  return { decision: 'allow' };
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    writeJson(handleEnforceChineseUi(input));
  } catch {
    writeJson({ decision: 'allow' });
  }
}
