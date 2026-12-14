import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState } from './lib/hook-utils.mjs';
import { handleDocumentReviewPostTool } from './superpowers-document-review-reminder.mjs';
import { handleSubagentStart, handleSubagentStop } from './subagent-review-tracker.mjs';

const nativeRealpath = realpathSync.native ?? realpathSync;
const script = fileURLToPath(new URL('./subagent-review-tracker.mjs', import.meta.url));

function fixture(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'review-tracker-'));
  const oldState = process.env.CODEX_HOOK_STATE_DIR;
  const oldLog = process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG;
  process.env.CODEX_HOOK_STATE_DIR = path.join(root, 'state');
  process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG = path.join(root, 'audit');
  try { return fn(root); } finally {
    if (oldState === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = oldState;
    if (oldLog === undefined) delete process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG;
    else process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG = oldLog;
    rmSync(root, { recursive: true, force: true });
  }
}

function register(root, relative, contents) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  handleDocumentReviewPostTool({
    session_id: 'session', cwd: root, tool_name: 'apply_patch',
    tool_input: { command: `*** Begin Patch\n*** Update File: ${relative}\n+content\n*** End Patch` },
  });
  return readSessionState('session').pendingStopDocReview.documents.find((item) => item.path === nativeRealpath(file));
}

function report(documents, verdict = 'Approved', tail = verdict) {
  const markers = documents.map(({ mode, scope, path: documentPath, sha256, revision }) =>
    `REVIEW_DOCUMENT: ${JSON.stringify({ mode, scope, path: documentPath, sha256, revision })}`);
  return [`## Verdict: ${verdict}`, ...markers, `## 审查结果: ${tail}`].join('\n');
}

const start = (agent = 'reviewer-1', extra = {}) => handleSubagentStart({
  hook_event_name: 'SubagentStart', session_id: 'session', agent_id: agent, agent_type: 'reviewer', ...extra,
});
const stop = (message, agent = 'reviewer-1', extra = {}) => handleSubagentStop({
  hook_event_name: 'SubagentStop', session_id: 'session', agent_id: agent,
  agent_type: 'reviewer', last_assistant_message: message, ...extra,
});

test('启动仅登记身份，其他角色、身份或会话不能清除待办', () => {
  fixture((root) => {
    const doc = register(root, 'docs/superpowers/specs/a.md', 'a');
    start();
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [doc]);
    for (const extra of [
      { agent_type: 'explorer' }, { agent_type: 'Reviewer' }, { agent_id: '' }, { session_id: '' },
      { session_id: 'other' },
    ]) stop(report([doc]), 'reviewer-1', extra);
    stop(report([doc]), 'unregistered');
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [doc]);
  });
});

test('没有文档待审时普通 reviewer 不写入状态', () => {
  fixture((root) => {
    start();
    stop('## Code Quality: PASS\n\n## 审查结果: PASS');
    assert.equal(existsSync(path.join(root, 'state', 'session.json')), false);
  });
});

test('普通代码审查结束后删除临时快照，但保留文档待办', () => {
  fixture((root) => {
    const doc = register(root, 'docs/superpowers/specs/a.md', 'a');
    start('code-reviewer');
    assert.ok(readSessionState('session').documentReviewAgents['code-reviewer']);
    stop('## Code Quality: PASS\n\n## 审查结果: PASS', 'code-reviewer');
    const state = readSessionState('session');
    assert.deepEqual(state.pendingStopDocReview.documents, [doc]);
    assert.equal(state.documentReviewAgents?.['code-reviewer'], undefined);
  });
});

test('只核销匹配身份、范围、模式、路径与摘要的 Approved 文档', () => {
  fixture((root) => {
    const a = register(root, 'docs/superpowers/specs/a.md', 'a');
    const b = register(root, 'docs/superpowers/specs/b.md', 'b');
    start();
    const variants = [
      report([a], 'Issues Found'), report([a], 'Approved', 'Issues Found'),
      report([{ ...a, scope: `doc-${'f'.repeat(32)}` }]),
      report([{ ...a, mode: 'PLAN_DOCUMENT' }]),
      report([{ ...a, path: b.path }]), report([{ ...a, sha256: 'f'.repeat(64) }]),
      report([{ ...a, revision: 'f'.repeat(32) }]),
      `Approved\nREVIEW_DOCUMENT: ${JSON.stringify(a)}\n## 审查结果: Approved`,
      `${report([a])}\n附加文字`, '在聊天中说 reviewer 审查通过',
    ];
    for (const message of variants) stop(message);
    assert.equal(readSessionState('session').pendingStopDocReview.documents.length, 2);
    stop(report([a]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [b]);
    stop(report([b]));
    assert.equal(readSessionState('session').pendingStopDocReview, null);
  });
});

test('混合模式或 scope 的报告整体拒绝，同范围多文档可一起审查', () => {
  fixture((root) => {
    const a = register(root, 'docs/superpowers/specs/a.md', 'a');
    const b = register(root, 'docs/superpowers/specs/b.md', 'b');
    const plan = register(root, 'docs/superpowers/plans/p.md', 'plan');
    start();
    stop(report([a, plan]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [a, b, plan]);
    stop(report([a, { ...plan, scope: a.scope }]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [a, b, plan]);
    stop(report([a, { ...b, scope: `doc-${'f'.repeat(32)}` }]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [a, b, plan]);
    stop(report([a, b]));
    const state = readSessionState('session');
    assert.deepEqual(state.pendingStopDocReview.documents, [plan]);
    assert.deepEqual(state.documentReviewAgents['reviewer-1'].startedDocuments, [plan]);
    stop(report([plan]));
    assert.equal(readSessionState('session').documentReviewAgents, undefined);
  });
});

test('同范围多份文档中磁盘内容变更和新写入版本不受旧结果影响', () => {
  fixture((root) => {
    const a = register(root, 'docs/superpowers/specs/a.md', 'a');
    const b = register(root, 'docs/superpowers/specs/b.md', 'b');
    start();
    writeFileSync(a.path, 'changed without a hook');
    stop(report([a, b]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [a]);
  });
  fixture((root) => {
    const old = register(root, 'docs/superpowers/specs/a.md', 'same bytes');
    start();
    const updated = register(root, 'docs/superpowers/specs/a.md', 'same bytes');
    stop(report([old]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [updated]);
    stop(report([old]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [updated]);
  });
});

test('文档完成后清理 reviewer 快照，Issues Found 仍保留以便复审', () => {
  fixture((root) => {
    const doc = register(root, 'docs/superpowers/specs/a.md', 'old');
    start('doc-reviewer');
    start('other-reviewer');
    stop(report([doc], 'Issues Found'), 'doc-reviewer');
    assert.ok(readSessionState('session').documentReviewAgents['doc-reviewer']);
    const updated = register(root, 'docs/superpowers/specs/a.md', 'new');
    stop(report([updated]), 'doc-reviewer');
    const state = readSessionState('session');
    assert.equal(state.pendingStopDocReview, null);
    assert.equal(state.documentReviewAgents, undefined);
  });
});

test('Issues Found 后同一 reviewer 复审新版本；旧回复和未绑定的 reviewer 不能清除', () => {
  fixture((root) => {
    const old = register(root, 'docs/superpowers/specs/a.md', 'old');
    start();
    const oldReport = report([old], 'Issues Found');
    stop(oldReport);
    const updated = register(root, 'docs/superpowers/specs/a.md', 'new');
    assert.equal(updated.scope, old.scope);
    start('unrelated', { agent_type: 'explorer' });
    stop(report([updated]), 'unrelated');
    stop(oldReport);
    stop(report([old]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [updated]);
    stop(report([updated]));
    assert.equal(readSessionState('session').pendingStopDocReview, null);
    const fresh = register(root, 'docs/superpowers/specs/a.md', 'third');
    assert.notEqual(fresh.scope, old.scope);
    stop(report([fresh]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [fresh]);
  });
});

test('reviewer 的首次报告滞后时仍可绑定范围并复审新版本', () => {
  fixture((root) => {
    const old = register(root, 'docs/superpowers/plans/a.md', 'old');
    start();
    const updated = register(root, 'docs/superpowers/plans/a.md', 'new');
    stop(report([old], 'Issues Found'));
    stop(report([updated]));
    assert.equal(readSessionState('session').pendingStopDocReview, null);
  });
});

test('内容改回原样后，复用 reviewer 的旧批准不能代替新版本复审', () => {
  fixture((root) => {
    const first = register(root, 'docs/superpowers/specs/a.md', 'first');
    start();
    stop(report([first], 'Issues Found'));
    const changed = register(root, 'docs/superpowers/specs/a.md', 'second');
    const restored = register(root, 'docs/superpowers/specs/a.md', 'first');
    assert.equal(restored.sha256, first.sha256);
    assert.notEqual(restored.revision, first.revision);
    stop(report([first]));
    stop(report([changed]));
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents, [restored]);
    stop(report([restored]));
    assert.equal(readSessionState('session').pendingStopDocReview, null);
  });
});

test('CLI 按 hook_event_name 分发启动与结束事件', () => {
  fixture((root) => {
    const doc = register(root, 'docs/superpowers/specs/cli.md', 'cli');
    const run = (input) => spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: process.env });
    const base = { session_id: 'session', agent_id: 'cli-reviewer', agent_type: 'reviewer' };
    assert.equal(run({ ...base, hook_event_name: 'SubagentStart' }).status, 0);
    const result = run({ ...base, hook_event_name: 'SubagentStop', last_assistant_message: report([doc]) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(readSessionState('session').pendingStopDocReview, null);
  });
});
