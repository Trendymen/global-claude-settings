import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from './hook-utils.mjs';

export const RECENT_USER_INPUT_WINDOW = 10;
export const MAX_CONSTRAINTS_CHARS = 3000;
export const MAX_EARLY_USER_INPUTS_CHARS = 1400;
export const MAX_SESSION_MEMORY_CHARS = 3500;
export const MAX_SINGLE_USER_INPUT_CHARS = 400;
export const MAX_QUOTE_SNIPPET_CHARS = 120;
export const CONSTRAINTS_FILENAME = 'session_constraints.md';

const HEAD_SAMPLE_BYTES = 256;
const SESSION_MEMORY_SCAN_BYTES = 65536;
const SESSION_MEMORY_MAX_LINES = 30;
const SESSION_MEMORY_HEADER_CHARS = 300;
const SESSION_START_HOOK_MARKER = 'injected by a SessionStart hook:';
const CLAUDE_MEM_INDEX_RE =
  /(?:Access\s+Claude-Mem\s+Rules\s*\+\s*Tools:|RULES-AND-TOOLS\.md|<claude-mem-context>|##\s*\[[^\]]+\]\s*recent\s+context)/i;
const SUPERPOWERS_SESSION_RE = /^\s*<EXTREMELY_IMPORTANT>|superpowers:using-superpowers/i;
const CHECKPOINT_NEEDLE = Buffer.from('"CHECKPOINT"', 'utf8');
const USER_REQUEST_OPEN = '<USER_REQUEST>';
const USER_REQUEST_CLOSE = '</USER_REQUEST>';
const ADDITIONAL_METADATA_OPEN = '<ADDITIONAL_METADATA>';
const ADDITIONAL_METADATA_CLOSE = '</ADDITIONAL_METADATA>';
const SETTINGS_OPEN = '<USER_SETTINGS_CHANGE>';
const SETTINGS_CLOSE = '</USER_SETTINGS_CHANGE>';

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
  // 整句以提问/解释引导词开头时直接跳过（避免拆分逗号后把问句前半段误当陈述指令）
  if (QUESTION_START_RE.test(sentence)) return [];

  if (!isQuestionOrExplanationClause(sentence) && matchesImportantClause(sentence, includeBroadBoundaries)) {
    return [sentence];
  }

  // 整句含逗号且夹带追问时，先排除“提案 + 附加确认问句”，再仅保留非疑问、非假设条件的陈述子句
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

/** 清理历史状态中残留的整段输入和敏感记录。 */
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

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function truncateInline(text, maxChars) {
  if (!text || text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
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

function extractQuoteSnippets(metadata, maxQuoteChars = MAX_QUOTE_SNIPPET_CHARS) {
  if (!metadata || typeof metadata !== 'string') return [];
  const quotes = [];
  const lines = metadata.replace(/\r\n/g, '\n').split('\n');
  let activeQuoteLines = null;

  const flush = () => {
    if (!activeQuoteLines) return;
    const collapsed = activeQuoteLines.join(' ').replace(/\s+/g, ' ').trim();
    if (collapsed) quotes.push(truncateInline(collapsed, maxQuoteChars));
    activeQuoteLines = null;
  };

  for (const line of lines) {
    const headerMatch = line.match(/^@\[([^\]]+)\]\s+is\s+a\b/i);
    if (headerMatch) {
      flush();
      if (headerMatch[1].trim().toLowerCase() === 'quote') {
        activeQuoteLines = [];
      }
      continue;
    }
    if (activeQuoteLines) {
      activeQuoteLines.push(line);
    }
  }
  flush();
  return quotes;
}

function stripTrailingMetadataBlocks(text) {
  let body = text;
  let metadata = '';

  const metaStart = body.lastIndexOf(ADDITIONAL_METADATA_OPEN);
  if (metaStart !== -1) {
    const metaEnd = body.indexOf(ADDITIONAL_METADATA_CLOSE, metaStart);
    if (metaEnd !== -1) {
      metadata = body.slice(metaStart + ADDITIONAL_METADATA_OPEN.length, metaEnd);
      body =
        body.slice(0, metaStart) +
        body.slice(metaEnd + ADDITIONAL_METADATA_CLOSE.length);
    } else {
      body = body.slice(0, metaStart);
    }
  }

  if (body.includes('</USER_SETTINGS_CHANGE>')) {
    body = body.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
  }
  return { body, metadata };
}

function skipWhitespace(str, pos) {
  let idx = pos;
  while (idx < str.length) {
    const code = str.charCodeAt(idx);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function chooseOuterMetadataBoundary(innerAndTail) {
  const candidates = [];
  let searchFrom = 0;

  // 纯 indexOf 线性扫描，避免嵌套量词正则在多段 <USER_SETTINGS_CHANGE> 场景下产生指数级回溯
  while (searchFrom < innerAndTail.length) {
    const closeIdx = innerAndTail.indexOf(USER_REQUEST_CLOSE, searchFrom);
    if (closeIdx === -1) break;

    let cursor = skipWhitespace(innerAndTail, closeIdx + USER_REQUEST_CLOSE.length);
    while (innerAndTail.startsWith(SETTINGS_OPEN, cursor)) {
      const settingsEnd = innerAndTail.indexOf(SETTINGS_CLOSE, cursor + SETTINGS_OPEN.length);
      if (settingsEnd === -1) break;
      cursor = skipWhitespace(innerAndTail, settingsEnd + SETTINGS_CLOSE.length);
    }

    if (innerAndTail.startsWith(ADDITIONAL_METADATA_OPEN, cursor)) {
      candidates.push({
        bodyEnd: closeIdx,
        metaStart: cursor + ADDITIONAL_METADATA_OPEN.length,
      });
    }
    searchFrom = closeIdx + USER_REQUEST_CLOSE.length;
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const metaEnd = innerAndTail.length - ADDITIONAL_METADATA_CLOSE.length;
  const hostMetaHeadRe =
    /^\s*(?:The current local time is:|The user has mentioned some items|@\[[^\]]+\]\s+is\s+a\b)/;

  // 优先选择后续紧跟 Antigravity 宿主元数据头且不位于外层元数据之后的边界，避免 @[Quote] 内部引用成对标签时误切
  for (const candidate of candidates) {
    const tailMeta = innerAndTail.slice(candidate.metaStart, metaEnd);
    if (hostMetaHeadRe.test(tailMeta)) {
      return candidate;
    }
  }

  // 次选 metadata 内 <ADDITIONAL_METADATA> 与 </ADDITIONAL_METADATA> 数量平衡的首个边界
  for (const candidate of candidates) {
    const tailMeta = innerAndTail.slice(candidate.metaStart, metaEnd);
    const opens = (tailMeta.match(/<ADDITIONAL_METADATA>/g) ?? []).length;
    const closes = (tailMeta.match(/<\/ADDITIONAL_METADATA>/g) ?? []).length;
    if (opens === closes) {
      return candidate;
    }
  }

  return candidates[candidates.length - 1];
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

export function extractUserRequestText(
  rawContent,
  { maxQuoteChars = MAX_QUOTE_SNIPPET_CHARS } = {},
) {
  if (typeof rawContent !== 'string') return '';
  let trimmed = rawContent.trim();
  if (!trimmed) return '';

  // 先剥离末尾附加的 <USER_SETTINGS_CHANGE> 块，便于准确识别外层结束标签
  while (trimmed.endsWith('</USER_SETTINGS_CHANGE>')) {
    const startIdx = trimmed.lastIndexOf('<USER_SETTINGS_CHANGE>');
    if (startIdx === -1) break;
    trimmed = trimmed.slice(0, startIdx).trimEnd();
  }

  let body = trimmed;
  let metadata = '';

  if (trimmed.startsWith(USER_REQUEST_OPEN)) {
    const innerAndTail = trimmed.slice(USER_REQUEST_OPEN.length);
    if (innerAndTail.endsWith(ADDITIONAL_METADATA_CLOSE)) {
      const chosen = chooseOuterMetadataBoundary(innerAndTail);
      if (chosen) {
        body = innerAndTail.slice(0, chosen.bodyEnd);
        const metaEnd = innerAndTail.length - ADDITIONAL_METADATA_CLOSE.length;
        metadata = innerAndTail.slice(chosen.metaStart, metaEnd);
      } else {
        const extracted = stripTrailingMetadataBlocks(innerAndTail);
        body = extracted.body.trimEnd().endsWith(USER_REQUEST_CLOSE)
          ? extracted.body.trimEnd().slice(0, -USER_REQUEST_CLOSE.length)
          : extracted.body;
        metadata = extracted.metadata;
      }
    } else if (innerAndTail.endsWith(USER_REQUEST_CLOSE)) {
      body = innerAndTail.slice(0, innerAndTail.length - USER_REQUEST_CLOSE.length);
    } else {
      const closeIdx = innerAndTail.lastIndexOf(USER_REQUEST_CLOSE);
      if (closeIdx !== -1) {
        body = innerAndTail.slice(0, closeIdx);
        const tail = innerAndTail.slice(closeIdx + USER_REQUEST_CLOSE.length);
        const extracted = stripTrailingMetadataBlocks(tail);
        metadata = extracted.metadata;
      } else {
        const extracted = stripTrailingMetadataBlocks(innerAndTail);
        body = extracted.body;
        metadata = extracted.metadata;
      }
    }
  } else {
    const extracted = stripTrailingMetadataBlocks(trimmed);
    body = extracted.body;
    metadata = extracted.metadata;
  }

  if (body.includes('@[Quote]') && metadata) {
    const quotes = extractQuoteSnippets(metadata, maxQuoteChars);
    if (quotes.length > 0) {
      let quoteIdx = 0;
      body = body.replace(/@\[Quote\]/g, () =>
        quoteIdx < quotes.length ? `[引用: ${quotes[quoteIdx++]}]` : '@[Quote]',
      );
    }
  }

  return normalizeBodyLines(body);
}

function countCheckpointsInBuffer(buf) {
  if (!buf || buf.length === 0 || !buf.includes(CHECKPOINT_NEEDLE)) return 0;
  const text = buf.toString('utf8');
  let count = 0;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end);
    if (line.includes('"CHECKPOINT"')) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && obj.type === 'CHECKPOINT') {
          count += 1;
        }
      } catch {
        // 忽略损坏 JSONL 行
      }
    }
    start = end + 1;
  }
  return count;
}

export function countCheckpointsFast(transcriptPath, prevCache = null) {
  const safePrev = prevCache && typeof prevCache === 'object' ? prevCache : null;
  const fallbackCount = Number.isInteger(safePrev?.checkpointCount) ? safePrev.checkpointCount : 0;

  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return { ok: false, checkpointCount: fallbackCount, cache: safePrev, changed: false, mode: 'none' };
  }

  const normPath = normalizeFsPath(transcriptPath);
  if (!normPath) {
    return { ok: false, checkpointCount: fallbackCount, cache: safePrev, changed: false, mode: 'none' };
  }

  let stat;
  try {
    stat = statSync(normPath, { bigint: true });
    if (!stat.isFile()) {
      return { ok: false, checkpointCount: fallbackCount, cache: safePrev, changed: false, mode: 'none' };
    }
  } catch {
    return { ok: false, checkpointCount: fallbackCount, cache: safePrev, changed: false, mode: 'none' };
  }

  const size = Number(stat.size);
  const mtimeNs = String(stat.mtimeNs);
  const ino = String(stat.ino);

  // 1. 文件未变化，直接命中 stat 缓存
  if (
    safePrev &&
    safePrev.transcriptPath === normPath &&
    safePrev.lastSize === size &&
    safePrev.lastMtimeNs === mtimeNs &&
    safePrev.lastIno === ino &&
    Number.isInteger(safePrev.checkpointCount)
  ) {
    return {
      ok: true,
      checkpointCount: safePrev.checkpointCount,
      cache: safePrev,
      changed: false,
      mode: 'stat',
    };
  }

  // 2. 追加写入场景：校验文件头与上次行尾换行符后，只扫描新增尾部字节
  if (
    safePrev &&
    safePrev.transcriptPath === normPath &&
    safePrev.lastIno === ino &&
    Number.isInteger(safePrev.scannedOffset) &&
    safePrev.scannedOffset > 0 &&
    Number.isInteger(safePrev.confirmedCheckpointCount) &&
    safePrev.confirmedCheckpointCount >= 0 &&
    Number.isInteger(safePrev.checkpointCount) &&
    safePrev.checkpointCount >= 0 &&
    size >= safePrev.scannedOffset &&
    typeof safePrev.headHash === 'string'
  ) {
    let fd = -1;
    try {
      fd = openSync(normPath, 'r');
      const headLen = Math.min(HEAD_SAMPLE_BYTES, size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRead = readExactSync(fd, headBuf, 0);
      const headHash = sha256Buffer(headBuf.subarray(0, headRead));

      if (headRead === headLen && headHash === safePrev.headHash) {
        const tailLen = size - safePrev.scannedOffset + 1;
        const tailWithGuard = Buffer.allocUnsafe(tailLen);
        const tailRead = readExactSync(fd, tailWithGuard, safePrev.scannedOffset - 1);

        if (tailRead === tailLen && tailWithGuard[0] === 0x0a) {
          const deltaBuf = tailWithGuard.subarray(1);
          const lastNl = deltaBuf.lastIndexOf(0x0a);
          const confirmedDelta =
            lastNl >= 0 ? countCheckpointsInBuffer(deltaBuf.subarray(0, lastNl + 1)) : 0;
          const trailingBuf = lastNl >= 0 ? deltaBuf.subarray(lastNl + 1) : deltaBuf;
          const trailingCp = trailingBuf.length > 0 ? countCheckpointsInBuffer(trailingBuf) : 0;

          const scannedOffset = safePrev.scannedOffset + (lastNl >= 0 ? lastNl + 1 : 0);
          const confirmedCheckpointCount = safePrev.confirmedCheckpointCount + confirmedDelta;
          const checkpointCount = confirmedCheckpointCount + trailingCp;

          return {
            ok: true,
            checkpointCount,
            cache: {
              transcriptPath: normPath,
              lastSize: size,
              lastMtimeNs: mtimeNs,
              lastIno: ino,
              headHash,
              scannedOffset,
              confirmedCheckpointCount,
              checkpointCount,
            },
            changed: true,
            mode: 'incremental',
          };
        }
      }
    } catch {
      // 增量读取失败时安全回退到全量扫描
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭句柄失败
        }
      }
    }
  }

  // 3. 首次扫描、文件缩短或被覆写时全量扫描
  try {
    const fullBuf = readFileSync(normPath);
    const headHash = sha256Buffer(fullBuf.subarray(0, Math.min(HEAD_SAMPLE_BYTES, fullBuf.length)));
    const lastNl = fullBuf.lastIndexOf(0x0a);
    const confirmedBuf = lastNl >= 0 ? fullBuf.subarray(0, lastNl + 1) : Buffer.alloc(0);
    const trailingBuf = lastNl >= 0 ? fullBuf.subarray(lastNl + 1) : fullBuf;
    const confirmedCheckpointCount = countCheckpointsInBuffer(confirmedBuf);
    const trailingCp = trailingBuf.length > 0 ? countCheckpointsInBuffer(trailingBuf) : 0;
    const scannedOffset = lastNl >= 0 ? lastNl + 1 : 0;
    const checkpointCount = confirmedCheckpointCount + trailingCp;

    return {
      ok: true,
      checkpointCount,
      cache: {
        transcriptPath: normPath,
        lastSize: fullBuf.length,
        lastMtimeNs: mtimeNs,
        lastIno: ino,
        headHash,
        scannedOffset,
        confirmedCheckpointCount,
        checkpointCount,
      },
      changed: true,
      mode: 'full',
    };
  } catch {
    return { ok: false, checkpointCount: fallbackCount, cache: safePrev, changed: false, mode: 'none' };
  }
}

export function extractEarlyUserInputs(
  transcriptPath,
  { windowSize = RECENT_USER_INPUT_WINDOW, maxQuoteChars = MAX_QUOTE_SNIPPET_CHARS } = {},
) {
  const trimmedPath = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (!trimmedPath) {
    return { ok: false, checkpointCount: 0, totalBeforeCheckpoint: 0, evictedCount: 0, earlyUserInputs: [] };
  }

  let raw;
  try {
    raw = readFileSync(trimmedPath, 'utf8');
  } catch {
    return { ok: false, checkpointCount: 0, totalBeforeCheckpoint: 0, evictedCount: 0, earlyUserInputs: [] };
  }

  const allUserInputs = [];
  let beforeLastCheckpoint = [];
  let checkpointCount = 0;

  let start = 0;
  while (start < raw.length) {
    let end = raw.indexOf('\n', start);
    if (end === -1) end = raw.length;
    const line = raw.slice(start, end);
    if (line.includes('"CHECKPOINT"') || line.includes('"USER_INPUT"')) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') {
          if (obj.type === 'USER_INPUT') {
            const extractedText = extractUserRequestText(obj.content, { maxQuoteChars });
            allUserInputs.push({
              turnIndex: allUserInputs.length + 1,
              text: containsSensitiveContent(extractedText) ? '' : extractedText,
            });
          } else if (obj.type === 'CHECKPOINT') {
            checkpointCount += 1;
            beforeLastCheckpoint = allUserInputs.slice();
          }
        }
      } catch {
        // 忽略损坏 JSONL 行
      }
    }
    start = end + 1;
  }

  if (checkpointCount === 0) {
    return { ok: true, checkpointCount: 0, totalBeforeCheckpoint: 0, evictedCount: 0, earlyUserInputs: [] };
  }

  const totalBeforeCheckpoint = beforeLastCheckpoint.length;
  const safeWindow = Math.max(
    0,
    Number.isFinite(windowSize) ? Math.floor(windowSize) : RECENT_USER_INPUT_WINDOW,
  );
  const evictedCount = Math.max(0, totalBeforeCheckpoint - safeWindow);
  const earlyUserInputs =
    evictedCount > 0
      ? beforeLastCheckpoint
          .slice(0, evictedCount)
          .map((item) => ({
            turnIndex: item.turnIndex,
            text: selectImportantUserPrompt(item.text),
          }))
          .filter((item) => item.text.length > 0)
          .sort((a, b) => promptPriority(a.text) - promptPriority(b.text) || b.turnIndex - a.turnIndex)
      : [];

  return {
    ok: true,
    checkpointCount,
    totalBeforeCheckpoint,
    evictedCount,
    earlyUserInputs,
  };
}

function readFileHeadUtf8(filePath, maxBytes = SESSION_MEMORY_SCAN_BYTES) {
  let fd = -1;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return '';
    const len = Math.min(stat.size, maxBytes);
    if (len <= 0) return '';
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readExactSync(fd, buf, 0);
    if (bytesRead <= 0) return '';
    let slice = buf.subarray(0, bytesRead);
    // 文件大于读取上限时，去掉末尾可能被截断的半行，避免 JSON 解析异常
    if (stat.size > bytesRead) {
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl <= 0) return '';
      slice = slice.subarray(0, lastNl);
    }
    return slice.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭句柄失败
      }
    }
  }
}

function stripSensitiveLines(raw) {
  const lines = raw
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|[\s\S]*$)/gi, '')
    .split('\n');
  let skipNext = false;
  return lines.filter((line) => {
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
}

function unwrapSessionStartBody(content) {
  if (typeof content !== 'string' || !content) return '';
  const markerIdx = content.indexOf(SESSION_START_HOOK_MARKER);
  if (markerIdx === -1) return '';
  let body = content.slice(markerIdx + SESSION_START_HOOK_MARKER.length);
  const closeIdx = body.lastIndexOf('</SYSTEM_MESSAGE>');
  if (closeIdx !== -1) {
    body = body.slice(0, closeIdx);
  }
  return body.trim();
}

function extractSessionMemoryFromHeadText(headText, maxChars) {
  if (!headText || maxChars <= 0) return null;
  let start = 0;
  let lineCount = 0;

  while (start < headText.length && lineCount < SESSION_MEMORY_MAX_LINES) {
    let end = headText.indexOf('\n', start);
    if (end === -1) end = headText.length;
    const line = headText.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    lineCount += 1;

    const maybeCheckpoint = line.includes('"CHECKPOINT"');
    const maybeSessionStart = line.includes('"SYSTEM_MESSAGE"') && line.includes(SESSION_START_HOOK_MARKER);
    if (!maybeCheckpoint && !maybeSessionStart) continue;

    try {
      const obj = JSON.parse(line);
      if (obj?.type === 'CHECKPOINT') break;
      if (!maybeSessionStart || !obj || obj.type !== 'SYSTEM_MESSAGE' || typeof obj.content !== 'string') continue;
      const body = unwrapSessionStartBody(obj.content);
      const bodyHeader = body.slice(0, SESSION_MEMORY_HEADER_CHARS);
      if (!body || SUPERPOWERS_SESSION_RE.test(bodyHeader) || !CLAUDE_MEM_INDEX_RE.test(bodyHeader)) continue;

      const normalized = normalizeBodyLines(stripSensitiveLines(body).join('\n'));
      if (!normalized) continue;

      if (normalized.length <= maxChars) {
        return { content: normalized, truncated: false };
      }

      let footer = '\n...(已截断，完整记忆可用 claude-mem search 检索)';
      if (footer.length >= maxChars) footer = '\n...(已截断)';
      if (footer.length >= maxChars) {
        return { content: normalized.slice(0, Math.max(0, maxChars)), truncated: true };
      }
      const budget = maxChars - footer.length;
      let slice = normalized.slice(0, budget);
      if (budget > 200) {
        const lastNl = slice.lastIndexOf('\n');
        if (lastNl > budget - 200) slice = slice.slice(0, lastNl);
      }
      return { content: `${slice.trimEnd()}${footer}`, truncated: true };
    } catch {
      // 忽略损坏 JSONL 行
    }
  }

  return null;
}

/** 从会话日志开头提取 SessionStart 注入的 claude-mem 记忆索引。 */
export function extractSessionStartMemoryIndex(
  transcriptPath,
  { maxChars = MAX_SESSION_MEMORY_CHARS } = {},
) {
  const trimmedPath = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (!trimmedPath || maxChars <= 0) {
    return { content: '', truncated: false, sourcePath: '' };
  }

  const candidates = [];
  if (path.basename(trimmedPath) === 'transcript.jsonl') {
    candidates.push(path.join(path.dirname(trimmedPath), 'transcript_full.jsonl'));
  }
  candidates.push(trimmedPath);

  for (const candidatePath of candidates) {
    const headText = readFileHeadUtf8(candidatePath, SESSION_MEMORY_SCAN_BYTES);
    if (!headText) continue;
    const hit = extractSessionMemoryFromHeadText(headText, maxChars);
    if (hit) {
      return { ...hit, sourcePath: candidatePath };
    }
  }

  return { content: '', truncated: false, sourcePath: '' };
}

export function readSessionConstraints(
  artifactDirectoryPath,
  { maxChars = MAX_CONSTRAINTS_CHARS } = {},
) {
  if (typeof artifactDirectoryPath !== 'string' || !artifactDirectoryPath.trim()) {
    return { path: '', content: '', truncated: false };
  }
  const filePath = path.join(artifactDirectoryPath.trim(), CONSTRAINTS_FILENAME);
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { path: filePath, content: '', truncated: false };
  }

  const safeLines = stripSensitiveLines(raw);

  const normalized = normalizeBodyLines(safeLines.join('\n'));
  if (!normalized) {
    return { path: filePath, content: '', truncated: false };
  }

  if (normalized.length <= maxChars) {
    return { path: filePath, content: normalized, truncated: false };
  }

  let footer = `\n...(已截断，完整内容见 ${filePath})`;
  if (footer.length >= maxChars) {
    footer = '\n...(已截断)';
  }
  if (footer.length >= maxChars) {
    return { path: filePath, content: normalized.slice(0, Math.max(0, maxChars)), truncated: true };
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
    path: filePath,
    content: `${slice.trimEnd()}${footer}`,
    truncated: true,
  };
}

export function formatEarlyUserInputs(
  entries,
  {
    transcriptPath = '',
    maxTotalChars = MAX_EARLY_USER_INPUTS_CHARS,
    maxSingleChars = MAX_SINGLE_USER_INPUT_CHARS,
  } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0 || maxTotalChars <= 0) {
    return { text: '', includedCount: 0, omittedCount: 0, truncated: false };
  }

  const formatted = entries.map((item, idx) => {
    const num = Number.isInteger(item?.turnIndex) ? item.turnIndex : idx + 1;
    const single = truncateInline(String(item?.text ?? '').trim(), maxSingleChars);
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

  for (let i = 0; i < formatted.length; i++) {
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

    // 第一条就超限时优先压缩/省略页脚，为首条核心指令保留可用预算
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
  const footer =
    omittedCount > 0 ? makeFooter(omittedCount, bodyText.length) : '';
  const rawResult = bodyText ? `${bodyText}${footer}` : footer.replace(/^\n+/, '');
  const result = rawResult.slice(0, maxTotalChars);

  return {
    text: result,
    includedCount: kept.length,
    omittedCount,
    truncated: true,
  };
}

export function buildCompactionRecoveryMessage({
  checkpointCount,
  constraints,
  earlyInputs,
  sessionMemory,
  totalBeforeCheckpoint = 0,
  windowSize = RECENT_USER_INPUT_WINDOW,
}) {
  const hasConstraints = Boolean(constraints?.content);
  const hasEarlyInputs = Boolean(earlyInputs?.text);
  const hasSessionMemory = Boolean(sessionMemory?.content);
  if (!hasConstraints && !hasEarlyInputs && !hasSessionMemory) return '';

  const safeWindow = Math.max(
    0,
    Number.isFinite(windowSize) ? Math.floor(windowSize) : RECENT_USER_INPUT_WINDOW,
  );

  const lead =
    hasConstraints || hasEarlyInputs
      ? `[会话防压缩失忆重注] 检测到第 ${checkpointCount} 次 CHECKPOINT 压缩。以下为会话约束与早期重要指令；若与默认静态规则冲突，以其中仍有效的用户明确授权与边界为准。`
      : `[会话防压缩失忆重注] 检测到第 ${checkpointCount} 次 CHECKPOINT 压缩。以下为开场跨会话记忆索引，仅作线索参考。`;

  const sections = [lead];

  if (hasConstraints) {
    sections.push(`## 会话持久化约束（${constraints.path}）\n${constraints.content}`);
  }

  if (hasEarlyInputs) {
    const shownCount = earlyInputs.includedCount ?? 0;
    const totalEarly = shownCount + (earlyInputs.omittedCount ?? 0);
    const countLabel =
      earlyInputs.omittedCount > 0
        ? `共 ${totalEarly} 条，本次展开 ${shownCount} 条`
        : `共 ${totalEarly} 条`;
    sections.push(
      `## 已被 ${safeWindow} 条滑动窗口挤出的早期重要指令（压缩前共 ${totalBeforeCheckpoint} 轮，${countLabel}）\n${earlyInputs.text}`,
    );
  }

  if (hasSessionMemory) {
    sections.push(
      `## 开场跨会话记忆索引（claude-mem，压缩后补注；仅作线索，需详情时用 claude-mem 检索）\n${sessionMemory.content}`,
    );
  }

  return sections.join('\n\n');
}

export function evaluateCompactionGuard(input, state, options = {}) {
  if (!input || typeof input !== 'object' || !state || typeof state !== 'object') {
    return { message: '', dirty: false };
  }

  const transcriptPath = typeof input.transcriptPath === 'string' ? input.transcriptPath.trim() : '';
  if (!transcriptPath) {
    return { message: '', dirty: false };
  }

  const prevGuard =
    state.compactionGuard && typeof state.compactionGuard === 'object'
      ? state.compactionGuard
      : null;

  const scan = countCheckpointsFast(transcriptPath, prevGuard);
  if (!scan.ok) {
    return { message: '', dirty: false };
  }

  const rawPrevInjected = Number.isInteger(prevGuard?.lastInjectedCheckpointCount)
    ? prevGuard.lastInjectedCheckpointCount
    : 0;

  const pathChanged = Boolean(
    prevGuard?.transcriptPath && prevGuard.transcriptPath !== scan.cache.transcriptPath,
  );
  const effectivePrevInjected =
    pathChanged || scan.checkpointCount < rawPrevInjected ? 0 : rawPrevInjected;

  const nextGuard = {
    ...scan.cache,
    lastInjectedCheckpointCount: effectivePrevInjected,
  };

  let dirty = scan.changed || effectivePrevInjected !== rawPrevInjected;
  let message = '';

  if (scan.checkpointCount > 0 && scan.checkpointCount > effectivePrevInjected) {
    const rawWindowSize = options.windowSize ?? RECENT_USER_INPUT_WINDOW;
    const windowSize = Math.max(
      0,
      Number.isFinite(rawWindowSize) ? Math.floor(rawWindowSize) : RECENT_USER_INPUT_WINDOW,
    );
    const extractFn =
      typeof options.extractEarly === 'function' ? options.extractEarly : extractEarlyUserInputs;
    const extracted = extractFn(transcriptPath, {
      windowSize,
      maxQuoteChars: options.maxQuoteChars ?? MAX_QUOTE_SNIPPET_CHARS,
    });
    if (!extracted?.ok) {
      // 瞬时读取失败时不推进 lastInjectedCheckpointCount，等待下次调用重试
      if (dirty) state.compactionGuard = nextGuard;
      return { message: '', dirty };
    }
    const effectiveCpCount = Math.max(scan.checkpointCount, extracted.checkpointCount || 0);
    const constraints = readSessionConstraints(input.artifactDirectoryPath, {
      maxChars: options.maxConstraintsChars ?? MAX_CONSTRAINTS_CHARS,
    });
    const earlyInputs = formatEarlyUserInputs(extracted.earlyUserInputs, {
      transcriptPath,
      maxTotalChars: options.maxEarlyUserInputsChars ?? MAX_EARLY_USER_INPUTS_CHARS,
      maxSingleChars: options.maxSingleUserInputChars ?? MAX_SINGLE_USER_INPUT_CHARS,
    });
    const sessionMemory = extractSessionStartMemoryIndex(transcriptPath, {
      maxChars: options.maxSessionMemoryChars ?? MAX_SESSION_MEMORY_CHARS,
    });

    message = buildCompactionRecoveryMessage({
      checkpointCount: effectiveCpCount,
      constraints,
      earlyInputs,
      sessionMemory,
      totalBeforeCheckpoint: extracted.totalBeforeCheckpoint,
      windowSize,
    });

    nextGuard.lastInjectedCheckpointCount = effectiveCpCount;
    nextGuard.checkpointCount = Math.max(nextGuard.checkpointCount, effectiveCpCount);
    dirty = true;
  }

  if (dirty) {
    state.compactionGuard = nextGuard;
  }

  return { message, dirty };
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

export function isConstraintPersistenceTrigger(rawPrompt) {
  const text = extractUserRequestText(rawPrompt);
  if (!text) return false;

  for (const sentence of splitCandidateSentences(text)) {
    if (extractImportantClausesFromSentence(sentence, { includeBroadBoundaries: false }).length > 0) {
      return true;
    }
  }
  return false;
}

export function buildConstraintPersistReminder(rawPrompt, artifactDirectoryPath = '') {
  if (!isConstraintPersistenceTrigger(rawPrompt)) return '';
  const targetPath =
    typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()
      ? path.join(artifactDirectoryPath.trim(), CONSTRAINTS_FILENAME)
      : `<artifactDirectoryPath>/${CONSTRAINTS_FILENAME}`;
  return `[会话约束持久化提醒] 本轮指令包含会话级授权、规则覆盖或阶段边界，请当轮精简写入 ${targetPath}（保留用户原话摘录、生效范围与覆盖的默认规则；若撤销旧授权则显式标注失效；不要写入业务仓库）。`;
}
