#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';
import { checkIndependently, combineNotices, delegateProjectEvent, runCommandHook } from './lib/creatorframework-delegate.mjs';

export function projectReminder(input, options) {
  return delegateProjectEvent('user-prompt-submit', input,
    (root) => '[CreatorFramework AGENTS 提醒] 项目根为 ' + root +
      '。先读当前工作区的 AGENTS.local.md 和 AGENTS.md，再按目标目录补查 AGENTS.override.md 或 AGENTS.md。', options);
}

export function handleUserPrompt(input) {
  return combineNotices('UserPromptSubmit',
    checkIndependently(() => handleSessionContextGuard(input)),
    checkIndependently(() => projectReminder(input)));
}

if (isDirectExecution(import.meta.url)) runCommandHook(handleUserPrompt);
