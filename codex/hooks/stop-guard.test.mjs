import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState, writeSessionState } from './lib/hook-utils.mjs';
import { handleStop } from './stop-guard.mjs';

const script = fileURLToPath(new URL('./stop-guard.mjs', import.meta.url));
const document = { mode: 'SPEC_DOCUMENT', scope: `doc-${'a'.repeat(32)}`, path: '/tmp/docs/superpowers/specs/a.md', sha256: 'b'.repeat(64), revision: 'c'.repeat(32) };

function fixture(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'stop-guard-'));
  const old = process.env.CODEX_HOOK_STATE_DIR;
  process.env.CODEX_HOOK_STATE_DIR = path.join(root, 'state');
  try { return fn(root); } finally {
    if (old === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = old;
    rmSync(root, { recursive: true, force: true });
  }
}

const delegateBlock = () => ({ delegated: true, status: 0, stdout: JSON.stringify({ decision: 'block', reason: '[tscheck 未执行提醒] 请先检查' }) });
const silent = () => ({ delegated: false, status: 0, stdout: '' });

test('单次合并文档和 CreatorFramework 待办，保留文档状态，每轮只续一次', () => {
  fixture(() => {
    const pending = { documents: [document], legacyPaths: [] };
    writeSessionState('session', { pendingStopDocReview: pending, currentTurnReadOnlyOrCancelled: false });
    const input = { session_id: 'session', turn_id: 'turn-1', stop_hook_active: false };
    const output = handleStop(input, { runDelegate: delegateBlock });
    assert.equal(output.decision, 'block');
    assert.match(output.reason, /待审版本:/);
    assert.match(output.reason, /独立读取.*计算/);
    assert.match(output.reason, /tscheck 未执行/);
    assert.deepEqual(readSessionState('session').pendingStopDocReview, pending);
    let called = false;
    assert.equal(handleStop(input, { runDelegate: () => { called = true; return delegateBlock(); } }), null);
    assert.equal(called, false);
    assert.equal(handleStop({ ...input, turn_id: 'turn-2' }, { runDelegate: silent }).decision, 'block');
    assert.deepEqual(readSessionState('session').pendingStopDocReview, pending);
  });
});

test('stop_hook_active 或用户取消、只读时不催实施且保留待办', () => {
  fixture(() => {
    const pending = { documents: [document], legacyPaths: [] };
    writeSessionState('session', { pendingStopDocReview: pending, currentTurnReadOnlyOrCancelled: true });
    let called = false;
    const deps = { runDelegate: () => { called = true; return delegateBlock(); } };
    assert.equal(handleStop({ session_id: 'session', turn_id: 'turn-1' }, deps), null);
    writeSessionState('session', { pendingStopDocReview: pending, currentTurnReadOnlyOrCancelled: false });
    assert.equal(handleStop({ session_id: 'session', stop_hook_active: true }, deps), null);
    assert.equal(called, false);
    assert.deepEqual(readSessionState('session').pendingStopDocReview, pending);
  });
});

test('没有文档待办时保留私仓 decision:block，委托失败也不吞掉文档待办', () => {
  fixture(() => {
    const cf = handleStop({ session_id: 'cf', turn_id: 'turn-1' }, { runDelegate: delegateBlock });
    assert.equal(cf.decision, 'block');
    assert.match(cf.reason, /tscheck 未执行/);
    writeSessionState('doc', { pendingStopDocReview: { documents: [document], legacyPaths: [] } });
    const doc = handleStop({ session_id: 'doc', turn_id: 'turn-1' }, { runDelegate: () => { throw Error('failure'); } });
    assert.equal(doc.decision, 'block');
    assert.match(doc.reason, /待审版本:/);
  });
});

test('旧版待审状态保留，但不会在每轮自动催促', () => {
  fixture((root) => {
    const transcript = path.join(root, 'transcript');
    writeFileSync(transcript, JSON.stringify({ type: 'function_call', name: 'spawn_agent', arguments: 'REVIEW_PHASE: RE_REVIEW' }));
    const pending = { paths: ['docs/superpowers/specs/old.md'], modes: ['SPEC_DOCUMENT'] };
    writeSessionState('session', { pendingStopDocReview: pending });
    assert.equal(handleStop({ session_id: 'session', turn_id: 'turn-1', transcript_path: transcript }, { runDelegate: silent }), null);
    assert.equal(handleStop({ session_id: 'session', turn_id: 'turn-2', transcript_path: transcript }, { runDelegate: silent }), null);
    assert.deepEqual(readSessionState('session').pendingStopDocReview, pending);
  });
});

test('回复的冒号和多选问题不再触发硬拦截', () => {
  fixture(() => {
    for (const message of ['请确认以下两点：', '方案 A：保留。\n方案 B：删除。\n你选哪个？']) {
      assert.equal(handleStop({ session_id: 'session', permission_mode: 'plan', last_assistant_message: message }, { runDelegate: silent }), null);
    }
  });
});

test('缺少会话 ID 时不读取默认会话的待办', () => {
  fixture(() => {
    writeSessionState('default', { pendingStopDocReview: { documents: [document], legacyPaths: [] } });
    assert.equal(handleStop({}, { runDelegate: delegateBlock }), null);
    assert.ok(readSessionState('default').pendingStopDocReview);
  });
});

test('会话锁占用时仍返回合并后的提醒', () => {
  fixture((root) => {
    const pending = { documents: [document], legacyPaths: [] };
    writeSessionState('session', { pendingStopDocReview: pending });
    writeFileSync(path.join(root, 'state', 'session.lock'), 'held');
    const output = handleStop({ session_id: 'session', turn_id: 'turn' }, { runDelegate: delegateBlock });
    assert.equal(output?.decision, 'block');
    assert.match(output.reason, /待审版本:/);
    assert.match(output.reason, /tscheck 未执行/);
    assert.deepEqual(readSessionState('session').pendingStopDocReview, pending);
  });
});

test('去重状态写入失败时仍返回私仓提醒', () => {
  fixture((root) => {
    mkdirSync(path.join(root, 'state', 'session.json'), { recursive: true });
    const output = handleStop({ session_id: 'session', turn_id: 'turn' }, { runDelegate: delegateBlock });
    assert.equal(output?.decision, 'block');
    assert.match(output.reason, /tscheck 未执行/);
  });
});

test('真实委托路径能合并私仓脚本的 block 与文档待办', () => {
  fixture((root) => {
    const cfRoot = path.join(root, 'CreatorFramework');
    const fakeHome = path.join(root, 'fake-user');
    const configPath = path.join(fakeHome, '.codex', 'creatorframework.json');
    const delegatePath = path.join(cfRoot, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(delegatePath), { recursive: true });
    mkdirSync(path.dirname(configPath), { recursive: true });
    const testEnv = { ...process.env };
    for (const key of Object.keys(testEnv)) {
      if (/^GIT_/i.test(key) || key === 'CREATOR_FRAMEWORK_ROOT') delete testEnv[key];
    }
    execFileSync('git', ['init', '--quiet', cfRoot], { env: testEnv });
    writeFileSync(configPath, JSON.stringify({ root: cfRoot }));
    writeFileSync(delegatePath, "process.stdout.write(JSON.stringify({ decision: 'block', reason: '[CF] 未完成检查' }));");
    writeSessionState('session', { pendingStopDocReview: { documents: [document], legacyPaths: [] } });
    const output = handleStop({ session_id: 'session', turn_id: 'turn', cwd: cfRoot }, { homeDir: fakeHome, env: testEnv });
    assert.equal(output.decision, 'block');
    assert.match(output.reason, /待审版本:/);
    assert.match(output.reason, /\[CF\] 未完成检查/);
  });
});

test('CLI 对损坏输入安静退出，且可读取真实待办', () => {
  fixture((root) => {
    mkdirSync(path.join(root, 'state'), { recursive: true });
    writeSessionState('session', { pendingStopDocReview: { documents: [document], legacyPaths: [] } });
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ session_id: 'session', turn_id: 'cli' }), encoding: 'utf8', env: process.env,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, 'block');
    const bad = spawnSync(process.execPath, [script], { input: '{', encoding: 'utf8', env: process.env });
    assert.equal(bad.status, 0, bad.stderr);
    assert.equal(bad.stdout, '');
  });
});
