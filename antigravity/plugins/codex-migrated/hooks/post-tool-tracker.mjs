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
const CHROME_DEVTOOLS_SERVER_RE = /chrome[-_]?devtools/i;
const PAYLOAD_RESPONSE_KEYS = ['result', 'toolResponse', 'tool_response'];
const CHROME_DEVTOOLS_TIMEOUT_RE =
  /(?:timed?\s*out[\s\S]{0,120}(?:waiting\s+for\s+(?:the\s+)?browser\s+connection|connect(?:ing)?\s+to\s+(?:the\s+)?(?:chrome|browser|devtools|cdp)|(?:browser|chrome|devtools|cdp)\s+connection)|waiting\s+for\s+(?:the\s+)?browser\s+connection|connection\s+to\s+(?:the\s+)?(?:chrome|browser)\s+timed?\s*out|could\s+not\s+connect\s+to\s+(?:the\s+)?(?:chrome|browser)|failed\s+to\s+connect[\s\S]{0,80}(?:browser|chrome))/i;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function getToolArgs(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? input?.args;
  return args && typeof args === 'object' ? args : {};
}

function hasInputError(error) {
  if (error === true) return true;
  if (typeof error === 'string') return error.trim().length > 0;
  if (error && typeof error === 'object') {
    return Array.isArray(error) ? error.length > 0 : Object.keys(error).length > 0;
  }
  return false;
}

function hasStructuredResponseError(resp) {
  return (
    isPlainObject(resp) &&
    (resp.isError === true ||
      resp.is_error === true ||
      resp.success === false ||
      hasInputError(resp.error))
  );
}

function hasToolError(input) {
  if (hasInputError(input?.error)) return true;
  for (const key of PAYLOAD_RESPONSE_KEYS) {
    if (hasStructuredResponseError(input?.[key])) return true;
  }
  return false;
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
  const directType = String(args.TypeName ?? args.typeName ?? '').trim().toLowerCase();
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
    if (String(item?.TypeName ?? item?.typeName ?? '').trim().toLowerCase() !== 'reviewer') continue;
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

function removeCoveredDocModes(record, coveredSet) {
  if (!record || !Array.isArray(record.modes) || record.modes.length === 0) return record;
  const remainingModes = record.modes.filter((mode) => !coveredSet.has(mode));
  if (remainingModes.length === record.modes.length) return record;
  if (remainingModes.length === 0) return null;
  const remainingSet = new Set(remainingModes);
  const remainingPaths = Array.isArray(record.paths)
    ? record.paths.filter((docPath) => {
        const match = SUPERPOWERS_DOC_RE.exec(docPath);
        if (!match) return true;
        const mode = match[1].toLowerCase() === 'specs' ? 'SPEC_DOCUMENT' : 'PLAN_DOCUMENT';
        return remainingSet.has(mode);
      })
    : [];
  return {
    ...record,
    modes: remainingModes,
    paths: remainingPaths,
  };
}

function clearPendingDocModes(state, coveredModes) {
  const coveredSet = new Set(coveredModes);
  if (state.pendingStopDocReview) {
    state.pendingStopDocReview = removeCoveredDocModes(state.pendingStopDocReview, coveredSet);
  }
  if (state.pendingReminders && typeof state.pendingReminders === 'object' && state.pendingReminders.docReview) {
    const nextReminder = removeCoveredDocModes(state.pendingReminders.docReview, coveredSet);
    if (nextReminder) state.pendingReminders.docReview = nextReminder;
    else delete state.pendingReminders.docReview;
  }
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

function stringifyError(error) {
  if (typeof error === 'string') return error.trim();
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message.trim()) return error.message.trim();
    try {
      return JSON.stringify(error);
    } catch {
      return '';
    }
  }
  return '';
}

function extractTextFromField(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (isPlainObject(item) && typeof item.text === 'string') return item.text.trim();
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractStructuredResponseErrorText(resp) {
  if (!hasStructuredResponseError(resp)) return '';
  return [
    stringifyError(resp.error),
    extractTextFromField(resp.message),
    extractTextFromField(resp.output),
    extractTextFromField(resp.content),
    extractTextFromField(resp.text),
    extractTextFromField(resp.stderr),
  ]
    .filter(Boolean)
    .join('\n');
}

/** 识别 chrome-devtools 连接浏览器超时或建立失败错误。 */
export function extractChromeDevtoolsTimeoutInfo(input) {
  if (extractToolName(input) !== 'call_mcp_tool') return null;
  const args = getToolArgs(input);
  const serverName = String(args.ServerName ?? args.serverName ?? '').trim();
  if (!CHROME_DEVTOOLS_SERVER_RE.test(serverName)) return null;

  const errorParts = [];
  if (hasInputError(input?.error)) {
    errorParts.push(stringifyError(input.error));
  }
  for (const key of PAYLOAD_RESPONSE_KEYS) {
    const respText = extractStructuredResponseErrorText(input?.[key]);
    if (respText) errorParts.push(respText);
  }

  const errorText = errorParts.filter(Boolean).join('\n');
  if (!errorText || !CHROME_DEVTOOLS_TIMEOUT_RE.test(errorText)) return null;

  return {
    serverName,
    toolName: String(args.ToolName ?? args.toolName ?? '').trim(),
  };
}

export function handlePostToolUse(input) {
  if (!input || typeof input !== 'object') return {};

  const toolName = extractToolName(input);
  const conversationId = getConversationId(input);

  if (toolName === 'call_mcp_tool') {
    const args = getToolArgs(input);
    const serverName = String(args.ServerName ?? args.serverName ?? '').trim();
    if (!CHROME_DEVTOOLS_SERVER_RE.test(serverName)) return {};

    const timeoutInfo = extractChromeDevtoolsTimeoutInfo(input);
    if (timeoutInfo) {
      updateConversationState(conversationId, (state) => {
        state.pendingReminders =
          state.pendingReminders && typeof state.pendingReminders === 'object'
            ? state.pendingReminders
            : {};
        state.pendingReminders.chromeDevtoolsTimeout = {
          ...timeoutInfo,
          updatedAt: new Date().toISOString(),
        };
      });
    } else if (!hasToolError(input)) {
      updateConversationState(conversationId, (state) => {
        if (state.pendingReminders && typeof state.pendingReminders === 'object') {
          delete state.pendingReminders.chromeDevtoolsTimeout;
        }
      });
    }
    return {};
  }

  if (hasToolError(input)) return {};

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
