import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState, writeSessionState } from './lib/hook-utils.mjs';

const trackerScriptPath = fileURLToPath(
  new URL('./subagent-review-tracker.mjs', import.meta.url),
);

function withIsolatedStateDir(fn) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'codex-subagent-tracker-'));
  const stateDir = path.join(tmpDir, 'hook-state');
  const prevStateDir = process.env.CODEX_HOOK_STATE_DIR;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  try {
    return fn({ tmpDir, stateDir });
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.CODEX_HOOK_STATE_DIR;
    } else {
      process.env.CODEX_HOOK_STATE_DIR = prevStateDir;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('SubagentStart 启动 reviewer 时按 session_id 清除 pendingStopDocReview 且静默返回', async () => {
  const { handleSubagentStart } = await import('./subagent-review-tracker.mjs');

  withIsolatedStateDir(() => {
    writeSessionState('sess-rev', {
      lastUserInput: '请帮我审查文档',
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/design.md'],
        modes: ['SPEC_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 128,
      },
    });
    writeSessionState('sess-other', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/plans/other.md'],
        modes: ['PLAN_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 64,
      },
    });

    const output = handleSubagentStart({
      session_id: 'sess-rev',
      agent_type: 'reviewer',
    });

    assert.equal(output, null);

    const revState = readSessionState('sess-rev');
    assert.equal(revState.pendingStopDocReview, null);
    assert.equal(revState.lastUserInput, '请帮我审查文档');

    // 其他会话的待审状态保持不受影响
    const otherState = readSessionState('sess-other');
    assert.deepEqual(otherState.pendingStopDocReview?.modes, ['PLAN_DOCUMENT']);
  });
});

test('SubagentStart 启动 explorer 等非 reviewer 角色时不清除 pendingStopDocReview', async () => {
  const { handleSubagentStart } = await import('./subagent-review-tracker.mjs');

  withIsolatedStateDir(() => {
    const pending = {
      paths: ['docs/superpowers/plans/plan.md'],
      modes: ['PLAN_DOCUMENT'],
      updatedAt: '2026-12-13T00:00:00.000Z',
      transcriptOffsetAtWrite: 256,
    };
    writeSessionState('sess-exp', { pendingStopDocReview: pending });

    for (const agentType of ['explorer', 'general', 'architect', '', null]) {
      const output = handleSubagentStart({
        session_id: 'sess-exp',
        agent_type: agentType,
      });
      assert.equal(output, null);
    }

    const state = readSessionState('sess-exp');
    assert.deepEqual(state.pendingStopDocReview, pending);
  });
});

test('subagent-review-tracker CLI 入口清除状态并静默退出，非法输入不报错', () => {
  withIsolatedStateDir(({ stateDir }) => {
    writeSessionState('sess-cli', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/cli.md'],
        modes: ['SPEC_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 0,
      },
    });

    const okRes = spawnSync(process.execPath, [trackerScriptPath], {
      encoding: 'utf8',
      input: JSON.stringify({ session_id: 'sess-cli', agent_type: 'reviewer' }),
      env: { ...process.env, CODEX_HOOK_STATE_DIR: stateDir },
    });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(okRes.stdout, '');
    assert.equal(readSessionState('sess-cli').pendingStopDocReview, null);

    const badRes = spawnSync(process.execPath, [trackerScriptPath], {
      encoding: 'utf8',
      input: '{invalid-json',
      env: { ...process.env, CODEX_HOOK_STATE_DIR: stateDir },
    });
    assert.equal(badRes.status, 0, badRes.stderr);
    assert.equal(badRes.stdout, '');
  });
});
