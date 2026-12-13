#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  isDirectExecution,
  isPythonProjectDir,
} from './creatorframework-root.mjs';
import {
  extractToolCommand,
  extractToolName,
  getSessionId,
  readSessionState,
  readStdinJson,
  updateSessionState,
  writeJson,
} from './lib/hook-utils.mjs';

const PATCH_OR_EDIT_TOOL_RE =
  /^(?:functions\.)?(?:apply_patch|write|edit|write_file|edit_file|create_file_code|replace_lines_code|copy_file_code|move_file_code|rename_file_code)$/i;
const PATCH_MARKER_RE = /(?:^|\r?\n)\*\*\* (?:Begin Patch|Add File:|Update File:|Delete File:)/;

const PYTHON_CMD_RE =
  /(?:^|[\s;&|]|\$\(\s*)(python3?|pip3?)(?:[\s]|$)|(?:^|[\s;&|])[A-Za-z0-9_./-]+\.py(?:[\s]|$)/;
const PYTHON_SOURCE_RE = /\.(py|pyi|pyx|pyw)$/i;
const PYTHON_PROJECT_FILE_RE =
  /^(pyproject\.toml|setup\.py|setup\.cfg|Pipfile|Pipfile\.lock|poetry\.lock|requirements(?:-.+)?\.txt|conda\.ya?ml|environment\.ya?ml)$/;

function stripQuotedStrings(command) {
  return String(command ?? '')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function getExplicitCwd(input) {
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
  return '';
}

function isRemoteTarget(input) {
  return input?.tool_target_is_remote === true || input?.toolTargetIsRemote === true;
}

function isReviewOnly(input) {
  return input?.review_only === true || input?.reviewOnly === true;
}

function collectPatchTargetPaths(value, out = []) {
  if (typeof value === 'string') {
    const patterns = [
      /(?:^|\r?\n|\\n)\*\*\* (?:Add|Update) File:\s*(.+?)(?=\r?\n|\\n|$)/gm,
      /(?:^|\r?\n|\\n)\*\*\* Move to:\s*(.+?)(?=\r?\n|\\n|$)/gm,
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(value)) !== null) {
        const target = match[1].trim();
        if (target) out.push(target);
      }
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPatchTargetPaths(item, out);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectPatchTargetPaths(child, out);
  }
  return out;
}

function resolveTargetDir(filePath, fallbackCwd) {
  if (filePath && typeof filePath === 'string') {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : fallbackCwd
        ? path.resolve(fallbackCwd, filePath)
        : '';
    if (abs) {
      try {
        if (existsSync(abs) && statSync(abs).isDirectory()) return abs;
      } catch {
        // 目录检查失败时退回上级目录
      }
      let dir = path.dirname(abs);
      while (dir && dir !== path.dirname(dir)) {
        if (existsSync(dir)) return dir;
        dir = path.dirname(dir);
      }
      return path.dirname(abs);
    }
  }
  return fallbackCwd || '';
}

/** 检测工具调用是否使用 Python 命令或写入 Python 文件。 */
export function detectPythonUsage(input) {
  if (!input || typeof input !== 'object') return null;
  const toolInput = input.tool_input ?? input.toolInput ?? {};
  const remote = isRemoteTarget(input);
  const fallbackCwd = remote ? '' : getExplicitCwd(input);
  const toolName = extractToolName(input).trim();
  const rawCommand = extractToolCommand(input);
  const isPatchOrEdit = PATCH_OR_EDIT_TOOL_RE.test(toolName) || PATCH_MARKER_RE.test(rawCommand);

  if (!isPatchOrEdit) {
    const command = stripQuotedStrings(rawCommand);
    if (command && PYTHON_CMD_RE.test(command)) {
      return {
        reason: '检测到 Python 命令调用',
        targetDir: fallbackCwd,
      };
    }
  }

  const directPaths = [
    toolInput.file_path,
    toolInput.filePath,
    toolInput.path,
    toolInput.Path,
    toolInput.targetPath,
    toolInput.target_path,
    toolInput.sourcePath,
  ]
    .filter(Boolean)
    .map(String);

  for (const filePath of directPaths) {
    const name = path.posix.basename(filePath.replaceAll('\\', '/'));
    if (PYTHON_SOURCE_RE.test(name)) {
      return {
        reason: `检测到 Python 源文件 (${name})`,
        targetDir: remote ? '' : resolveTargetDir(filePath, fallbackCwd),
      };
    }
    if (PYTHON_PROJECT_FILE_RE.test(name)) {
      return {
        reason: `检测到 Python 工程文件 (${name})`,
        targetDir: remote ? '' : resolveTargetDir(filePath, fallbackCwd),
      };
    }
  }

  const isApplyPatchTool = /^(?:functions\.)?apply_patch$/i.test(toolName);
  if (directPaths.length === 0 || isApplyPatchTool || typeof toolInput.patch === 'string') {
    for (const patchPath of collectPatchTargetPaths(toolInput)) {
      const name = path.posix.basename(patchPath.replaceAll('\\', '/'));
      if (PYTHON_SOURCE_RE.test(name)) {
        return {
          reason: '检测到 patch 中写入 Python 源文件',
          targetDir: remote ? '' : resolveTargetDir(patchPath, fallbackCwd),
        };
      }
      if (PYTHON_PROJECT_FILE_RE.test(name)) {
        return {
          reason: '检测到 patch 中写入 Python 工程文件',
          targetDir: remote ? '' : resolveTargetDir(patchPath, fallbackCwd),
        };
      }
    }
  }

  return null;
}

/** 构造优先使用 Node 脚本的提醒文案，无需提醒时返回空串。 */
export function buildPreferNodeReminder(input) {
  const detected = detectPythonUsage(input);
  if (!detected) return '';
  if (!isRemoteTarget(input) && detected.targetDir && isPythonProjectDir(detected.targetDir)) {
    return '';
  }

  return `[脚本语言优先级] ${detected.reason}。按全局规则，CLI 内联脚本与落盘脚本默认优先 Node ESM JS（node --input-type=module、.mjs 或 type=module 的 .js）；必要时升级为 npm 工程。例外仅限：用户明确指定 Python、当前是在成熟 Python 项目内扩展、或任务强依赖 Python 生态。若例外不成立，请改用 Node；若坚持 Python，请在回复中简述命中的例外。`;
}

/** 处理 PreToolUse，按会话去重提醒优先使用 Node 脚本。 */
export function handlePreferNodeScript(input) {
  if (!input || typeof input !== 'object') return null;

  const msg = buildPreferNodeReminder(input);
  if (!msg) return null;

  const sessionId = getSessionId(input);
  if (isReviewOnly(input)) {
    const state = readSessionState(sessionId);
    if (state.preferNodeReminded === true) return null;
    return { systemMessage: msg };
  }

  let shouldRemind = false;
  updateSessionState(sessionId, (state) => {
    if (state.preferNodeReminded === true) return;
    state.preferNodeReminded = true;
    shouldRemind = true;
  });

  return shouldRemind ? { systemMessage: msg } : null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handlePreferNodeScript(input);
    if (output) writeJson(output);
  } catch {
    // Hook 输入异常时静默退出，不能阻断正常工具调用
  }
}
