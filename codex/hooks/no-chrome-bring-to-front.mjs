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
  /^(?:(?:请|麻烦|帮我|现在|这次|本次|本轮|直接|先|立刻|立即|给我)\s*)*(?:(?:(?:把|将)\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|标签页|标签|窗口)\s*)?(?:切换|切|带|拉|调|放|移|置|显示|展示)\s*(?:到|至|在|去|于)\s*前台|(?:在)?前台\s*(?:打开|显示|展示)\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)?|打开\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)\s*(?:到|至|在|去|于)\s*前台)(?:\s*(?:给我看|给我看看|让我看一下|让我看看|看一下|看看|吧|即可|就行|一下))*$/i;
const ALLOW_ENGLISH_FOREGROUND_RE =
  /^(?:please\s+)?(?:bring|move|show|open)\s+(?:(?:this|the|current|my)\s+)?(?:(?:current|browser)\s+)?(?:browser|page|tab|window|link)\s+(?:to|in)\s+(?:the\s+)?front(?:\s+please)?$/i;
const ALLOW_OPEN_THEN_FOREGROUND_RE =
  /^(?:(?:请|麻烦|帮我|现在|这次|本次|本轮|直接|先|立刻|立即|给我)\s*)*打开\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)\s*(?:并|然后)\s*(?:切换|切|带|拉|调|放|移|置|显示|展示)\s*(?:到|至|在|去|于)\s*前台(?:\s*(?:给我看|给我看看|让我看一下|让我看看|看一下|看看|吧|即可|就行|一下))*$/i;

const FORBID_FOREGROUND_RE =
  /(?:别|不要|不用|禁止|不许|不得|不可|勿|never|don't|do\s+not|stop)[^，,。；;！!\n]{0,60}(?:前台|抢焦点|bringToFront|\bfront\b)/i;

// 去掉引用块和附带元数据，只保留用户本轮真实请求
export function extractCleanUserRequest(rawInput) {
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

  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/`[^`]*`|\[引用:[^\]]*\]|“[^”]*”|‘[^’]*’|"[^"]*"/g, ' ')
    .trim();
}

export function userExplicitlyAllowsForeground(prompt) {
  const cleaned = extractCleanUserRequest(prompt);
  if (!cleaned) return false;
  if (FORBID_FOREGROUND_RE.test(cleaned)) return false;
  if (/(?:取消|撤销|撤回|算了|不(?:要|用)了|cancel|revoke|never\s*mind)/i.test(cleaned)) return false;
  return cleaned.split(/[。；;！!\n]/).some((part) => {
    const sentence = part.trim();
    if (!sentence || /[？?]/.test(sentence)) return false;
    if (/(?:是否|能否|能不能|可不可以|可以吗|行吗|行不行|好不好|为什么|如何|怎么|是不是|是什么)/.test(sentence)) return false;
    return sentence.split(/[，,]/).some((clause) => {
      if (/(?:配置|规则|文档|代码|参数|字段|选项|示例|引用|字符串|文本)(?:文件|说明|内容|设置)?(?:中|里|上|写|显示|提及|包含|要求|为).{0,30}(?:前台|bring\s+to\s+front)/i.test(clause)) return false;
      if (/(?:前台|\bfront\b)(?:的|这类|相关的)(?:问题|原因|现象|行为|故障|实现|代码|规则|设置|配置)/i.test(clause)) return false;
      const request = clause.trim();
      return ALLOW_FOREGROUND_RE.test(request) || ALLOW_ENGLISH_FOREGROUND_RE.test(request) ||
        ALLOW_OPEN_THEN_FOREGROUND_RE.test(request);
    });
  });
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
  const rawTurnId = input.turn_id ?? input.turnId;
  const turnId = typeof rawTurnId === 'string' || typeof rawTurnId === 'number'
    ? String(rawTurnId).trim()
    : '';
  if (
    state.currentTurnAllowsChromeForeground === true &&
    turnId && turnId === state.currentTurnId
  ) {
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
