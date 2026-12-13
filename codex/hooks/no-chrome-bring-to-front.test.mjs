import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeSessionState } from './lib/hook-utils.mjs';
import { handleNoChromeBringToFront } from './no-chrome-bring-to-front.mjs';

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
    writeSessionState('sess-chrome-allow', { lastUserInput: '请把页面切到前台给我看' });
    assert.equal(
      handleNoChromeBringToFront({
        session_id: 'sess-chrome-allow',
        tool_name: 'mcp__chrome-devtools__select_page',
        tool_input: { pageId: 2, bringToFront: true },
      }),
      null,
    );

    // 否定句“别切到前台”仍强制后台
    writeSessionState('sess-chrome-forbid', { lastUserInput: '别切到前台，后台测完就行' });
    const forbidRes = handleNoChromeBringToFront({
      session_id: 'sess-chrome-forbid',
      tool_name: 'mcp__chrome-devtools__select_page',
      tool_input: { pageId: 2, bringToFront: true },
    });
    assert.deepEqual(forbidRes, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { pageId: 2, bringToFront: false },
      },
    });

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
