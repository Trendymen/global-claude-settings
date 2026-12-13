#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import { getSessionId, readStdinJson, updateSessionState } from './lib/hook-utils.mjs';

/** 处理 SubagentStart 事件，启动 reviewer 时清除文档待审标记。 */
export function handleSubagentStart(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;

  const rawAgentType = input.agent_type ?? input.agentType ?? '';
  const agentType = typeof rawAgentType === 'string' ? rawAgentType.trim().toLowerCase() : '';
  if (agentType !== 'reviewer') return null;

  const sessionId = getSessionId(input);
  updateSessionState(sessionId, (state) => {
    if (state.pendingStopDocReview) {
      state.pendingStopDocReview = null;
    }
  });

  return null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    handleSubagentStart(readStdinJson());
  } catch {
    // 输入或状态异常时静默退出，不阻断子代理启动
  }
}
