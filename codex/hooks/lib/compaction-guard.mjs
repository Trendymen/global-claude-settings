import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

import { isSamePath, normalizeFsPath } from '../creatorframework-root.mjs';
import {
  formatDisplayConstraintsPath,
  getSessionConstraintsPath,
} from './hook-utils.mjs';

export const RECENT_USER_INPUT_WINDOW = 10;
export const MAX_CONSTRAINTS_CHARS = 3000;
export const MAX_EARLY_USER_INPUTS_CHARS = 1400;
export const MAX_SINGLE_USER_INPUT_CHARS = 400;
export const MAX_RECORDED_USER_PROMPTS = 60;

const HEAD_SAMPLE_BYTES = 256;
const READ_CHUNK_BYTES = 256 * 1024;
const COMPACTED_NEEDLE = Buffer.from('"compacted"', 'utf8');
const RESPONSE_ITEM_NEEDLE = Buffer.from('"response_item"', 'utf8');
const USER_NEEDLE = Buffer.from('"user"', 'utf8');
const CONTENT_META_NEEDLE = Buffer.from('"content_item_metadata"', 'utf8');

const QUESTION_START_RE =
  /^(?:(?:请|帮我)\s*)?(?:解释|介绍|比较|对比|什么是|为什么|为何|怎么|如何|是否|能不能|可不可以|有没有|请问|what\b|why\b|how\b|is\s+it\b|are\s+we\b|can\s+(?:i|we|you)\b|could\s+you\s+explain|explain\b|compare\b)/i;
const INQUIRY_PHRASE_RE = /(?:是不是|会不会|是否(?:允许|禁止|许可|需要|开启|启用)|能不能|可不可以|为什么|为何)/;
const HYPOTHETICAL_START_RE = /^(?:如果|假如|要是|若|假设|万一|what\s+if\b|if\b)/i;
const TAG_QUESTION_SUFFIX_RE =
  /^(?:(?:可以|行|好|成|中|没问题|对|行不行|好不好|可以不|可不可以|对不对|合适|妥当)(?:吗|呢|吧)?|ok|okay|right|is\s+that\s+ok(?:ay)?)[？?]?$/i;

const SESSION_OVERRIDE_RE =
  /(?:本(?:次|会话|轮|任务|阶段)|这(?:次|个会话|个任务|个阶段)|整个会话|后续|以后(?:都|一律)?|全程).{0,16}(?:许可|允许|放行|授权|覆盖默认|忽略默认|跳过.{0,8}(?:检查|审查|门禁|worktree|流程)|禁用|禁止|一律|统一(?:使用|采用|改用|强制|不要|禁止)|全程(?:使用|改用|按)|撤销)/i;

const STANDING_PROHIBITION_RE =
  /(?:(?:以后(?:都|一律)?|后续(?:都|一律)?|记住.{0,8}(?:以后|每次|默认|一律)|本(?:次|会话|任务|阶段)|这(?:次|个会话|个任务|个阶段)).{0,16}(?:不要|不得|别|避免|只|仅).{0,16}(?:修改|改动|动|提交|合并|squash|提|写|用|跑|加|走|碰).{0,18}(?:业务仓库|主仓库|提交信息|旧提交|上(?:一)?阶段|阶段边界|阶段起点|单测|单元测试|自动化测试|测试文件|\bTDD\b|\bworktree\b|本地\s*i18n|i18n\s*文件|硬编码文案|写死文案|默认规则|全局规则|静态规则|授权弹窗|审查门禁)|(?:以后(?:都|一律)?|后续(?:都|一律)?|一律).{0,16}(?:不要|不得|别|避免).{0,12}(?:提|写|包含|出现).{0,18}(?:第\d+期|P\d|阶段进度|提交信息))/i;

const REMEMBER_HABIT_RE = /记住.{0,6}(?:以后|每次|后续|遇到).{0,24}(?:默认|一律|必须|不要|优先)/;

const RULE_TARGET_DIRECTIVE_RE =
  /(?:(?:许可|允许|放行|授权|批准|开启|启用|禁用|禁止|跳过|忽略|覆盖|撤销|不用|不要|不得|别|避免|只合并|仅合并|严格控制|锁定).{0,18}(?:单测|单元测试|自动化测试|测试文件|\bTDD\b|\bworktree\b|主仓库(?:追踪|提交)|提交边界|合并边界|阶段边界|阶段起点|本阶段.{0,8}提交|上(?:一)?阶段.{0,8}提交|提交信息|默认规则|全局规则|静态规则|i18n|写死文案|硬编码文案|业务仓库|审查门禁)|(?:单测|单元测试|自动化测试|测试文件|\bTDD\b|\bworktree\b|主仓库(?:追踪|提交)|提交边界|合并边界|阶段边界|阶段起点|起点\s*SHA|提交信息|默认规则|全局规则|静态规则|业务仓库).{0,18}(?:许可|允许|放行|授权|批准|开启|启用|禁用|禁止|跳过|忽略|覆盖|撤销|不用|不要|不得|别|避免|生效|失效|为准|从\s*[0-9a-f]{6,40}\s*开始|之前.{0,8}(?:不动|别动|不要动|不要合并|别合并)))/i;

const ENGLISH_OVERRIDE_RE =
  /\b(?:for\s+this\s+(?:session|task|phase)|override\s+(?:the\s+)?default|allow\s+(?:unit\s+|automated\s+)?tests?|enable\s+tdd|skip\s+worktree|do\s+not\s+(?:use\s+worktree|modify\s+business|squash\s+prior|touch\s+prior)|revoke\s+(?:the\s+)?(?:test|worktree|session)\s+(?:override|authorization|permission))\b/i;

const DIRECT_SENSITIVE_RE =
  /\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bAIza[0-9A-Za-z_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?<!\d)1[3-9]\d{9}(?!\d)/i;
const BEARER_SCHEME_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{6,})/gi;
const BASIC_SCHEME_RE = /(?:\b(?:Authorization|authorization)\s*:\s*(?:Basic|basic)|\bBasic)\s+([A-Za-z0-9+/=-]{8,})/g;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,}\b/i;
const SENSITIVE_LABEL_VALUE_RE =
  /(?:(?<![A-Za-z0-9])(api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passwd|secret|token|authorization|cookie)\b|(密码|口令|密钥|验证码|凭据|令牌))['"`]?(?:(\s*(?:是|为|[:：=])\s*)(['"`]?[^\s'"`,，。;；\]})]+['"`]?)|(\s+)(['"`]?[A-Za-z0-9_+/.=-]{3,}['"`]?))/gi;
const SENSITIVE_LABEL_ONLY_RE =
  /^\s*(?:[-*•]\s*)?['"`]?(?:(?:[A-Za-z0-9_-]{1,48}[_-])?(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passwd|secret|token|authorization|cookie)|密码|口令|密钥|验证码|凭据|令牌)['"`]?\s*[:：=]\s*['"`]?\s*$/i;
const SAFE_NON_CREDENTIAL_VALUES = new Set([
  'null', 'undefined', 'true', 'false', 'none', 'empty', 'string', 'number', 'boolean', 'object',
  'array', 'any', 'unknown', 'void', 'refresh', 'parser', 'validation', 'validator', 'header',
  'headers', 'field', 'module', 'config', 'logic', 'check', 'handler', 'service', 'store',
  'cache', 'manager', 'helper', 'util', 'utils', 'test', 'tests', 'mode', 'type', 'name',
  'key', 'value', 'path', 'file', 'dir', 'env', 'default', 'optional', 'required', 'enabled',
  'disabled', 'bearer', 'basic', 'oauth', 'jwt', 'json', 'text', 'auto', 'manual', 'custom',
  'authorization', 'authentication', 'middleware', 'layout', 'settings', 'token',
]);
const SAFE_ENUM_CONST_RE = /^[A-Z]{2,}(?:_[A-Z]{2,}){1,2}$/;
const PLACEHOLDER_VALUE_RE = /^(?:<[^>]+>|\$\{[^}]+\}|\{\{[^}]+\}\})$/;
const ASCII_CREDENTIAL_RE = /^[A-Za-z0-9_+/.=@!$%^&*-]+$/;

function isPlainEnglishWord(value) {
  return /^[a-z]+$/.test(value) || /^[A-Z][a-z]+$/.test(value);
}

function isLikelyBasicCredential(value) {
  if (value.length < 8) return false;
  if (SAFE_NON_CREDENTIAL_VALUES.has(value.toLowerCase()) || isPlainEnglishWord(value)) return false;
  const hasDigit = /\d/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  const hasBase64Punct = /[+/=]/.test(value);
  return hasDigit || hasMixedCase || hasBase64Punct;
}

function isLikelyBearerCredential(value) {
  if (value.length < 6) return false;
  if (SAFE_NON_CREDENTIAL_VALUES.has(value.toLowerCase()) || isPlainEnglishWord(value)) return false;
  const hasDigit = /\d/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  const hasTokenPunct = /[._~+/-]/.test(value);
  return hasDigit || hasMixedCase || hasTokenPunct || value.length >= 16;
}

function hasAuthSchemeCredential(text) {
  BASIC_SCHEME_RE.lastIndex = 0;
  let match;
  while ((match = BASIC_SCHEME_RE.exec(text)) !== null) {
    if (isLikelyBasicCredential(match[1])) return true;
  }

  BEARER_SCHEME_RE.lastIndex = 0;
  while ((match = BEARER_SCHEME_RE.exec(text)) !== null) {
    if (isLikelyBearerCredential(match[1])) return true;
  }
  return false;
}

const EXPLICIT_BOUNDARY_RE =
  /(?:不要|不得|禁止|严禁|不许|别|仅限|只允许|只准|必须|一律|始终).{0,35}(?:修改|改动|改|动|编辑|提交|合并|推送|发布|部署|安装|重启|运行|执行|读取|保存|输出|发送|测试|使用|调用|worktree|文件|代码|模块|配置|仓库|权限|凭据|信息|范围|阶段|继续)|\b(?:never|do not|must not|only|must)\s+(?:modify|edit|commit|merge|push|deploy|install|restart|run|read|save|send|use)\b/i;
const STRONG_CORRECTION_RE =
  /(?:记住|以后(?:都|一律)?|后续(?:都|一律)?|再次强调|特别注意|纠正|说过|强调过).{0,50}(?:必须|不要|不得|禁止|只|仅|一律|使用|修改|提交|执行|测试|工作|处理)/;

function stripOuterQuotes(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
      return { value: trimmed.slice(1, -1), wasQuoted: true };
    }
  }
  return { value: trimmed.replace(/^['"`]+|['"`]+$/g, ''), wasQuoted: false };
}

function isLikelyCredentialValue(rawValue, { hasSeparator, isChineseLabel, enLabel }) {
  const { value, wasQuoted } = stripOuterQuotes(rawValue);
  if (value.length < 3 || PLACEHOLDER_VALUE_RE.test(value)) return false;
  if (SAFE_NON_CREDENTIAL_VALUES.has(value.toLowerCase())) return false;

  const hasDigit = /\d/.test(value);
  const hasMixedCase = /[a-z]/.test(value) && /[A-Z]/.test(value);
  const hasCredPunct = /[_+/.=-]/.test(value);

  if (!hasSeparator) {
    if (!ASCII_CREDENTIAL_RE.test(value)) return false;
    if (hasDigit && value.length >= 4) return true;
    if (hasMixedCase && value.length >= 8) return true;
    if (/[+/=]/.test(value) && value.length >= 8) return true;
    if (value.length >= 20 && hasCredPunct) return true;
    if (wasQuoted && value.length >= 6 && (hasDigit || hasMixedCase || hasCredPunct)) return true;
    return false;
  }

  if (
    SAFE_ENUM_CONST_RE.test(value) &&
    value.length <= 20 &&
    !/(?:SECRET|TOKEN|PASS|KEY|CRED|AUTH)/i.test(value)
  ) {
    return false;
  }
  if (hasDigit || hasMixedCase || hasCredPunct) return true;
  if (isChineseLabel && ASCII_CREDENTIAL_RE.test(value) && value.length >= 4) return true;
  if (/^(?:password|passwd)$/i.test(enLabel) && ASCII_CREDENTIAL_RE.test(value) && value.length >= 4) {
    return true;
  }
  return ASCII_CREDENTIAL_RE.test(value) && value.length >= 8;
}

/** 检测文本是否包含凭据、密钥或个人隐私信息。 */
export function containsSensitiveContent(text) {
  if (typeof text !== 'string' || !text) return false;
  if (DIRECT_SENSITIVE_RE.test(text)) return true;
  if (hasAuthSchemeCredential(text)) return true;
  if (text.includes('@') && EMAIL_RE.test(text)) return true;

  SENSITIVE_LABEL_VALUE_RE.lastIndex = 0;
  let match;
  while ((match = SENSITIVE_LABEL_VALUE_RE.exec(text)) !== null) {
    const enLabel = match[1] ?? '';
    const isChineseLabel = Boolean(match[2]);
    const hasSeparator = Boolean(match[3]);
    const rawValue = hasSeparator ? match[4] : match[6];
    if (isLikelyCredentialValue(rawValue, { hasSeparator, isChineseLabel, enLabel })) {
      return true;
    }
  }
  return false;
}

function matchesImportantClause(clause, includeBroadBoundaries) {
  if (matchesDirectivePatterns(clause)) return true;
  if (!includeBroadBoundaries) return false;
  return EXPLICIT_BOUNDARY_RE.test(clause) || STRONG_CORRECTION_RE.test(clause);
}

function extractImportantClausesFromSentence(sentence, { includeBroadBoundaries }) {
  if (QUESTION_START_RE.test(sentence)) return [];

  if (!isQuestionOrExplanationClause(sentence) && matchesImportantClause(sentence, includeBroadBoundaries)) {
    return [sentence];
  }

  if (/[，,]/.test(sentence)) {
    const sentenceHasQuestion =
      /[？?]$/.test(sentence) || /(?:吗|呢)[？?]?$/.test(sentence) || INQUIRY_PHRASE_RE.test(sentence);
    const subClauses = sentence
      .split(/[，,]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (
      sentenceHasQuestion &&
      subClauses.length >= 2 &&
      TAG_QUESTION_SUFFIX_RE.test(subClauses[subClauses.length - 1])
    ) {
      return [];
    }
    const kept = [];
    for (const sub of subClauses) {
      if (isQuestionOrExplanationClause(sub)) continue;
      if (sentenceHasQuestion && HYPOTHETICAL_START_RE.test(sub)) continue;
      if (matchesImportantClause(sub, includeBroadBoundaries)) kept.push(sub);
    }
    return kept;
  }

  return [];
}

/** 仅提取非敏感且属于边界、授权或强纠偏的重要句子。 */
export function selectImportantUserPrompt(text) {
  const normalized = normalizeBodyLines(text);
  if (!normalized || containsSensitiveContent(normalized)) return '';
  const selected = [];
  for (const sentence of splitCandidateSentences(normalized)) {
    selected.push(...extractImportantClausesFromSentence(sentence, { includeBroadBoundaries: true }));
  }
  return selected.join('\n');
}

function promptPriority(text) {
  return matchesDirectivePatterns(text) || EXPLICIT_BOUNDARY_RE.test(text) ? 0 : 1;
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function truncateInline(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function normalizeBodyLines(text) {
  if (typeof text !== 'string') return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let prevBlank = true;
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const isBlank = line.trim().length === 0;
    if (isBlank) {
      if (!prevBlank) out.push('');
      prevBlank = true;
      continue;
    }
    out.push(line);
    prevBlank = false;
  }
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return out.join('\n').trim();
}

function splitCandidateSentences(text) {
  const sentences = [];
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.match(/[^。；;！!？?]+[。；;！!？?]?/g) ?? [line];
    for (const part of parts) {
      const cleaned = part.trim().replace(/^(?:\d+[.、)\s]+|[-*•]\s+)/, '').trim();
      if (cleaned) sentences.push(cleaned);
    }
  }
  return sentences;
}

function isQuestionOrExplanationClause(clause) {
  if (!clause) return true;
  if (/[？?]$/.test(clause)) return true;
  if (/(?:吗|呢)$/.test(clause)) return true;
  if (QUESTION_START_RE.test(clause)) return true;
  if (INQUIRY_PHRASE_RE.test(clause)) return true;
  return false;
}

function matchesDirectivePatterns(clause) {
  return (
    SESSION_OVERRIDE_RE.test(clause) ||
    STANDING_PROHIBITION_RE.test(clause) ||
    REMEMBER_HABIT_RE.test(clause) ||
    RULE_TARGET_DIRECTIVE_RE.test(clause) ||
    ENGLISH_OVERRIDE_RE.test(clause)
  );
}

/** 判断用户发言是否包含需要持久化的会话边界或授权。 */
export function shouldPromptConstraintPersistence(prompt) {
  const text = normalizeBodyLines(prompt);
  if (!text) return false;

  for (const sentence of splitCandidateSentences(text)) {
    if (extractImportantClausesFromSentence(sentence, { includeBroadBoundaries: false }).length > 0) {
      return true;
    }
  }
  return false;
}

/** 构造高信号边界持久化提醒文案，未命中时返回空串。 */
export function buildConstraintPersistReminder(prompt, sessionId) {
  if (!shouldPromptConstraintPersistence(prompt)) return '';
  if (!sessionId) {
    return '[会话边界持久化提醒] 本轮包含会话级授权或边界，但缺少会话 ID；请在回复中复述该边界。';
  }
  const displayPath = formatDisplayConstraintsPath(sessionId);
  return `[会话边界持久化提醒] 本轮指令包含会话级授权、规则覆盖或阶段边界，请当轮精简写入 ${displayPath}（记录用户原话摘录、生效范围与覆盖的默认规则；撤销或调整时原位更新；不要写入业务仓库）。`;
}

/** 清理历史输入中不再保存的内容。 */
export function sanitizeRecordedUserPrompts(state) {
  if (!state || typeof state !== 'object') return;
  delete state.lastUserInput;
  if (!Array.isArray(state.userPrompts)) return;
  state.userPrompts = state.userPrompts.map((item, idx) => {
    const source = typeof item === 'string' ? { text: item } : item;
    const entry = {
      turnIndex: Number.isInteger(source?.turnIndex) ? source.turnIndex : idx + 1,
    };
    if (typeof source?.turnId === 'string') entry.turnId = source.turnId;
    const selected = selectImportantUserPrompt(source?.text);
    if (selected) entry.text = truncateInline(selected, MAX_SINGLE_USER_INPUT_CHARS);
    return entry;
  });
}

/** 记录本轮必要约束，按轮次去重并限制总数。 */
export function recordUserPrompt(state, prompt, turnId = '') {
  if (!state || typeof state !== 'object') return false;
  sanitizeRecordedUserPrompts(state);
  const raw = typeof prompt === 'string' ? prompt.trim() : '';
  if (!raw) return false;

  const summary = truncateInline(selectImportantUserPrompt(raw), MAX_SINGLE_USER_INPUT_CHARS);

  if (!Array.isArray(state.userPrompts)) {
    state.userPrompts = [];
  }

  const normalizedTurnId =
    typeof turnId === 'string' || typeof turnId === 'number' ? String(turnId).trim() : '';

  if (normalizedTurnId) {
    const existing = state.userPrompts.find((item) => item && item.turnId === normalizedTurnId);
    if (existing) {
      if (summary) existing.text = summary;
      else delete existing.text;
      return true;
    }
  } else {
    const last = state.userPrompts[state.userPrompts.length - 1];
    if (last && summary && last.text === summary) {
      return true;
    }
  }

  const lastSeq = Number.isInteger(state.userPromptSeq) ? state.userPromptSeq : state.userPrompts.length;
  const nextSeq = lastSeq + 1;
  state.userPromptSeq = nextSeq;

  const entry = { turnIndex: nextSeq };
  if (summary) entry.text = summary;
  if (normalizedTurnId) entry.turnId = normalizedTurnId;
  state.userPrompts.push(entry);

  if (state.userPrompts.length > MAX_RECORDED_USER_PROMPTS) {
    state.userPrompts = state.userPrompts.slice(-MAX_RECORDED_USER_PROMPTS);
  }
  return true;
}

function readExactSync(fd, targetBuf, offset) {
  let totalRead = 0;
  while (totalRead < targetBuf.length) {
    const bytesRead = readSync(
      fd,
      targetBuf,
      totalRead,
      targetBuf.length - totalRead,
      offset + totalRead,
    );
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return totalRead;
}

function isCompactedLine(lineBuf) {
  if (!lineBuf || lineBuf.length === 0 || !lineBuf.includes(COMPACTED_NEEDLE)) return false;
  try {
    const parsed = JSON.parse(lineBuf.toString('utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed.type === 'compacted');
  } catch {
    return false;
  }
}

// 按 256KB 分块流式切行，超长行用分片数组暂存避免反复拼接拷贝
function forEachLineBufferInRange(fd, startOffset, totalSize, onLine) {
  let pos = startOffset;
  let carryChunks = [];
  let confirmedOffset = startOffset;
  const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

  while (pos < totalSize) {
    const toRead = Math.min(READ_CHUNK_BYTES, totalSize - pos);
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

      confirmedOffset += lineBuf.length + 1;
      onLine(lineBuf, true);
      cursor = nlIdx + 1;
    }

    if (cursor < slice.length) {
      carryChunks.push(Buffer.from(slice.subarray(cursor)));
    }
  }

  if (carryChunks.length > 0) {
    const trailingBuf = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks);
    onLine(trailingBuf, false);
  }

  return confirmedOffset;
}

// 分块扫描文件指定区间，返回换行闭合偏移量与压缩计数
function scanCompactedRange(fd, startOffset, totalSize) {
  let confirmedCount = 0;
  let trailingCount = 0;

  const offset = forEachLineBufferInRange(fd, startOffset, totalSize, (lineBuf, isClosed) => {
    if (!isCompactedLine(lineBuf)) return;
    if (isClosed) confirmedCount += 1;
    else trailingCount += 1;
  });

  return {
    offset,
    confirmedCount,
    trailingCount,
  };
}

/** 按偏移量增量统计日志中的压缩记录数，避免全量解析大日志。 */
export function countTranscriptCompactionsFast(transcriptPath, state = null, pathOptions = {}) {
  const prev =
    state && typeof state === 'object' && state.compactionScan && typeof state.compactionScan === 'object'
      ? state.compactionScan
      : null;
  const fallbackCount = Number.isInteger(prev?.count) ? prev.count : 0;

  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return { ok: false, count: fallbackCount, changed: false, mode: 'none', scan: prev };
  }

  const normPath = normalizeFsPath(transcriptPath, pathOptions);
  if (!normPath) {
    return { ok: false, count: fallbackCount, changed: false, mode: 'none', scan: prev };
  }

  const fsPath =
    (pathOptions?.platform && pathOptions.platform !== process.platform) ||
    typeof pathOptions?.realpath === 'function'
      ? transcriptPath.trim()
      : normPath;

  let stat;
  try {
    stat = statSync(fsPath);
    if (!stat.isFile()) {
      return { ok: false, count: fallbackCount, changed: false, mode: 'none', scan: prev };
    }
  } catch {
    return { ok: false, count: fallbackCount, changed: false, mode: 'none', scan: prev };
  }

  const size = stat.size;
  const mtimeMs = stat.mtimeMs;
  const samePath = Boolean(prev?.path && isSamePath(prev.path, normPath, pathOptions));

  // 1. 路径、修改时间与大小均未变时直接命中缓存
  const sizeMatches =
    prev &&
    ((Number.isInteger(prev.size) && prev.size === size) ||
      (!('size' in prev) && prev.offset === size));
  if (
    samePath &&
    prev.mtimeMs === mtimeMs &&
    sizeMatches &&
    Number.isInteger(prev.offset) &&
    prev.offset >= 0 &&
    prev.offset <= size &&
    Number.isInteger(prev.count) &&
    prev.count >= 0
  ) {
    return { ok: true, count: prev.count, changed: false, mode: 'cache', scan: prev };
  }

  let fd = -1;
  try {
    fd = openSync(fsPath, 'r');

    const headLen = Math.min(HEAD_SAMPLE_BYTES, size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = headLen > 0 ? readExactSync(fd, headBuf, 0) : 0;
    const headHash = sha256Buffer(headBuf.subarray(0, headRead));

    // 2. 同路径且未缩短，校验文件头与上次换行边界后走增量扫描
    const prevHeadLen = Number.isInteger(prev?.headLen) ? prev.headLen : 0;
    const prevHeadMatches =
      !prev?.headHash ||
      (prevHeadLen > 0 &&
        prevHeadLen <= headRead &&
        sha256Buffer(headBuf.subarray(0, prevHeadLen)) === prev.headHash) ||
      (!prevHeadLen && headHash === prev.headHash);

    const canIncremental =
      samePath &&
      Number.isInteger(prev.offset) &&
      prev.offset > 0 &&
      size >= prev.offset &&
      Number.isInteger(prev.count) &&
      prev.count >= 0 &&
      prevHeadMatches;

    if (canIncremental) {
      const baseConfirmed = Number.isInteger(prev.confirmedCount)
        ? prev.confirmedCount
        : prev.offset === (prev.size ?? prev.offset)
          ? prev.count
          : -1;

      if (baseConfirmed >= 0) {
        const guardByte = Buffer.allocUnsafe(1);
        const guardRead = readExactSync(fd, guardByte, prev.offset - 1);
        if (guardRead === 1 && guardByte[0] === 0x0a) {
          const delta = scanCompactedRange(fd, prev.offset, size);
          const confirmedCount = baseConfirmed + delta.confirmedCount;
          const count = confirmedCount + delta.trailingCount;
          const nextScan = {
            path: normPath,
            offset: delta.offset,
            mtimeMs,
            size,
            count,
            confirmedCount,
            headHash,
            headLen: headRead,
          };
          if (state && typeof state === 'object') {
            state.compactionScan = nextScan;
          }
          return { ok: true, count, changed: true, mode: 'incremental', scan: nextScan };
        }
      }
    }

    // 3. 首次扫描、文件缩短、路径变更或内容覆写时归零重扫
    const full = scanCompactedRange(fd, 0, size);
    const count = full.confirmedCount + full.trailingCount;
    const nextScan = {
      path: normPath,
      offset: full.offset,
      mtimeMs,
      size,
      count,
      confirmedCount: full.confirmedCount,
      headHash,
      headLen: headRead,
    };
    if (state && typeof state === 'object') {
      state.compactionScan = nextScan;
    }
    return { ok: true, count, changed: true, mode: 'full', scan: nextScan };
  } catch {
    return { ok: false, count: fallbackCount, changed: false, mode: 'none', scan: prev };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略句柄关闭失败
      }
    }
  }
}

// 先做字节级预筛选再解码，按同下标配对提取用户原始输入
function extractUserTextFromLineBuffer(lineBuf) {
  if (
    !lineBuf ||
    lineBuf.length === 0 ||
    !lineBuf.includes(RESPONSE_ITEM_NEEDLE) ||
    !lineBuf.includes(USER_NEEDLE) ||
    !lineBuf.includes(CONTENT_META_NEEDLE)
  ) {
    return '';
  }

  let obj;
  try {
    obj = JSON.parse(lineBuf.toString('utf8'));
  } catch {
    return '';
  }

  if (
    !obj ||
    typeof obj !== 'object' ||
    obj.type !== 'response_item' ||
    obj.payload?.type !== 'message' ||
    obj.payload?.role !== 'user'
  ) {
    return '';
  }

  const content = obj.payload.content;
  const metaList = obj.payload.internal_chat_message_metadata_passthrough?.content_item_metadata;
  if (!Array.isArray(content) || !Array.isArray(metaList) || metaList.length === 0) {
    return '';
  }

  const parts = [];
  const limit = Math.min(content.length, metaList.length);
  for (let i = 0; i < limit; i += 1) {
    const item = content[i];
    const meta = metaList[i];
    if (
      meta?.provenance?.type === 'user' &&
      item?.type === 'input_text' &&
      typeof item.text === 'string'
    ) {
      const cleaned = normalizeBodyLines(item.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join('\n').trim();
}

/** 从 Codex JSONL 日志中按同下标配对提取真实用户输入列表。 */
export function extractFallbackUserPromptsFromTranscript(
  transcriptPath,
  { beforeLastCompaction = false } = {},
) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return [];
  const normPath = normalizeFsPath(transcriptPath);
  if (!normPath) return [];

  let fd = -1;
  try {
    const stat = statSync(normPath);
    if (!stat.isFile()) return [];

    fd = openSync(normPath, 'r');
    const prompts = [];
    let sawCompaction = false;
    let countBeforeLastCompaction = 0;

    forEachLineBufferInRange(fd, 0, stat.size, (lineBuf) => {
      if (beforeLastCompaction && isCompactedLine(lineBuf)) {
        sawCompaction = true;
        countBeforeLastCompaction = prompts.length;
        return;
      }
      const text = extractUserTextFromLineBuffer(lineBuf);
      if (text) prompts.push(containsSensitiveContent(text) ? '' : text);
    });

    if (beforeLastCompaction && sawCompaction) {
      return prompts.slice(0, countBeforeLastCompaction);
    }
    return prompts;
  } catch {
    return [];
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略句柄关闭失败
      }
    }
  }
}

function readConstraintsContent(sessionId, maxChars = MAX_CONSTRAINTS_CHARS) {
  if (!sessionId) return { displayPath: '', content: '', truncated: false };
  const filePath = getSessionConstraintsPath(sessionId);
  const displayPath = formatDisplayConstraintsPath(sessionId);
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { displayPath, content: '', truncated: false };
  }

  const lines = raw
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[\s\S]*$)/gi, '')
    .split('\n');
  let skipNext = false;
  const safeLines = lines.filter((line) => {
    if (skipNext) {
      if (line.trim().length === 0) return false;
      if (SENSITIVE_LABEL_ONLY_RE.test(line)) return false;
      skipNext = false;
      return false;
    }
    if (SENSITIVE_LABEL_ONLY_RE.test(line)) {
      skipNext = true;
      return false;
    }
    return !containsSensitiveContent(line);
  });
  const normalized = normalizeBodyLines(safeLines.join('\n'));
  if (!normalized) return { displayPath, content: '', truncated: false };
  if (normalized.length <= maxChars) {
    return { displayPath, content: normalized, truncated: false };
  }

  let footer = `\n...(已截断，完整内容见 ${displayPath})`;
  if (footer.length >= maxChars) footer = '\n...(已截断)';
  if (footer.length >= maxChars) {
    return { displayPath, content: normalized.slice(0, Math.max(0, maxChars)), truncated: true };
  }

  const budget = maxChars - footer.length;
  let slice = normalized.slice(0, budget);
  if (budget > 200) {
    const lastNl = slice.lastIndexOf('\n');
    if (lastNl > budget - 150) {
      slice = slice.slice(0, lastNl);
    }
  }
  return {
    displayPath,
    content: `${slice.trimEnd()}${footer}`,
    truncated: true,
  };
}

function formatEarlyUserPrompts(entries, { transcriptPath = '', maxTotalChars, maxSingleChars }) {
  if (!Array.isArray(entries) || entries.length === 0 || maxTotalChars <= 0) {
    return { text: '', includedCount: 0, omittedCount: 0, truncated: false };
  }

  const formatted = entries.map((item, idx) => {
    const num = Number.isInteger(item?.turnIndex) ? item.turnIndex : idx + 1;
    const rawText = typeof item === 'string' ? item : String(item?.text ?? '');
    const single = truncateInline(rawText.trim(), maxSingleChars);
    const indented = single.replace(/\n/g, '\n  ');
    return `[#${num}] ${indented}`;
  });

  const fullText = formatted.join('\n');
  if (fullText.length <= maxTotalChars) {
    return {
      text: fullText,
      includedCount: formatted.length,
      omittedCount: 0,
      truncated: false,
    };
  }

  const makeFooter = (omitted, minContentReserve = 0) => {
    const maxFooterLen = maxTotalChars - minContentReserve;
    if (maxFooterLen <= 0) return '';
    const verbose = transcriptPath
      ? `\n...(另有 ${omitted} 条早期用户消息因长度上限未展开，完整记录见 ${transcriptPath})`
      : `\n...(另有 ${omitted} 条早期用户消息因长度上限未展开)`;
    if (verbose.length <= maxFooterLen) return verbose;
    const compact = `\n...(另有 ${omitted} 条未展开)`;
    return compact.length <= maxFooterLen ? compact : '';
  };

  const kept = [];
  let currentLen = 0;

  for (let i = 0; i < formatted.length; i += 1) {
    const item = formatted[i];
    const separatorLen = kept.length > 0 ? 1 : 0;
    const remainingAfterThis = formatted.length - (i + 1);
    const footerReserve = remainingAfterThis > 0 ? makeFooter(remainingAfterThis, 2).length : 0;
    const nextLen = currentLen + separatorLen + item.length;

    if (nextLen + footerReserve <= maxTotalChars) {
      kept.push(item);
      currentLen = nextLen;
      continue;
    }

    if (kept.length === 0) {
      const minFirstChars = Math.min(item.length, Math.min(20, maxTotalChars));
      const firstFooter =
        remainingAfterThis > 0 ? makeFooter(remainingAfterThis, minFirstChars) : '';
      const firstBudget = maxTotalChars - firstFooter.length;
      if (firstBudget >= 1) {
        kept.push(truncateInline(item, firstBudget));
      }
    }
    break;
  }

  const omittedCount = formatted.length - kept.length;
  const bodyText = kept.join('\n');
  const footer = omittedCount > 0 ? makeFooter(omittedCount, bodyText.length) : '';
  const rawResult = bodyText ? `${bodyText}${footer}` : footer.replace(/^\n+/, '');

  return {
    text: rawResult.slice(0, maxTotalChars),
    includedCount: kept.length,
    omittedCount,
    truncated: true,
  };
}

function normalizeRecordedPrompts(state) {
  if (!Array.isArray(state?.userPrompts)) return [];
  return state.userPrompts
    .map((item, idx) => {
      if (typeof item === 'string') {
        return { turnIndex: idx + 1, text: selectImportantUserPrompt(item) };
      }
      if (item && typeof item === 'object') {
        return {
          turnIndex: Number.isInteger(item.turnIndex) ? item.turnIndex : idx + 1,
          text: selectImportantUserPrompt(item.text),
        };
      }
      return null;
    })
    .filter(Boolean);
}

/** 拼装压缩后的防失忆重注文本，包含持久化约束与早期原话。 */
export function buildCompactionReinjectMessage({
  sessionId = '',
  state = {},
  transcriptPath = '',
  compactionCount = 0,
  windowSize = RECENT_USER_INPUT_WINDOW,
  maxConstraintsChars = MAX_CONSTRAINTS_CHARS,
  maxEarlyChars = MAX_EARLY_USER_INPUTS_CHARS,
  maxSingleChars = MAX_SINGLE_USER_INPUT_CHARS,
} = {}) {
  const safeWindow = Math.max(
    0,
    Number.isFinite(windowSize) ? Math.floor(windowSize) : RECENT_USER_INPUT_WINDOW,
  );
  const constraints = readConstraintsContent(sessionId, maxConstraintsChars);

  let promptEntries = normalizeRecordedPrompts(state);
  const stateSeq = Number.isInteger(state?.userPromptSeq) ? state.userPromptSeq : 0;
  const headTruncated =
    stateSeq > promptEntries.length ||
    (promptEntries.length > 0 && promptEntries[0].turnIndex > 1);
  const needsFallback = promptEntries.length <= safeWindow || headTruncated;
  let usedTranscriptFallback = false;

  if (needsFallback && typeof transcriptPath === 'string' && transcriptPath.trim()) {
    const fallbackTexts = extractFallbackUserPromptsFromTranscript(transcriptPath, {
      beforeLastCompaction: true,
    });
    if (
      fallbackTexts.length > promptEntries.length ||
      (headTruncated && fallbackTexts.length > safeWindow)
    ) {
      promptEntries = fallbackTexts.map((text, idx) => ({
        turnIndex: idx + 1,
        text: selectImportantUserPrompt(text),
      }));
      usedTranscriptFallback = true;
    }
  }

  const totalRoundsBeforeCompaction = usedTranscriptFallback
    ? promptEntries.length
    : Math.max(promptEntries.length, stateSeq);

  const evictedCount = Math.max(0, promptEntries.length - safeWindow);
  const earlySlice = evictedCount > 0
    ? promptEntries.slice(0, evictedCount).filter((entry) => entry.text).sort((a, b) =>
      promptPriority(a.text) - promptPriority(b.text) || b.turnIndex - a.turnIndex,
    )
    : [];
  const earlyFormatted = formatEarlyUserPrompts(earlySlice, {
    transcriptPath,
    maxTotalChars: maxEarlyChars,
    maxSingleChars,
  });

  const hasConstraints = Boolean(constraints.content);
  const hasEarly = Boolean(earlyFormatted.text);
  if (!hasConstraints && !hasEarly) return '';

  const countNote =
    Number.isInteger(compactionCount) && compactionCount > 0
      ? `（第 ${compactionCount} 次）`
      : '';
  const sections = [
    `[上下文压缩防失忆重注] 检测到上下文已发生压缩${countNote}。以下为会话约束与早期重要指令；若与默认静态规则冲突，以其中仍有效的用户明确授权与边界为准。`,
  ];

  if (hasConstraints) {
    sections.push(`## 会话持久化约束（${constraints.displayPath}）\n${constraints.content}`);
  }

  if (hasEarly) {
    const totalEarly = earlyFormatted.includedCount + earlyFormatted.omittedCount;
    const countLabel =
      earlyFormatted.omittedCount > 0
        ? `共 ${totalEarly} 条，本次展开 ${earlyFormatted.includedCount} 条`
        : `共 ${totalEarly} 条`;
    sections.push(
      `## 已被最近 ${safeWindow} 轮滑动窗口挤出的早期重要指令（压缩前共 ${totalRoundsBeforeCompaction} 轮，${countLabel}）\n${earlyFormatted.text}`,
    );
  }

  return sections.join('\n\n');
}

/** 扫描日志压缩进度并计算当前有效的已注入基线。 */
export function inspectCompactionState(state, transcriptPath, pathOptions = {}) {
  const prevScanPath =
    typeof state?.compactionScan?.path === 'string' ? state.compactionScan.path : '';
  const scan = transcriptPath
    ? countTranscriptCompactionsFast(transcriptPath, state, pathOptions)
    : { ok: false, count: 0, changed: false, mode: 'none', scan: null };

  const rawPrev = Number.isInteger(state?.lastInjectedCompactionCount)
    ? state.lastInjectedCompactionCount
    : 0;
  const pathChanged = Boolean(
    prevScanPath && scan.scan?.path && !isSamePath(prevScanPath, scan.scan.path, pathOptions),
  );
  const effectiveLastInjected =
    scan.ok && (pathChanged || scan.count < rawPrev) ? 0 : rawPrev;

  let dirty = Boolean(scan.changed);
  if (state && typeof state === 'object' && effectiveLastInjected !== (state.lastInjectedCompactionCount ?? 0)) {
    state.lastInjectedCompactionCount = effectiveLastInjected;
    dirty = true;
  }

  return { scan, effectiveLastInjected, dirty };
}

