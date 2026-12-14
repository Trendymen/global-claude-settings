#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  extractToolName,
  extractToolPaths,
  getConversationId,
  getDataDir,
  isDirectExecution,
  normalizePosixPath,
  readStdinJson,
  updateConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

const SUPERPOWERS_DOC_RE = /(?:^|\/)docs\/superpowers\/(specs|plans)\/.+\.md$/i;
const RE_REVIEW_PHASE_RE = /\bREVIEW_PHASE\s*:\s*RE_REVIEW\b/i;
const DOC_REVIEW_MODE_RE = /\bREVIEW_MODE\s*:\s*(SPEC_DOCUMENT|PLAN_DOCUMENT)\b/gi;

function getToolArgs(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? input?.args;
  return args && typeof args === 'object' ? args : {};
}

function extractDocModesFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const modes = new Set();
  for (const match of text.matchAll(DOC_REVIEW_MODE_RE)) {
    modes.add(match[1].toUpperCase());
  }
  return [...modes];
}

function extractInvokedReviewerDocModes(args) {
  const modes = new Set();
  const directType = String(args.TypeName ?? args.typeName ?? '').trim();
  if (directType === 'reviewer') {
    for (const mode of extractDocModesFromText(String(args.Prompt ?? args.prompt ?? ''))) {
      modes.add(mode);
    }
  }
  const list = Array.isArray(args.Subagents)
    ? args.Subagents
    : Array.isArray(args.subagents)
      ? args.subagents
      : [];
  for (const item of list) {
    if (String(item?.TypeName ?? item?.typeName ?? '').trim() !== 'reviewer') continue;
    for (const mode of extractDocModesFromText(String(item?.Prompt ?? item?.prompt ?? ''))) {
      modes.add(mode);
    }
  }
  return [...modes];
}

function extractReReviewDocModes(args) {
  const text = String(args.Message ?? args.message ?? '');
  if (!text || !RE_REVIEW_PHASE_RE.test(text)) return [];
  return extractDocModesFromText(text);
}

function clearPendingDocModes(state, coveredModes) {
  const pending = state.pendingStopDocReview;
  if (!pending || !Array.isArray(pending.modes) || pending.modes.length === 0) return;
  const coveredSet = new Set(coveredModes);
  const remainingModes = pending.modes.filter((mode) => !coveredSet.has(mode));
  if (remainingModes.length === pending.modes.length) return;
  if (remainingModes.length === 0) {
    state.pendingStopDocReview = null;
    return;
  }
  const remainingSet = new Set(remainingModes);
  const remainingPaths = Array.isArray(pending.paths)
    ? pending.paths.filter((docPath) => {
        const match = SUPERPOWERS_DOC_RE.exec(docPath);
        if (!match) return true;
        const mode = match[1].toLowerCase() === 'specs' ? 'SPEC_DOCUMENT' : 'PLAN_DOCUMENT';
        return remainingSet.has(mode);
      })
    : [];
  state.pendingStopDocReview = {
    ...pending,
    modes: remainingModes,
    paths: remainingPaths,
  };
}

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
  const conversationId = getConversationId(input);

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

    const modesArr = [...docModes];
    updateConversationState(conversationId, (state) => {
      state.pendingReminders =
        state.pendingReminders && typeof state.pendingReminders === 'object'
          ? state.pendingReminders
          : {};
      const now = new Date().toISOString();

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
    });

    appendDocReviewAuditLog({
      conversationId,
      toolName,
      paths: docPaths,
      modes: modesArr,
      emitted: true,
    });

    return {};
  }

  if (toolName === 'invoke_subagent') {
    const args = getToolArgs(input);
    const coveredModes = extractInvokedReviewerDocModes(args);
    if (coveredModes.length > 0) {
      updateConversationState(conversationId, (state) => {
        clearPendingDocModes(state, coveredModes);
      });
    }
    return {};
  }

  if (toolName === 'send_message') {
    const args = getToolArgs(input);
    const coveredModes = extractReReviewDocModes(args);
    if (coveredModes.length > 0) {
      updateConversationState(conversationId, (state) => {
        clearPendingDocModes(state, coveredModes);
      });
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
