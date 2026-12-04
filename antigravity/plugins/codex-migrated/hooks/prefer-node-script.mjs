#!/usr/bin/env node
import path from 'node:path';
import {
  extractToolCommand,
  extractToolName,
  extractToolPaths,
  isDirectExecution,
  isPythonProjectDir,
  normalizePosixPath,
  readConversationState,
  readStdinJson,
  resolveCandidateCwds,
  resolveDirectoryForPath,
  writeConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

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

export function detectPythonUsage(input) {
  const toolName = extractToolName(input);
  const candidates = resolveCandidateCwds(input);
  const fallbackCwd = candidates[0] || '';

  if (toolName === 'run_command' || !toolName) {
    const command = stripQuotedStrings(extractToolCommand(input));
    if (command && PYTHON_CMD_RE.test(command)) {
      return {
        reason: '检测到 Python 命令调用',
        dedupeKey: `cmd:${fallbackCwd || 'global'}`,
        targetDir: fallbackCwd,
      };
    }
  }

  const paths = extractToolPaths(input);
  for (const filePath of paths) {
    const name = path.basename(filePath);
    if (PYTHON_SOURCE_RE.test(name)) {
      return {
        reason: `检测到 Python 源文件 (${name})`,
        dedupeKey: `file:${normalizePosixPath(filePath)}`,
        targetDir: resolveDirectoryForPath(filePath, fallbackCwd),
      };
    }
    if (PYTHON_PROJECT_FILE_RE.test(name)) {
      return {
        reason: `检测到 Python 工程文件 (${name})`,
        dedupeKey: `file:${normalizePosixPath(filePath)}`,
        targetDir: resolveDirectoryForPath(filePath, fallbackCwd),
      };
    }
  }

  return null;
}

export function handlePreferNodeScript(input) {
  if (!input || typeof input !== 'object') {
    return { decision: 'allow' };
  }

  const detected = detectPythonUsage(input);
  if (!detected) {
    return { decision: 'allow' };
  }

  // 明显位于成熟 Python 项目目录内时直接放行且不提醒
  if (detected.targetDir && isPythonProjectDir(detected.targetDir)) {
    return { decision: 'allow' };
  }

  const conversationId = input.conversationId ?? 'default';
  const state = readConversationState(conversationId);
  const remindedKeys = Array.isArray(state.remindedPythonKeys)
    ? state.remindedPythonKeys
    : [];

  if (!remindedKeys.includes(detected.dedupeKey)) {
    state.remindedPythonKeys = [...remindedKeys, detected.dedupeKey];
    state.pendingReminders = {
      ...(state.pendingReminders && typeof state.pendingReminders === 'object'
        ? state.pendingReminders
        : {}),
      preferNode: {
        reason: detected.reason,
        updatedAt: new Date().toISOString(),
      },
    };
    writeConversationState(conversationId, state);
  }

  return { decision: 'allow' };
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    writeJson(handlePreferNodeScript(input));
  } catch {
    writeJson({ decision: 'allow' });
  }
}
