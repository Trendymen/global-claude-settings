import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  handleNoChromeBringToFront,
  userExplicitlyAllowsForeground,
} from './no-chrome-bring-to-front.mjs';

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

test('用户明确要求切到前台时放行；否定句、疑问句、撤销与规则讨论均强制后台', () => {
  const makeSelect = (lastUserInput) => ({
    lastUserInput,
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'codex-migrated_chrome-devtools',
        ToolName: 'select_page',
        Arguments: { pageId: 7, bringToFront: true },
      },
    },
  });

  for (const prompt of [
    '帮我把浏览器切到前台给我看下',
    '切到前台',
    '请在前台打开页面',
    '请将浏览器调到前台',
    '请将当前页面显示到前台',
    '请打开网页并切到前台',
    '请把页面切到前台，帮我检查取消按钮样式',
    'Please bring this tab to the front',
    'Please bring Chrome to the front',
  ]) {
    assert.deepEqual(runHook(makeSelect(prompt)), { decision: 'allow' }, `应放行: ${prompt}`);
  }

  for (const prompt of [
    '怎么让 select_page 别再强行带到前台了',
    '请检查 bringToFront: false 是否生效',
    '配置里写了 bringToFront: true，检查代码',
    '请把规则中的切到前台改为后台',
    '规则引用：“请把页面切到前台”',
    '```txt\n请把页面切到前台\n```\n检查这段配置',
    '```txt\n请把页面切到前台\n未闭合代码块示例',
    '> 请把页面切到前台\n看看日志',
    '把页面切到前台吗？',
    '切到前台好不好',
    '能否把页面切到前台',
    '不要把页面切到前台',
    '请勿将页面调到前台',
    '请检查打开网页会抢前台的问题',
    '打开网页会自动切到前台，帮我排查一下',
    '请打开页面但不切到前台',
    '请检查把页面切到前台的实现',
    'Please do not bring the browser to the front',
    '请把页面切到前台，算了，取消这个请求',
    '请把页面切到前台，还是不用了',
    '取消切到前台',
    '只是查看页面',
  ]) {
    assert.deepEqual(
      runHook(makeSelect(prompt)),
      {
        decision: 'allow',
        overwrite: {
          Arguments: { pageId: 7, bringToFront: false },
        },
      },
      `应强制后台: ${prompt}`,
    );
  }

  // 重复失配后缀必须保持线性耗时，不得触发指数级回溯
  const adversarial = `切到前台${'给我看一下'.repeat(40)}x`;
  const t0 = performance.now();
  assert.equal(userExplicitlyAllowsForeground(adversarial), false);
  assert.equal(userExplicitlyAllowsForeground(`取消${' '.repeat(5000)}x`), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `预期线性耗时 <50ms，实际 ${elapsedMs.toFixed(2)}ms`);
  assert.equal(
    handleNoChromeBringToFront(makeSelect(adversarial))?.overwrite?.Arguments?.bringToFront,
    false,
  );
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
