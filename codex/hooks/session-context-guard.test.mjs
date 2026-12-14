import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatDisplayConstraintsPath, readSessionState, writeSessionState } from './lib/hook-utils.mjs';
import { shouldPromptConstraintPersistence } from './lib/compaction-guard.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';
import { handleStop } from './stop-guard.mjs';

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

test('handleSessionContextGuard: 清理旧原话，只保留本轮判断及必要约束', () => {
  withTempStateEnv(() => {
    writeSessionState('sess-input-01', { lastUserInput: '历史原文', userPrompts: [{ text: '历史普通输入' }] });
    const prompt1 = '帮我打开 Chrome 检查页面布局';
    const r1 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess-input-01',
      turn_id: 'turn-1',
      prompt: prompt1,
    });
    assert.equal(r1, null);

    const state1 = readSessionState('sess-input-01');
    assert.equal(state1.lastUserInput, undefined);
    assert.equal(state1.userPrompts.length, 2);
    assert.equal(state1.userPrompts[0].text, undefined);
    assert.equal(state1.userPrompts[1].text, undefined);
    assert.equal(state1.currentTurnAllowsChromeForeground, false);

    const prompt2 = '把这个页面切到前台给我看';
    handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'sess-input-01',
      turn_id: 'turn-2',
      prompt: prompt2,
    });

    const state2 = readSessionState('sess-input-01');
    assert.equal(state2.lastUserInput, undefined);
    assert.equal(state2.userPrompts.length, 3);
    assert.equal(state2.userPrompts[2].text, undefined);
    assert.equal(state2.currentTurnAllowsChromeForeground, true);
    assert.equal(state2.currentTurnReadOnlyOrCancelled, false);
    assert.equal(state2.currentTurnId, 'turn-2');
  });
});

test('只读、暂停或取消时写入布尔状态，不提醒写约束，下一轮恢复普通状态', () => {
  withTempStateEnv(() => {
    for (const [index, prompt] of [
      '本会话放行单测，但这次只读检查，不修改代码',
      '本次仅做只读评估，不要直接修改任何文件',
      '本次只读评估',
      '先别修改代码，检查当前状态',
      '暂停当前任务',
      '算了',
      '取消这个任务',
    ].entries()) {
      const sessionId = `read-only-${index}`;
      assert.equal(handleSessionContextGuard({ session_id: sessionId, turn_id: '1', prompt }), null);
      assert.equal(readSessionState(sessionId).currentTurnReadOnlyOrCancelled, true, prompt);
      handleSessionContextGuard({ session_id: sessionId, turn_id: '2', prompt: '继续完成修改' });
      assert.equal(readSessionState(sessionId).currentTurnReadOnlyOrCancelled, false);
    }
    const question = '这次只读检查吗？';
    handleSessionContextGuard({ session_id: 'question', prompt: question });
    assert.equal(readSessionState('question').currentTurnReadOnlyOrCancelled, false);
    handleSessionContextGuard({ session_id: 'reviewer', prompt: '请派一个只读 reviewer 审查修改' });
    assert.equal(readSessionState('reviewer').currentTurnReadOnlyOrCancelled, false);
    handleSessionContextGuard({ session_id: 'feature', prompt: '实现只读模式' });
    assert.equal(readSessionState('feature').currentTurnReadOnlyOrCancelled, false);
    for (const [index, prompt] of [
      '只修改脚本，不修改配置',
      '请实现取消任务功能',
      '只检查本次修改，然后修复发现的问题',
      '请检查取消任务功能',
    ].entries()) {
      const sessionId = `write-intent-${index}`;
      handleSessionContextGuard({ session_id: sessionId, prompt });
      assert.equal(readSessionState(sessionId).currentTurnReadOnlyOrCancelled, false, prompt);
    }
  });
});

test('锁不可用或会话 ID 缺失时，独立提醒仍可返回且不会写入 default 状态', () => {
  withTempStateEnv(({ stateDir }) => {
    const lockedId = 'locked';
    writeSessionState(lockedId, { existing: true });
    const lock = path.join(stateDir, `${lockedId}.lock`);
    writeFileSync(lock, 'held');
    const locked = handleSessionContextGuard({
      session_id: lockedId,
      prompt: '本会话放行单测',
    });
    assert.match(locked?.hookSpecificOutput?.additionalContext ?? '', /会话边界持久化提醒/);
    assert.deepEqual(readSessionState(lockedId), { existing: true });
    const missing = handleSessionContextGuard({ prompt: '本会话放行单测' });
    assert.match(missing?.hookSpecificOutput?.additionalContext ?? '', /缺少会话 ID/);
    assert.deepEqual(readSessionState('default'), {});
  });
});

test('用户请求经上下文检查后，Stop 按实际写入目标和待确认边界决定是否继续', () => {
  withTempStateEnv(() => {
    const delegate = () => ({ delegated: true, status: 0, stdout: JSON.stringify({ decision: 'block', reason: '待检查' }) });
    for (const [index, [prompt, readOnly]] of [
      ['请只看这个文件并修复里面的错误', false],
      ['只看这个模块并修改代码', false],
      ['只看这个文件并帮我修复错误', false],
      ['只检查问题并且把发现的错误修复', false],
      ['只检查本次修改，然后修复发现的问题', false],
      ['先只读检查再修改代码', false],
      ['请修改 Spec 但不要修改代码', false],
      ['请修改 Spec，但不要修改代码', false],
      ['只看这个模块并修改代码但不要提交', false],
      ['只看这个模块并修改代码，但不要提交', false],
      ['先只读检查再修改代码但不要提交', false],
      ['先只读检查再修改代码，但不要提交', false],
      ['只看这个模块且修改代码同时不要提交', false],
      ['修改代码同时等我确认后再提交', false],
      ['修改代码并且未经我确认不要提交', false],
      ['只看文件不过修改代码', false],
      ['先只读检查，修改代码等我确认', true],
      ['请先只读检查，修改文件前先问我', true],
      ['先只读检查，修改文件前需要确认', true],
      ['先只读检查，等我确认后再修改代码', true],
      ['只读检查，等我批准再修改文件', true],
      ['只读检查，未经我确认不要再修改文件', true],
      ['仅做只读核查，后续改动等确认', true],
      ['请先只读，不能再修改代码', true],
      ['先只读检查，确认后再提交', true],
      ['本轮只读，不要再改动文件', true],
      ['只读检查，等我说可以再提交', true],
      ['不要再修改代码', true],
      ['暂停任务，不要再修改文件', true],
      ['只读检查，得到我同意后再修复', true],
      ['只读核对，经过我批准后再修改', true],
      ['只读评审，未确认之前先不要再提交', true],
      ['先只读检查但确认后再修改代码', true],
      ['先只读检查，但确认后再修改代码', true],
      ['先只读检查但是等我同意后再修改代码', true],
      ['先只读检查且不能再修改文件', true],
      ['先只读检查同时不要再修改文件', true],
      ['先只读检查并且未经我确认不要再修改代码', true],
      ['只读检查然后等我确认后再修改代码', true],
      ['只读检查然而不要修改文件', true],
      ['只检查本次修改并且禁止提交', true],
    ].entries()) {
      const sessionId = `stop-link-${index}`;
      handleSessionContextGuard({ session_id: sessionId, turn_id: 'current', prompt });
      assert.equal(readSessionState(sessionId).currentTurnReadOnlyOrCancelled, readOnly, prompt);
      const output = handleStop({ session_id: sessionId, turn_id: 'current' }, { runDelegate: delegate });
      assert.equal(output?.decision ?? null, readOnly ? null : 'block', prompt);
    }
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
