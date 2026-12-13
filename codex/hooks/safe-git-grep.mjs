#!/usr/bin/env node
import path from 'node:path';

import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildPreToolDeny,
  extractToolCommand,
  extractToolName,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'exec_command',
  'shell',
  'shell_command',
  'run_command',
]);

const PATCH_MARKER_RE = /(?:^|\r?\n)\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/;

const SHELL_KEYWORDS = new Set([
  '!',
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'time',
  'exec',
  'builtin',
]);

const GIT_GLOBAL_VALUE_OPTS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

const GREP_LONG_VALUE_OPTS = new Set([
  '--max-depth',
  '--threads',
  '--after-context',
  '--before-context',
  '--context',
  '--max-count',
  '--file',
  '--regexp',
  '--parent-basename',
]);

const SAFE_TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.txt',
  '.yml',
  '.yaml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.vue',
  '.svelte',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.m',
  '.mm',
  '.cs',
  '.sh',
  '.bash',
  '.zsh',
  '.sql',
  '.graphql',
  '.proto',
  '.gradle',
  '.properties',
  '.plist',
  '.prefab',
  '.scene',
  '.meta',
  '.effect',
  '.mtl',
  '.anim',
  '.atlas',
  '.csv',
  '.tsv',
  '.env',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.browserslistrc',
]);

const SAFE_TEXT_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'podfile',
  'gemfile',
  'readme',
  'license',
  'cargo.lock',
]);

const SUBSHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash']);
const MAX_NESTED_SHELL_DEPTH = 4;

const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const REDIRECT_ONLY_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|&>>?)$/;
const REDIRECT_INLINE_RE = /^(?:\d+)?(?:>>?|<<?|<&|>&|&>>?)\S+$/;

// 读取 $(...) 命令替换的内部片段，跳过引号和嵌套括号
function readCommandSubstitution(source, startIndex) {
  let depth = 1;
  let i = startIndex;
  let quote = null;

  while (i < source.length) {
    const ch = source[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else if (ch === '$' && source[i + 1] === '(') {
        depth += 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { inner: source.slice(startIndex, i), nextIndex: i + 1 };
      }
    }
    i += 1;
  }

  return { inner: source.slice(startIndex), nextIndex: source.length };
}

// 过滤简单命令中的重定向词元，避免影响参数位置解析
function stripRedirections(tokens) {
  const result = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (REDIRECT_ONLY_RE.test(tok)) {
      i += 1;
      continue;
    }
    if (REDIRECT_INLINE_RE.test(tok)) {
      continue;
    }
    result.push(tok);
  }
  return result;
}

// 识别 sh/bash/zsh/dash -c 子 Shell 包装并提取内部脚本
function extractSubshellScript(rawTokens) {
  const tokens = stripRedirections(rawTokens);
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (SHELL_KEYWORDS.has(tok) || ENV_ASSIGN_RE.test(tok)) {
      idx += 1;
      continue;
    }
    const base = path.posix.basename(tok.replaceAll('\\', '/')).toLowerCase();
    if (base === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx];
        if (next === '-u' || next === '-C' || next === '-S') {
          idx += 2;
          continue;
        }
        if (next.startsWith('-') || ENV_ASSIGN_RE.test(next)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'command' || base === 'sudo' || base === 'nice' || base === 'timeout') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        const takesValue =
          ((base === 'sudo' || base === 'nice') && (flag === '-u' || flag === '-g' || flag === '-n')) ||
          (base === 'timeout' && (flag === '-s' || flag === '-k'));
        idx += takesValue ? 2 : 1;
      }
      if (base === 'timeout' && idx < tokens.length) idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const bin = path.posix
    .basename(tokens[idx].replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
  if (!SUBSHELL_BINARIES.has(bin)) return null;
  idx += 1;

  let hasCommandFlag = false;
  while (idx < tokens.length) {
    const arg = tokens[idx];
    if (arg === '--') {
      idx += 1;
      break;
    }
    if (arg === '-' || arg === '+' || (!arg.startsWith('-') && !arg.startsWith('+'))) {
      break;
    }
    if (arg === '-o' || arg === '+o') {
      idx += 2;
      continue;
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
      hasCommandFlag = true;
    }
    idx += 1;
  }
  return hasCommandFlag && idx < tokens.length ? tokens[idx] : null;
}

/** 拆出每条简单命令的词元，并展开命令替换与子 Shell。 */
export function splitShellCommands(commandLine, depth = 0) {
  const source = String(commandLine ?? '');
  const commands = [];
  const nestedSources = [];
  let current = [];
  let token = '';
  let hasToken = false;
  let quote = null;
  let i = 0;

  function flushToken() {
    if (hasToken) {
      current.push(token);
      token = '';
      hasToken = false;
    }
  }

  function flushCommand() {
    flushToken();
    if (current.length > 0) {
      commands.push(current);
      current = [];
    }
  }

  while (i < source.length) {
    const ch = source[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < source.length) {
        const next = source[i + 1];
        if (next === '\n') {
          i += 2;
          continue;
        }
        token += next === '"' || next === '\\' || next === '$' || next === '`' ? next : `\\${next}`;
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === '$' && source[i + 1] === '(') {
        const sub = readCommandSubstitution(source, i + 2);
        nestedSources.push(sub.inner);
        token += `$(${sub.inner})`;
        i = sub.nextIndex;
        continue;
      }
      if (ch === '`') {
        const end = source.indexOf('`', i + 1);
        if (end !== -1) {
          const inner = source.slice(i + 1, end);
          nestedSources.push(inner);
          token += `\`${inner}\``;
          i = end + 1;
          continue;
        }
      }
      token += ch;
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < source.length) {
      const next = source[i + 1];
      if (next === '\n') {
        i += 2;
        continue;
      }
      hasToken = true;
      // 仅在反斜杠后紧跟 Shell 元字符或空白时转义，保留 Windows 路径
      if (/[\s"'\\$`|&;()<>*?#~]/.test(next)) {
        token += next;
        i += 2;
        continue;
      }
      token += ch;
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === '#' && !hasToken) {
      const nl = source.indexOf('\n', i);
      if (nl === -1) break;
      flushCommand();
      i = nl + 1;
      continue;
    }

    if (ch === '$' && source[i + 1] === '(') {
      const sub = readCommandSubstitution(source, i + 2);
      nestedSources.push(sub.inner);
      hasToken = true;
      token += `$(${sub.inner})`;
      i = sub.nextIndex;
      continue;
    }

    if (ch === '`') {
      const end = source.indexOf('`', i + 1);
      if (end !== -1) {
        const inner = source.slice(i + 1, end);
        nestedSources.push(inner);
        hasToken = true;
        token += `\`${inner}\``;
        i = end + 1;
        continue;
      }
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      i += 1;
      continue;
    }

    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      flushCommand();
      i += 1;
      continue;
    }

    if (ch === '&' || ch === '|') {
      const next = source[i + 1];
      // 保留重定向写法如 >&2、<&0、&>file、2>&1
      if (ch === '&' && (next === '>' || token.endsWith('>') || token.endsWith('<'))) {
        hasToken = true;
        token += next === '>' ? '&>' : '&';
        i += next === '>' ? 2 : 1;
        continue;
      }
      if (next === ch) {
        flushCommand();
        i += 2;
        continue;
      }
      flushCommand();
      i += 1;
      continue;
    }

    hasToken = true;
    token += ch;
    i += 1;
  }

  flushCommand();

  if (depth < MAX_NESTED_SHELL_DEPTH) {
    for (const cmd of commands) {
      const subshellScript = extractSubshellScript(cmd);
      if (subshellScript) {
        nestedSources.push(subshellScript);
      }
    }
    for (const inner of nestedSources) {
      commands.push(...splitShellCommands(inner, depth + 1));
    }
  }

  return commands;
}

function isSafeLocaleValue(value) {
  return value === 'C' || value === 'POSIX';
}

function isSafeTextPathspec(rawPathspec) {
  if (!rawPathspec || typeof rawPathspec !== 'string') return false;
  // 去掉 git pathspec 前缀（如 :(glob)、:(icase,top)）
  const cleaned = rawPathspec.replace(/^:\([^)]*\)/, '').trim();
  if (!cleaned || cleaned.endsWith('/') || cleaned.endsWith('\\')) return false;
  if (cleaned === '.' || cleaned === '..') return false;

  const normalized = cleaned.replaceAll('\\', '/');
  const base = path.posix.basename(normalized);
  if (!base || base === '*' || base === '**') return false;

  const lowerBase = base.toLowerCase();
  if (SAFE_TEXT_BASENAMES.has(lowerBase)) return true;

  const ext = path.posix.extname(lowerBase);
  if (!ext || /[*?[\]]/.test(ext)) return false;
  return SAFE_TEXT_EXTENSIONS.has(ext);
}

function isExcludePathspec(rawPathspec) {
  return (
    rawPathspec.startsWith(':!') ||
    rawPathspec.startsWith(':^') ||
    /^:\([^)]*\bexclude\b[^)]*\)/.test(rawPathspec)
  );
}

/** 检查单条简单命令是否含不安全的 git grep，安全时返回 null。 */
export function detectUnsafeGitGrepTokens(rawTokens) {
  const tokens = stripRedirections(rawTokens);
  if (tokens.length === 0) return null;

  let idx = 0;
  let hasSafeLocale = false;

  // 跳过前导关键字、环境变量赋值和常见前缀包装命令
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (SHELL_KEYWORDS.has(tok)) {
      idx += 1;
      continue;
    }
    const envMatch = tok.match(ENV_ASSIGN_RE);
    if (envMatch) {
      if ((envMatch[1] === 'LC_ALL' || envMatch[1] === 'LC_CTYPE') && isSafeLocaleValue(envMatch[2])) {
        hasSafeLocale = true;
      }
      idx += 1;
      continue;
    }
    const base = path.posix.basename(tok.replaceAll('\\', '/'));
    if (base === 'env') {
      idx += 1;
      while (idx < tokens.length) {
        const next = tokens[idx];
        if (next === '-u' || next === '-C' || next === '-S') {
          idx += 2;
          continue;
        }
        if (next.startsWith('-')) {
          idx += 1;
          continue;
        }
        const m = next.match(ENV_ASSIGN_RE);
        if (m) {
          if ((m[1] === 'LC_ALL' || m[1] === 'LC_CTYPE') && isSafeLocaleValue(m[2])) {
            hasSafeLocale = true;
          }
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'command') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx].includes('v') || tokens[idx].includes('V')) {
          return null;
        }
        idx += 1;
      }
      continue;
    }
    if (base === 'sudo' || base === 'nice') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx += flag === '-u' || flag === '-g' || flag === '-n' ? 2 : 1;
      }
      continue;
    }
    if (base === 'timeout') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        const flag = tokens[idx];
        idx += flag === '-s' || flag === '-k' ? 2 : 1;
      }
      if (idx < tokens.length) idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const cmdBase = path.posix.basename(tokens[idx].replaceAll('\\', '/')).toLowerCase();
  if (cmdBase !== 'git' && cmdBase !== 'git.exe') return null;

  const gitStartIdx = idx;
  idx += 1;

  // 解析 git 全局选项，注意 git -P 表示 --no-pager
  let configPatternType = '';
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '--') {
      idx += 1;
      break;
    }
    if (!tok.startsWith('-')) break;

    if (tok === '-c' && idx + 1 < tokens.length) {
      const cfg = tokens[idx + 1];
      const m = cfg.match(/^grep\.patterntype=(.+)$/i);
      if (m) configPatternType = m[1].trim().toLowerCase();
      idx += 2;
      continue;
    }
    if (tok.startsWith('-c') && tok.length > 2) {
      const m = tok.slice(2).match(/^grep\.patterntype=(.+)$/i);
      if (m) configPatternType = m[1].trim().toLowerCase();
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(tok)) {
      idx += 2;
      continue;
    }
    idx += 1;
  }

  if (idx >= tokens.length || tokens[idx] !== 'grep') return null;
  idx += 1;

  let skipBinary = false;
  let forceText = false;
  let engine = configPatternType;
  let hasExplicitPattern = false;
  let seenDoubleDash = false;
  const positionalArgs = [];
  const dashDashPathspecs = [];

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (seenDoubleDash) {
      dashDashPathspecs.push(tok);
      idx += 1;
      continue;
    }
    if (tok === '--') {
      seenDoubleDash = true;
      idx += 1;
      continue;
    }
    if (tok === '--help') {
      return null;
    }
    if (tok === '--and' || tok === '--or' || tok === '--not') {
      idx += 1;
      continue;
    }
    if (tok.startsWith('--')) {
      if (tok === '--perl-regexp') {
        engine = 'perl';
      } else if (tok === '--fixed-strings') {
        engine = 'fixed';
      } else if (tok === '--extended-regexp') {
        engine = 'extended';
      } else if (tok === '--basic-regexp') {
        engine = 'basic';
      } else if (tok === '--text') {
        forceText = true;
        skipBinary = false;
      } else if (tok === '--binary-files=without-match') {
        skipBinary = true;
        forceText = false;
      } else if (tok.startsWith('--regexp=') || tok.startsWith('--file=')) {
        hasExplicitPattern = true;
      } else if (GREP_LONG_VALUE_OPTS.has(tok)) {
        if (tok === '--regexp' || tok === '--file') {
          hasExplicitPattern = true;
        }
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (tok.startsWith('-') && tok.length > 1) {
      let consumedNext = false;
      for (let j = 1; j < tok.length; j += 1) {
        const flag = tok[j];
        if (flag === 'I') {
          skipBinary = true;
          forceText = false;
        } else if (flag === 'a') {
          forceText = true;
          skipBinary = false;
        } else if (flag === 'P') {
          engine = 'perl';
        } else if (flag === 'F') {
          engine = 'fixed';
        } else if (flag === 'E') {
          engine = 'extended';
        } else if (flag === 'G') {
          engine = 'basic';
        } else if (flag === 'e' || flag === 'f') {
          hasExplicitPattern = true;
          if (j === tok.length - 1) {
            consumedNext = true;
          }
          break;
        } else if (flag === 'A' || flag === 'B' || flag === 'C' || flag === 'm') {
          if (j === tok.length - 1) {
            consumedNext = true;
          }
          break;
        }
      }
      idx += consumedNext ? 2 : 1;
      continue;
    }

    positionalArgs.push(tok);
    idx += 1;
  }

  if (hasSafeLocale) return null;
  if (skipBinary && !forceText) return null;
  if (engine === 'perl' || engine === 'fixed') return null;

  const candidatePathspecs = seenDoubleDash
    ? dashDashPathspecs
    : hasExplicitPattern
      ? positionalArgs
      : positionalArgs.slice(1);

  const positivePathspecs = candidatePathspecs.filter((p) => !isExcludePathspec(p));
  if (positivePathspecs.length > 0 && positivePathspecs.every((p) => isSafeTextPathspec(p))) {
    return null;
  }

  return tokens.slice(gitStartIdx).join(' ').slice(0, 140);
}

/** 扫描整条命令行，返回首个不安全 git grep 片段。 */
export function findUnsafeGitGrep(commandLine) {
  const commands = splitShellCommands(commandLine);
  for (const tokens of commands) {
    const unsafe = detectUnsafeGitGrepTokens(tokens);
    if (unsafe) return unsafe;
  }
  return null;
}

/** 处理 PreToolUse，拦截未跳过二进制的 git grep 命令。 */
export function handleSafeGitGrep(input) {
  if (!input || typeof input !== 'object') return null;

  const toolName = extractToolName(input).replace(/^functions\./, '').trim().toLowerCase();
  if (toolName && !SHELL_TOOL_NAMES.has(toolName)) {
    return null;
  }

  const commandLine = extractToolCommand(input);
  if (!commandLine) return null;
  if (!toolName && PATCH_MARKER_RE.test(commandLine)) return null;
  if (!/\bgit(?:\.exe)?\b/i.test(commandLine) || !/\bgrep\b/.test(commandLine)) {
    return null;
  }

  const unsafeSnippet = findUnsafeGitGrep(commandLine);
  if (!unsafeSnippet) return null;

  return buildPreToolDeny(
    `内存保护拦截：检测到未跳过二进制文件的 \`git grep\` 调用（${unsafeSnippet}）。在 macOS UTF-8 环境下，正则扫描图片/音频等二进制素材会触发系统 \`regexec\` 内存泄漏（单次可飙至 100GB+）。请改用 \`rg\`，或在 \`git grep\` 中加上 \`-I\`、改用 \`-P\`（PCRE2），或限定到明确的纯文本文件/扩展名（如 \`-- '*.ts' '*.json'\`）。`,
  );
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handleSafeGitGrep(input);
    if (output) writeJson(output);
  } catch {
    // 输入异常时静默退出，不阻断工具调用
  }
}
