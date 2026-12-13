#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import {
  isDirectExecution,
  parseDelegateJsonOutput,
  runCreatorFrameworkDelegate,
} from './creatorframework-root.mjs';
import { writeJson } from './lib/hook-utils.mjs';

const DELEGATE_SCRIPT_PATH = 'agent-tools/hooks/cf-codex-hook.mjs';

/** 委托私仓脚本追踪 CreatorFramework 的 PostToolUse 命令状态。 */
export function runCreatorFrameworkPostToolTracker({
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
    args: ['--event=post-tool-use'],
  });
  if (!result.delegated || result.status !== 0) return null;
  return parseDelegateJsonOutput(result.stdout);
}

if (isDirectExecution(import.meta.url)) {
  try {
    const rawInput = readFileSync(0, 'utf8');
    const output = runCreatorFrameworkPostToolTracker({ rawInput });
    if (output) writeJson(output);
  } catch {
    // 输入或委托异常时静默退出，不干扰后续流程
  }
}
