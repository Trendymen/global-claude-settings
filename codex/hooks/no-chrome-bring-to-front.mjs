#!/usr/bin/env node
import { isDirectExecution } from './creatorframework-root.mjs';
import {
  buildPreToolUpdatedInput,
  extractToolName,
  getSessionId,
  readSessionState,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const CHROME_DEVTOOLS_TOOL_RE =
  /^(?:functions\.)?mcp__chrome[-_]devtools__(select_page|new_page)$/i;

const ALLOW_FOREGROUND_RE =
  /(?:带到前台|切到前台|拉到前台|置顶浏览器|前台打开|切过去给我看|打开给我看|bringToFront|bring\s+to\s+front)/i;

const FORBID_FOREGROUND_RE =
  /(?:别|不要|不用|禁止|不许|勿|never|don't|do\s+not|stop)\s*(?:再|把|强行|主动)?[^，。！？,\n]{0,16}(?:带到前台|切到前台|拉到前台|置顶|前台打开|切过去给我看|打开给我看|抢焦点|bringToFront|bring\s+to\s+front)/i;

// 去掉引用块和附带元数据，只保留用户本轮真实请求
function extractCleanUserRequest(rawInput) {
  if (typeof rawInput !== 'string') return '';
  let text = rawInput;

  const userStart = text.indexOf('<USER_REQUEST>');
  const userEnd = text.indexOf('</USER_REQUEST>');
  if (userStart !== -1 && userEnd > userStart) {
    text = text.slice(userStart + '<USER_REQUEST>'.length, userEnd);
  } else {
    text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/g, ' ');
    text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, ' ');
  }

  return text.replace(/\[引用:[^\]]*\]/g, ' ').trim();
}

function userExplicitlyAllowsForeground(lastUserInput) {
  const cleaned = extractCleanUserRequest(lastUserInput);
  if (!cleaned) return false;
  if (FORBID_FOREGROUND_RE.test(cleaned)) return false;
  return ALLOW_FOREGROUND_RE.test(cleaned);
}

function getToolInputObject(input) {
  const raw = input?.tool_input ?? input?.toolInput ?? input?.toolCall?.args;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/** 处理 PreToolUse，阻止 chrome-devtools 抢占前台焦点。 */
export function handleNoChromeBringToFront(input) {
  if (!input || typeof input !== 'object') return null;

  const toolName = extractToolName(input).trim();
  const match = toolName.match(CHROME_DEVTOOLS_TOOL_RE);
  if (!match) return null;

  const action = match[1].toLowerCase();
  const sessionId = getSessionId(input);
  const state = readSessionState(sessionId);
  const lastUserInput =
    typeof state.lastUserInput === 'string' && state.lastUserInput.trim()
      ? state.lastUserInput
      : typeof input.lastUserInput === 'string'
        ? input.lastUserInput
        : '';

  if (userExplicitlyAllowsForeground(lastUserInput)) {
    return null;
  }

  const toolInput = getToolInputObject(input);

  if (action === 'select_page' && toolInput.bringToFront !== false) {
    return buildPreToolUpdatedInput({
      ...toolInput,
      bringToFront: false,
    });
  }

  if (action === 'new_page' && toolInput.background !== true) {
    return buildPreToolUpdatedInput({
      ...toolInput,
      background: true,
    });
  }

  return null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    const output = handleNoChromeBringToFront(input);
    if (output) writeJson(output);
  } catch {
    // 输入异常时静默退出，不阻断浏览器工具调用
  }
}
