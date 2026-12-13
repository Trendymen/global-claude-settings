import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TMP_STALE_TTL_MS = 60 * 60 * 1000;

/** 从标准输入读取 JSON 对象，空输入或解析失败时返回 null。 */
export function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 向标准输出写入 JSON 对象，空值时不输出任何内容。 */
export function writeJson(obj) {
  if (!obj || typeof obj !== 'object') return;
  process.stdout.write(JSON.stringify(obj));
}

/** 提取当前会话标识，缺失时返回 default。 */
export function getSessionId(input) {
  for (const candidate of [input?.session_id, input?.sessionId, input?.thread_id, input?.threadId]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return 'default';
}

/** 将会话标识清洗为安全文件名，防止路径穿越。 */
export function sanitizeSessionId(id) {
  const raw = String(id ?? '').trim();
  if (!raw) return 'default';
  const safe = raw
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 128);
  return safe || 'default';
}

/** 按优先级提取工作目录，缺省时使用当前进程目录。 */
export function getEffectiveCwd(input) {
  const candidates = [
    input?.cwd,
    input?.workspace_cwd,
    input?.workspaceCwd,
    input?.current_working_directory,
    input?.currentWorkingDirectory,
    input?.project_root,
    input?.projectRoot,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return process.cwd();
}

// 动态读取状态目录环境变量，方便测试隔离临时目录
function getStateDir() {
  const override = process.env.CODEX_HOOK_STATE_DIR?.trim();
  return override ? path.resolve(override) : path.join(homedir(), '.codex', 'hook-state');
}

// 动态读取会话约束目录环境变量，方便测试隔离临时目录
function getConstraintsDir() {
  const override = process.env.CODEX_CONSTRAINTS_DIR?.trim();
  return override ? path.resolve(override) : path.join(homedir(), '.codex', 'session-constraints');
}

function getStateFilePath(sessionId) {
  return path.join(getStateDir(), `${sanitizeSessionId(sessionId)}.json`);
}

// 清理超过 7 天的过期状态文件以及异常遗留的临时文件
function cleanupExpiredStates(stateDir, activeFileName) {
  let entries;
  try {
    entries = readdirSync(stateDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (name === activeFileName) continue;
    const isJson = name.endsWith('.json');
    const isTmp = name.startsWith('.tmp-');
    if (!isJson && !isTmp) continue;

    const fullPath = path.join(stateDir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) continue;
      const ttl = isTmp ? TMP_STALE_TTL_MS : STATE_TTL_MS;
      if (now - stat.mtimeMs > ttl) {
        unlinkSync(fullPath);
      }
    } catch {
      // 忽略并发清理造成的单文件异常
    }
  }
}

/** 读取会话状态对象，文件不存在或损坏时返回空对象。 */
export function readSessionState(sessionId) {
  const filePath = getStateFilePath(sessionId);
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写入会话状态文件，并清理超过 7 天的旧状态。 */
export function writeSessionState(sessionId, state) {
  const stateDir = getStateDir();
  const fileName = `${sanitizeSessionId(sessionId)}.json`;
  const targetPath = path.join(stateDir, fileName);
  const tmpPath = path.join(stateDir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);

  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      chmodSync(stateDir, 0o700);
    }

    const payload = JSON.stringify(state && typeof state === 'object' ? state : {}, null, 2);
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600);
    }

    renameSync(tmpPath, targetPath);
    cleanupExpiredStates(stateDir, fileName);
    return true;
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    return false;
  }
}

/** 返回当前会话持久化约束文件的完整路径。 */
export function getSessionConstraintsPath(sessionId) {
  return path.join(getConstraintsDir(), `${sanitizeSessionId(sessionId)}.md`);
}

/** 返回面向提示文案的约束文件路径，默认路径折叠为 ~ 避免暴露用户名。 */
export function formatDisplayConstraintsPath(sessionId) {
  const safeId = sanitizeSessionId(sessionId);
  if (!process.env.CODEX_CONSTRAINTS_DIR?.trim()) {
    return `~/.codex/session-constraints/${safeId}.md`;
  }
  return getSessionConstraintsPath(sessionId);
}

/** 提取工具调用名称。 */
export function extractToolName(input) {
  const name = input?.tool_name ?? input?.toolName ?? input?.toolCall?.name ?? '';
  return typeof name === 'string' ? name : '';
}

/** 提取 Shell 类工具调用的命令行文本。 */
export function extractToolCommand(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args ?? {};
  if (!toolInput || typeof toolInput !== 'object') return '';
  const cmd = toolInput.command ?? toolInput.cmd ?? toolInput.CommandLine ?? toolInput.commandLine ?? '';
  return typeof cmd === 'string' ? cmd : '';
}

/** 提取补丁类工具调用的补丁正文。 */
export function extractPatchText(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args;
  if (typeof toolInput === 'string') return toolInput;
  if (toolInput && typeof toolInput === 'object') {
    const candidates = [
      toolInput.patch,
      toolInput.input,
      toolInput.command,
      toolInput.diff,
      toolInput.patchText,
      toolInput.patch_text,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    }
  }
  return typeof input?.patch === 'string' ? input.patch : '';
}

/** 构造 PreToolUse 拒绝响应。 */
export function buildPreToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: String(reason ?? ''),
    },
  };
}

/** 构造 PreToolUse 改参放行响应，附带 allow 决策。 */
export function buildPreToolUpdatedInput(updatedInput) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput,
    },
  };
}

/** 构造事件附加注入上下文响应，PostCompact 禁止返回该结构。 */
export function buildHookContext(eventName, additionalContext) {
  if (typeof eventName !== 'string' || !eventName.trim() || eventName === 'PostCompact') {
    return null;
  }
  if (typeof additionalContext !== 'string' || !additionalContext.trim()) {
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: eventName.trim(),
      additionalContext,
    },
  };
}

/** 构造 Stop 强制续跑拦截响应。 */
export function buildStopBlock(reason) {
  const text = typeof reason === 'string' ? reason.trim() : String(reason ?? '').trim();
  if (!text) return null;
  return {
    decision: 'block',
    reason: text,
  };
}
