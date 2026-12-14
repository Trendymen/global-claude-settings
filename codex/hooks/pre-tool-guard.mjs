#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import { extractToolCommand, extractToolName } from './lib/hook-utils.mjs';
import { checkIndependently, combineNotices, delegateProjectEvent, runCommandHook } from './lib/creatorframework-delegate.mjs';
import { handleSafeGitGrep } from './safe-git-grep.mjs';
import { handleEnforcePlainComments } from './enforce-plain-comments.mjs';

/** 先处理本机拒绝条件，再判断是否需要项目检查。 */
export function handlePreTool(input, delegate = delegateProjectEvent) {
  const name = extractToolName(input);
  let local;
  if (name === 'Bash') {
    local = checkIndependently(() => handleSafeGitGrep(input));
    if (!/\b(?:commit|cocos_mcp\.js|tscheck\.mjs)\b/i.test(extractToolCommand(input))) return local;
  } else if (name === 'apply_patch') {
    local = checkIndependently(() => handleEnforcePlainComments(input));
  } else if (!/^mcp__ben[-_]cocos[-_]mcp__/.test(name)) {
    return null;
  }
  if (local?.hookSpecificOutput?.permissionDecision === 'deny') return local;
  const project = checkIndependently(() => delegate('pre-tool-use', input));
  const hook = project?.hookSpecificOutput;
  if (hook?.permissionDecision === 'deny') return project;
  if (hook?.permissionDecision === 'allow' && hook.updatedInput &&
      typeof hook.updatedInput === 'object' && !Array.isArray(hook.updatedInput) &&
      Object.keys(hook.updatedInput).length) return project;
  return combineNotices('PreToolUse', local, project);
}

if (isDirectExecution(import.meta.url)) runCommandHook(handlePreTool);
