#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildCompactionReinjectMessage,
  buildConstraintPersistReminder,
  inspectCompactionState,
  recordUserPrompt,
} from './lib/compaction-guard.mjs';
import { extractCleanUserRequest, userExplicitlyAllowsForeground } from './no-chrome-bring-to-front.mjs';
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

function isReadOnlyOrCancelled(prompt) {
  const cleaned = extractCleanUserRequest(prompt);
  const clauses = cleaned.split(/[。；;！!，,\n]/)
    .flatMap((part) => part.split(/(?:但是|然而|不过|但)|(?:同时|并且|且|并)(?=(?:请|先|暂时|目前|本轮|本次|这次|仍然|仍|一律|始终)*(?:不|别|禁止|请勿|勿|等|等待|待|经过|经|得到|获得|未经|未|确认|同意|批准))/))
    .map((part) => part.trim())
    .filter(Boolean);
  const writeAction = /^(?:(?:请|麻烦|帮我|这次|本次|本轮|现在|然后|接着|并|再|继续|直接|先|仅|只|需要|要|同时|立刻|立即|开始|完成)\s*)*(?:实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启)/;
  const writeObject = /^(?:(?:请|麻烦|帮我|这次|本次|本轮|现在|然后|接着|并|再|继续|直接|先|需要|要|同时)\s*)*(?:把|将).{1,40}(?:实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启)/;
  const deferredWrite = /(?:实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启).{0,40}(?:(?<!后)(?:等|等待|待)(?:我|用户)?(?:明确)?(?:确认|同意|批准)|(?:前|之前)(?:先|需要|须|请|必须)*(?:问我|询问|征求|获得|确认|等待))/;
  const confirmationFirst = /(?:(?:等|等待|待|经过|经|得到|获得)(?:我|用户|本人)?(?:明确)?(?:的)?(?:确认|同意|批准|说可以)|(?:我|用户)?(?:确认|同意|批准)(?:后|之后)|(?:未经|未)(?:我|用户)?(?:确认|同意|批准))/;
  const negatedWrite = /(?:不要|别|禁止|不得|不能|不许|不可|请勿|勿)(?:再|去|直接|立即|擅自)?(?:实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启)/;
  const actionable = clauses
    .filter((clause) => !confirmationFirst.test(clause) && !negatedWrite.test(clause) && !deferredWrite.test(clause))
    .flatMap((clause) => clause.split(/(?:并且|并|且|然后|接着|随后|同时)(?=(?:请|帮我|直接|立即|开始|先|再|要|需要|必须)*(?:把|将|实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启))/));
  const writeAfterAgain = /再(?:请|帮我|直接|立即|开始|先|要|需要|必须)*(?:实现|开发|添加|新增|编写|创建|修改|改动|修复|编辑|保存|写入|发布|部署|提交|合并|推送|安装|重启)/;
  if (actionable.some((clause) =>
    writeAction.test(clause) || writeObject.test(clause) || writeAfterAgain.test(clause),
  )) return false;

  return clauses.some((part) => {
    const sentence = part.trim();
    if (!sentence || /[？?]/.test(sentence)) return false;
    if (/(?:是否|能否|能不能|可不可以|为什么|如何|怎么|是不是)/.test(sentence) || /(?:吗|呢)$/.test(sentence)) return false;
    if (/(?:不只读|不是只读|无需只读|不要暂停|别暂停|不要停止|别停止|不要取消|别取消)/.test(sentence)) return false;
    const readOnly = /(?:(?:只读|仅读)(?:$|(?:地)?(?:查看|检查|阅读|分析|调查|审查|调研|评估|核查|核对|审阅|评审|复核|文件|代码|仓库))|(?:本次|这次|本轮|全程|先|请)(?:先|用|以|进行)?只读模式|^只读模式$|仅(?:做|进行)?(?:查看|检查|阅读|分析|调查|审查|调研|评估|核查|核对|审阅|评审|复核)|只(?:看|查|检查|查看|分析|调查|审查|调研|评估|核查|核对|审阅|评审|复核)|(?:先|暂时|暂且|目前|这次|本轮)?(?:不|别|不要|不得|禁止|不能|不许|不可|勿)(?:再|去|直接|立即|擅自)?(?:修改|改动|改|动|写|编辑)(?:任何|全部|所有)?(?:代码|文件|仓库)|不做(?:任何)?(?:修改|改动|变更))/;
    const stop = /^(?:(?:请|麻烦|先|现在|立即|本次|这次|本轮)\s*)*(?:暂停|停止|取消|撤回)(?:(?:这项|这个|当前|本次|本轮|该)?(?:任务|工作|处理|执行|实现|修改|编码|运行|操作))?(?:一下|吧|了)?$|^(?:先)?(?:停下|停一下|算了)(?:吧|了)?$/;
    return readOnly.test(sentence) || stop.test(sentence);
  });
}

/** 处理 UserPromptSubmit，补注压缩上下文、记录输入并提醒边界持久化。 */
export function handleSessionContextGuard(input) {
  if (!input || typeof input !== 'object') return null;

  const sessionId = getSessionId(input);
  const prompt = extractPrompt(input);
  const turnId = getTurnId(input);
  const transcriptPath = getTranscriptPath(input);
  const readOnlyOrCancelled = isReadOnlyOrCancelled(prompt);
  const reminder = readOnlyOrCancelled ? '' : buildConstraintPersistReminder(prompt, sessionId);
  let stateResult;
  let computedStateResult;

  try {
    stateResult = updateSessionState(sessionId, (state) => {
      const contexts = [];
      let injectedWithoutAnchor = false;
      state.currentTurnReadOnlyOrCancelled = readOnlyOrCancelled;
      state.currentTurnAllowsChromeForeground = userExplicitlyAllowsForeground(prompt);
      state.currentTurnId = turnId;

      // 补注先于本轮记录，避免混入压缩后的输入。
      try {
        const inspected = inspectCompactionState(state, transcriptPath);
        const { scan } = inspected;
        let { effectiveLastInjected } = inspected;
        if (
          scan.ok && scan.count > 0 &&
          state.fallbackInjectedPendingNextPrompt === true &&
          state.pendingCompactionReinject !== true &&
          scan.count > effectiveLastInjected
        ) {
          state.lastInjectedCompactionCount = scan.count;
          effectiveLastInjected = scan.count;
        }
        const hasNewCompaction = scan.ok && scan.count > 0 && scan.count > effectiveLastInjected;
        const hasPending = state.pendingCompactionReinject === true;

        if (hasPending || hasNewCompaction) {
          injectedWithoutAnchor = !scan.ok || scan.count === 0;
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
      } catch {
        // 压缩检查失败时仍记录本轮判断。
      }

      recordUserPrompt(state, prompt, turnId);
      const alreadyReminded = Boolean(turnId && state.lastConstraintReminderTurnId === turnId);
      if (reminder && !alreadyReminded && turnId) state.lastConstraintReminderTurnId = turnId;
      state.fallbackInjectedPendingNextPrompt = injectedWithoutAnchor;
      state.sessionStartInjectedPendingNextPrompt = false;
      computedStateResult = { contexts, alreadyReminded };
      return computedStateResult;
    });
  } catch {
    // 状态读写失败时仍输出独立的边界提醒。
  }

  const result = stateResult ?? computedStateResult;
  const contexts = result?.contexts ?? [];
  if (reminder && !result?.alreadyReminded) contexts.push(reminder);
  return contexts.length ? buildHookContext('UserPromptSubmit', contexts.join('\n\n')) : null;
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
