#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  getHookCwd,
  isDirectExecution,
  isPythonProjectDir,
} from './creatorframework-root.mjs';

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
        // fallback to dirname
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

export function detectPythonUsage(input) {
  if (!input || typeof input !== 'object') return null;
  const toolInput = input.tool_input ?? input.toolInput ?? {};
  const fallbackCwd = getHookCwd(input, '');

  const command = stripQuotedStrings(toolInput.command ?? toolInput.cmd ?? '');
  if (command && PYTHON_CMD_RE.test(command)) {
    return {
      reason: '检测到 Python 命令调用',
      targetDir: fallbackCwd,
    };
  }

  const directPaths = [
    toolInput.file_path,
    toolInput.filePath,
    toolInput.path,
    toolInput.targetPath,
    toolInput.sourcePath,
  ].filter(Boolean).map(String);

  for (const filePath of directPaths) {
    const name = path.posix.basename(filePath.replaceAll('\\', '/'));
    if (PYTHON_SOURCE_RE.test(name)) {
      return {
        reason: `检测到 Python 源文件 (${name})`,
        targetDir: resolveTargetDir(filePath, fallbackCwd),
      };
    }
    if (PYTHON_PROJECT_FILE_RE.test(name)) {
      return {
        reason: `检测到 Python 工程文件 (${name})`,
        targetDir: resolveTargetDir(filePath, fallbackCwd),
      };
    }
  }

  for (const patchPath of collectPatchTargetPaths(toolInput)) {
    const name = path.posix.basename(patchPath.replaceAll('\\', '/'));
    if (PYTHON_SOURCE_RE.test(name)) {
      return {
        reason: '检测到 patch 中写入 Python 源文件',
        targetDir: resolveTargetDir(patchPath, fallbackCwd),
      };
    }
    if (PYTHON_PROJECT_FILE_RE.test(name)) {
      return {
        reason: '检测到 patch 中写入 Python 工程文件',
        targetDir: resolveTargetDir(patchPath, fallbackCwd),
      };
    }
  }

  return null;
}

export function buildPreferNodeReminder(input) {
  const detected = detectPythonUsage(input);
  if (!detected) return '';
  if (detected.targetDir && isPythonProjectDir(detected.targetDir)) return '';

  return `[脚本语言优先级] ${detected.reason}。按全局规则，CLI 内联脚本与落盘脚本默认优先 Node ESM JS（node --input-type=module、.mjs 或 type=module 的 .js）；必要时升级为 npm 工程。例外仅限：用户明确指定 Python、当前是在成熟 Python 项目内扩展、或任务强依赖 Python 生态。若例外不成立，请改用 Node；若坚持 Python，请在回复中简述命中的例外。`;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const msg = buildPreferNodeReminder(input);
    if (msg) process.stdout.write(JSON.stringify({ systemMessage: msg }));
  } catch {
    // Hook 输入异常时静默退出，不能阻断正常工具调用。
  }
}
