#!/usr/bin/env node
import {
  isDirectExecution,
  readConversationState,
  readStdinJson,
  writeConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

export function handleStop(input) {
  if (!input || typeof input !== 'object') return {};

  // 仅在正常无工具调用结束时介入；USER_CANCELED / ERROR / MAX_INVOCATIONS 等一律直接放行
  if (input.terminationReason !== 'NO_TOOL_CALL') {
    return {};
  }

  // 防死循环：若本轮已由 Stop hook 续跑，直接放行
  if (input.continuationActive === true) {
    return {};
  }

  const conversationId = input.conversationId ?? 'default';
  const state = readConversationState(conversationId);

  const pendingDoc = state.pendingStopDocReview;
  const hasDoc = Array.isArray(pendingDoc?.modes) && pendingDoc.modes.length > 0;
  if (!hasDoc) {
    return {};
  }

  // 消费并清除待办，作为防死循环的双重保障
  state.pendingStopDocReview = null;
  writeConversationState(conversationId, state);

  const modeText = pendingDoc.modes.map((m) => `REVIEW_MODE: ${m}`).join(' / ');
  const pathText = Array.isArray(pendingDoc.paths) ? pendingDoc.paths.join(', ') : '';

  return {
    decision: 'continue',
    reason: `[Superpowers 文档审查未执行提醒] 本轮修改了 ${pathText}，尚未检测到派发只读 reviewer 审查（${modeText}）。请按门禁要求派发 reviewer 审查后再继续或结束。`,
  };
}

if (isDirectExecution(import.meta.url)) {
  try {
    writeJson(handleStop(readStdinJson()));
  } catch {
    writeJson({});
  }
}
