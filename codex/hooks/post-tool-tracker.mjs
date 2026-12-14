#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  extractPatchText,
  extractToolCommand,
  extractToolName,
  isFailedToolResponse,
} from './lib/hook-utils.mjs';
import { checkIndependently, combineNotices, delegateProjectEvent, runCommandHook } from './lib/creatorframework-delegate.mjs';
import { handleDocumentReviewPostTool } from './superpowers-document-review-reminder.mjs';

export function hasTypeScriptEdit(input) {
  return /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):[ \t]*[^\r\n]+\.tsx?[ \t]*\r?$/im.test(extractPatchText(input));
}

export function trackTypeScript(input, options) {
  if (isFailedToolResponse(input) || !hasTypeScriptEdit(input)) return null;
  return delegateProjectEvent('post-tool-use', input,
    () => '[tscheck 提醒] 请运行 node agent-tools/tscheck.mjs --changed。没有覆盖的文件请改用显式路径检查。', options);
}

export function handlePostTool(input, delegate = delegateProjectEvent) {
  if (extractToolName(input) === 'Bash') {
    const command = extractToolCommand(input);
    if (!/tscheck\.mjs|AGENTS(?:\.local|\.override)?\.md|CONTEXT\.md|(?:docs|\.cursor|\.agents)[/\\]/i.test(command)) return null;
    return delegate('post-tool-use', input);
  }
  if (extractToolName(input) !== 'apply_patch' || isFailedToolResponse(input)) return null;
  return combineNotices('PostToolUse',
    checkIndependently(() => handleDocumentReviewPostTool(input)),
    checkIndependently(() => trackTypeScript(input)));
}

if (isDirectExecution(import.meta.url)) runCommandHook(handlePostTool);
