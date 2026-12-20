#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_FALLBACK_CWD = path.join(
  os.homedir(),
  '.claude-mem',
  'workspaces',
  'general',
);

export const SELF_NOISE_MARKERS = [
  '[CLAUDE_MEM_PERSONAL_DISTILL]',
  '[ENGRAM_AUTO_CONSOLIDATE]',
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SELF_NOISE_HEAD_RE = new RegExp(
  `^\\s*(?:<USER_REQUEST>\\s*)?(?:${SELF_NOISE_MARKERS.map(escapeRegex).join('|')})(?:\\s|$)`,
);
const TRANSCRIPT_WINDOW_BYTES = 65536;
const DEFAULT_CHILD_TIMEOUT_MS = 28000;
export const DEFAULT_READ_FILE_RESULT_MAX_CHARS = 3000;
const DISABLED_ENV_VALUES = new Set(['false', '0', 'off']);
const SUBAGENT_HOOK_EVENTS = new Set(['observation', 'summarize', 'session-init']);
const READ_FILE_TOOL_NAMES = new Set(['read_file', 'view_file']);
const PAYLOAD_RESPONSE_KEYS = ['result', 'tool_response', 'toolResponse'];
const OBJECT_RESPONSE_TEXT_KEYS = ['output', 'content', 'text'];
const SUBAGENT_DISPATCH_RE =
  /^(?:The following is a <SYSTEM_MESSAGE>[\s\S]{0,240}?<SYSTEM_MESSAGE>\s*\n)?\s*\[Message\]\s+timestamp=\S+\s+sender=\S+/;
const NON_ZERO_EXIT_RE = /\b(?:Command\s+)?exited\s+with\s+code\s+-?[1-9]\d*\b/i;
const CLAUDE_MEM_MCP_PREFIX = 'mcp__claude-mem__';

const NOISE_META_TOOLS = new Set([
  'antigravityprovider',
  'update_focus',
  'update_steps',
  'ask_question',
  'manage_task',
  'schedule',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
  'search_marketplace',
  'listmcpresourcestool',
  'slashcommand',
  'skill',
  'todowrite',
  'askuserquestion',
  'swarm',
  'read_board',
  'post_message',
  'swarm_wait',
]);

const CLAUDE_MEM_READONLY_MCP_TOOLS = new Set([
  'search',
  'dumb_search',
  'timeline',
  'get_observations',
  'get_tool_uses',
  'session_start_context',
  'work_state_read',
  'list_corpora',
  'get_review_stack',
]);

const NOISE_READ_PATH_PATTERNS = [
  /(?:^|\/)\.(?:agents|gemini|claude|codex)\/(?:[^/]+\/)*skills\//i,
  /(?:^|\/)SKILL\.md$/i,
  /(?:^|\/)(?:AGENTS(?:\.local|\.override)?|GEMINI(?:\.local)?|CLAUDE(?:\.local)?)\.md$/i,
  /(?:^|\/)\.(?:agents|gemini|claude)\/(?:[^/]+\/)*rules\//i,
  /(?:^|\/)\.gemini\/antigravity\/mcp\/.+\.json$/i,
  /(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+\/\.system_generated\//i,
  /(?:^|\/)\.claude-mem\/logs\//i,
  /(?:^|\/)docs\/ai\/rules\//i,
  /(?:^|\/)\.opencodex\/provider-debug(?:-artifacts)?\//i,
  /^(?:[A-Za-z]:)?[/]Applications\/Cocos\//i,
];

const READONLY_SHELL_COMMANDS = new Set([
  'ls',
  'pwd',
  'which',
  'type',
  'wc',
  'stat',
  'file',
  'du',
  'df',
  'dirname',
  'basename',
  'readlink',
  'realpath',
  'id',
  'whoami',
  'uname',
  'date',
  'true',
  'echo',
  'printf',
  'cat',
  'head',
  'tail',
  'grep',
  'egrep',
  'fgrep',
  'cut',
  'tr',
  'ps',
  'printenv',
  'lsof',
]);

const SED_SAFE_SCRIPT_RE = /^\d+(?:,(?:\d+|\$))?p$/;
const ENV_READONLY_FLAGS = new Set(['-0', '--null']);
const UNIQ_VALUE_LONG_FLAGS = new Set(['--skip-fields', '--skip-chars', '--check-chars']);
const UNIQ_VALUE_SHORT_CHARS = new Set(['f', 's', 'w']);

const FIND_UNSAFE_FLAGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
]);

const GIT_GLOBAL_NOARG_FLAGS = new Set([
  '--no-pager',
  '-p',
  '--paginate',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-lazy-fetch',
]);

const GIT_BRANCH_FORBIDDEN_FLAGS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '--unset-upstream',
  '-u',
  '-f',
  '--force',
  '-t',
  '--track',
  '--no-track',
  '--create-reflog',
]);

const GIT_BRANCH_READONLY_FLAGS = new Set([
  '-a',
  '--all',
  '-r',
  '--remotes',
  '-v',
  '-vv',
  '--verbose',
  '--show-current',
  '-l',
  '--list',
  '-q',
  '--quiet',
  '--no-abbrev',
  '--color',
  '--no-color',
]);

const GIT_BRANCH_OPTIONAL_VALUE_FLAGS = new Set([
  '--merged',
  '--no-merged',
  '--contains',
  '--no-contains',
  '--points-at',
]);

const GIT_BRANCH_VALUE_FLAGS = new Set(['--sort', '--format']);

const GIT_TAG_READONLY_FLAGS = new Set([
  '-l',
  '--list',
  '-i',
  '--ignore-case',
  '--column',
  '--no-column',
  '--color',
  '--no-color',
]);

const GIT_TAG_OPTIONAL_VALUE_FLAGS = new Set([
  '--merged',
  '--no-merged',
  '--contains',
  '--no-contains',
  '--points-at',
]);

const GIT_TAG_VALUE_FLAGS = new Set(['--sort', '--format']);

const GIT_DIFF_FORBIDDEN_FLAGS = new Set([
  '-p',
  '--patch',
  '-u',
  '--patch-with-stat',
  '--patch-with-raw',
  '--raw',
  '--ext-diff',
  '--unified',
  '--word-diff',
  '--color-words',
  '--output',
]);

const GIT_DIFF_STAT_FLAGS = new Set([
  '--stat',
  '--numstat',
  '--shortstat',
  '--name-only',
  '--name-status',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
}

function isEnvFlagEnabled(env, key, defaultValue = true) {
  const raw = nonEmptyString(env?.[key]);
  if (!raw) return defaultValue;
  return !DISABLED_ENV_VALUES.has(raw.toLowerCase());
}

function resolveWindowBytes(optionsOrBytes) {
  const raw =
    typeof optionsOrBytes === 'number' ? optionsOrBytes : optionsOrBytes?.windowBytes;
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : TRANSCRIPT_WINDOW_BYTES;
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

export function isSelfNoiseUserContent(text) {
  const normalized = extractTextContent(text);
  if (!normalized) return false;
  return SELF_NOISE_HEAD_RE.test(normalized);
}

function parseJsonLines(chunk, { dropFirstLine = false, dropLastLine = false } = {}) {
  if (!chunk) return [];
  const lines = stripBom(chunk).split(/\r?\n/);
  if (dropFirstLine && lines.length > 0) lines.shift();
  if (dropLastLine && lines.length > 0) lines.pop();

  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (isPlainObject(record)) {
        records.push(record);
      }
    } catch {
      // 忽略损坏或被窗口截断的单行
    }
  }
  return records;
}

function parseUserInputsFromChunk(chunk, options) {
  return parseJsonLines(chunk, options)
    .filter((record) => record.type === 'USER_INPUT')
    .map((record) => extractTextContent(record.content));
}

function readLatestTranscriptUserInput(transcriptPath, windowBytes = TRANSCRIPT_WINDOW_BYTES) {
  const normalizedPath = nonEmptyString(transcriptPath);
  if (!normalizedPath) return '';

  const effectiveWindowBytes = resolveWindowBytes(windowBytes);
  let fd;
  try {
    fd = fs.openSync(normalizedPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return '';

    if (stat.size <= effectiveWindowBytes) {
      const buf = Buffer.alloc(stat.size);
      const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
      const inputs = parseUserInputsFromChunk(buf.toString('utf8', 0, bytesRead));
      return inputs.length > 0 ? inputs[inputs.length - 1] : '';
    }

    // 大文件优先读尾部窗口定位最近一条 USER_INPUT，未命中时再扫描头部窗口
    const tailOffset = stat.size - effectiveWindowBytes;
    const tailBuf = Buffer.alloc(effectiveWindowBytes);
    const tailRead = fs.readSync(fd, tailBuf, 0, effectiveWindowBytes, tailOffset);
    const tailInputs = parseUserInputsFromChunk(tailBuf.toString('utf8', 0, tailRead), {
      dropFirstLine: true,
    });
    if (tailInputs.length > 0) {
      return tailInputs[tailInputs.length - 1];
    }

    const headBuf = Buffer.alloc(effectiveWindowBytes);
    const headRead = fs.readSync(fd, headBuf, 0, effectiveWindowBytes, 0);
    const headInputs = parseUserInputsFromChunk(headBuf.toString('utf8', 0, headRead), {
      dropLastLine: true,
    });
    return headInputs.length > 0 ? headInputs[headInputs.length - 1] : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

export function isSubagentTranscript(transcriptPath, options = {}) {
  const normalizedPath = nonEmptyString(transcriptPath);
  if (!normalizedPath) return false;

  const windowBytes = resolveWindowBytes(options);
  let fd;
  try {
    fd = fs.openSync(normalizedPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return false;

    const truncated = stat.size > windowBytes;
    const readSize = truncated ? windowBytes : stat.size;
    const buf = Buffer.alloc(readSize);
    const bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
    const records = parseJsonLines(buf.toString('utf8', 0, bytesRead), {
      dropLastLine: truncated,
    });
    if (records.length === 0) return false;

    let hasSubagentSignal = false;
    for (const record of records) {
      if (record.type === 'USER_INPUT') return false;
      if (
        record.type === 'PLANNER_RESPONSE' ||
        (record.type === 'SYSTEM_MESSAGE' &&
          SUBAGENT_DISPATCH_RE.test(extractTextContent(record.content)))
      ) {
        hasSubagentSignal = true;
      }
    }
    return hasSubagentSignal;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

function hasExplicitSubagentFields(payload) {
  if (payload.isSubagent === true || payload.is_subagent === true) return true;
  if (
    nonEmptyString(payload.parentConversationId) ||
    nonEmptyString(payload.parent_conversation_id) ||
    nonEmptyString(payload.parentSessionId) ||
    nonEmptyString(payload.parent_session_id)
  ) {
    return true;
  }
  const hasAgentId = Boolean(nonEmptyString(payload.agentId) || nonEmptyString(payload.agent_id));
  const hasAgentType = Boolean(
    nonEmptyString(payload.agentType) ||
      nonEmptyString(payload.agent_type) ||
      nonEmptyString(payload.subagentType) ||
      nonEmptyString(payload.subagent_type),
  );
  return hasAgentId && hasAgentType;
}

export function shouldSkipSubagent(
  payload,
  { hookEvent, env = process.env, windowBytes = TRANSCRIPT_WINDOW_BYTES } = {},
) {
  if (!isEnvFlagEnabled(env, 'CLAUDE_MEM_WRAPPER_SKIP_SUBAGENT', true)) return false;
  if (!SUBAGENT_HOOK_EVENTS.has(nonEmptyString(hookEvent))) return false;
  if (!isPlainObject(payload)) return false;

  if (hasExplicitSubagentFields(payload)) return true;

  const directUserText =
    nonEmptyString(extractTextContent(payload.lastUserInput)) ||
    nonEmptyString(extractTextContent(payload.prompt));
  if (directUserText) return false;

  const transcriptPath =
    nonEmptyString(payload.transcriptPath) || nonEmptyString(payload.transcript_path);
  if (!transcriptPath) return false;
  return isSubagentTranscript(transcriptPath, { windowBytes });
}

function parseToolArgs(rawArgs) {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = stripBom(rawArgs).trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // 参数解析失败时按空对象处理，保持 fail-open
    }
  }
  return {};
}

export function isNoiseReadFilePath(filePath) {
  const raw = nonEmptyString(filePath);
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, '/');
  return NOISE_READ_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function collectResponseText(resp) {
  if (typeof resp === 'string' || Array.isArray(resp)) {
    return extractTextContent(resp);
  }
  if (!isPlainObject(resp)) return '';
  return [resp.output, resp.stdout, resp.stderr, resp.content, resp.text]
    .map(extractTextContent)
    .filter(Boolean)
    .join('\n');
}

function isErrorIndicator(value) {
  if (value === true) return true;
  if (nonEmptyString(value)) return true;
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function hasStructuredResponseError(resp) {
  return (
    isPlainObject(resp) &&
    (resp.is_error === true ||
      resp.isError === true ||
      resp.success === false ||
      isErrorIndicator(resp.error))
  );
}

export function isReadFileFailure(payload) {
  if (!isPlainObject(payload)) return false;
  if (isErrorIndicator(payload.error)) return true;

  for (const key of PAYLOAD_RESPONSE_KEYS) {
    if (hasStructuredResponseError(payload[key])) return true;
  }
  return false;
}

export function isCommandFailure(payload) {
  if (!isPlainObject(payload)) return false;
  if (isErrorIndicator(payload.error)) return true;

  for (const key of PAYLOAD_RESPONSE_KEYS) {
    const resp = payload[key];
    if (isPlainObject(resp)) {
      if (
        hasStructuredResponseError(resp) ||
        Boolean(nonEmptyString(resp.signal)) ||
        (Number.isFinite(resp.exitCode) && resp.exitCode !== 0) ||
        (Number.isFinite(resp.exit_code) && resp.exit_code !== 0)
      ) {
        return true;
      }
    }

    const respText = collectResponseText(resp);
    if (respText && NON_ZERO_EXIT_RE.test(respText)) {
      return true;
    }
  }

  return false;
}

// 按顶层 shell 连接符拆分管线；命中复合、重定向或替换语法时直接返回 null 触发放行
function splitShellPipeline(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return null;
  if (/[\r\n\0]/.test(commandLine)) return null;

  const segments = [];
  let currentTokens = [];
  let currentToken = '';
  let hasToken = false;
  let quote = null;

  const flushToken = () => {
    if (hasToken) {
      currentTokens.push(currentToken);
      currentToken = '';
      hasToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentTokens.length === 0) return false;
    segments.push(currentTokens);
    currentTokens = [];
    return true;
  };

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    const next = commandLine[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentToken += ch;
      }
      hasToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < commandLine.length) {
        currentToken += next;
        i++;
        hasToken = true;
        continue;
      }
      if (ch === '"') {
        quote = null;
        hasToken = true;
        continue;
      }
      if (ch === '`' || (ch === '$' && next === '(')) return null;
      currentToken += ch;
      hasToken = true;
      continue;
    }

    if (ch === '#' && !hasToken) break;
    if (ch === '$' && next === "'") return null;

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= commandLine.length) return null;
      currentToken += next;
      i++;
      hasToken = true;
      continue;
    }

    if (ch === '`' || (ch === '$' && next === '(')) return null;
    if (ch === '<' && (next === '(' || next === '<')) return null;
    if (ch === '>' || ch === '(' || ch === ')') return null;

    if (ch === ';') {
      if (!flushSegment()) return null;
      continue;
    }

    if (ch === '|') {
      if (!flushSegment()) return null;
      if (next === '|') i++;
      continue;
    }

    if (ch === '&') {
      if (next !== '&') return null;
      if (!flushSegment()) return null;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    currentToken += ch;
    hasToken = true;
  }

  if (quote !== null) return null;
  if (!flushSegment()) return null;
  return segments;
}

function isReadOnlySed(args) {
  let hasQuiet = false;
  const scripts = [];
  const positionals = [];
  let stopFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (stopFlags || arg === '-' || !arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      stopFlags = true;
      continue;
    }
    if (arg === '--in-place' || arg.startsWith('--in-place=')) return false;
    if (arg === '--file' || arg.startsWith('--file=')) return false;
    if (arg === '--quiet' || arg === '--silent') {
      hasQuiet = true;
      continue;
    }
    if (arg === '--expression') {
      if (i + 1 >= args.length) return false;
      scripts.push(args[++i]);
      continue;
    }
    if (arg.startsWith('--expression=')) {
      scripts.push(arg.slice('--expression='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      if (arg === '--regexp-extended' || arg === '--posix') continue;
      return false;
    }
    if (arg.startsWith('-i')) return false;
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j];
      if (flag === 'i' || flag === 'f') return false;
      if (flag === 'n') {
        hasQuiet = true;
        continue;
      }
      if (flag === 'e') {
        if (j + 1 < arg.length) {
          scripts.push(arg.slice(j + 1));
        } else {
          if (i + 1 >= args.length) return false;
          scripts.push(args[++i]);
        }
        break;
      }
      if (flag === 'E' || flag === 'r' || flag === 'u') continue;
      return false;
    }
  }

  if (!hasQuiet) return false;
  if (scripts.length === 0) {
    if (positionals.length === 0) return false;
    scripts.push(positionals.shift());
  }
  return scripts.every((script) => SED_SAFE_SCRIPT_RE.test(script.trim()));
}

function isReadOnlyUniq(args) {
  let positionalCount = 0;
  let stopFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!stopFlags && arg === '--') {
      stopFlags = true;
      continue;
    }
    if (stopFlags || arg === '-' || !arg.startsWith('-')) {
      positionalCount++;
      if (positionalCount > 1) return false;
      continue;
    }
    if (UNIQ_VALUE_LONG_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (!arg.startsWith('--')) {
      for (let j = 1; j < arg.length; j++) {
        if (UNIQ_VALUE_SHORT_CHARS.has(arg[j])) {
          if (j === arg.length - 1) i++;
          break;
        }
      }
    }
  }

  return positionalCount <= 1;
}

function isReadOnlySort(args) {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--output' || arg.startsWith('--output=')) return false;
    if (!arg.startsWith('--') && arg.startsWith('-') && arg.length > 1) {
      if (arg.slice(1).includes('o')) return false;
    }
  }
  return true;
}

function isReadOnlyFd(args) {
  for (const arg of args) {
    if (arg === '--') break;
    if (
      arg === '--exec' ||
      arg.startsWith('--exec=') ||
      arg === '--exec-batch' ||
      arg.startsWith('--exec-batch=')
    ) {
      return false;
    }
    if (!arg.startsWith('--') && arg.startsWith('-') && arg.length > 1) {
      const flags = arg.slice(1);
      if (flags.includes('x') || flags.includes('X')) return false;
    }
  }
  return true;
}

function isReadOnlyGitBranch(subArgs) {
  let hasList = false;
  let hasPositional = false;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === '--') {
      if (i + 1 < subArgs.length) hasPositional = true;
      break;
    }
    if (!arg.startsWith('-')) {
      hasPositional = true;
      continue;
    }
    if (GIT_BRANCH_FORBIDDEN_FLAGS.has(arg) || arg.startsWith('--set-upstream-to=')) {
      return false;
    }
    if (GIT_BRANCH_READONLY_FLAGS.has(arg)) {
      if (arg === '-l' || arg === '--list') hasList = true;
      continue;
    }
    if (GIT_BRANCH_OPTIONAL_VALUE_FLAGS.has(arg)) {
      if (i + 1 < subArgs.length && !subArgs[i + 1].startsWith('-')) i++;
      continue;
    }
    if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
      if (
        i + 1 >= subArgs.length ||
        subArgs[i + 1].startsWith('--') ||
        GIT_BRANCH_FORBIDDEN_FLAGS.has(subArgs[i + 1])
      ) {
        return false;
      }
      i++;
      continue;
    }
    if (/^--(?:sort|format|contains|no-contains|points-at|merged|no-merged|color|abbrev)=/.test(arg)) {
      continue;
    }
    return false;
  }

  return !hasPositional || hasList;
}

function isReadOnlyGitRemote(subArgs) {
  const rest = subArgs.filter((arg) => arg !== '-v' && arg !== '--verbose');
  return rest.length === 0 || rest[0] === 'show' || rest[0] === 'get-url';
}

function isReadOnlyGitTag(subArgs) {
  if (subArgs.length === 0) return true;
  let hasList = false;
  let hasPositional = false;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg === '--') {
      if (i + 1 < subArgs.length) hasPositional = true;
      break;
    }
    if (!arg.startsWith('-')) {
      hasPositional = true;
      continue;
    }
    if (GIT_TAG_READONLY_FLAGS.has(arg)) {
      if (arg === '-l' || arg === '--list') hasList = true;
      continue;
    }
    if (GIT_TAG_OPTIONAL_VALUE_FLAGS.has(arg)) {
      if (i + 1 < subArgs.length && !subArgs[i + 1].startsWith('-')) i++;
      continue;
    }
    if (GIT_TAG_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= subArgs.length || subArgs[i + 1].startsWith('--')) return false;
      i++;
      continue;
    }
    if (/^--(?:sort|format|merged|no-merged|contains|no-contains|points-at|color|column)=/.test(arg)) {
      continue;
    }
    if (arg === '-n') {
      if (i + 1 < subArgs.length && /^\d+$/.test(subArgs[i + 1])) i++;
      continue;
    }
    if (/^-n\d+$/.test(arg)) continue;
    return false;
  }

  return !hasPositional || hasList;
}

function isReadOnlyGitDiff(subArgs) {
  let hasStatFlag = false;
  for (const arg of subArgs) {
    if (arg === '--') break;
    if (
      GIT_DIFF_FORBIDDEN_FLAGS.has(arg) ||
      arg.startsWith('--output=') ||
      arg.startsWith('--unified=') ||
      arg.startsWith('--word-diff=') ||
      arg.startsWith('--color-words=') ||
      arg.startsWith('-U')
    ) {
      return false;
    }
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length > 1) {
      const flags = arg.slice(1);
      if (flags.includes('p') || flags.includes('u')) return false;
    }
    if (GIT_DIFF_STAT_FLAGS.has(arg) || arg.startsWith('--stat=')) {
      hasStatFlag = true;
    }
  }
  return hasStatFlag;
}

function isReadOnlyGit(args) {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx];
    if (!arg.startsWith('-')) break;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      idx += 2;
      continue;
    }
    if (
      GIT_GLOBAL_NOARG_FLAGS.has(arg) ||
      arg.startsWith('-C') ||
      /^--(?:git-dir|work-tree|exec-path|namespace)=/.test(arg)
    ) {
      idx++;
      continue;
    }
    return false;
  }

  if (idx >= args.length) return false;
  const subcmd = args[idx];
  const subArgs = args.slice(idx + 1);

  if (subcmd === 'status' || subcmd === 'rev-parse' || subcmd === 'ls-files') return true;
  if (subcmd === 'branch') return isReadOnlyGitBranch(subArgs);
  if (subcmd === 'remote') return isReadOnlyGitRemote(subArgs);
  if (subcmd === 'tag') return isReadOnlyGitTag(subArgs);
  if (subcmd === 'worktree') return subArgs[0] === 'list';
  if (subcmd === 'diff') return isReadOnlyGitDiff(subArgs);
  return false;
}

function isReadOnlySegment(rawTokens) {
  const tokens = [...rawTokens];
  while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
    tokens.shift();
  }
  if (tokens.length === 0) return false;

  const [cmd, ...args] = tokens;
  if (cmd === 'cd') return true;
  if (cmd === 'env') return args.every((arg) => ENV_READONLY_FLAGS.has(arg));
  if (cmd === 'fd') return isReadOnlyFd(args);
  if (cmd === 'sort') return isReadOnlySort(args);
  if (cmd === 'uniq') return isReadOnlyUniq(args);
  if (cmd === 'rg') {
    return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='));
  }
  if (READONLY_SHELL_COMMANDS.has(cmd)) return true;
  if (cmd === 'find') return !args.some((arg) => FIND_UNSAFE_FLAGS.has(arg));
  if (cmd === 'sed') return isReadOnlySed(args);
  if (cmd === 'git') return isReadOnlyGit(args);
  return false;
}

export function isReadOnlyProbeCommand(commandLine) {
  const segments = splitShellPipeline(commandLine);
  if (!segments || segments.length === 0) return false;
  return segments.every(isReadOnlySegment);
}

function getObservationToolName(payload) {
  return (
    nonEmptyString(payload.toolCall?.name) ||
    nonEmptyString(payload.tool_name) ||
    nonEmptyString(payload.toolName)
  ).toLowerCase();
}

export function resolveReadFileResultMaxChars(env = process.env) {
  const rawValue = env?.CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS;
  if (rawValue === undefined || rawValue === null) {
    return DEFAULT_READ_FILE_RESULT_MAX_CHARS;
  }
  const raw = nonEmptyString(String(rawValue));
  if (!raw) return DEFAULT_READ_FILE_RESULT_MAX_CHARS;
  if (DISABLED_ENV_VALUES.has(raw.toLowerCase())) return null;
  if (!/^[1-9]\d*$/.test(raw)) return DEFAULT_READ_FILE_RESULT_MAX_CHARS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1
    ? parsed
    : DEFAULT_READ_FILE_RESULT_MAX_CHARS;
}

function buildTruncationNotice(omittedChars) {
  return `\n...[truncated by antigravity-hook-wrapper: ${omittedChars} chars omitted]`;
}

// 按 UTF-16 码元上限截取，避免从代理对中间切开
function sliceUtf16Safe(text, maxUnits) {
  if (maxUnits <= 0 || !text) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const lastCode = text.charCodeAt(end - 1);
  const nextCode = text.charCodeAt(end);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}

// 在总长度上限内为截断提示预留空间，并迭代收敛出精确的省略字符数
function truncateWithNoticeBudget({ totalChars, maxChars, takePrefix, attachNotice }) {
  let notice = buildTruncationNotice(totalChars - maxChars);

  for (let i = 0; i < 4; i++) {
    const budget = maxChars - notice.length;
    if (budget <= 0) {
      return takePrefix(maxChars).value;
    }
    const candidate = takePrefix(budget);
    if (candidate.keptChars === 0) {
      return takePrefix(maxChars).value;
    }
    const actualOmitted = totalChars - candidate.keptChars;
    const nextNotice = buildTruncationNotice(actualOmitted);
    if (candidate.keptChars + nextNotice.length <= maxChars && nextNotice === notice) {
      return attachNotice(candidate, nextNotice);
    }
    notice = nextNotice;
  }

  const finalBudget = maxChars - notice.length;
  if (finalBudget <= 0) {
    return takePrefix(maxChars).value;
  }
  for (const candidateBudget of [finalBudget, Math.max(0, finalBudget - 1)]) {
    const candidate = takePrefix(candidateBudget);
    if (candidate.keptChars === 0) continue;
    const candidateNotice = buildTruncationNotice(totalChars - candidate.keptChars);
    if (candidate.keptChars + candidateNotice.length <= maxChars) {
      return attachNotice(candidate, candidateNotice);
    }
  }
  return takePrefix(maxChars).value;
}

function truncateTextWithNotice(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) {
    return { value: text, truncated: false };
  }
  if (maxChars <= 0) {
    return { value: '', truncated: true };
  }

  const value = truncateWithNoticeBudget({
    totalChars: text.length,
    maxChars,
    takePrefix: (budget) => {
      const prefix = sliceUtf16Safe(text, budget);
      return { value: prefix, keptChars: prefix.length };
    },
    attachNotice: (candidate, notice) => candidate.value + notice,
  });
  return { value, truncated: true };
}

function getArrayItemText(item) {
  if (typeof item === 'string') return item;
  if (isPlainObject(item) && typeof item.text === 'string') return item.text;
  return null;
}

function collectArrayTextPrefix(items, prefixBudget) {
  const out = [];
  let remaining = prefixBudget;
  let keptChars = 0;
  let lastTextIndex = -1;

  for (const item of items) {
    const text = getArrayItemText(item);
    if (text === null) {
      out.push(item);
      continue;
    }
    if (remaining <= 0) {
      continue;
    }
    if (text.length <= remaining) {
      out.push(item);
      remaining -= text.length;
      keptChars += text.length;
      lastTextIndex = out.length - 1;
      continue;
    }
    const sliced = sliceUtf16Safe(text, remaining);
    if (sliced.length > 0) {
      out.push(typeof item === 'string' ? sliced : { ...item, text: sliced });
      keptChars += sliced.length;
      lastTextIndex = out.length - 1;
    }
    remaining = 0;
  }

  return { value: out, keptChars, lastTextIndex };
}

function appendNoticeToArray(out, lastTextIndex, notice) {
  const target = out[lastTextIndex];
  const next = [...out];
  next[lastTextIndex] =
    typeof target === 'string' ? target + notice : { ...target, text: target.text + notice };
  return next;
}

function truncateContentArray(items, maxChars) {
  if (!Array.isArray(items)) return { value: items, truncated: false };

  let totalChars = 0;
  let hasTextItem = false;
  for (const item of items) {
    const text = getArrayItemText(item);
    if (text !== null) {
      hasTextItem = true;
      totalChars += text.length;
    }
  }
  if (!hasTextItem || totalChars <= maxChars) {
    return { value: items, truncated: false };
  }
  if (maxChars <= 0) {
    return { value: collectArrayTextPrefix(items, 0).value, truncated: true };
  }

  const value = truncateWithNoticeBudget({
    totalChars,
    maxChars,
    takePrefix: (budget) => collectArrayTextPrefix(items, budget),
    attachNotice: (candidate, notice) =>
      appendNoticeToArray(candidate.value, candidate.lastTextIndex, notice),
  });
  return { value, truncated: true };
}

function truncateResponseValue(resp, maxChars) {
  if (typeof resp === 'string') {
    return truncateTextWithNotice(resp, maxChars);
  }
  if (Array.isArray(resp)) {
    return truncateContentArray(resp, maxChars);
  }
  if (!isPlainObject(resp)) {
    return { value: resp, truncated: false };
  }

  let nextResp = resp;
  let truncated = false;
  for (const key of OBJECT_RESPONSE_TEXT_KEYS) {
    if (!Object.hasOwn(resp, key)) continue;
    const field = resp[key];
    let fieldRes = null;
    if (typeof field === 'string') {
      fieldRes = truncateTextWithNotice(field, maxChars);
    } else if (Array.isArray(field)) {
      fieldRes = truncateContentArray(field, maxChars);
    }
    if (fieldRes?.truncated) {
      if (nextResp === resp) {
        nextResp = { ...resp };
      }
      nextResp[key] = fieldRes.value;
      truncated = true;
    }
  }
  return { value: nextResp, truncated };
}

export function truncateReadFilePayloadResult(
  payload,
  { hookEvent, env = process.env, maxChars } = {},
) {
  if (nonEmptyString(hookEvent) !== 'observation') return { payload, truncated: false };
  if (!isPlainObject(payload)) return { payload, truncated: false };

  const lowerToolName = getObservationToolName(payload);
  if (!READ_FILE_TOOL_NAMES.has(lowerToolName)) return { payload, truncated: false };
  if (isReadFileFailure(payload)) return { payload, truncated: false };

  const effectiveMaxChars =
    maxChars === undefined ? resolveReadFileResultMaxChars(env) : maxChars;
  if (!Number.isSafeInteger(effectiveMaxChars) || effectiveMaxChars < 1) {
    return { payload, truncated: false };
  }

  let nextPayload = payload;
  let truncated = false;
  for (const key of PAYLOAD_RESPONSE_KEYS) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) continue;
    const fieldRes = truncateResponseValue(payload[key], effectiveMaxChars);
    if (fieldRes.truncated) {
      if (nextPayload === payload) {
        nextPayload = { ...payload };
      }
      nextPayload[key] = fieldRes.value;
      truncated = true;
    }
  }

  return { payload: nextPayload, truncated };
}

export function shouldSkipNoiseObservation(payload, { hookEvent, env = process.env } = {}) {
  if (!isEnvFlagEnabled(env, 'CLAUDE_MEM_WRAPPER_SKIP_NOISE_TOOLS', true)) return false;
  if (nonEmptyString(hookEvent) !== 'observation') return false;
  if (!isPlainObject(payload)) return false;

  // PostInvocation 通知无具体工具调用，直接跳过
  if (
    'invocationNum' in payload &&
    !payload.toolCall &&
    !nonEmptyString(payload.tool_name) &&
    !nonEmptyString(payload.toolName)
  ) {
    return true;
  }

  const lowerToolName = getObservationToolName(payload);
  if (!lowerToolName) return false;

  if (NOISE_META_TOOLS.has(lowerToolName)) return true;

  const rawArgs = parseToolArgs(payload.toolCall?.args ?? payload.tool_input ?? payload.toolInput);

  if (lowerToolName === 'call_mcp_tool') {
    const serverName = (
      nonEmptyString(rawArgs.ServerName) || nonEmptyString(rawArgs.serverName)
    ).toLowerCase();
    const mcpToolName = (
      nonEmptyString(rawArgs.ToolName) || nonEmptyString(rawArgs.toolName)
    ).toLowerCase();
    return serverName === 'claude-mem' && CLAUDE_MEM_READONLY_MCP_TOOLS.has(mcpToolName);
  }

  if (lowerToolName.startsWith(CLAUDE_MEM_MCP_PREFIX)) {
    const mcpTool = lowerToolName.slice(CLAUDE_MEM_MCP_PREFIX.length);
    return CLAUDE_MEM_READONLY_MCP_TOOLS.has(mcpTool);
  }

  if (READ_FILE_TOOL_NAMES.has(lowerToolName)) {
    const filePath =
      nonEmptyString(rawArgs.Path) ||
      nonEmptyString(rawArgs.AbsolutePath) ||
      nonEmptyString(rawArgs.absolute_path) ||
      nonEmptyString(rawArgs.file_path) ||
      nonEmptyString(rawArgs.path);
    return filePath ? isNoiseReadFilePath(filePath) : false;
  }

  if (lowerToolName === 'run_command') {
    if (isCommandFailure(payload)) return false;
    const commandLine = nonEmptyString(rawArgs.CommandLine) || nonEmptyString(rawArgs.command);
    return commandLine ? isReadOnlyProbeCommand(commandLine) : false;
  }

  return false;
}

export function shouldSkipSelfNoise(payload, { windowBytes = TRANSCRIPT_WINDOW_BYTES } = {}) {
  if (!isPlainObject(payload)) {
    return false;
  }

  const directUserText =
    nonEmptyString(extractTextContent(payload.lastUserInput)) ||
    nonEmptyString(extractTextContent(payload.prompt));
  if (directUserText) {
    return isSelfNoiseUserContent(directUserText);
  }

  const transcriptPath =
    nonEmptyString(payload.transcriptPath) || nonEmptyString(payload.transcript_path);
  if (transcriptPath) {
    const latestUserInput = readLatestTranscriptUserInput(transcriptPath, windowBytes);
    if (isSelfNoiseUserContent(latestUserInput)) return true;
  }

  return false;
}

function stripWindowsExtendedPrefix(filePath) {
  if (/^\\\\\?\\unc\\/i.test(filePath)) {
    return `\\\\${filePath.slice(8)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(filePath)) {
    return filePath.slice(4);
  }
  return filePath;
}

function isWindowsAbsolutePath(filePath) {
  return /^[A-Za-z]:[\\/]/.test(filePath) || /^\\\\[^\\/?]+\\[^\\/?]+/.test(filePath);
}

function tryRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isPathWithinDirectoryLexical(candidatePath, baseDir) {
  if (!candidatePath || !baseDir) return false;
  if (candidatePath.includes('\0') || baseDir.includes('\0')) return false;

  const cleanCandidate = stripWindowsExtendedPrefix(candidatePath);
  const cleanBase = stripWindowsExtendedPrefix(baseDir);
  const candIsWin = isWindowsAbsolutePath(cleanCandidate);
  const baseIsWin = isWindowsAbsolutePath(cleanBase);

  if (candIsWin || baseIsWin) {
    if (!candIsWin || !baseIsWin) return false;
    const normBase = path.win32.normalize(cleanBase).toLowerCase();
    const normCand = path.win32.normalize(cleanCandidate).toLowerCase();
    const rel = path.win32.relative(normBase, normCand);
    return rel === '' || (rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel));
  }

  if (!path.posix.isAbsolute(cleanCandidate) || !path.posix.isAbsolute(cleanBase)) {
    return false;
  }
  const normBase = path.posix.normalize(cleanBase);
  const normCand = path.posix.normalize(cleanCandidate);
  const rel = path.posix.relative(normBase, normCand);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel));
}

export function isPathWithinDirectory(candidatePath, baseDir) {
  if (typeof candidatePath !== 'string' || typeof baseDir !== 'string') return false;
  if (!candidatePath || !baseDir) return false;
  if (candidatePath.includes('\0') || baseDir.includes('\0')) return false;

  if (isPathWithinDirectoryLexical(candidatePath, baseDir)) {
    return true;
  }

  const cleanCandidate = stripWindowsExtendedPrefix(candidatePath);
  const cleanBase = stripWindowsExtendedPrefix(baseDir);
  const candIsWin = isWindowsAbsolutePath(cleanCandidate);
  const baseIsWin = isWindowsAbsolutePath(cleanBase);
  if (candIsWin !== baseIsWin) return false;
  if (!candIsWin && (!path.posix.isAbsolute(cleanCandidate) || !path.posix.isAbsolute(cleanBase))) {
    return false;
  }
  if (candIsWin !== (process.platform === 'win32')) {
    return false;
  }

  const realCandidate = tryRealpath(candidatePath);
  const realBase = tryRealpath(baseDir);
  if (!realCandidate || !realBase) return false;
  return isPathWithinDirectoryLexical(realCandidate, realBase);
}

export function normalizeHookPayload(
  payload,
  { fallbackCwd = DEFAULT_FALLBACK_CWD, env = process.env } = {},
) {
  if (!isPlainObject(payload)) {
    return { payload, usedFallback: false };
  }

  const next = { ...payload };
  const validWorkspacePaths = Array.isArray(next.workspacePaths)
    ? next.workspacePaths.map(nonEmptyString).filter(Boolean)
    : [];

  if (validWorkspacePaths.length > 0) {
    const changed =
      validWorkspacePaths.length !== next.workspacePaths.length ||
      validWorkspacePaths.some((item, idx) => item !== next.workspacePaths[idx]);
    if (changed) {
      next.workspacePaths = validWorkspacePaths;
    }

    const directCwd = nonEmptyString(next.cwd);
    if (directCwd) {
      // 仅保留落在工作区内的 cwd，防止新版优先读取绝对 cwd 时把项目会话归到家目录桶
      const insideWorkspace = validWorkspacePaths.some((ws) => isPathWithinDirectory(directCwd, ws));
      if (insideWorkspace) {
        if (next.cwd !== directCwd) {
          next.cwd = directCwd;
        }
      } else {
        next.cwd = validWorkspacePaths[0];
      }
    } else if (typeof next.cwd === 'string' && next.cwd !== '') {
      next.cwd = '';
    }

    return { payload: next, usedFallback: false };
  }

  // 移除空字符串元素，避免被 worker-service 的 ?? 运算符截留导致 invalid_cwd
  if (Array.isArray(next.workspacePaths) && next.workspacePaths.length > 0) {
    next.workspacePaths = [];
  }

  const directCwd = nonEmptyString(next.cwd);
  if (directCwd) {
    if (next.cwd !== directCwd) {
      next.cwd = directCwd;
    }
    return { payload: next, usedFallback: false };
  }

  const envCwd =
    nonEmptyString(env?.GEMINI_CWD) ||
    nonEmptyString(env?.GEMINI_PROJECT_DIR) ||
    nonEmptyString(env?.CLAUDE_PROJECT_DIR);

  if (envCwd) {
    next.cwd = envCwd;
    return { payload: next, usedFallback: false };
  }

  next.cwd = fallbackCwd;
  return { payload: next, usedFallback: true };
}

export function ensureAnchorDirectory(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const markerPath = path.join(dirPath, '.claude-mem-project');
    if (!fs.existsSync(markerPath)) {
      fs.writeFileSync(markerPath, '', 'utf8');
    }
  } catch {
    // 锚点目录准备失败时不阻塞宿主对话，继续尝试转发
  }
}

export function processRawHookInput(rawStdin, options = {}) {
  const cleanedStdin = stripBom(rawStdin ?? '');
  if (!cleanedStdin.trim()) {
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false, skipReason: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(cleanedStdin);
  } catch {
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false, skipReason: null };
  }

  if (!isPlainObject(parsed)) {
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false, skipReason: null };
  }

  const { payload, usedFallback } = normalizeHookPayload(parsed, options);
  // 仅对无项目兜底会话执行定时提炼任务过滤，有项目会话原样转发
  if (usedFallback && shouldSkipSelfNoise(parsed, options)) {
    return { skip: true, forwardedStdin: '', usedFallback: true, skipReason: 'self_noise' };
  }

  if (shouldSkipSubagent(parsed, options)) {
    return { skip: true, forwardedStdin: '', usedFallback, skipReason: 'subagent' };
  }

  if (shouldSkipNoiseObservation(parsed, options)) {
    return { skip: true, forwardedStdin: '', usedFallback, skipReason: 'noise_tool' };
  }

  const { payload: finalPayload } = truncateReadFilePayloadResult(payload, options);

  return {
    skip: false,
    forwardedStdin: JSON.stringify(finalPayload),
    usedFallback,
    skipReason: null,
  };
}

export function resolveFallbackHookOutput(hookEvent) {
  return nonEmptyString(hookEvent) === 'summarize' ? '{"decision":""}' : '{}';
}

export function sanitizeHookStdout(rawStdout, { hookEvent } = {}) {
  const fallback = resolveFallbackHookOutput(hookEvent);
  if (typeof rawStdout !== 'string') return { valid: false, output: fallback };
  const withoutBom = stripBom(rawStdout);
  const trimmed = withoutBom.trim();
  if (!trimmed) return { valid: false, output: fallback };
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) {
      return { valid: true, output: withoutBom };
    }
  } catch {
    // 非法 JSON 按事件回退为安全空响应
  }
  return { valid: false, output: fallback };
}

export function resolveChildTimeoutMs(env = process.env) {
  const raw = Number(env?.CLAUDE_MEM_WRAPPER_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  return DEFAULT_CHILD_TIMEOUT_MS;
}

function assertNoCmdControlChars(token) {
  const text = String(token);
  if (/[\r\n\0]/.test(text)) {
    throw new Error('Windows cmd invocation rejects control characters (CR/LF/NUL)');
  }
  return text;
}

function quoteCmdExe(token) {
  const text = assertNoCmdControlChars(token);
  return `"${text.replace(/"/g, '""').replace(/%/g, '"^%"')}"`;
}

function quoteCmdArg(token) {
  const text = assertNoCmdControlChars(token)
    .replace(/(\\+)(?=["%]|$)/g, '$1$1')
    .replace(/"/g, '""')
    .replace(/%/g, '"^%"');
  return `"${text}"`;
}

export function resolveChildInvocation(
  runtimePath,
  childArgs = [],
  { platform = process.platform, existsSync = fs.existsSync, env = process.env } = {},
) {
  const argsList = Array.isArray(childArgs) ? [...childArgs] : [];

  if (platform === 'win32') {
    const runtimeStr = String(runtimePath ?? '');
    if (path.win32.basename(runtimeStr).toLowerCase() === 'bun.cmd') {
      const bunExe = path.win32.join(
        path.win32.dirname(runtimeStr),
        'node_modules',
        'bun',
        'bin',
        'bun.exe',
      );
      if (existsSync(bunExe)) {
        return { file: bunExe, args: argsList, options: {} };
      }
    }

    if (/\.(?:cmd|bat)$/i.test(runtimeStr)) {
      const quotedParts = [quoteCmdExe(runtimeStr), ...argsList.map(quoteCmdArg)];
      const wrappedCmdLine = `"${quotedParts.join(' ')}"`;
      const comSpec = nonEmptyString(env?.ComSpec) || nonEmptyString(env?.COMSPEC) || 'cmd.exe';
      return {
        file: comSpec,
        args: ['/d', '/s', '/c', wrappedCmdLine],
        options: { windowsVerbatimArguments: true },
      };
    }
  }

  return { file: runtimePath, args: argsList, options: {} };
}

function readAllStdin() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function runCli(argv = process.argv.slice(2)) {
  const [runtimePath, workerScriptPath, hookEvent, ...extraArgs] = argv;
  const fallbackOutput = resolveFallbackHookOutput(hookEvent);
  if (!runtimePath || !workerScriptPath || !hookEvent) {
    process.stdout.write(fallbackOutput);
    return 0;
  }

  const fallbackCwd = nonEmptyString(process.env.CLAUDE_MEM_FALLBACK_CWD) || DEFAULT_FALLBACK_CWD;
  const rawStdin = readAllStdin();
  const result = processRawHookInput(rawStdin, { fallbackCwd, env: process.env, hookEvent });

  if (result.skip) {
    process.stdout.write(fallbackOutput);
    return 0;
  }

  if (result.usedFallback) {
    ensureAnchorDirectory(fallbackCwd);
  }

  const childArgs = [workerScriptPath, 'hook', 'antigravity-cli', hookEvent, ...extraArgs];
  let invocation;
  try {
    invocation = resolveChildInvocation(runtimePath, childArgs, {
      platform: process.platform,
      existsSync: fs.existsSync,
      env: process.env,
    });
  } catch (err) {
    process.stderr.write(
      `[antigravity-hook-wrapper] invalid child invocation: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.stdout.write(fallbackOutput);
    return 0;
  }

  const child = spawnSync(invocation.file, invocation.args, {
    ...invocation.options,
    input: result.forwardedStdin,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: resolveChildTimeoutMs(process.env),
    windowsHide: true,
  });

  if (child.stderr) {
    process.stderr.write(child.stderr);
  }

  if (child.error) {
    process.stderr.write(`[antigravity-hook-wrapper] forward failed: ${child.error.message}\n`);
    process.stdout.write(fallbackOutput);
    return 0;
  }

  if (child.signal || child.status !== 0) {
    const detail = child.signal ? `signal=${child.signal}` : `status=${child.status}`;
    process.stderr.write(
      `[antigravity-hook-wrapper] child exited abnormally (${detail}), failing open\n`,
    );
    process.stdout.write(fallbackOutput);
    return 0;
  }

  const checked = sanitizeHookStdout(child.stdout, { hookEvent });
  if (!checked.valid) {
    process.stderr.write(
      '[antigravity-hook-wrapper] child returned empty or non-JSON stdout, failing open\n',
    );
  }
  process.stdout.write(checked.output);
  return 0;
}

function isDirectEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(entry);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    process.stderr.write(
      `[antigravity-hook-wrapper] unexpected error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.stdout.write(resolveFallbackHookOutput(process.argv[4]));
    process.exitCode = 0;
  }
}
