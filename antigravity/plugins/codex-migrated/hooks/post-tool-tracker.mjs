#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  extractToolName,
  extractToolPaths,
  getDataDir,
  isDirectExecution,
  normalizePosixPath,
  readConversationState,
  readStdinJson,
  writeConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

const SUPERPOWERS_DOC_RE = /(?:^|\/)docs\/superpowers\/(specs|plans)\/.+\.md$/i;

function appendDocReviewAuditLog(event) {
  try {
    const logPath =
      process.env.SUPERPOWERS_DOCUMENT_REVIEW_LOG?.trim() ||
      path.join(getDataDir(), 'superpowers-document-review-hook.jsonl');
    mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    appendFileSync(
      logPath,
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`,
    );
    chmodSync(logPath, 0o600);
  } catch {
    // 审计日志失败不得影响主流程
  }
}

function mergeUnique(existing, additions) {
  return [...new Set([...(Array.isArray(existing) ? existing : []), ...additions])];
}

export function handlePostToolUse(input) {
  if (!input || typeof input !== 'object') return {};
  if (typeof input.error === 'string' && input.error.trim()) return {};

  const toolName = extractToolName(input);
  const conversationId = input.conversationId ?? 'default';

  if (toolName === 'edit_file' || toolName === 'write_file') {
    const rawPaths = extractToolPaths(input);
    if (rawPaths.length === 0) return {};

    const docPaths = [];
    const docModes = new Set();

    for (const rawPath of rawPaths) {
      const posixPath = normalizePosixPath(rawPath);
      const docMatch = SUPERPOWERS_DOC_RE.exec(posixPath);
      if (docMatch) {
        docPaths.push(posixPath);
        if (docMatch[1].toLowerCase() === 'specs') docModes.add('SPEC_DOCUMENT');
        if (docMatch[1].toLowerCase() === 'plans') docModes.add('PLAN_DOCUMENT');
      }
    }

    if (docPaths.length === 0) return {};

    const state = readConversationState(conversationId);
    state.pendingReminders =
      state.pendingReminders && typeof state.pendingReminders === 'object'
        ? state.pendingReminders
        : {};
    const now = new Date().toISOString();
    const modesArr = [...docModes];

    state.pendingReminders.docReview = {
      paths: mergeUnique(state.pendingReminders.docReview?.paths, docPaths),
      modes: mergeUnique(state.pendingReminders.docReview?.modes, modesArr),
      updatedAt: now,
    };
    state.pendingStopDocReview = {
      paths: mergeUnique(state.pendingStopDocReview?.paths, docPaths),
      modes: mergeUnique(state.pendingStopDocReview?.modes, modesArr),
      updatedAt: now,
    };

    appendDocReviewAuditLog({
      conversationId,
      toolName,
      paths: docPaths,
      modes: modesArr,
      emitted: true,
    });

    writeConversationState(conversationId, state);
    return {};
  }

  if (toolName === 'invoke_subagent') {
    const args = input?.toolCall?.args ?? {};
    const typeName = String(args.TypeName ?? args.typeName ?? '').trim();
    if (typeName === 'reviewer') {
      const state = readConversationState(conversationId);
      if (state.pendingStopDocReview) {
        state.pendingStopDocReview = null;
        writeConversationState(conversationId, state);
      }
    }
    return {};
  }

  return {};
}

if (isDirectExecution(import.meta.url)) {
  try {
    handlePostToolUse(readStdinJson());
  } catch {
    // 严禁抛出未捕获异常阻塞主流程
  }
  writeJson({});
}
