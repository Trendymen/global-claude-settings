#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import {
  getHookCwd,
  isCreatorFrameworkWorkspace,
  isDirectExecution,
  loadCreatorFrameworkRoot,
  parseDelegateJsonOutput,
  readHookInput,
  runCreatorFrameworkDelegate,
} from './creatorframework-root.mjs';
import { writeJson } from './lib/hook-utils.mjs';

const DELEGATE_SCRIPT_PATH = 'agent-tools/hooks/cf-codex-hook.mjs';

function collectEditedPaths(value, key = '', paths = []) {
  if (typeof value === 'string') {
    if (/(?:file|path|source|target|destination)/i.test(key)) paths.push(value);

    const patchFilePattern = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):\s*(.+?)\s*$/gm;
    let match;
    while ((match = patchFilePattern.exec(value)) !== null) paths.push(match[1]);
    return paths;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectEditedPaths(item, key, paths);
    return paths;
  }

  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectEditedPaths(childValue, childKey, paths);
    }
  }

  return paths;
}

/** 判断编辑载荷是否包含 TypeScript 源文件。 */
export function hasTypeScriptEdit(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? {};
  return collectEditedPaths(toolInput).some((filePath) => /\.ts$/i.test(filePath.trim()));
}

/** 构造 tscheck 轻量回退提醒文案，不适用时返回空串。 */
export function buildCreatorFrameworkTscheckReminder({ input, homeDir, cwd, env } = {}) {
  const root = loadCreatorFrameworkRoot({ homeDir, env });
  if (!root || !hasTypeScriptEdit(input)) return '';
  const resolvedCwd = cwd ?? getHookCwd(input);
  if (!isCreatorFrameworkWorkspace(resolvedCwd, root, { env })) return '';

  return '[tscheck 提醒] 检测到 CreatorFramework 的 TypeScript 文件编辑。结束任务前运行 `node agent-tools/tscheck.mjs --changed`；如需裁剪输出，使用 `--tail=30`。如果 `--changed` 命中 0 个文件，改用显式文件路径检查。';
}

/** 优先委托私仓脚本登记 pendingTsCheck，缺失时回退轻量提醒。 */
export function runCreatorFrameworkTscheckReminder({
  input,
  rawInput,
  homeDir,
  cwd,
  env,
  execute,
} = {}) {
  const parsedInput =
    input && typeof input === 'object' && !Array.isArray(input)
      ? input
      : readHookInput(typeof rawInput === 'string' ? rawInput : '');

  if (!hasTypeScriptEdit(parsedInput)) return null;

  const delegated = runCreatorFrameworkDelegate({
    input: parsedInput,
    rawInput,
    homeDir,
    cwd,
    env,
    execute,
    relativeScriptPath: DELEGATE_SCRIPT_PATH,
    args: ['--event=post-tool-use'],
  });

  if (delegated.delegated) {
    if (delegated.status !== 0) return null;
    return parseDelegateJsonOutput(delegated.stdout);
  }

  const message = buildCreatorFrameworkTscheckReminder({ input: parsedInput, homeDir, cwd, env });
  return message ? { systemMessage: message } : null;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  const output = runCreatorFrameworkTscheckReminder({ rawInput: raw });
  if (output) writeJson(output);
}

if (isDirectExecution(import.meta.url)) {
  try {
    main();
  } catch {
    // 输入或委托异常时静默退出，不阻断编辑后流程
  }
}
