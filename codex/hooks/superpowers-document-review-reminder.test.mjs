import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState, writeSessionState } from './lib/hook-utils.mjs';
import {
  absolutePath,
  buildAuditEvent,
  buildReminder,
  handleDocumentReviewPostTool,
  sameCanonicalPath,
} from './superpowers-document-review-reminder.mjs';

const nativeRealpath = realpathSync.native ?? realpathSync;
const script = fileURLToPath(new URL('./superpowers-document-review-reminder.mjs', import.meta.url));
const hash = (content) => createHash('sha256').update(content).digest('hex');

function withFixture(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'doc-review-'));
  const oldState = process.env.CODEX_HOOK_STATE_DIR;
  const oldLog = process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG;
  process.env.CODEX_HOOK_STATE_DIR = path.join(root, 'state');
  process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG = path.join(root, 'audit.jsonl');
  try {
    return fn(root);
  } finally {
    if (oldState === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = oldState;
    if (oldLog === undefined) delete process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG;
    else process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG = oldLog;
    rmSync(root, { recursive: true, force: true });
  }
}

function writeDoc(root, relative, content) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return nativeRealpath(target);
}

function event(root, lines, overrides = {}) {
  return {
    session_id: 'session', cwd: root, tool_name: 'apply_patch',
    tool_input: { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
    ...overrides,
  };
}

test('真实 apply_patch 登记每份绝对路径、摘要和模式并向模型提供 scope', () => {
  withFixture((root) => {
    const spec = writeDoc(root, 'docs/superpowers/specs/a.md', 'spec 1');
    const spec2 = writeDoc(root, 'docs/superpowers/specs/b.md', 'spec 2');
    const plan = writeDoc(root, 'docs/superpowers/plans/p.md', 'plan');
    const input = event(root, [
      '*** Add File: docs/superpowers/specs/a.md', '+spec 1',
      '*** Update File: docs/superpowers/specs/b.md', '+spec 2',
      '*** Add File: docs/superpowers/plans/p.md', '+plan',
    ]);
    const output = handleDocumentReviewPostTool(input);
    assert.equal(output?.hookSpecificOutput?.hookEventName, 'PostToolUse');
    const docs = readSessionState('session').pendingStopDocReview.documents;
    assert.deepEqual(docs.map(({ path: file, mode, sha256 }) => ({ path: file, mode, sha256 })), [
      { path: spec, mode: 'SPEC_DOCUMENT', sha256: hash('spec 1') },
      { path: spec2, mode: 'SPEC_DOCUMENT', sha256: hash('spec 2') },
      { path: plan, mode: 'PLAN_DOCUMENT', sha256: hash('plan') },
    ]);
    assert.match(docs[0].scope, /^doc-[a-f0-9]{32}$/);
    assert.equal(docs[0].scope, docs[1].scope);
    assert.notEqual(docs[0].scope, docs[2].scope);
    for (const { mode, scope, path: file, sha256, revision } of docs) {
      assert.ok(output.hookSpecificOutput.additionalContext.includes(
        `待审版本: ${JSON.stringify({ mode, scope, path: file, sha256, revision })}`,
      ));
    }
    assert.match(output.hookSpecificOutput.additionalContext, /独立读取.*计算/);
    assert.match(output.hookSpecificOutput.additionalContext, /不得抄用/);
    const audit = JSON.parse(readFileSync(process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG, 'utf8').trim());
    assert.deepEqual(audit.modes, ['SPEC_DOCUMENT', 'PLAN_DOCUMENT']);
    assert.deepEqual(audit.paths, ['docs/superpowers/specs/a.md', 'docs/superpowers/specs/b.md', 'docs/superpowers/plans/p.md']);
    assert.equal(JSON.stringify(audit).includes(root), false);
    assert.doesNotMatch(JSON.stringify(audit), /spec 1|spec 2/);
  });
});

test('重复编辑更新版本并保留同模式 scope，各文档互不覆盖', () => {
  withFixture((root) => {
    const a = writeDoc(root, 'docs/superpowers/specs/a.md', 'first');
    writeDoc(root, 'docs/superpowers/specs/b.md', 'second');
    handleDocumentReviewPostTool(event(root, ['*** Add File: docs/superpowers/specs/a.md']));
    handleDocumentReviewPostTool(event(root, ['*** Add File: docs/superpowers/specs/b.md']));
    const before = readSessionState('session').pendingStopDocReview.documents;
    writeFileSync(a, 'changed');
    handleDocumentReviewPostTool(event(root, ['*** Update File: docs/superpowers/specs/a.md']));
    const after = readSessionState('session').pendingStopDocReview.documents;
    const oldA = before.find((item) => item.path === a);
    const newA = after.find((item) => item.path === a);
    assert.equal(after.length, 2);
    assert.equal(newA.sha256, hash('changed'));
    assert.equal(newA.scope, oldA.scope);
    assert.notEqual(newA.revision, oldA.revision);
    assert.deepEqual(after.find((item) => item.path !== a), before.find((item) => item.path !== a));
  });
});

test('忽略 exec、伪造字段、删除和移出；移动进入或移动到另一份文档才登记目标', () => {
  withFixture((root) => {
    writeDoc(root, 'docs/superpowers/specs/a.md', 'a');
    const command = '*** Add File: docs/superpowers/specs/a.md\n+content';
    for (const input of [
      event(root, [], { tool_name: 'exec', tool_input: { command } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { patch: command } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command: 'read docs/superpowers/specs/a.md' } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { isError: true } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { exit_code: 1 } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { is_error: true } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { ok: false } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { status: 'failed' } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: { metadata: { exit_code: 1 } } }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: '{"result":{"success":false}}' }),
      event(root, [], { tool_name: 'apply_patch', tool_input: { command }, tool_response: 'Process exited with code 1' }),
    ]) {
      assert.equal(handleDocumentReviewPostTool(input), null);
      assert.equal(buildReminder(input), '');
      assert.equal(buildAuditEvent(input).emitted, false);
    }
    // NaN / status='ok' / exit_code=0 不应被误判为失败态
    assert.ok(
      handleDocumentReviewPostTool(
        event(root, ['*** Add File: docs/superpowers/specs/a.md'], {
          tool_response: { exit_code: Number.NaN, status: 'ok', metadata: { exit_code: 0 } },
        }),
      ),
    );
    writeSessionState('session', {});
    handleDocumentReviewPostTool(event(root, ['*** Add File: docs/superpowers/specs/a.md']));
    const original = path.join(root, 'docs/superpowers/specs/a.md');
    const moved = path.join(root, 'docs/superpowers/plans/moved.md');
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(original, moved);
    const output = handleDocumentReviewPostTool(event(root, [
      '*** Update File: docs/superpowers/specs/a.md',
      '*** Move to: docs/superpowers/plans/moved.md',
    ]));
    assert.match(output.hookSpecificOutput.additionalContext, /PLAN_DOCUMENT/);
    assert.deepEqual(readSessionState('session').pendingStopDocReview.documents.map((item) => item.path), [nativeRealpath(moved)]);
    const outside = path.join(root, 'outside.md');
    renameSync(moved, outside);
    assert.equal(handleDocumentReviewPostTool(event(root, [
      '*** Update File: docs/superpowers/plans/moved.md', '*** Move to: outside.md',
    ])), null);
    assert.equal(readSessionState('session').pendingStopDocReview, null);

    const newSpec = path.join(root, 'docs/superpowers/specs/new.md');
    renameSync(outside, newSpec);
    assert.ok(handleDocumentReviewPostTool(event(root, [
      '*** Update File: outside.md', '*** Move to: docs/superpowers/specs/new.md',
    ])));
    unlinkSync(newSpec);
    assert.equal(handleDocumentReviewPostTool(event(root, ['*** Delete File: docs/superpowers/specs/new.md'])), null);
    assert.equal(readSessionState('session').pendingStopDocReview, null);
  });
});

test('缺少会话 ID 时提醒手动审查且不生成假 scope', () => {
  withFixture((root) => {
    const doc = writeDoc(root, 'docs/superpowers/specs/a.md', 'a');
    const output = handleDocumentReviewPostTool(event(root, ['*** Add File: docs/superpowers/specs/a.md'], { session_id: '' }));
    const context = output.hookSpecificOutput.additionalContext;
    assert.match(context, /手动.*审查/);
    assert.ok(context.includes(JSON.stringify({ mode: 'SPEC_DOCUMENT', path: doc })));
    assert.doesNotMatch(context, /doc-[a-f0-9]{32}/);
    const audit = JSON.parse(readFileSync(process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG, 'utf8').trim());
    assert.equal(audit.emitted, true);
    assert.equal(audit.registration, 'missing_session');
  });
});

test('会话状态锁被占用或状态文件不可写时提醒手动审查并记录登记失败', () => {
  for (const failure of ['lock', 'write']) {
    withFixture((root) => {
      const doc = writeDoc(root, 'docs/superpowers/specs/a.md', 'a');
      const stateDir = path.join(root, 'state');
      mkdirSync(stateDir, { recursive: true });
      if (failure === 'lock') writeFileSync(path.join(stateDir, 'session.lock'), 'held');
      else mkdirSync(path.join(stateDir, 'session.json'));
      const output = handleDocumentReviewPostTool(event(root, ['*** Add File: docs/superpowers/specs/a.md']));
      const context = output?.hookSpecificOutput?.additionalContext;
      assert.match(context, /手动.*审查/, failure);
      assert.ok(context.includes(JSON.stringify({ mode: 'SPEC_DOCUMENT', path: doc })));
      assert.doesNotMatch(context, /doc-[a-f0-9]{32}/);
      const audit = JSON.parse(readFileSync(process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG, 'utf8').trim());
      assert.equal(audit.emitted, true);
      assert.equal(audit.registration, 'failed');
    });
  }
});

test('旧状态不被覆盖，重新编辑的路径升级为带摘要的记录', () => {
  withFixture((root) => {
    const a = writeDoc(root, 'docs/superpowers/specs/a.md', 'content');
    const b = path.join(root, 'docs/superpowers/plans/old.md');
    const expectedB = path.join(nativeRealpath(root), 'docs/superpowers/plans/old.md');
    writeSessionState('session', { pendingStopDocReview: { paths: [a, b], modes: ['SPEC_DOCUMENT', 'PLAN_DOCUMENT'] } });
    handleDocumentReviewPostTool(event(root, ['*** Update File: docs/superpowers/specs/a.md']));
    const pending = readSessionState('session').pendingStopDocReview;
    assert.deepEqual(pending.legacyPaths, [expectedB]);
    assert.equal(pending.documents[0].path, a);
    assert.equal(pending.documents[0].sha256, hash('content'));
  });
});

test('跨平台路径规范化：存在/缺失/多级缺失路径与 Windows 8.3 短路径和大小写均保持一致', () => {
  withFixture((root) => {
    const existing = writeDoc(root, 'docs/superpowers/specs/exists.md', 'ok');
    assert.equal(absolutePath('docs/superpowers/specs/exists.md', root), existing);

    // 删除文件或连同多层父目录均不存在时，仍沿最深已存在祖先展开为一致规范路径
    unlinkSync(existing);
    assert.equal(absolutePath('docs/superpowers/specs/exists.md', root), existing);
    assert.equal(
      absolutePath('docs/superpowers/plans/missing-sub/p.md', root),
      path.join(nativeRealpath(root), 'docs', 'superpowers', 'plans', 'missing-sub', 'p.md'),
    );
  });

  // 模拟 Windows 8.3 短路径（RUNNER~1 -> runneradmin）与盘符大小写差异
  const existingWinPaths = new Set([
    'c:\\users\\runner~1\\temp\\repo',
    'c:\\users\\runner~1\\temp\\repo\\docs\\superpowers\\specs',
    'c:\\users\\runner~1\\temp\\repo\\docs\\superpowers\\specs\\demo.md',
  ]);
  const fakeWinRealpath = (target) => {
    const lower = target.toLowerCase();
    if (!existingWinPaths.has(lower)) {
      const err = new Error(`ENOENT: ${target}`);
      err.code = 'ENOENT';
      throw err;
    }
    return target.replace(/RUNNER~1/i, 'runneradmin').replace(/^[a-z]:/, (d) => d.toUpperCase());
  };
  const winOpts = { platform: 'win32', realpath: fakeWinRealpath };
  const shortCwd = 'c:\\Users\\RUNNER~1\\Temp\\repo';
  const expectedSpec = 'C:\\Users\\runneradmin\\Temp\\repo\\docs\\superpowers\\specs\\Demo.md';

  assert.equal(absolutePath('docs/superpowers/specs/Demo.md', shortCwd, winOpts), expectedSpec);
  existingWinPaths.delete('c:\\users\\runner~1\\temp\\repo\\docs\\superpowers\\specs\\demo.md');
  assert.equal(absolutePath('docs/superpowers/specs/Demo.md', shortCwd, winOpts), expectedSpec);
  assert.equal(
    absolutePath('docs/superpowers/plans/nested/NewPlan.md', shortCwd, winOpts),
    'C:\\Users\\runneradmin\\Temp\\repo\\docs\\superpowers\\plans\\nested\\NewPlan.md',
  );

  // buildAuditEvent 在 Windows 盘符大小写、Unicode İ 前缀与 8.3 短路径下正确输出相对路径，兄弟目录与跨盘判 <external>
  const winAudit = buildAuditEvent(
    {
      cwd: 'c:\\users\\runner~1\\temp\\repo',
      tool_name: 'apply_patch',
      tool_input: {
        command: [
          '*** Begin Patch',
          '*** Add File: docs/superpowers/specs/Demo.md',
          '+ok',
          '*** Add File: C:\\Users\\runneradmin\\Temp\\repo2\\docs\\superpowers\\specs\\sibling.md',
          '+sibling',
          '*** Add File: D:\\other\\docs\\superpowers\\plans\\ext.md',
          '+ext',
          '*** End Patch',
        ].join('\n'),
      },
    },
    winOpts,
  );
  assert.deepEqual(winAudit.paths, ['docs/superpowers/specs/Demo.md', '<external>', '<external>']);

  // 含 Unicode İ（\u0130）且前缀大小写不同时，原生 path.win32.relative 保留完整首字符不截断
  const unicodeWinAudit = buildAuditEvent(
    {
      cwd: 'c:\\users\\İsmail\\repo',
      tool_name: 'apply_patch',
      tool_input: {
        command: [
          '*** Begin Patch',
          '*** Add File: C:\\Users\\İsmail\\Repo\\docs\\superpowers\\specs\\Demo.md',
          '+unicode',
          '*** Add File: C:\\Users\\İsmail\\Repo2\\docs\\superpowers\\specs\\Sibling.md',
          '+sibling',
          '*** End Patch',
        ].join('\n'),
      },
    },
    { platform: 'win32', realpath: (p) => p },
  );
  assert.deepEqual(unicodeWinAudit.paths, ['docs/superpowers/specs/Demo.md', '<external>']);

  // 全路径不存在时抵达 Windows 盘符根、UNC 根与 POSIX 根均正常终止返回解析路径
  const alwaysEnoent = () => {
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  assert.equal(
    absolutePath('docs/superpowers/specs/a.md', 'C:\\missing-root', { platform: 'win32', realpath: alwaysEnoent }),
    'C:\\missing-root\\docs\\superpowers\\specs\\a.md',
  );
  assert.equal(
    absolutePath('docs/superpowers/specs/a.md', '\\\\server\\share\\missing', { platform: 'win32', realpath: alwaysEnoent }),
    '\\\\server\\share\\missing\\docs\\superpowers\\specs\\a.md',
  );
  assert.equal(
    absolutePath('docs/superpowers/specs/a.md', '/missing-root', { platform: 'posix', realpath: alwaysEnoent }),
    '/missing-root/docs/superpowers/specs/a.md',
  );

  // 非 ENOENT/ENOTDIR 的系统错误（如 EACCES/ETIMEDOUT）立即返回 resolved 且只调用 1 次 realpath；无 code 编程异常重新抛出
  for (const code of ['EACCES', 'ETIMEDOUT']) {
    let calls = 0;
    const failOnce = () => {
      calls += 1;
      const err = new Error(code);
      err.code = code;
      throw err;
    };
    assert.equal(
      absolutePath('docs/superpowers/specs/a.md', 'C:\\repo', { platform: 'win32', realpath: failOnce }),
      'C:\\repo\\docs\\superpowers\\specs\\a.md',
    );
    assert.equal(calls, 1, `${code} 不应继续上溯父目录`);
  }
  assert.throws(
    () =>
      absolutePath('docs/superpowers/specs/a.md', 'C:\\repo', {
        platform: 'win32',
        realpath: () => {
          throw new TypeError('unexpected bug');
        },
      }),
    TypeError,
  );

  // sameCanonicalPath 在 win32 忽略大小写、在 POSIX 严格区分大小写
  assert.equal(sameCanonicalPath('C:\\Repo\\docs\\A.md', 'c:\\repo\\docs\\a.md', 'win32'), true);
  assert.equal(sameCanonicalPath('C:\\Repo\\docs\\A.md', 'C:\\Repo\\docs\\B.md', 'win32'), false);
  assert.equal(sameCanonicalPath('/Repo/docs/A.md', '/repo/docs/a.md', 'darwin'), false);

  // Windows 真实环境下，已有待审路径大小写不同时更新与删除均能精准命中
  if (process.platform === 'win32') {
    withFixture((root) => {
      const a = writeDoc(root, 'docs/superpowers/specs/CaseDoc.md', 'v1');
      const altCase = a.toLowerCase();
      writeSessionState('session', {
        pendingStopDocReview: {
          documents: [{ path: altCase, mode: 'SPEC_DOCUMENT', sha256: hash('v0'), scope: 'doc-keep', revision: 'r0' }],
          legacyPaths: [altCase],
        },
      });
      handleDocumentReviewPostTool(event(root, ['*** Update File: docs/superpowers/specs/CaseDoc.md']));
      const updated = readSessionState('session').pendingStopDocReview;
      assert.equal(updated.documents.length, 1);
      assert.equal(updated.documents[0].scope, 'doc-keep');
      assert.deepEqual(updated.legacyPaths, []);
      unlinkSync(a);
      handleDocumentReviewPostTool(event(root, ['*** Delete File: docs/superpowers/specs/CaseDoc.md']));
      assert.equal(readSessionState('session').pendingStopDocReview, null);
    });
  }
});

test('CLI 只返回有效上下文，非法输入安静退出', () => {
  withFixture((root) => {
    writeDoc(root, 'docs/superpowers/specs/cli.md', 'cli');
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify(event(root, ['*** Add File: docs/superpowers/specs/cli.md'])),
      encoding: 'utf8', env: process.env,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /待审版本:/);
    const bad = spawnSync(process.execPath, [script], { input: '{', encoding: 'utf8', env: process.env });
    assert.equal(bad.status, 0, bad.stderr);
    assert.equal(bad.stdout, '');
  });
});
