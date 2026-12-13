import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatDisplayConstraintsPath, readSessionState } from './lib/hook-utils.mjs';
import { shouldPromptConstraintPersistence } from './lib/compaction-guard.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';

const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUARD_SCRIPT = path.join(HOOKS_DIR, 'session-context-guard.mjs');

function withTempStateEnv(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-hook-guard-'));
  const stateDir = path.join(root, 'hook-state');
  const constraintsDir = path.join(root, 'session-constraints');
  const prevStateDir = process.env.CODEX_HOOK_STATE_DIR;
  const prevConstraintsDir = process.env.CODEX_CONSTRAINTS_DIR;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  process.env.CODEX_CONSTRAINTS_DIR = constraintsDir;
  try {
    return fn({ root, stateDir, constraintsDir });
  } finally {
    if (prevStateDir === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = prevStateDir;
    if (prevConstraintsDir === undefined) delete process.env.CODEX_CONSTRAINTS_DIR;
    else process.env.CODEX_CONSTRAINTS_DIR = prevConstraintsDir;
    rmSync(root, { recursive: true, force: true });
  }
}

test('formatDisplayConstraintsPath: 默认路径折叠为 ~/.codex/session-constraints/<safeId>.md，隔离目录原样返回', () => {
  const prevConstraintsDir = process.env.CODEX_CONSTRAINTS_DIR;
  try {
    delete process.env.CODEX_CONSTRAINTS_DIR;
    assert.equal(
      formatDisplayConstraintsPath('sess/guard:01'),
      '~/.codex/session-constraints/sess_guard_01.md',
    );
    process.env.CODEX_CONSTRAINTS_DIR = path.join(tmpdir(), 'custom-constraints');
    assert.equal(
      formatDisplayConstraintsPath('sess/guard:01'),
      path.join(path.resolve(process.env.CODEX_CONSTRAINTS_DIR), 'sess_guard_01.md'),
    );
  } finally {
    if (prevConstraintsDir === undefined) delete process.env.CODEX_CONSTRAINTS_DIR;
    else process.env.CODEX_CONSTRAINTS_DIR = prevConstraintsDir;
  }
});

test('shouldPromptConstraintPersistence: 命中高信号边界指令且不误报普通问句', () => {
  assert.equal(shouldPromptConstraintPersistence('本会话放行单测，不要动上一阶段提交'), true);
  assert.equal(shouldPromptConstraintPersistence('以后提交信息都不要提阶段进度'), true);
  assert.equal(shouldPromptConstraintPersistence('本阶段起点 SHA 从 a1b2c3d 开始，之前的提交不要合并'), true);
  assert.equal(shouldPromptConstraintPersistence('for this session skip worktree'), true);

  assert.equal(shouldPromptConstraintPersistence('为什么这里不能放行单测？'), false);
  assert.equal(shouldPromptConstraintPersistence('本会话可以放行单测吗？'), false);
  assert.equal(shouldPromptConstraintPersistence('如果这次放行单测，好不好？'), false);
  assert.equal(shouldPromptConstraintPersistence('请帮我查看一下 git status'), false);
  assert.equal(shouldPromptConstraintPersistence(''), false);
});

test('handleSessionContextGuard: 双重目录隔离下高信号边界触发提醒且普通问句静默', () => {
  withTempStateEnv(({ constraintsDir }) => {
    const hit = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess/guard:01',
      turn_id: 'turn-1',
      prompt: '本会话放行单测，不要动上一阶段提交',
    });
    assert.equal(hit?.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(hit.hookSpecificOutput.additionalContext, /\[会话边界持久化提醒\]/);
    assert.ok(
      hit.hookSpecificOutput.additionalContext.includes(
        path.join(constraintsDir, 'sess_guard_01.md'),
      ),
    );

    const miss = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess/guard:01',
      turn_id: 'turn-2',
      prompt: '为什么这里不能放行单测？',
    });
    assert.equal(miss, null);
  });
});

test('handleSessionContextGuard: 持久化 lastUserInput 与 userPrompts 供下游钩子读取', () => {
  withTempStateEnv(() => {
    const prompt1 = '帮我打开 Chrome 检查页面布局';
    const r1 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess-input-01',
      turn_id: 'turn-1',
      prompt: prompt1,
    });
    assert.equal(r1, null);

    const state1 = readSessionState('sess-input-01');
    assert.equal(state1.lastUserInput, prompt1);
    assert.equal(state1.userPrompts.length, 1);
    assert.equal(state1.userPrompts[0].text, prompt1);

    const prompt2 = '把这个页面切到前台给我看';
    handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess-input-01',
      turn_id: 'turn-2',
      prompt: prompt2,
    });

    const state2 = readSessionState('sess-input-01');
    assert.equal(state2.lastUserInput, prompt2);
    assert.equal(state2.userPrompts.length, 2);
    assert.equal(state2.userPrompts[1].text, prompt2);
  });
});

test('CLI 入口: 普通提示静默无输出，高信号提示输出规范 JSON', () => {
  withTempStateEnv(({ stateDir, constraintsDir }) => {
    const env = {
      ...process.env,
      CODEX_HOOK_STATE_DIR: stateDir,
      CODEX_CONSTRAINTS_DIR: constraintsDir,
    };

    const silentOut = execFileSync(process.execPath, [GUARD_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-cli-guard',
        turn_id: 'turn-1',
        prompt: '为什么这里不能放行单测？',
      }),
      encoding: 'utf8',
      env,
    });
    assert.equal(silentOut, '', '无提醒时 stdout 必须完全为空');

    const hitOut = execFileSync(process.execPath, [GUARD_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-cli-guard',
        turn_id: 'turn-2',
        prompt: '本会话放行单测，不要动上一阶段提交',
      }),
      encoding: 'utf8',
      env,
    });
    const parsed = JSON.parse(hitOut);
    assert.equal(parsed?.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(parsed.hookSpecificOutput.additionalContext, /\[会话边界持久化提醒\]/);
  });
});
