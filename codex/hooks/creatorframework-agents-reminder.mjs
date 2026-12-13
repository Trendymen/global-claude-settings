#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  getGitWorktreeRoot,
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

/** 构造 AGENTS 轻量回退提醒文案，不适用时返回空串。 */
export function buildAgentsReminder({ input, homeDir, cwd, env } = {}) {
  const root = loadCreatorFrameworkRoot({ homeDir, env });
  const resolvedCwd = cwd ?? getHookCwd(input);
  const gitRoot = getGitWorktreeRoot(resolvedCwd, { env });
  const hasLocalAgents = Boolean(gitRoot) && existsSync(path.join(gitRoot, 'AGENTS.local.md'));
  const creatorFramework = Boolean(root) && isCreatorFrameworkWorkspace(resolvedCwd, root, { env });
  if (!creatorFramework && !hasLocalAgents) return '';

  return [
    creatorFramework ? '[CreatorFramework AGENTS 提醒]' : '[项目 AGENTS 提醒]',
    hasLocalAgents
      ? `当前 worktree 根为 ${gitRoot}；回答或动手前先读取 <当前 worktree 根>/AGENTS.local.md，再读取 <当前 worktree 根>/AGENTS.md。`
      : `当前目录属于 ${root} 项目；回答或动手前先读取 <当前 worktree 根>/AGENTS.local.md（如存在），再读取 <当前 worktree 根>/AGENTS.md。`,
    'AGENTS.local.md 的优先级高于 AGENTS.md；两者冲突时必须按 AGENTS.local.md 执行。',
    '修改或审查文件前，沿当前 worktree 根到目标文件所在目录逐级查找并读取尚未加载的 AGENTS.md，存在 AGENTS.override.md 时按同级覆盖约定处理；新增修改目录、移动文件或扩大审查范围时补查，规则变化后重读。',
    '审查包必须列出覆盖全部待审查文件的适用规则路径及关键约束，包含目录级规则；审查者核对并补读遗漏，不能只列根目录规则。',
    '本 hook 仅作提醒，不拒绝工具调用、不阻断提交、不增加审批；收到提醒不能代替实际读取。',
  ].join(' ');
}

/** 优先委托私仓脚本处理 UserPromptSubmit，缺失时回退轻量提醒。 */
export function runCreatorFrameworkAgentsReminder({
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

  const delegated = runCreatorFrameworkDelegate({
    input: parsedInput,
    rawInput,
    homeDir,
    cwd,
    env,
    execute,
    relativeScriptPath: DELEGATE_SCRIPT_PATH,
    args: ['--event=user-prompt-submit'],
  });

  if (delegated.delegated) {
    if (delegated.status !== 0) return null;
    return parseDelegateJsonOutput(delegated.stdout);
  }

  const message = buildAgentsReminder({ input: parsedInput, homeDir, cwd, env });
  return message ? { systemMessage: message } : null;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    raw = '';
  }
  const output = runCreatorFrameworkAgentsReminder({ rawInput: raw });
  if (output) writeJson(output);
}

if (isDirectExecution(import.meta.url)) {
  try {
    main();
  } catch {
    // 输入或委托异常时静默退出，不阻断用户提交
  }
}
