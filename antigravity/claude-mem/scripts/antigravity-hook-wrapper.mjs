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

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

function stripBom(text) {
  return typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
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

function parseUserInputsFromChunk(chunk, { dropFirstLine = false, dropLastLine = false } = {}) {
  if (!chunk) return [];
  const lines = chunk.split(/\r?\n/);
  if (dropFirstLine && lines.length > 0) lines.shift();
  if (dropLastLine && lines.length > 0) lines.pop();

  const inputs = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record && typeof record === 'object' && record.type === 'USER_INPUT') {
        inputs.push(extractTextContent(record.content));
      }
    } catch {
      // 忽略损坏或被窗口截断的单行
    }
  }
  return inputs;
}

function readLatestTranscriptUserInput(transcriptPath, windowBytes = TRANSCRIPT_WINDOW_BYTES) {
  const normalizedPath = nonEmptyString(transcriptPath);
  if (!normalizedPath) return '';

  let fd;
  try {
    fd = fs.openSync(normalizedPath, 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return '';

    if (size <= windowBytes) {
      const buf = Buffer.alloc(size);
      const bytesRead = fs.readSync(fd, buf, 0, size, 0);
      const inputs = parseUserInputsFromChunk(buf.toString('utf8', 0, bytesRead));
      return inputs.length > 0 ? inputs[inputs.length - 1] : '';
    }

    // 大文件优先读尾部窗口定位最近一条 USER_INPUT，未命中时再扫描头部窗口
    const tailOffset = size - windowBytes;
    const tailBuf = Buffer.alloc(windowBytes);
    const tailRead = fs.readSync(fd, tailBuf, 0, windowBytes, tailOffset);
    const tailInputs = parseUserInputsFromChunk(tailBuf.toString('utf8', 0, tailRead), {
      dropFirstLine: true,
    });
    if (tailInputs.length > 0) {
      return tailInputs[tailInputs.length - 1];
    }

    const headBuf = Buffer.alloc(windowBytes);
    const headRead = fs.readSync(fd, headBuf, 0, windowBytes, 0);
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

export function shouldSkipSelfNoise(payload, { windowBytes = TRANSCRIPT_WINDOW_BYTES } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }

  const directUserText =
    nonEmptyString(extractTextContent(payload.lastUserInput)) ||
    nonEmptyString(extractTextContent(payload.prompt));
  if (directUserText) {
    return isSelfNoiseUserContent(directUserText);
  }

  const transcriptPath = payload.transcriptPath ?? payload.transcript_path;
  if (nonEmptyString(transcriptPath)) {
    const latestUserInput = readLatestTranscriptUserInput(transcriptPath, windowBytes);
    if (isSelfNoiseUserContent(latestUserInput)) return true;
  }

  return false;
}

export function normalizeHookPayload(
  payload,
  { fallbackCwd = DEFAULT_FALLBACK_CWD, env = process.env } = {},
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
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
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(cleanedStdin);
  } catch {
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { skip: false, forwardedStdin: cleanedStdin, usedFallback: false };
  }

  const { payload, usedFallback } = normalizeHookPayload(parsed, options);
  // 仅对无项目兜底会话执行定时提炼任务过滤，有项目会话严格原样透传
  if (usedFallback && shouldSkipSelfNoise(parsed, options)) {
    return { skip: true, forwardedStdin: '', usedFallback: true };
  }

  return {
    skip: false,
    forwardedStdin: JSON.stringify(payload),
    usedFallback,
  };
}

export function sanitizeHookStdout(rawStdout) {
  if (typeof rawStdout !== 'string') return { valid: false, output: '{}' };
  const withoutBom = stripBom(rawStdout);
  const trimmed = withoutBom.trim();
  if (!trimmed) return { valid: false, output: '{}' };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { valid: true, output: withoutBom };
    }
  } catch {
    // 非法 JSON 统一收口为 {}
  }
  return { valid: false, output: '{}' };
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
  if (!runtimePath || !workerScriptPath || !hookEvent) {
    process.stdout.write('{}');
    return 0;
  }

  const fallbackCwd = nonEmptyString(process.env.CLAUDE_MEM_FALLBACK_CWD) || DEFAULT_FALLBACK_CWD;
  const rawStdin = readAllStdin();
  const result = processRawHookInput(rawStdin, { fallbackCwd, env: process.env });

  if (result.skip) {
    process.stdout.write('{}');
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
    process.stdout.write('{}');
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
    process.stdout.write('{}');
    return 0;
  }

  if (child.signal || child.status !== 0) {
    const detail = child.signal ? `signal=${child.signal}` : `status=${child.status}`;
    process.stderr.write(
      `[antigravity-hook-wrapper] child exited abnormally (${detail}), failing open\n`,
    );
    process.stdout.write('{}');
    return 0;
  }

  const checked = sanitizeHookStdout(child.stdout);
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
    process.stdout.write('{}');
    process.exitCode = 0;
  }
}
