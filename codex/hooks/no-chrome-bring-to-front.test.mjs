import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeSessionState } from './lib/hook-utils.mjs';
import {
  handleNoChromeBringToFront,
  userExplicitlyAllowsForeground,
} from './no-chrome-bring-to-front.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';

const HOOK_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'no-chrome-bring-to-front.mjs',
);

function withTempStateDir(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-chrome-focus-'));
  const stateDir = path.join(root, 'hook-state');
  const prev = process.env.CODEX_HOOK_STATE_DIR;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  try {
    return fn(stateDir);
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

function runHookCli(payload, stateDir) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, CODEX_HOOK_STATE_DIR: stateDir },
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return res.stdout;
}

test('未要求切前台时，强制改写 select_page（含下划线变体）与 new_page 为后台参数', () => {
  withTempStateDir(() => {
    writeSessionState('sess-chrome-1', { lastUserInput: '帮我测一下弹窗布局' });

    const selectRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-1',
      tool_name: 'mcp__chrome-devtools__select_page',
      tool_input: { pageId: 2, bringToFront: true },
    });
    assert.deepEqual(selectRes, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { pageId: 2, bringToFront: false },
      },
    });

    const underscoreSelectRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-1',
      tool_name: 'mcp__chrome_devtools__select_page',
      tool_input: { pageId: 2, bringToFront: true },
    });
    assert.deepEqual(underscoreSelectRes, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { pageId: 2, bringToFront: false },
      },
    });

    const missingFlagSelect = handleNoChromeBringToFront({
      session_id: 'sess-chrome-1',
      tool_name: 'mcp__chrome-devtools__select_page',
      tool_input: { pageId: 3 },
    });
    assert.deepEqual(missingFlagSelect, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { pageId: 3, bringToFront: false },
      },
    });

    const newPageRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-1',
      tool_name: 'mcp__chrome-devtools__new_page',
      tool_input: { url: 'http://localhost:7456/' },
    });
    assert.deepEqual(newPageRes, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { url: 'http://localhost:7456/', background: true },
      },
    });

    const underscoreNewPageRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-1',
      tool_name: 'mcp__chrome_devtools__new_page',
      tool_input: { url: 'http://localhost:7456/', background: false },
    });
    assert.deepEqual(underscoreNewPageRes, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { url: 'http://localhost:7456/', background: true },
      },
    });
  });
});

test('已设为后台或用户明确要求切前台时返回 null；否定句仍强制后台', () => {
  withTempStateDir(() => {
    writeSessionState('sess-chrome-2', { lastUserInput: '帮我测一下弹窗' });

    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-chrome-2',
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: false },
      }),
      null,
    );

    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-chrome-2',
        tool_name: 'mcp__chrome-devtools__new_page',
        tool_input: { url: 'http://localhost:7456/', background: true },
      }),
      null,
    );

    // 用户明确要求切到前台
    handleSessionContextGuard({ session_id: 'sess-chrome-allow', turn_id: 'turn-allow', prompt: '请把页面切到前台给我看' });
    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-chrome-allow',
        turn_id: 'turn-allow',
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: true },
      }),
      null,
    );

    // 否定句“别切到前台 / 别打开给我看 / 不要切过去给我看”均强制后台
    for (const [sessionId, prompt] of [
      ['sess-chrome-forbid-1', '别切到前台，后台测完就行'],
      ['sess-chrome-forbid-2', '别打开给我看，后台打开就行'],
      ['sess-chrome-forbid-3', '不要切过去给我看'],
    ]) {
      writeSessionState(sessionId, { lastUserInput: prompt });
      const forbidRes = handleNoChromeBringToFront({
        session_id: sessionId,
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: true },
      });
      assert.deepEqual(
        forbidRes,
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { pageId: 2, bringToFront: false },
          },
        },
        `否定句应强制后台: ${prompt}`,
      );
    }

    // 引用块提到 bringToFront 不误放行
    writeSessionState('sess-chrome-quote', {
      lastUserInput: '帮我修这个代码 [引用: select_page({ bringToFront: true })]',
    });
    const quoteRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-quote',
      tool_name: 'mcp__chrome-devtools__select_page',
      tool_input: { pageId: 2, bringToFront: true },
    });
    assert.equal(quoteRes?.hookSpecificOutput?.updatedInput?.bringToFront, false);
  });
});

test('仅本轮明确肯定请求可切前台，引用、问题、否定与撤销均不得放行', () => {
  withTempStateDir(() => {
    const sessionId = 'sess-current-request';
    const toolInput = {
      session_id: sessionId,
      turn_id: 'current',
      tool_name: 'mcp__chrome-devtools__select_page',
      tool_input: { pageId: 1, bringToFront: true },
    };
    for (const prompt of [
      '切到前台',
      '请在前台打开页面',
      '请将浏览器调到前台',
      '请将当前页面显示到前台',
      '请打开网页并切到前台',
      '请把页面切到前台，帮我检查取消按钮样式',
      'Please bring this tab to the front',
      'Please bring Chrome to the front',
    ]) {
      handleSessionContextGuard({ session_id: sessionId, turn_id: 'current', prompt });
      assert.equal(handleNoChromeBringToFront(toolInput), null, prompt);
      assert.equal(handleNoChromeBringToFront({ ...toolInput, turn_id: 'other' })?.hookSpecificOutput?.updatedInput?.bringToFront, false);
      const { turn_id: _, ...withoutTurnId } = toolInput;
      assert.equal(handleNoChromeBringToFront(withoutTurnId)?.hookSpecificOutput?.updatedInput?.bringToFront, false);
    }
    for (const prompt of [
      '配置里写了 bringToFront: true，检查代码',
      '请把规则中的切到前台改为后台',
      '规则引用：“请把页面切到前台”',
      '```txt\n请把页面切到前台\n未闭合代码块示例',
      '把页面切到前台吗？',
      '切到前台好不好',
      '能否把页面切到前台',
      '不要把页面切到前台',
      '请不要把浏览器放到前台',
      '请不要切换到前台',
      '请勿将页面调到前台',
      '请不要在前台打开页面',
      '请检查打开网页会抢前台的问题',
      '请检查打开页面会不会切到前台',
      '打开网页会自动切到前台，帮我排查一下',
      '打开页面后 Chrome 自动跳到前台，请修复',
      '请打开链接时避免切到前台',
      '请打开页面但不能切到前台',
      '请打开网页但不切到前台',
      '请打开网页时避免切到前台',
      '打开页面会不会切到前台',
      '打开页面会切到前台吗',
      '把页面切到前台吗',
      '请检查把页面切到前台的实现',
      'Please do not bring the browser to the front',
      '请把页面切到前台，算了，取消这个请求',
      '请把页面切到前台，还是不用了',
      '取消切到前台',
      '只是查看页面',
    ]) {
      handleSessionContextGuard({ session_id: sessionId, turn_id: 'current', prompt });
      assert.equal(handleNoChromeBringToFront(toolInput)?.hookSpecificOutput?.updatedInput?.bringToFront, false, prompt);
    }

    // 重复失配后缀必须保持线性耗时，不得触发指数级回溯
    const adversarial = `切到前台${'给我看一下'.repeat(40)}x`;
    const t0 = performance.now();
    assert.equal(userExplicitlyAllowsForeground(adversarial), false);
    assert.equal(userExplicitlyAllowsForeground(`取消${' '.repeat(5000)}x`), false);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `预期线性耗时 <50ms，实际 ${elapsedMs.toFixed(2)}ms`);
    writeSessionState(sessionId, { lastUserInput: '请把页面切到前台' });
    assert.equal(handleNoChromeBringToFront(toolInput)?.hookSpecificOutput?.updatedInput?.bringToFront, false);
    assert.equal(handleNoChromeBringToFront({ ...toolInput, session_id: '', lastUserInput: '请把页面切到前台' })?.hookSpecificOutput?.updatedInput?.bringToFront, false);
  });
});

test('非目标工具放行；CLI 端到端放行静默空 stdout、改参输出规范 JSON', () => {
  withTempStateDir((stateDir) => {
    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-other',
        tool_name: 'mcp__chrome-devtools__evaluate_script',
        tool_input: { pageId: 2, function: '() => 1' },
      }),
      null,
    );
    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-other',
        tool_name: 'mcp__ben-cocos-mcp__select_page',
        tool_input: { pageId: 2, bringToFront: true },
      }),
      null,
    );

    // 畸形 tool_input（null / 数组 / 字符串）安全兜底为空对象并强制后台，review_only 照常改参
    for (const badInput of [null, ['unexpected'], 'unexpected']) {
      assert.deepEqual(
        handleNoChromeBringToFront({
          session_id: 'sess-malformed',
          tool_name: 'mcp__chrome-devtools__select_page',
          tool_input: badInput,
          review_only: true,
        }),
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { bringToFront: false },
          },
        },
      );
      assert.deepEqual(
        handleNoChromeBringToFront({
          session_id: 'sess-malformed',
          tool_name: 'mcp__chrome-devtools__new_page',
          tool_input: badInput,
          review_only: true,
        }),
        {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { background: true },
          },
        },
      );
    }

    const rewrittenOut = runHookCli(
      {
        session_id: 'sess-cli-chrome',
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: true },
      },
      stateDir,
    );
    assert.deepEqual(JSON.parse(rewrittenOut), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { pageId: 2, bringToFront: false },
      },
    });

    const silentOut = runHookCli(
      {
        session_id: 'sess-cli-chrome',
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: false },
      },
      stateDir,
    );
    assert.equal(silentOut, '', '无需改写时 stdout 必须为空，绝不单独输出 allow');

    assert.equal(runHookCli('', stateDir), '');
    assert.equal(runHookCli('{invalid', stateDir), '');
  });
});
