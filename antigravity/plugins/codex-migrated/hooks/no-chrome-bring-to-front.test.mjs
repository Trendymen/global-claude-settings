import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.join(__dirname, 'no-chrome-bring-to-front.mjs');

function runHook(payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('select_page 传 bringToFront=true 或缺省时，强制 overwrite 为 bringToFront=false', () => {
  const withTrue = runHook({
    lastUserInput: '帮我测一下弹窗',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: true },
      },
    },
  });
  assert.deepEqual(withTrue, {
    decision: 'allow',
    overwrite: {
      Arguments: { pageId: 7, bringToFront: false },
    },
  });

  const withoutFlag = runHook({
    lastUserInput: '帮我测一下弹窗',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7 },
      },
    },
  });
  assert.deepEqual(withoutFlag, {
    decision: 'allow',
    overwrite: {
      Arguments: { pageId: 7, bringToFront: false },
    },
  });
});

test('select_page 已显式传 bringToFront=false 时直接放行且不改写', () => {
  const res = runHook({
    lastUserInput: '帮我测一下弹窗',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: false },
      },
    },
  });
  assert.deepEqual(res, { decision: 'allow' });
});

test('new_page 缺省或 background=false 时强制 overwrite 为 background=true', () => {
  const withoutFlag = runHook({
    lastUserInput: '打开页面检查下',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'new_page',
        Arguments: { url: 'http://localhost:7456/' },
      },
    },
  });
  assert.deepEqual(withoutFlag, {
    decision: 'allow',
    overwrite: {
      Arguments: { url: 'http://localhost:7456/', background: true },
    },
  });

  const alreadyBg = runHook({
    lastUserInput: '打开页面检查下',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'new_page',
        Arguments: { url: 'http://localhost:7456/', background: true },
      },
    },
  });
  assert.deepEqual(alreadyBg, { decision: 'allow' });
});

test('用户明确要求切到前台时放行；否定句禁止带到前台时仍强制拦截', () => {
  const allowed = runHook({
    lastUserInput: '帮我把浏览器切到前台给我看下',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: true },
      },
    },
  });
  assert.deepEqual(allowed, { decision: 'allow' });

  const negated = runHook({
    lastUserInput: '怎么让 select_page 别再强行带到前台了',
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: true },
      },
    },
  });
  assert.deepEqual(negated, {
    decision: 'allow',
    overwrite: {
      Arguments: { pageId: 7, bringToFront: false },
    },
  });
});

test('非 chrome-devtools 工具、其他 MCP 服务及非法输入均直接放行', () => {
  const otherTool = runHook({
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'evaluate_script',
        Arguments: { pageId: 7, function: '() => 1' },
      },
    },
  });
  assert.deepEqual(otherTool, { decision: 'allow' });

  const otherServer = runHook({
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_ben-cocos-mcp',
        ToolName: 'select_page',
        Arguments: { pageId: 1, bringToFront: true },
      },
    },
  });
  assert.deepEqual(otherServer, { decision: 'allow' });

  assert.equal(runHook('').decision, 'allow');
  assert.equal(runHook('{invalid').decision, 'allow');
});

test('引用或 <ADDITIONAL_METADATA> 提及 bringToFront 不得误放行前台抢焦点', () => {
  const wrappedWithQuote = [
    '<USER_REQUEST>',
    '@[Quote] 帮我检查这个脚本逻辑',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'select_page({ bringToFront: true })',
    '</ADDITIONAL_METADATA>',
  ].join('\n');

  const res = runHook({
    lastUserInput: wrappedWithQuote,
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: true },
      },
    },
  });
  assert.deepEqual(res, {
    decision: 'allow',
    overwrite: {
      Arguments: { pageId: 7, bringToFront: false },
    },
  });
});
