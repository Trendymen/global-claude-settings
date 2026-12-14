#!/usr/bin/env node
import { extractUserRequestText } from './lib/compaction-guard.mjs';
import {
  extractToolName,
  isDirectExecution,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const ALLOW_FOREGROUND_RE =
  /^(?:(?:请|麻烦|帮我|现在|这次|本次|本轮|直接|先|立刻|立即|给我)\s*){0,4}(?:(?:(?:把|将)\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|标签页|标签|窗口)\s*)?(?:切换|切|带|拉|调|放|移|置|显示|展示)\s*(?:到|至|在|去|于)\s*前台|(?:在)?前台\s*(?:打开|显示|展示)\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)?|打开\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)\s*(?:到|至|在|去|于)\s*前台)(?:\s*(?:(?:给我|让我)?(?:看一下|看看|看下|看)|一下))?(?:\s*(?:吧|即可|就行))?$/i;
const ALLOW_ENGLISH_FOREGROUND_RE =
  /^(?:please\s+)?(?:bring|move|show|open)\s+(?:(?:this|the|current|my)\s+)?(?:(?:current|chrome|browser)\s+)?(?:chrome|browser|page|tab|window|link)\s+(?:to|in)\s+(?:the\s+)?front(?:\s+please)?$/i;
const ALLOW_OPEN_THEN_FOREGROUND_RE =
  /^(?:(?:请|麻烦|帮我|现在|这次|本次|本轮|直接|先|立刻|立即|给我)\s*){0,4}打开\s*(?:(?:当前|这个|该|指定|目标|此|我的)\s*)?(?:Chrome(?:浏览器)?|浏览器|网页|页面|链接|标签页|标签|窗口)\s*(?:并|然后)\s*(?:切换|切|带|拉|调|放|移|置|显示|展示)\s*(?:到|至|在|去|于)\s*前台(?:\s*(?:(?:给我|让我)?(?:看一下|看看|看下|看)|一下))?(?:\s*(?:吧|即可|就行))?$/i;

const FORBID_FOREGROUND_RE =
  /(?:别|不要|不用|禁止|不许|不得|不可|勿|never|don't|do\s+not|stop)[^，,。；;！!\n]{0,60}(?:前台|抢焦点|bringToFront|\bfront\b)/i;
const STANDALONE_REVOKE_CLAUSE_RE =
  /^(?:(?:还是|先|那就|那就先|我|麻烦|请)\s*){0,2}(?:算了|不用了|不要了|取消(?:吧|了|掉)?|撤销(?:吧|了)?|撤回(?:吧|了)?|never\s*mind|cancel(?:\s+(?:it|that|this))?|revoke(?:\s+(?:it|that|this))?)$/i;
const TARGETED_REVOKE_CLAUSE_RE =
  /(?:取消|撤销|撤回|cancel|revoke)\s{0,4}(?:(?:这个|该|刚才(?:的)?|前面(?:的)?|上面(?:的)?|上次(?:的)?|此|the|this|that|my)\s{0,4})?(?:请求|操作|指令|动作|切(?:换)?(?:到)?前台|前台(?:切换|打开|显示)|request|action|command|foreground)/i;

// 去掉元数据、代码块、引用和引号，只保留用户本轮真实请求
export function extractCleanUserRequest(rawInput) {
  const base = extractUserRequestText(rawInput);
  if (!base) return '';
  return base
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/`[^`]*`|\[引用:[^\]]*\]|“[^”]*”|‘[^’]*’|"[^"]*"/g, ' ')
    .trim();
}

function hasRevokeClause(cleaned) {
  return cleaned.split(/[。；;！!，,\n]/).some((part) => {
    const clause = part.trim();
    if (!clause) return false;
    return STANDALONE_REVOKE_CLAUSE_RE.test(clause) || TARGETED_REVOKE_CLAUSE_RE.test(clause);
  });
}

/** 判断本轮用户输入是否明确要求将浏览器切到前台。 */
export function userExplicitlyAllowsForeground(lastUserInput) {
  const cleaned = extractCleanUserRequest(lastUserInput);
  if (!cleaned) return false;
  if (FORBID_FOREGROUND_RE.test(cleaned)) return false;
  if (hasRevokeClause(cleaned)) return false;
  return cleaned.split(/[。；;！!\n]/).some((part) => {
    const sentence = part.trim();
    if (!sentence || /[？?]/.test(sentence)) return false;
    if (/(?:是否|能否|能不能|可不可以|可以吗|行吗|行不行|好不好|为什么|如何|怎么|是不是|是什么)/.test(sentence)) {
      return false;
    }
    return sentence.split(/[，,]/).some((clause) => {
      if (
        /(?:配置|规则|文档|代码|参数|字段|选项|示例|引用|字符串|文本)(?:文件|说明|内容|设置)?(?:中|里|上|写|显示|提及|包含|要求|为).{0,30}(?:前台|bring\s+to\s+front)/i.test(
          clause,
        )
      ) {
        return false;
      }
      if (/(?:前台|\bfront\b)(?:的|这类|相关的)(?:问题|原因|现象|行为|故障|实现|代码|规则|设置|配置)/i.test(clause)) {
        return false;
      }
      const request = clause.trim();
      return (
        ALLOW_FOREGROUND_RE.test(request) ||
        ALLOW_ENGLISH_FOREGROUND_RE.test(request) ||
        ALLOW_OPEN_THEN_FOREGROUND_RE.test(request)
      );
    });
  });
}

function getToolArgs(input) {
  const args = input?.toolCall?.args ?? input?.toolInput ?? input?.tool_input ?? input?.args;
  return args && typeof args === 'object' ? args : {};
}

export function handleNoChromeBringToFront(input) {
  if (!input || typeof input !== 'object') {
    return { decision: 'allow' };
  }

  if (extractToolName(input) !== 'call_mcp_tool') {
    return { decision: 'allow' };
  }

  const args = getToolArgs(input);
  const serverName = String(args.ServerName ?? args.serverName ?? '').toLowerCase();
  if (!serverName.includes('chrome-devtools')) {
    return { decision: 'allow' };
  }

  if (userExplicitlyAllowsForeground(input.lastUserInput)) {
    return { decision: 'allow' };
  }

  const mcpToolName = String(args.ToolName ?? args.toolName ?? '');
  const argumentsKey = Object.prototype.hasOwnProperty.call(args, 'arguments')
    ? 'arguments'
    : 'Arguments';
  const rawMcpArgs = args[argumentsKey];
  const mcpArgs =
    rawMcpArgs && typeof rawMcpArgs === 'object' && !Array.isArray(rawMcpArgs)
      ? rawMcpArgs
      : {};

  if (mcpToolName === 'select_page' && mcpArgs.bringToFront !== false) {
    return {
      decision: 'allow',
      overwrite: {
        [argumentsKey]: {
          ...mcpArgs,
          bringToFront: false,
        },
      },
    };
  }

  if (mcpToolName === 'new_page' && mcpArgs.background !== true) {
    return {
      decision: 'allow',
      overwrite: {
        [argumentsKey]: {
          ...mcpArgs,
          background: true,
        },
      },
    };
  }

  return { decision: 'allow' };
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    writeJson(handleNoChromeBringToFront(input));
  } catch {
    writeJson({ decision: 'allow' });
  }
}
