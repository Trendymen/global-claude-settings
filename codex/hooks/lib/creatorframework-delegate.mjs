import {
  getHookCwd,
  isCreatorFrameworkWorkspace,
  loadCreatorFrameworkRoot,
  parseDelegateJsonOutput,
  runCreatorFrameworkDelegate,
} from '../creatorframework-root.mjs';
import { buildHookContext, readStdinJson, writeJson } from './hook-utils.mjs';

/** 只向当前项目的私有脚本发送事件。 */
export function delegateProjectEvent(event, input, fallback, options = {}) {
  const result = runCreatorFrameworkDelegate({ ...options, input, args: ['--event=' + event] });
  if (result.delegated && result.status === 0) return parseDelegateJsonOutput(result.stdout);
  if (!fallback) return null;
  const root = loadCreatorFrameworkRoot(options);
  const cwd = options.cwd ?? getHookCwd(input);
  return root && isCreatorFrameworkWorkspace(cwd, root, options)
    ? { systemMessage: fallback(root) }
    : null;
}

/** 合并同一事件的界面提示与模型上下文。 */
export function combineNotices(eventName, ...outputs) {
  const messages = outputs.map((o) => o?.systemMessage).filter(Boolean);
  const contexts = outputs.map((o) => o?.hookSpecificOutput?.additionalContext).filter(Boolean);
  if (!messages.length && !contexts.length) return null;
  return {
    ...(messages.length ? { systemMessage: messages.join('\n') } : {}),
    ...(contexts.length ? buildHookContext(eventName, contexts.join('\n\n')) : {}),
  };
}

/** 单项失败时保留其他检查结果，诊断不含输入。 */
export function checkIndependently(check) {
  try {
    return check();
  } catch {
    return { systemMessage: '有一项 Hook 检查未能完成，请核对相关状态。' };
  }
}

export function runCommandHook(handler) {
  const input = readStdinJson();
  if (!input || Array.isArray(input) || typeof input !== 'object') return;
  const output = checkIndependently(() => handler(input));
  if (output) writeJson(output);
}
