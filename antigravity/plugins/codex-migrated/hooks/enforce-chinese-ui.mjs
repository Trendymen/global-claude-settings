#!/usr/bin/env node
import { extractUserRequestText } from './lib/compaction-guard.mjs';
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
const ENGLISH_RESPONSE_STARTER_RE =
  /^(?:yes|no|keep|use|skip|run|create|delete|update|enable|disable|continue|cancel|proceed|ignore|allow|deny|auto|manual|switch|start|stop|only|all)(?=\s|[,:;!?]|\.(?:\s|$)|$)/i;
const SINGLE_PROSE_STARTER_RE =
  /^(?:yes|no|keep|use|skip|run|create|delete|update|enable|disable|continue|cancel|proceed|ignore|allow|deny|auto|manual|switch|start|stop|only|all)$/i;
// 常见小写 CLI 可执行名，避免与英文句首动词（如 Make / Go / Find）混淆
const CLI_COMMAND_HEAD_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:sudo\s+)?(?:npm|npx|pnpm|pnpx|yarn|node|bun|bunx|deno|git|gh|hg|docker|podman|kubectl|helm|terraform|aws|gcloud|az|python|python3|pip|pip3|pytest|uv|poetry|cargo|rustc|rustup|cmake|mvn|gradle|dotnet|tsc|tsx|eslint|prettier|vitest|jest|playwright|vite|esbuild|turbo|brew|apt|apt-get|yum|dnf|pacman|winget|choco|scoop|curl|wget|ssh|scp|rsync|rg|fd|jq|yq|wc|xargs|uniq|bash|zsh|sh|fish|pwsh|powershell|codex|agy|claude|claude-mem)(?=\s|$)/;
// 与普通英文词同形的命令，只在带常见子命令、参数旗标或路径时算作命令
const AMBIGUOUS_CLI_HEAD_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:go\s+(?:test|build|run|mod|vet|fmt|get|install|env|generate)(?=\s|$)|make\s+[A-Za-z0-9_.:/-]+$|find\s+(?:[.~/\\]|[A-Za-z0-9_.-]+\s+-[A-Za-z])|(?:ls|cat|cp|mv|rm|mkdir|chmod|chown|ln|grep|sed|awk|tar|zip|unzip|head|tail|sort|cut|tr|tee)\s+(?:-[A-Za-z0-9-]+|[.~/\\]|\S+[/.]\S+))/;
// 未加引号的参数中出现英文句子功能词时，不按纯 CLI 命令放行
const CLI_PROSE_WORD_RE =
  /(?:^|\s)(?:the|a|an|is|are|was|were|be|been|being|should|would|could|must|will|can|cannot|please|instead|before|after|because|when|while|whether|without|already|directly|automatically|manually|currently|only|just|still|also|then|into|onto|about|around|through)(?=\s|$)/i;

function isPureEnglishText(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return HAS_LATIN_RE.test(trimmed) && !HAS_CJK_RE.test(trimmed);
}

function stripQuotedSegments(text) {
  return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
}

function isSingleCliSegment(segment) {
  const trimmed = segment.trim();
  if (!trimmed || /[?!]$/.test(trimmed)) return false;
  if (!CLI_COMMAND_HEAD_RE.test(trimmed) && !AMBIGUOUS_CLI_HEAD_RE.test(trimmed)) {
    return false;
  }
  const unquoted = stripQuotedSegments(trimmed).replace(/\s+/g, ' ').trim();
  return !CLI_PROSE_WORD_RE.test(unquoted);
}

function isCliCommandOption(text) {
  const segments = text.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const pipeParts = segment.split(/\s+\|\s+/);
    return pipeParts.length > 0 && pipeParts.every((part) => isSingleCliSegment(part));
  });
}

function isCodeOrTechToken(token) {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (/^`[^`]+`$/.test(trimmed)) return true;
  if (/^(?:https?:\/\/|[~./\\-]|[A-Za-z]:[\\/])/i.test(trimmed)) return true;
  if (/\s/.test(trimmed)) return false;
  if (!/^[A-Za-z0-9_./:@+=#~$%-]+$/.test(trimmed)) return false;
  if (/[_/:@+=#~$%0-9]/.test(trimmed) || /[A-Za-z0-9_]\.[A-Za-z0-9_]/.test(trimmed)) return true;
  if (/[a-z][A-Z]/.test(trimmed)) return true;
  if (/^[A-Z]{2,}$/.test(trimmed)) return true;
  if (/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/.test(trimmed) && !SINGLE_PROSE_STARTER_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function isProperNounPhrase(item) {
  const tokens = item.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && SINGLE_PROSE_STARTER_RE.test(tokens[0])) {
    return false;
  }
  return tokens.every(
    (token) =>
      isCodeOrTechToken(token) ||
      (/^[A-Z][A-Za-z0-9.'-]*$/.test(token) && !SINGLE_PROSE_STARTER_RE.test(token)),
  );
}

function isNonProseTechnicalOption(stripped) {
  if (/^(?:https?:\/\/|[~./\\-]|[A-Za-z]:[\\/]|`[^`]+`$)/i.test(stripped)) {
    return true;
  }
  if (/^[A-Za-z0-9_./:@-]+$/.test(stripped)) {
    return true;
  }
  if (isCliCommandOption(stripped)) {
    return true;
  }
  if (isProperNounPhrase(stripped)) {
    return true;
  }
  // 放行由常见分隔符连接的多个代码标识符、命令或专有名词（如 edit_file / write_file）
  const listItems = stripped
    .split(/\s*,\s*|\s*(?:\||->|=>)\s*|\s+(?:\/|\+|&)\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (listItems.length >= 2) {
    return listItems.every(
      (item) => isCodeOrTechToken(item) || isCliCommandOption(item) || isProperNounPhrase(item),
    );
  }
  return false;
}

export function isPureEnglishProseOption(value) {
  if (!isPureEnglishText(value)) return false;
  const stripped = value
    .replace(/\(\s*Recommended\s*\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped || !HAS_LATIN_RE.test(stripped)) return false;
  if (isNonProseTechnicalOption(stripped)) return false;

  // 词元提取保留下划线，避免把 edit_file 拆成多个英文单词
  const tokens = stripped.match(/[A-Za-z_][A-Za-z0-9_'-]*/g) ?? [];
  if (tokens.length < 2) return false;
  if (ENGLISH_RESPONSE_STARTER_RE.test(stripped)) return true;

  const hasLowercaseProseWord = tokens.some(
    (token) => /^[a-z]/.test(token) && !isCodeOrTechToken(token),
  );
  return tokens.length >= 3 && hasLowercaseProseWord;
}

function getToolArgs(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? input?.args;
  return args && typeof args === 'object' ? args : {};
}

export function handleEnforceChineseUi(input) {
  if (!input || typeof input !== 'object') {
    return { decision: 'allow' };
  }

  const userPrompt = extractUserRequestText(input.lastUserInput).replace(/\[引用:[^\]]*\]/g, ' ').trim();
  if (userPrompt && USER_WANTS_ENGLISH_RE.test(userPrompt)) {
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
      const options = Array.isArray(questions[i]?.options) ? questions[i].options : [];
      for (let j = 0; j < options.length; j += 1) {
        const rawOpt = options[j];
        const optText = typeof rawOpt === 'string' ? rawOpt : rawOpt?.label;
        if (isPureEnglishProseOption(optText)) {
          violations.push(`questions[${i}].options[${j}]="${optText}"`);
        }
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
