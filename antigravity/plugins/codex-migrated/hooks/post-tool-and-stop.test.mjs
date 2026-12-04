import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POST_TOOL_SCRIPT = path.join(__dirname, 'post-tool-tracker.mjs');
const PRE_INVOCATION_SCRIPT = path.join(__dirname, 'pre-invocation-reminders.mjs');
const STOP_SCRIPT = path.join(__dirname, 'stop-guard.mjs');

function runHook(script, payload, env = {}) {
  const res = spawnSync(process.execPath, [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('post-tool + pre-invocation + stop: Spec/Plan 编辑写审计日志、注入提醒、派 reviewer 自动清除', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-docreview-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    const specPath = path.join(repo, 'docs/superpowers/specs/2026-design.md');
    const postSpec = runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-doc',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: specPath, Content: '# spec' } },
      },
      env,
    );
    assert.deepEqual(postSpec, {});

    const auditLog = path.join(dataDir, 'superpowers-document-review-hook.jsonl');
    assert.equal(existsSync(auditLog), true);
    const entry = JSON.parse(readFileSync(auditLog, 'utf8').trim());
    assert.deepEqual(entry.modes, ['SPEC_DOCUMENT']);
    assert.equal(entry.emitted, true);

    const pre = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-doc', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.equal(pre.injectSteps?.length, 1);
    assert.match(pre.injectSteps[0].systemMessage.systemMessage, /REVIEW_MODE: SPEC_DOCUMENT/);

    const postReview = runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-doc',
        cwd: repo,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'reviewer', Role: 'Spec Reviewer' } },
      },
      env,
    );
    assert.deepEqual(postReview, {});

    const stop = runHook(
      STOP_SCRIPT,
      { conversationId: 'conv-doc', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      env,
    );
    assert.deepEqual(stop, {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('stop-guard: 未清文档审查待办触发一次 continue，continuationActive=true 与 USER_CANCELED 放行防死循环', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-stop-loop-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-stop',
        cwd: repo,
        toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'docs/superpowers/plans/p.md') } },
      },
      env,
    );

    for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
      const res = runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-stop', terminationReason: reason, continuationActive: false },
        env,
      );
      assert.deepEqual(res, {}, `terminationReason=${reason} should allow stop`);
    }

    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-stop', terminationReason: 'NO_TOOL_CALL', continuationActive: true },
        env,
      ),
      {},
    );

    const firstStop = runHook(
      STOP_SCRIPT,
      { conversationId: 'conv-stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      env,
    );
    assert.equal(firstStop.decision, 'continue');
    assert.match(firstStop.reason, /REVIEW_MODE: PLAN_DOCUMENT/);

    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('post-tool 与 stop-guard: 空与非法 stdin 容错返回 {}', () => {
  assert.deepEqual(runHook(POST_TOOL_SCRIPT, ''), {});
  assert.deepEqual(runHook(POST_TOOL_SCRIPT, '{bad'), {});
  assert.deepEqual(runHook(STOP_SCRIPT, ''), {});
  assert.deepEqual(runHook(STOP_SCRIPT, '{bad'), {});
});
