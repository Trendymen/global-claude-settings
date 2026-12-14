#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildCompactionReinjectMessage,
  inspectCompactionState,
  sanitizeRecordedUserPrompts,
} from './lib/compaction-guard.mjs';
import {
  buildHookContext,
  getSessionId,
  readStdinJson,
  updateSessionState,
  writeJson,
} from './lib/hook-utils.mjs';

function getTranscriptPath(input) {
  const raw = input?.transcript_path ?? input?.transcriptPath ?? '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function getTurnId(input) {
  const raw = input?.turn_id ?? input?.turnId ?? '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

/** 处理 PostCompact 与 SessionStart(compact) 事件，确保单次防失忆重注。 */
export function handleCompactionEvent(input) {
  if (!input || typeof input !== 'object') return null;

  const eventName = String(input.hook_event_name ?? input.hookEventName ?? '').trim();
  if (eventName !== 'PostCompact' && eventName !== 'SessionStart') return null;
  if (eventName === 'SessionStart' && input.source !== 'compact') {
    return null;
  }

  const sessionId = getSessionId(input);
  const transcriptPath = getTranscriptPath(input);
  const turnId = getTurnId(input);

  let computedOutput = null;
  const storedResult = updateSessionState(sessionId, (state) => {
    if (eventName === 'PostCompact') {
      if (
        (state.sessionStartInjectedPendingNextPrompt === true &&
          (!turnId || !state.lastInjectedTurnId || turnId === state.lastInjectedTurnId)) ||
        (state.fallbackInjectedPendingNextPrompt === true &&
          (!turnId || turnId === state.lastInjectedTurnId)) ||
        (turnId && turnId === state.lastInjectedTurnId)
      ) {
        if (turnId) state.lastInjectedTurnId = turnId;
        return null;
      }

      state.pendingCompactionReinject = true;
      state.pendingCompactionAnchor = 0;
      if (turnId) state.pendingCompactionTurnId = turnId;

      // PostCompact 只标记，不扫描日志或输出上下文。
      return null;
    }

    // SessionStart(compact)
    sanitizeRecordedUserPrompts(state);
    const inspected = inspectCompactionState(state, transcriptPath);
    const { scan } = inspected;
    let { effectiveLastInjected } = inspected;
    const hasTranscriptAnchor = scan.ok && scan.count > 0;
    if (
      hasTranscriptAnchor &&
      state.fallbackInjectedPendingNextPrompt === true &&
      state.pendingCompactionReinject !== true &&
      scan.count > effectiveLastInjected
    ) {
      state.lastInjectedCompactionCount = scan.count;
      effectiveLastInjected = scan.count;
    }
    const shouldInject = hasTranscriptAnchor
      ? scan.count > effectiveLastInjected || state.pendingCompactionReinject === true
      : state.pendingCompactionReinject === true ||
        (state.fallbackInjectedPendingNextPrompt !== true &&
          (!turnId || turnId !== state.lastInjectedTurnId));

    if (!shouldInject) {
      return null;
    }

    const effectiveCount = Math.max(
      hasTranscriptAnchor ? scan.count : 0,
      Number.isInteger(state.pendingCompactionAnchor) ? state.pendingCompactionAnchor : 0,
    );
    const message = buildCompactionReinjectMessage({
      sessionId,
      state,
      transcriptPath,
      compactionCount: effectiveCount,
    });

    if (effectiveCount > 0) {
      state.lastInjectedCompactionCount = Math.max(effectiveLastInjected, effectiveCount);
    }
    const anchorTurnId =
      turnId || (typeof state.pendingCompactionTurnId === 'string' ? state.pendingCompactionTurnId : '');
    state.lastInjectedTurnId = anchorTurnId;
    state.pendingCompactionReinject = false;
    state.pendingCompactionAnchor = 0;
    state.pendingCompactionTurnId = '';
    state.fallbackInjectedPendingNextPrompt = !hasTranscriptAnchor;
    state.sessionStartInjectedPendingNextPrompt = true;

    computedOutput = message ? buildHookContext('SessionStart', message) : null;
    return computedOutput;
  });
  return storedResult === undefined ? computedOutput : storedResult;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handleCompactionEvent(input);
    if (output) writeJson(output);
  } catch {
    // 输入或 IO 异常时静默退出，不阻断会话启动
  }
}
