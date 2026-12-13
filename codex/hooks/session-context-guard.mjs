#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildCompactionReinjectMessage,
  buildConstraintPersistReminder,
  inspectCompactionState,
  recordUserPrompt,
} from './lib/compaction-guard.mjs';
import {
  buildHookContext,
  getSessionId,
  readStdinJson,
  updateSessionState,
  writeJson,
} from './lib/hook-utils.mjs';

function extractPrompt(input) {
  const raw = input?.prompt ?? input?.user_prompt ?? input?.userPrompt ?? '';
  return typeof raw === 'string' ? raw : '';
}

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

/** 处理 UserPromptSubmit，补注压缩上下文、记录输入并提醒边界持久化。 */
export function handleSessionContextGuard(input) {
  if (!input || typeof input !== 'object') return null;

  const sessionId = getSessionId(input);
  const prompt = extractPrompt(input);
  const turnId = getTurnId(input);
  const transcriptPath = getTranscriptPath(input);

  return updateSessionState(sessionId, (state) => {
    const contexts = [];

    // 1. 先检查压缩补注，避免把当前轮新输入混入压缩前原话
    const { scan, effectiveLastInjected } = inspectCompactionState(state, transcriptPath);
    const hasNewCompaction = scan.ok && scan.count > 0 && scan.count > effectiveLastInjected;
    const hasPending = state.pendingCompactionReinject === true;

    if (hasPending || hasNewCompaction) {
      const effectiveCount = Math.max(
        scan.ok ? scan.count : 0,
        Number.isInteger(state.pendingCompactionAnchor) ? state.pendingCompactionAnchor : 0,
      );
      const reinjectMessage = buildCompactionReinjectMessage({
        sessionId,
        state,
        transcriptPath,
        compactionCount: effectiveCount,
      });
      if (reinjectMessage) contexts.push(reinjectMessage);

      if (effectiveCount > 0) {
        state.lastInjectedCompactionCount = Math.max(effectiveLastInjected, effectiveCount);
      }
      const anchorTurnId =
        (typeof state.pendingCompactionTurnId === 'string' && state.pendingCompactionTurnId) ||
        (!scan.ok && turnId ? turnId : '');
      if (anchorTurnId) state.lastInjectedTurnId = anchorTurnId;
      state.pendingCompactionReinject = false;
      state.pendingCompactionAnchor = 0;
      state.pendingCompactionTurnId = '';
    }

    // 2. 记录本轮用户输入，供后续压缩重注与前台焦点判断使用
    if (prompt.trim()) {
      recordUserPrompt(state, prompt, turnId);

      // 3. 高信号边界与授权指令提醒持久化
      const alreadyRemindedThisTurn = Boolean(
        turnId && state.lastConstraintReminderTurnId === turnId,
      );
      if (!alreadyRemindedThisTurn) {
        const reminder = buildConstraintPersistReminder(prompt, sessionId);
        if (reminder) {
          contexts.push(reminder);
          if (turnId) {
            state.lastConstraintReminderTurnId = turnId;
          }
        }
      }
    }

    if (state.fallbackInjectedPendingNextPrompt) {
      state.fallbackInjectedPendingNextPrompt = false;
    }

    if (contexts.length === 0) return null;
    return buildHookContext('UserPromptSubmit', contexts.join('\n\n'));
  });
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handleSessionContextGuard(input);
    if (output) writeJson(output);
  } catch {
    // 输入或 IO 异常时静默退出，不阻断用户提交
  }
}
