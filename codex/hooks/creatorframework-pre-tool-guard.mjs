#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import {
  isDirectExecution,
  parseDelegateJsonOutput,
  runCreatorFrameworkDelegate,
} from './creatorframework-root.mjs';
import { writeJson } from './lib/hook-utils.mjs';

const DELEGATE_SCRIPT_PATH = 'agent-tools/hooks/cf-codex-hook.mjs';

// 拦截无改写参数的裸 allow 响应，符合 Codex PreToolUse 协议要求
function sanitizePreToolOutput(parsed) {
  if (!parsed) return null;
  const hookOut = parsed.hookSpecificOutput;
  if (hookOut && typeof hookOut === 'object' && hookOut.permissionDecision === 'allow') {
    const updated = hookOut.updatedInput;
    const hasUpdatedInput =
      Boolean(updated) &&
      typeof updated === 'object' &&
      !Array.isArray(updated) &&
      Object.keys(updated).length > 0;
    if (!hasUpdatedInput) return null;
  }
  return parsed;
}

/** 委托私仓脚本执行 CreatorFramework 的 PreToolUse 检查。 */
export function runCreatorFrameworkPreToolGuard({
  input,
  rawInput,
  homeDir,
  cwd,
  env,
  execute,
} = {}) {
  const result = runCreatorFrameworkDelegate({
    input,
    rawInput,
    homeDir,
    cwd,
    env,
    execute,
    relativeScriptPath: DELEGATE_SCRIPT_PATH,
    args: ['--event=pre-tool-use'],
  });
  if (!result.delegated || result.status !== 0) return null;
  return sanitizePreToolOutput(parseDelegateJsonOutput(result.stdout));
}

if (isDirectExecution(import.meta.url)) {
  try {
    const rawInput = readFileSync(0, 'utf8');
    const output = runCreatorFrameworkPreToolGuard({ rawInput });
    if (output) writeJson(output);
  } catch {
    // 输入或委托异常时静默放行，不阻断工具调用
  }
}
