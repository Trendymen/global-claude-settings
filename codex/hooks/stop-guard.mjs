#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import {
  isDirectExecution,
  parseDelegateJsonOutput,
  readHookInput,
  runCreatorFrameworkDelegate,
} from './creatorframework-root.mjs';
import { buildStopBlock, getSessionId, readSessionState, updateSessionState, writeJson } from './lib/hook-utils.mjs';

const DELEGATE_SCRIPT_PATH = 'agent-tools/hooks/cf-codex-hook.mjs';

function pendingDocumentReason(pending) {
  if (!pending || typeof pending !== 'object') return '';
  const documents = Array.isArray(pending.documents) ? pending.documents : [];
  if (!documents.length) return '';
  const lines = [
    '[Superpowers 文档审查未完成] 以下文档仍需匹配当前版本的 reviewer 审查结果。',
    '按模式分别派发，使用对应 scope 作为 REVIEW_SCOPE_ID；要求 reviewer 独立读取文件并计算原始字节的 SHA256。',
    '报告正文每份文档各写一行 REVIEW_DOCUMENT JSON，包含 mode、scope、path、独立计算的 sha256、revision。首行用 ## Verdict: Approved 或 ## Verdict: Issues Found，末行用相同结论的 ## 审查结果:。',
  ];
  for (const { mode, scope, path, sha256, revision } of documents) {
    if (!sha256) {
      lines.push(`无法读取文档摘要，请检查文件后重新登记：${path}`);
      continue;
    }
    lines.push(`待审版本: ${JSON.stringify({ mode, scope, path, sha256, revision })}`);
  }
  return lines.join('\n');
}

/** 汇总待审文档和项目检查的未完成项。 */
export function handleStop(input, deps = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (typeof input.session_id !== 'string' || !input.session_id.trim()) return null;
  if (input.stop_hook_active === true) return null;

  const sessionId = getSessionId(input);
  const state = readSessionState(sessionId);
  if (state.currentTurnReadOnlyOrCancelled === true) return null;
  const turnId = typeof input.turn_id === 'string' ? input.turn_id.trim() : '';
  if (turnId && state.lastStopGuardTurnId === turnId) return null;

  const reasons = [];
  const docReason = pendingDocumentReason(state.pendingStopDocReview);
  if (docReason) reasons.push(docReason);

  const delegateFn = typeof deps.runDelegate === 'function' ? deps.runDelegate : runCreatorFrameworkDelegate;
  try {
    const result = delegateFn({
      input,
      rawInput: deps.rawInput,
      homeDir: deps.homeDir,
      cwd: deps.cwd,
      env: deps.env,
      execute: deps.execute,
      relativeScriptPath: DELEGATE_SCRIPT_PATH,
      args: ['--event=stop'],
    });
    if (result?.delegated && result.status === 0) {
      const parsed = parseDelegateJsonOutput(result.stdout);
      if (parsed?.decision === 'block' && typeof parsed.reason === 'string' && parsed.reason.trim()) {
        reasons.push(parsed.reason.trim());
      }
    }
  } catch {
    // 委托失败时保留其他待办。
  }

  if (!reasons.length) return null;
  if (turnId) {
    const shouldBlock = updateSessionState(sessionId, (current) => {
      if (current.currentTurnReadOnlyOrCancelled === true || current.lastStopGuardTurnId === turnId) return false;
      current.lastStopGuardTurnId = turnId;
      return true;
    });
    if (shouldBlock === false) return null;
  }
  return buildStopBlock(reasons.join('\n\n'));
}

if (isDirectExecution(import.meta.url)) {
  try {
    const rawInput = readFileSync(0, 'utf8');
    if (rawInput.trim()) {
      const output = handleStop(readHookInput(rawInput), { rawInput });
      if (output) writeJson(output);
    }
  } catch {
    // 输入异常时不阻断结束。
  }
}
