#!/usr/bin/env node
import { extractUserRequestText } from './lib/compaction-guard.mjs';
import {
  extractToolName,
  isDirectExecution,
  readStdinJson,
  writeJson,
} from './lib/hook-utils.mjs';

const ALLOW_FOREGROUND_RE =
  /(?:带到前台|切到前台|拉到前台|置顶浏览器|前台打开|切过去给我看|打开给我看|bringToFront|bring\s+to\s+front)/i;

const FORBID_FOREGROUND_RE =
  /(?:别|不要|不用|禁止|不许|勿|never|don't|do\s+not|stop)\s*(?:再|把|强行|主动)?[^，。！？,\n]{0,16}(?:带到前台|切到前台|拉到前台|置顶|前台打开|抢焦点|bringToFront|bring\s+to\s+front)/i;

function userExplicitlyAllowsForeground(lastUserInput) {
  const cleaned = extractUserRequestText(lastUserInput).replace(/\[引用:[^\]]*\]/g, ' ').trim();
  if (!cleaned) {
    return false;
  }
  if (FORBID_FOREGROUND_RE.test(cleaned)) {
    return false;
  }
  return ALLOW_FOREGROUND_RE.test(cleaned);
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
