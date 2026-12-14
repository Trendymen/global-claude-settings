import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isSamePath, normalizeFsPath } from './creatorframework-root.mjs';
import {
  buildHookContext,
  buildPreToolDeny,
  buildPreToolUpdatedInput,
  buildStopBlock,
  extractPatchText,
  extractToolCommand,
  extractToolName,
  getEffectiveCwd,
  getSessionConstraintsPath,
  getSessionId,
  readSessionState,
  sanitizeSessionId,
  updateSessionState,
  writeJson,
  writeSessionState,
} from './lib/hook-utils.mjs';
import {
  buildCompactionReinjectMessage,
  containsSensitiveContent,
  countTranscriptCompactionsFast,
  extractFallbackUserPromptsFromTranscript,
  inspectCompactionState,
  recordUserPrompt,
  selectImportantUserPrompt,
} from './lib/compaction-guard.mjs';
import { handleCompactionEvent } from './session-compaction-reinject.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';

const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMPACTION_SCRIPT = path.join(HOOKS_DIR, 'session-compaction-reinject.mjs');
const HOOK_UTILS_URL = pathToFileURL(path.join(HOOKS_DIR, 'lib', 'hook-utils.mjs')).href;

async function withTempHookEnvAsync(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-hook-reinject-async-'));
  const stateDir = path.join(root, 'hook-state');
  const constraintsDir = path.join(root, 'session-constraints');
  const prevStateDir = process.env.CODEX_HOOK_STATE_DIR;
  const prevConstraintsDir = process.env.CODEX_CONSTRAINTS_DIR;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  process.env.CODEX_CONSTRAINTS_DIR = constraintsDir;
  try {
    return await fn({ root, stateDir, constraintsDir });
  } finally {
    if (prevStateDir === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = prevStateDir;
    if (prevConstraintsDir === undefined) delete process.env.CODEX_CONSTRAINTS_DIR;
    else process.env.CODEX_CONSTRAINTS_DIR = prevConstraintsDir;
    rmSync(root, { recursive: true, force: true });
  }
}

function withTempHookEnv(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-hook-reinject-'));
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

function makeCodexUserMessageLine(items) {
  const content = items.map((item) => ({
    type: item.type ?? 'input_text',
    text: item.text,
  }));
  const metadata = items.map((item) => ({
    provenance: { type: item.provenance },
  }));
  return JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content,
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: metadata,
      },
    },
  });
}

function makeCompactedLine(turn = 1) {
  return JSON.stringify({
    type: 'compacted',
    payload: { message: `compaction-${turn}` },
  });
}

test('hook-utils: 原子写盘、0700/0600 权限、无临时文件残留且自动清理 7 天过期状态', () => {
  withTempHookEnv(({ stateDir }) => {
    const staleFile = path.join(stateDir, 'stale-session.json');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(staleFile, JSON.stringify({ old: true }), { mode: 0o600 });
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(staleFile, eightDaysAgo, eightDaysAgo);

    const recentFile = path.join(stateDir, 'recent-session.json');
    writeFileSync(recentFile, JSON.stringify({ recent: true }), { mode: 0o600 });

    const written = writeSessionState('sess-perm-01', { lastUserInput: '你好', count: 2 });
    assert.equal(written, true);

    const stateFile = path.join(stateDir, 'sess-perm-01.json');
    const files = readdirSync(stateDir);
    assert.equal(files.some((name) => name.startsWith('.tmp-')), false, '不应遗留 .tmp-* 文件');
    assert.equal(files.includes('stale-session.json'), false, '应清理超过 7 天的旧状态文件');
    assert.equal(files.includes('recent-session.json'), true, '应保留 7 天内的状态文件');
    assert.equal(files.includes('sess-perm-01.json'), true);

    if (process.platform !== 'win32') {
      assert.equal(statSync(stateDir).mode & 0o777, 0o700, '状态目录权限应为 0700');
      assert.equal(statSync(stateFile).mode & 0o777, 0o600, '状态文件权限应为 0600');
    }

    assert.deepEqual(readSessionState('sess-perm-01'), { lastUserInput: '你好', count: 2 });
  });
});

test('hook-utils: ID 清洗、CWD 优先级、工具提取与 Codex 输出构造器符合 Schema', () => {
  assert.equal(getSessionId({ session_id: 's1', thread_id: 't1' }), 's1');
  assert.equal(getSessionId({ thread_id: 't1' }), 't1');
  assert.equal(getSessionId({}), '');

  const safe = sanitizeSessionId('../evil/../../session:id');
  assert.equal(safe.includes('/'), false);
  assert.equal(safe.includes('..'), false);
  assert.equal(sanitizeSessionId('   '), 'default');
  assert.equal(sanitizeSessionId('CON'), '_CON');
  assert.equal(sanitizeSessionId('nul'), '_nul');
  assert.equal(sanitizeSessionId('com1.json'), '_com1.json');
  assert.equal(sanitizeSessionId('LPT9'), '_LPT9');
  assert.equal(sanitizeSessionId('console'), 'console');

  assert.equal(getEffectiveCwd({ cwd: '/a', workspace_cwd: '/b' }), '/a');
  assert.equal(getEffectiveCwd({ workspace_cwd: '/b', current_working_directory: '/c' }), '/b');
  assert.equal(getEffectiveCwd({ current_working_directory: '/c', project_root: '/d' }), '/c');
  assert.equal(getEffectiveCwd({ project_root: '/d' }), '/d');
  assert.equal(getEffectiveCwd({}), process.cwd());

  assert.equal(extractToolName({ tool_name: 'Bash' }), 'Bash');
  assert.equal(extractToolCommand({ tool_input: { command: 'git status' } }), 'git status');
  assert.equal(extractToolCommand({ tool_input: { cmd: 'ls -la' } }), 'ls -la');
  assert.equal(
    extractPatchText({ tool_input: { command: '*** Begin Patch\n*** End Patch' } }),
    '*** Begin Patch\n*** End Patch',
  );

  assert.deepEqual(buildPreToolDeny('禁止执行'), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: '禁止执行',
    },
  });

  assert.deepEqual(buildPreToolUpdatedInput({ pageId: 1, bringToFront: false }), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { pageId: 1, bringToFront: false },
    },
  });
  assert.equal(buildPreToolUpdatedInput(null), null);
  assert.equal(buildPreToolUpdatedInput([]), null);
  assert.equal(buildPreToolUpdatedInput({}), null);
  assert.equal(buildPreToolUpdatedInput('raw'), null);

  assert.deepEqual(buildHookContext(' SessionStart ', '重注内容'), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: '重注内容',
    },
  });
  assert.equal(buildHookContext('PostCompact', '不应返回'), null);
  assert.equal(buildHookContext(' PostCompact ', '不应返回'), null);
  assert.equal(buildHookContext('Stop', '不应返回'), null);
  assert.equal(buildHookContext('SubagentStart', '不应返回'), null);
  assert.deepEqual(buildStopBlock('请先补跑校验'), {
    decision: 'block',
    reason: '请先补跑校验',
  });

  // writeJson 拒绝数组与空值
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    writeJson(null);
    writeJson([1, 2]);
    writeJson({ ok: true });
  } finally {
    process.stdout.write = origWrite;
  }
  assert.deepEqual(chunks, ['{"ok":true}']);
});

test('hook-utils: 多进程并发 updateSessionState 不丢字段，且支持过期锁回收、chmod 容错与 rename 瞬态重试', async (t) => {
  await withTempHookEnvAsync(async ({ root, stateDir }) => {
    // 1. 过期锁自动回收
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const lockFile = path.join(stateDir, 'sess-lock.lock');
    writeFileSync(lockFile, '999999:0\n', 'utf8');
    const staleTime = new Date(Date.now() - 30 * 1000);
    utimesSync(lockFile, staleTime, staleTime);

    const recovered = updateSessionState('sess-lock', (state) => {
      state.recovered = true;
      return 'ok';
    });
    assert.equal(recovered, 'ok');
    assert.equal(readSessionState('sess-lock').recovered, true);
    assert.equal(existsSync(lockFile), false, '更新完成后应释放锁文件');

    // 2. chmodSync 抛 EPERM 不阻断写盘，且 renameSync 遇 EBUSY 重试后成功
    let renameCalls = 0;
    const ok = writeSessionState(
      'sess-resilient',
      { resilient: 1 },
      {
        chmod: () => {
          const err = new Error('Operation not permitted');
          err.code = 'EPERM';
          throw err;
        },
        rename: (src, dst) => {
          renameCalls += 1;
          if (renameCalls <= 2) {
            const err = new Error('Resource busy');
            err.code = 'EBUSY';
            throw err;
          }
          renameSync(src, dst);
        },
      },
    );
    assert.equal(ok, true);
    assert.equal(renameCalls, 3);
    assert.equal(readSessionState('sess-resilient').resilient, 1);

    // 3. 触发清理时删除过期普通文件，且 10 分钟节流窗口内不重复扫目录
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const expiredRegular = path.join(stateDir, 'expired-regular.json');
    writeFileSync(expiredRegular, '{"expired":true}', 'utf8');
    utimesSync(expiredRegular, eightDaysAgo, eightDaysAgo);

    // 把节流标记拨回 20 分钟前，强制触发一轮真实清理
    const stampPath = path.join(stateDir, '.cleanup-ts');
    const twentyMinsAgo = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(stampPath, twentyMinsAgo, twentyMinsAgo);

    writeSessionState('sess-after-cleanup', { v: 1 });
    assert.equal(existsSync(expiredRegular), false, '触发清理时应删除超过 7 天的普通状态文件');

    // 紧接着在节流窗口内再次写入，新放入的过期文件暂不被重复扫目录删除
    const throttledStale = path.join(stateDir, 'added-after-stamp.json');
    writeFileSync(throttledStale, '{"throttled":true}', 'utf8');
    utimesSync(throttledStale, eightDaysAgo, eightDaysAgo);
    writeSessionState('sess-throttle', { v: 2 });
    assert.equal(existsSync(throttledStale), true, '节流窗口内不应重复扫目录清理');

    await t.test('清理阶段 lstat 不跟随软链删除外部目标', (sub) => {
      const externalFile = path.join(root, 'external.json');
      writeFileSync(externalFile, '{"keep":true}', 'utf8');
      utimesSync(externalFile, eightDaysAgo, eightDaysAgo);
      const symlinkJson = path.join(stateDir, 'old-link.json');
      try {
        symlinkSync(externalFile, symlinkJson);
      } catch (err) {
        if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
          sub.skip(`Windows 无文件符号链接权限 (${err.code})，跳过软链清理保护断言`);
          return;
        }
        throw err;
      }

      utimesSync(stampPath, twentyMinsAgo, twentyMinsAgo);
      assert.equal(writeSessionState('sess-after-symlink-cleanup', { v: 3 }), true);
      assert.equal(existsSync(throttledStale), false, '本轮清理应实际执行并删除过期的普通状态文件');
      assert.equal(existsSync(symlinkJson), true, 'lstatSync 不应把软链当作普通文件删除');
      assert.equal(existsSync(externalFile), true, '不得穿透软链删除外部目标文件');
    });

    // 4. 4 个并发子进程写入同一 sessionId 的独立字段与共享计数器，不得互相覆盖
    const workerScript = `
      import { updateSessionState } from ${JSON.stringify(HOOK_UTILS_URL)};
      const idx = process.argv[1];
      updateSessionState('sess-concurrent', (state) => {
        state['worker_' + idx] = true;
        state.counter = (state.counter ?? 0) + 1;
      });
    `;
    const workers = [0, 1, 2, 3].map(
      (idx) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, String(idx)], {
            env: { ...process.env, CODEX_HOOK_STATE_DIR: stateDir },
            stdio: 'inherit',
          });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`worker ${idx} exited with code ${code}`));
          });
        }),
    );
    await Promise.all(workers);

    const merged = readSessionState('sess-concurrent');
    assert.equal(merged.counter, 4);
    assert.equal(merged.worker_0, true);
    assert.equal(merged.worker_1, true);
    assert.equal(merged.worker_2, true);
    assert.equal(merged.worker_3, true);
  });
});

test('锁获取失败不运行更新器，缺失会话 ID 不读取或写入默认状态', () => {
  withTempHookEnv(({ stateDir }) => {
    writeSessionState('locked', { value: 1 });
    writeFileSync(path.join(stateDir, 'locked.lock'), 'held');
    let called = false;
    assert.equal(updateSessionState('locked', (state) => {
      called = true;
      state.value = 2;
    }, { maxAttempts: 1, staleMs: 60_000 }), undefined);
    assert.equal(called, false);
    assert.deepEqual(readSessionState('locked'), { value: 1 });

    writeSessionState('write-fails', { value: 1 });
    const failed = updateSessionState('write-fails', (state) => {
      state.value = 2;
      return 'not-persisted';
    }, { rename: () => { throw new Error('synthetic write failure'); } });
    assert.equal(failed, undefined);
    assert.deepEqual(readSessionState('write-fails'), { value: 1 });

    writeSessionState('default', { sentinel: true });
    assert.deepEqual(readSessionState(''), {});
    assert.equal(writeSessionState('', { leaked: true }), false);
    assert.equal(updateSessionState('', (state) => {
      state.leaked = true;
      return 'ephemeral';
    }), 'ephemeral');
    assert.deepEqual(readSessionState('default'), { sentinel: true });
  });
});

test('extractFallbackUserPromptsFromTranscript: 同下标配对仅提取 user 的 input_text 并跳过空 metadata', () => {
  withTempHookEnv(({ root }) => {
    const transcriptPath = path.join(root, 'session.jsonl');
    const lines = [
      makeCodexUserMessageLine([
        { provenance: 'agents_md', text: '# AGENTS.md 全局规则' },
        { provenance: 'harness', text: '<environment_context>cwd=/tmp</environment_context>' },
        { provenance: 'user', text: '第一轮真实指令：本会话放行单测' },
      ]),
      // 空 content_item_metadata 消息不得混入
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '缺少 metadata 的系统注入文本' }],
          internal_chat_message_metadata_passthrough: {
            content_item_metadata: [],
          },
        },
      }),
      // 无 metadata 字段消息不得混入
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '无 metadata 的注入文本' }],
        },
      }),
      // 含非 input_text 图片项与多段 user 文本
      makeCodexUserMessageLine([
        { provenance: 'harness', text: 'harness-note' },
        { provenance: 'user', type: 'input_image', text: 'ignored-image' },
        { provenance: 'user', text: '第二轮真实指令：只改 codex 目录' },
      ]),
      // 损坏行应安全忽略
      '{invalid json',
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const prompts = extractFallbackUserPromptsFromTranscript(transcriptPath);
    assert.deepEqual(prompts, [
      '第一轮真实指令：本会话放行单测',
      '第二轮真实指令：只改 codex 目录',
    ]);
  });
});

test('countTranscriptCompactionsFast: 增量偏移扫描、缓存命中、追加递增、缩短和切路径重置', () => {
  withTempHookEnv(({ root }) => {
    const fileA = path.join(root, 'a.jsonl');
    const fileB = path.join(root, 'b.jsonl');
    const state = {};

    const initial = [
      makeCodexUserMessageLine([{ provenance: 'user', text: '这里正文提到 "compacted" 但不是压缩行' }]),
      makeCompactedLine(1),
    ].join('\n') + '\n';
    writeFileSync(fileA, initial, 'utf8');

    const r1 = countTranscriptCompactionsFast(fileA, state);
    assert.equal(r1.ok, true);
    assert.equal(r1.count, 1);
    assert.equal(r1.mode, 'full');
    assert.equal(state.compactionScan.path, normalizeFsPath(fileA));
    assert.equal(state.compactionScan.count, 1);
    assert.equal(state.compactionScan.offset, Buffer.byteLength(initial, 'utf8'));
    assert.equal(typeof state.compactionScan.mtimeMs, 'number');

    // 文件未变时命中缓存
    const r2 = countTranscriptCompactionsFast(fileA, state);
    assert.equal(r2.ok, true);
    assert.equal(r2.count, 1);
    assert.equal(r2.mode, 'cache');
    assert.equal(r2.changed, false);

    // 追加普通行与第 2 次 compacted（无尾随换行 -> 补齐换行不重复计数）
    appendFileSync(fileA, makeCompactedLine(2), 'utf8');
    const r3 = countTranscriptCompactionsFast(fileA, state);
    assert.equal(r3.ok, true);
    assert.equal(r3.count, 2);
    assert.equal(r3.mode, 'incremental');

    appendFileSync(
      fileA,
      `\n${makeCodexUserMessageLine([{ provenance: 'user', text: '继续' }])}\n`,
      'utf8',
    );
    const r4 = countTranscriptCompactionsFast(fileA, state);
    assert.equal(r4.ok, true);
    assert.equal(r4.count, 2);
    assert.equal(r4.mode, 'incremental');

    // 文件缩短自动归零重置
    const shortened = `${makeCodexUserMessageLine([{ provenance: 'user', text: '新日志' }])}\n`;
    writeFileSync(fileA, shortened, 'utf8');
    const r5 = countTranscriptCompactionsFast(fileA, state);
    assert.equal(r5.ok, true);
    assert.equal(r5.count, 0);
    assert.equal(r5.mode, 'full');
    assert.equal(state.compactionScan.count, 0);

    // 切换路径自动归零重置
    writeFileSync(fileB, `${makeCompactedLine(1)}\n${makeCompactedLine(2)}\n`, 'utf8');
    const r6 = countTranscriptCompactionsFast(fileB, state);
    assert.equal(r6.ok, true);
    assert.equal(r6.count, 2);
    assert.equal(r6.mode, 'full');
    assert.equal(state.compactionScan.path, normalizeFsPath(fileB));
  });
});

function setupCompactionFixture({ root, sessionId }) {
  const transcriptPath = path.join(root, `${sessionId}.jsonl`);
  const constraintsPath = getSessionConstraintsPath(sessionId);
  mkdirSync(path.dirname(constraintsPath), { recursive: true });
  writeFileSync(
    constraintsPath,
    '- 原话：本会话放行单测，不要动上一阶段提交\n- 生效范围：当前任务\n',
    'utf8',
  );

  const lines = [];
  const state = readSessionState(sessionId);
  for (let i = 1; i <= 12; i += 1) {
    const prompt = i <= 2
      ? `第 ${i} 轮用户原话指令：本会话禁止修改文件`
      : `第 ${i} 轮普通请求`;
    recordUserPrompt(state, prompt, `turn-${i}`);
    lines.push(makeCodexUserMessageLine([{ provenance: 'user', text: prompt }]));
  }
  lines.push(makeCompactedLine(1));
  writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
  writeSessionState(sessionId, state);

  return { transcriptPath, constraintsPath };
}

test('双事件去重场景 A: PostCompact -> SessionStart(compact) -> UserPromptSubmit 仅 SessionStart 注入一次', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-scene-a';
    const { transcriptPath } = setupCompactionFixture({ root, sessionId });

    const r1 = handleCompactionEvent({
      hook_event_name: 'PostCompact',
      trigger: 'auto',
      session_id: sessionId,
      turn_id: 'turn-12',
      transcript_path: transcriptPath,
    });
    assert.equal(r1, null, 'PostCompact 必须静默返回 null，不得返回 hookSpecificOutput');
    assert.equal(readSessionState(sessionId).compactionScan, undefined, 'PostCompact 不应扫描 transcript');

    const r2 = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      transcript_path: transcriptPath,
    });
    assert.equal(r2?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(r2.hookSpecificOutput.additionalContext, /上下文压缩防失忆重注/);
    assert.match(r2.hookSpecificOutput.additionalContext, /本会话放行单测，不要动上一阶段提交/);
    assert.match(r2.hookSpecificOutput.additionalContext, /第 1 轮用户原话指令/);
    assert.match(r2.hookSpecificOutput.additionalContext, /第 2 轮用户原话指令/);
    assert.doesNotMatch(r2.hookSpecificOutput.additionalContext, /第 12 轮普通请求/);

    const r3 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-13',
      transcript_path: transcriptPath,
      prompt: '继续执行下一步',
    });
    assert.equal(r3, null, '后续 UserPromptSubmit 不得重复注入');
  });
});

test('双事件去重场景 B: SessionStart(compact) -> PostCompact -> UserPromptSubmit 仅 SessionStart 注入一次', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-scene-b';
    const { transcriptPath } = setupCompactionFixture({ root, sessionId });

    const r1 = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      transcript_path: transcriptPath,
    });
    assert.equal(r1?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(r1.hookSpecificOutput.additionalContext, /第 1 轮用户原话指令/);

    const r2 = handleCompactionEvent({
      hook_event_name: 'PostCompact',
      trigger: 'manual',
      session_id: sessionId,
      turn_id: 'turn-12',
      transcript_path: transcriptPath,
    });
    assert.equal(r2, null);
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, false, '锚点已注入时 PostCompact 不得重新置位');

    const r3 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-13',
      transcript_path: transcriptPath,
      prompt: '继续检查',
    });
    assert.equal(r3, null, '后续 UserPromptSubmit 不得重复注入');
  });
});

test('双事件去重场景 C: 仅 PostCompact -> UserPromptSubmit 补注一次并清标，下一轮不再注入', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-scene-c';
    const { transcriptPath } = setupCompactionFixture({ root, sessionId });

    const r1 = handleCompactionEvent({
      hook_event_name: 'PostCompact',
      trigger: 'auto',
      session_id: sessionId,
      turn_id: 'turn-12',
      transcript_path: transcriptPath,
    });
    assert.equal(r1, null);
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, true);

    const r2 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-13',
      transcript_path: transcriptPath,
      prompt: '继续做任务',
    });
    assert.equal(r2?.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    assert.match(r2.hookSpecificOutput.additionalContext, /本会话放行单测，不要动上一阶段提交/);
    assert.match(r2.hookSpecificOutput.additionalContext, /第 1 轮用户原话指令/);
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, false);

    const r3 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-14',
      transcript_path: transcriptPath,
      prompt: '再看下结果',
    });
    assert.equal(r3, null, '补注清标后下一轮不再注入');
  });
});

test('日志压缩记录晚于 SessionStart 写入时，后续提示不重复注入', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'late-anchor';
    const transcriptPath = path.join(root, 'late-anchor.jsonl');
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n');
    assert.ok(handleCompactionEvent({ hook_event_name: 'SessionStart', source: 'compact', session_id: sessionId, transcript_path: transcriptPath }));
    handleCompactionEvent({ hook_event_name: 'PostCompact', session_id: sessionId, turn_id: 'old', transcript_path: transcriptPath });
    writeFileSync(transcriptPath, `${makeCompactedLine()}\n`);
    assert.equal(handleSessionContextGuard({ session_id: sessionId, turn_id: 'next', transcript_path: transcriptPath, prompt: '继续' }), null);
    assert.equal(readSessionState(sessionId).lastInjectedCompactionCount, 1);
  });
});

test('无日志时 PostCompact 补注后，迟到的 SessionStart 不重复注入', () => {
  withTempHookEnv(() => {
    const sessionId = 'late-start';
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n');
    handleCompactionEvent({ hook_event_name: 'PostCompact', session_id: sessionId, turn_id: 'old' });
    assert.ok(handleSessionContextGuard({ session_id: sessionId, turn_id: 'next', prompt: '继续' }));
    assert.equal(handleCompactionEvent({ hook_event_name: 'SessionStart', source: 'compact', session_id: sessionId }), null);
  });
});

test('下一轮提示前出现两次不同压缩时，第二次 PostCompact 仍能触发补注', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'two-compactions';
    const transcriptPath = path.join(root, 'two-compactions.jsonl');
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n');
    writeFileSync(transcriptPath, `${makeCompactedLine(1)}\n`);
    assert.ok(handleCompactionEvent({ hook_event_name: 'SessionStart', source: 'compact', session_id: sessionId, transcript_path: transcriptPath }));
    handleCompactionEvent({ hook_event_name: 'PostCompact', session_id: sessionId, turn_id: 'first' });
    appendFileSync(transcriptPath, `${makeCompactedLine(2)}\n`);
    handleCompactionEvent({ hook_event_name: 'PostCompact', session_id: sessionId, turn_id: 'second' });
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, true);
    const output = handleSessionContextGuard({ session_id: sessionId, turn_id: 'next', transcript_path: transcriptPath, prompt: '继续' });
    assert.match(output?.hookSpecificOutput?.additionalContext ?? '', /第 2 次/);
  });
});

test('两次 SessionStart 均无 turn_id 时，各自的 PostCompact 不重复标记', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'two-start-first';
    const transcriptPath = path.join(root, 'two-start-first.jsonl');
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n');
    writeFileSync(transcriptPath, `${makeCompactedLine(1)}\n`);

    for (let round = 1; round <= 2; round += 1) {
      if (round === 2) appendFileSync(transcriptPath, `${makeCompactedLine(round)}\n`);
      const start = handleCompactionEvent({ hook_event_name: 'SessionStart', source: 'compact', session_id: sessionId, transcript_path: transcriptPath });
      assert.match(start?.hookSpecificOutput?.additionalContext ?? '', new RegExp(`第 ${round} 次`));
      assert.equal(handleCompactionEvent({ hook_event_name: 'PostCompact', session_id: sessionId, turn_id: `compact-${round}`, transcript_path: transcriptPath }), null);
      assert.equal(readSessionState(sessionId).pendingCompactionReinject, false);
      assert.equal(handleSessionContextGuard({ session_id: sessionId, turn_id: `next-${round}`, transcript_path: transcriptPath, prompt: '继续' }), null);
    }
  });
});

test('状态写入失败时 SessionStart 和 UserPromptSubmit 仍返回脱敏补注，稍后可重试', () => {
  withTempHookEnv(({ root, stateDir }) => {
    const marker = 'SYNTHETIC_WRITE_FAILURE_SECRET';
    for (const event of ['SessionStart', 'UserPromptSubmit']) {
      const sessionId = `write-failure-${event}`;
      const transcriptPath = path.join(root, `${sessionId}.jsonl`);
      const lines = [
        `本会话禁止修改文件，OPENAI_API_KEY=${marker}`,
        '本会话禁止修改配置',
        ...Array.from({ length: 10 }, (_, i) => `普通请求 ${i}`),
      ].map((text) => makeCodexUserMessageLine([{ provenance: 'user', text }]));
      writeFileSync(transcriptPath, `${lines.join('\n')}\n${makeCompactedLine()}\n`);
      const constraintsPath = getSessionConstraintsPath(sessionId);
      mkdirSync(path.dirname(constraintsPath), { recursive: true });
      writeFileSync(constraintsPath, `- 本会话放行单测\n- Cookie: ${marker}\n`);
      const blockedTarget = path.join(stateDir, `${sessionId}.json`);
      mkdirSync(blockedTarget, { recursive: true });
      const input = { session_id: sessionId, turn_id: 'turn', transcript_path: transcriptPath };
      const run = () => event === 'SessionStart'
        ? handleCompactionEvent({ ...input, hook_event_name: event, source: 'compact' })
        : handleSessionContextGuard({ ...input, hook_event_name: event, prompt: '继续' });
      const failedWriteOutput = run()?.hookSpecificOutput?.additionalContext ?? '';
      assert.match(failedWriteOutput, /本会话放行单测/);
      assert.match(failedWriteOutput, /本会话禁止修改配置/);
      assert.doesNotMatch(failedWriteOutput, new RegExp(marker));
      assert.deepEqual(readSessionState(sessionId), {});

      rmSync(blockedTarget, { recursive: true, force: true });
      const retryOutput = run()?.hookSpecificOutput?.additionalContext ?? '';
      assert.match(retryOutput, /本会话放行单测/);
      assert.doesNotMatch(retryOutput, new RegExp(marker));
      assert.equal(readSessionState(sessionId).lastInjectedCompactionCount, 1);
    }
  });
});

test('buildCompactionReinjectMessage: state.userPrompts 为空时回退扫描 transcript，充足时跳过 transcript 且遵守字符上限', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-fallback-01';
    const transcriptPath = path.join(root, 'fallback.jsonl');
    const lines = [];
    for (let i = 1; i <= 12; i += 1) {
      const text = i <= 2 ? `回退轮次-${i}：本会话禁止修改文件` : `普通轮次-${i}`;
      lines.push(makeCodexUserMessageLine([{ provenance: 'user', text }]));
    }
    lines.push(makeCompactedLine(1));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const msg = buildCompactionReinjectMessage({
      sessionId,
      state: {},
      transcriptPath,
      compactionCount: 1,
    });
    assert.match(msg, /回退轮次-1/);
    assert.match(msg, /回退轮次-2/);
    assert.doesNotMatch(msg, /普通轮次-12/);

    // state.userPrompts 已有足够条目时直接使用状态缓存，不依赖 transcript 内容
    const state = {};
    for (let i = 1; i <= 12; i += 1) {
      recordUserPrompt(state, i === 1 ? `内存记录-${i}：本会话禁止修改文件` : `普通轮次-${i}`, `t-${i}`);
    }
    const fromState = buildCompactionReinjectMessage({
      sessionId: 'sess-memory-01',
      state,
      transcriptPath,
      compactionCount: 1,
    });
    assert.match(fromState, /内存记录-1/);
    assert.doesNotMatch(fromState, /回退轮次-1/);

    // 约束正文和早期指令均遵守字符上限。
    const longSessionId = 'sess-trunc-01';
    const constraintsPath = getSessionConstraintsPath(longSessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, `${'约'.repeat(4200)}\n`, 'utf8');

    const longState = {};
    for (let i = 1; i <= 30; i += 1) {
      recordUserPrompt(longState, `本会话禁止修改文件，指令${i}_${'甲'.repeat(500)}`, `lt-${i}`);
    }
    const truncatedMsg = buildCompactionReinjectMessage({
      sessionId: longSessionId,
      state: longState,
      transcriptPath: '',
      compactionCount: 1,
    });
    const [headerPart, constraintsPart, earlyPart] = truncatedMsg.split('\n\n## ');
    assert.ok(headerPart.includes('上下文压缩防失忆重注'));
    const constraintsBody = constraintsPart.split('\n').slice(1).join('\n');
    const earlyBody = earlyPart.split('\n').slice(1).join('\n');
    assert.ok(constraintsBody.length <= 3000, `约束正文超限：${constraintsBody.length}`);
    assert.match(constraintsBody, /已截断/);
    assert.ok(earlyBody.length <= 1400, `早期指令超限：${earlyBody.length}`);
    assert.match(earlyBody, /未展开/);
  });
});

test('早期重注只保留边界并优先明确约束，旧状态和回退日志中的敏感内容不输出', () => {
  withTempHookEnv(({ root }) => {
    const transcriptPath = path.join(root, 'sensitive-fixture.jsonl');
    const secret = 'EXAMPLE_SECRET_987654321';
    const prompts = [
      `本会话禁止修改代码，API_KEY=${secret}`,
      '记住以后每次优先处理任务范围',
      '本会话禁止修改文件',
      ...Array.from({ length: 10 }, (_, i) => `普通请求 ${i}`),
    ];
    writeFileSync(transcriptPath, `${prompts.map((text) => makeCodexUserMessageLine([{ provenance: 'user', text }])).join('\n')}\n${makeCompactedLine()}\n`);
    const extracted = extractFallbackUserPromptsFromTranscript(transcriptPath, { beforeLastCompaction: true });
    assert.equal(extracted[0], '');
    assert.equal(extracted.length, 13);
    const fallback = buildCompactionReinjectMessage({ transcriptPath, maxEarlyChars: 100 });
    assert.doesNotMatch(fallback, new RegExp(secret));
    assert.match(fallback, /本会话禁止修改文件/);
    assert.ok(fallback.indexOf('本会话禁止修改文件') < fallback.indexOf('记住以后每次优先处理任务范围'));
    assert.doesNotMatch(fallback, /普通请求/);

    const legacy = {
      userPrompts: prompts.map((text, index) => ({ turnIndex: index + 1, text })),
      lastUserInput: `password=${secret}`,
    };
    const fromLegacy = buildCompactionReinjectMessage({ state: legacy });
    assert.doesNotMatch(fromLegacy, new RegExp(secret));
    assert.match(fromLegacy, /本会话禁止修改文件/);
    recordUserPrompt(legacy, `本会话禁止修改配置，password=${secret}`, 'new');
    assert.doesNotMatch(JSON.stringify(legacy), new RegExp(secret));
    assert.equal(legacy.lastUserInput, undefined);

    const constraintsPath = getSessionConstraintsPath('sensitive-constraints');
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(
      constraintsPath,
      [
        '- 本会话禁止修改文件',
        `- api_key: ${secret}`,
        '- password:',
        '',
        `  ${secret}`,
        'API_KEY:',
        '密码:',
        'MyActualSecretChained',
      ].join('\n') + '\n',
    );
    const fromConstraints = buildCompactionReinjectMessage({ sessionId: 'sensitive-constraints' });
    assert.match(fromConstraints, /本会话禁止修改文件/);
    assert.doesNotMatch(fromConstraints, new RegExp(secret));
    assert.doesNotMatch(fromConstraints, /MyActualSecretChained/);

    // 开发术语讨论不被误杀、长重复前缀线性耗时、逗号混合授权保留高信号子句
    for (const safeText of [
      '本会话禁止修改 token refresh 逻辑',
      '本会话不要动 cookie parser 模块',
      'Allow unit tests for token refresh module',
      '本会话禁止改动 password validation 单测',
      '协议 token: REVIEW_MODE 不要改',
      'Allow unit tests for basic layout',
      'Do not modify basic config',
      '本会话禁止修改 basic settings 组件',
      '本会话不要改 Basic authentication 逻辑',
      '本会话禁止修改 Bearer authorization 中间件',
      '本会话不要改 Bearer header 格式',
    ]) {
      assert.equal(containsSensitiveContent(safeText), false, `不应误杀: ${safeText}`);
      assert.ok(selectImportantUserPrompt(safeText).length > 0, `应保留: ${safeText}`);
    }
    for (const sensitiveText of [
      'password: MySecret123',
      'token=abc123def456',
      'Bearer abcdef1234567890',
      'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig12345678',
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'Basic dXNlcjpwYXNzMTIz',
      'sk-proj-1234567890abcdef',
      '密码：secret123',
      'API_KEY: xyz_987654',
    ]) {
      assert.equal(containsSensitiveContent(sensitiveText), true, `应拦截: ${sensitiveText}`);
    }
    const t0 = performance.now();
    assert.equal(containsSensitiveContent(`${'a-'.repeat(6000)}x`), false);
    assert.ok(performance.now() - t0 < 50, '长重复前缀必须线性耗时');
    assert.equal(
      selectImportantUserPrompt('本次任务放行单测，顺便说说为什么默认禁止单测'),
      '本次任务放行单测',
    );
    assert.equal(
      selectImportantUserPrompt('本次任务许可全面自动化测试，另外这个改动会影响主仓吗？'),
      '本次任务许可全面自动化测试',
    );
  });
});

test('带前缀的敏感字段和 Cookie 在状态、日志回退及 JSON 中均不保留', () => {
  withTempHookEnv(({ root }) => {
    for (const [index, label] of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DATABASE_PASSWORD', 'Cookie'].entries()) {
      for (const json of [false, true]) {
        const marker = `SYNTHETIC_MARKER_${index}_${json ? 'JSON' : 'TEXT'}`;
        const assignment = json ? JSON.stringify({ settings: { [label]: marker } }) : `${label}=${marker}`;
        const prompt = `本会话禁止修改文件，${assignment}`;
        const state = {};
        recordUserPrompt(state, prompt, '1');
        assert.doesNotMatch(JSON.stringify(state), new RegExp(marker), label);

        const legacy = { userPrompts: [
          { turnIndex: 1, text: prompt },
          { turnIndex: 2, text: '本会话禁止修改配置' },
          ...Array.from({ length: 10 }, (_, i) => ({ turnIndex: i + 3, text: `普通请求 ${i}` })),
        ] };
        const fromLegacy = buildCompactionReinjectMessage({ state: legacy });
        assert.match(fromLegacy, /本会话禁止修改配置/);
        assert.doesNotMatch(fromLegacy, new RegExp(marker), label);

        const transcriptPath = path.join(root, `sensitive-${index}-${json}.jsonl`);
        const lines = [prompt, '本会话禁止修改配置', ...Array.from({ length: 10 }, (_, i) => `普通请求 ${i}`)]
          .map((text) => makeCodexUserMessageLine([{ provenance: 'user', text }]));
        writeFileSync(transcriptPath, `${lines.join('\n')}\n${makeCompactedLine()}\n`);
        const extracted = extractFallbackUserPromptsFromTranscript(transcriptPath, { beforeLastCompaction: true });
        assert.equal(extracted[0], '', label);
        const fallback = buildCompactionReinjectMessage({ transcriptPath });
        assert.match(fallback, /本会话禁止修改配置/);
        assert.doesNotMatch(fallback, new RegExp(marker), label);

        const sessionId = `sensitive-${index}-${json}`;
        const constraintsPath = getSessionConstraintsPath(sessionId);
        mkdirSync(path.dirname(constraintsPath), { recursive: true });
        writeFileSync(constraintsPath, `本会话禁止修改配置\n${assignment}\n`);
        const fromConstraints = buildCompactionReinjectMessage({ sessionId });
        assert.match(fromConstraints, /本会话禁止修改配置/);
        assert.doesNotMatch(fromConstraints, new RegExp(marker), label);
      }
    }
  });
});

test('countTranscriptCompactionsFast: 小文件(<256B)追加仍命中增量扫描且二次压缩可再次注入', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-small-and-second';
    const transcriptPath = path.join(root, 'small.jsonl');
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n', 'utf8');

    writeFileSync(transcriptPath, `${makeCompactedLine(1)}\n`, 'utf8');
    const state = {};
    const first = countTranscriptCompactionsFast(transcriptPath, state);
    assert.equal(first.mode, 'full');
    assert.equal(first.count, 1);

    appendFileSync(transcriptPath, `${makeCompactedLine(2)}\n`, 'utf8');
    const second = countTranscriptCompactionsFast(transcriptPath, state);
    assert.equal(second.mode, 'incremental', '小于 256 字节的初始文件追加后也应走增量扫描');
    assert.equal(second.count, 2);

    // 同一会话第 1 次压缩与第 2 次压缩各自精确注入一次
    const livePath = path.join(root, 'live.jsonl');
    writeFileSync(livePath, `${makeCompactedLine(1)}\n`, 'utf8');
    const s1 = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      transcript_path: livePath,
    });
    assert.match(s1?.hookSpecificOutput?.additionalContext ?? '', /第 1 次/);

    appendFileSync(livePath, `${makeCompactedLine(2)}\n`, 'utf8');
    const s2 = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      transcript_path: livePath,
    });
    assert.match(s2?.hookSpecificOutput?.additionalContext ?? '', /第 2 次/);

    const s3 = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-after-2',
      transcript_path: livePath,
      prompt: '继续',
    });
    assert.equal(s3, null);
  });
});

test('无 transcript_path 时无 turn_id 场景 B 不重复注入，缺失 source 返回 null，且 recordUserPrompt 限制 60 条', () => {
  withTempHookEnv(() => {
    const sessionId = 'sess-no-transcript';
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 不使用 worktree\n', 'utf8');

    // 缺失 source 或非 compact source 必须返回 null
    assert.equal(
      handleCompactionEvent({
        hook_event_name: 'SessionStart',
        session_id: sessionId,
      }),
      null,
      'SessionStart 缺失 source 时不得触发压缩重注',
    );
    assert.equal(
      handleCompactionEvent({
        hook_event_name: 'SessionStart',
        source: 'startup',
        session_id: sessionId,
      }),
      null,
    );

    // 场景 B（无 transcript 且 SessionStart 不带 turn_id -> PostCompact 带 turn_id -> UserPromptSubmit）
    const startOut = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
    });
    assert.equal(startOut?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.equal(readSessionState(sessionId).fallbackInjectedPendingNextPrompt, true);

    const postOut = handleCompactionEvent({
      hook_event_name: 'PostCompact',
      trigger: 'auto',
      session_id: sessionId,
      turn_id: 'turn-fallback-b',
    });
    assert.equal(postOut, null);
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, false);

    const promptOut = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-next-1',
      prompt: '继续处理下一步',
    });
    assert.equal(promptOut, null, 'UserPromptSubmit 不得重复注入');
    assert.equal(readSessionState(sessionId).fallbackInjectedPendingNextPrompt, false);

    // 下一轮新压缩仍可再次注入
    const nextCompactOut = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
    });
    assert.equal(nextCompactOut?.hookSpecificOutput?.hookEventName, 'SessionStart');

    // recordUserPrompt 按 turnId 去重并限制 60 条上限
    const state = {};
    for (let i = 1; i <= 75; i += 1) {
      recordUserPrompt(state, `第 ${i} 轮`, `t-${i}`);
    }
    recordUserPrompt(state, '第 75 轮更新：本会话禁止修改文件', 't-75');
    assert.equal(state.userPrompts.length, 60);
    assert.equal(state.userPrompts[0].turnIndex, 16);
    assert.equal(state.userPrompts[59].text, '第 75 轮更新：本会话禁止修改文件');
  });
});

test('路径归一化: 软链等价路径与 Windows 盘符大小写差异不误清零锚点', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-symlink-path';
    const realDir = path.join(root, 'real-dir');
    const linkDir = path.join(root, 'link-dir');
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const realPath = path.join(realDir, 'session.jsonl');
    const linkPath = path.join(linkDir, 'session.jsonl');
    writeFileSync(realPath, `${makeCompactedLine(1)}\n`, 'utf8');

    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 本会话放行单测\n', 'utf8');

    const first = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      transcript_path: realPath,
    });
    assert.equal(first?.hookSpecificOutput?.hookEventName, 'SessionStart');

    // 通过软链路径访问同一日志，应命中缓存且不重复注入
    const stateBefore = readSessionState(sessionId);
    const cachedScan = countTranscriptCompactionsFast(linkPath, stateBefore);
    assert.equal(cachedScan.mode, 'cache');
    assert.equal(cachedScan.count, 1);

    const second = handleSessionContextGuard({
      hook_event_name: 'UserPromptSubmit',
      session_id: sessionId,
      turn_id: 'turn-link',
      transcript_path: linkPath,
      prompt: '继续',
    });
    assert.equal(second, null, '软链等价路径不应清零压缩锚点');

    // Windows 盘符大小写等价路径在 scan.ok === true 时命中缓存且不触发 pathChanged
    assert.equal(
      isSamePath('C:\\Work\\Codex\\Session.jsonl', 'c:\\work\\codex\\session.jsonl', {
        platform: 'win32',
      }),
      true,
    );
    const winTarget = path.win32.resolve(realPath);
    const winState = { lastInjectedCompactionCount: 1 };
    const winFirst = countTranscriptCompactionsFast(realPath, winState, {
      platform: 'win32',
      realpath: (p) => (p === winTarget ? 'C:\\Work\\Codex\\Session.jsonl' : p),
    });
    assert.equal(winFirst.ok, true);
    assert.equal(winState.compactionScan.path, 'C:\\Work\\Codex\\Session.jsonl');

    const winSameCaseInspect = inspectCompactionState(winState, realPath, {
      platform: 'win32',
      realpath: (p) => (p === winTarget ? 'c:\\work\\codex\\session.jsonl' : p),
    });
    assert.equal(winSameCaseInspect.scan.ok, true);
    assert.equal(winSameCaseInspect.scan.mode, 'cache');
    assert.equal(winSameCaseInspect.effectiveLastInjected, 1);

    // 真正切换到不同 Windows 路径时应识别 pathChanged 并重置已注入基线
    const winDiffPathInspect = inspectCompactionState(winState, realPath, {
      platform: 'win32',
      realpath: (p) => (p === winTarget ? 'D:\\Other\\Codex\\Session.jsonl' : p),
    });
    assert.equal(winDiffPathInspect.scan.ok, true);
    assert.equal(winDiffPathInspect.scan.mode, 'full');
    assert.equal(winDiffPathInspect.effectiveLastInjected, 0);

    // 同平台注入虚拟 realpath 替身时，仍应读取真实文件并按虚拟路径判定缓存
    const samePlatformTarget = path.resolve(realPath);
    const virtualPathA = path.resolve(root, 'virtual-a', 'session.jsonl');
    const virtualPathB = path.resolve(root, 'virtual-b', 'session.jsonl');
    const samePlatformState = { lastInjectedCompactionCount: 1 };
    const samePlatformFirst = countTranscriptCompactionsFast(realPath, samePlatformState, {
      platform: process.platform,
      realpath: (p) => (p === samePlatformTarget ? virtualPathA : p),
    });
    assert.equal(samePlatformFirst.ok, true);
    assert.equal(samePlatformState.compactionScan.path, virtualPathA);

    const samePlatformCached = inspectCompactionState(samePlatformState, realPath, {
      platform: process.platform,
      realpath: (p) => (p === samePlatformTarget ? virtualPathA : p),
    });
    assert.equal(samePlatformCached.scan.ok, true);
    assert.equal(samePlatformCached.scan.mode, 'cache');
    assert.equal(samePlatformCached.effectiveLastInjected, 1);

    const samePlatformDiff = inspectCompactionState(samePlatformState, realPath, {
      platform: process.platform,
      realpath: (p) => (p === samePlatformTarget ? virtualPathB : p),
    });
    assert.equal(samePlatformDiff.scan.ok, true);
    assert.equal(samePlatformDiff.scan.mode, 'full');
    assert.equal(samePlatformDiff.effectiveLastInjected, 0);
  });
});

test('长会话 >60 轮回退补齐开篇指令，且 compacted 之后的新消息不混入', () => {
  withTempHookEnv(({ root }) => {
    const transcriptPath = path.join(root, 'long-session.jsonl');
    const lines = [];
    const state = {};
    for (let i = 1; i <= 65; i += 1) {
      const prompt = i === 1 || i === 6
        ? `第 ${i} 轮原始指令：本会话禁止修改文件`
        : `第 ${i} 轮普通请求`;
      recordUserPrompt(state, prompt, `turn-${i}`);
      lines.push(makeCodexUserMessageLine([{ provenance: 'user', text: prompt }]));
    }
    lines.push(makeCompactedLine(1));
    // 压缩后追加的新消息不得混入回退结果
    lines.push(makeCodexUserMessageLine([{ provenance: 'user', text: '压缩后的新消息-66' }]));
    lines.push(makeCodexUserMessageLine([{ provenance: 'user', text: '压缩后的新消息-67' }]));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const beforeCompact = extractFallbackUserPromptsFromTranscript(transcriptPath, {
      beforeLastCompaction: true,
    });
    assert.equal(beforeCompact.length, 65);
    assert.equal(beforeCompact[0], '第 1 轮原始指令：本会话禁止修改文件');
    assert.equal(beforeCompact[64], '第 65 轮普通请求');

    const allPrompts = extractFallbackUserPromptsFromTranscript(transcriptPath);
    assert.equal(allPrompts.length, 67);

    // 状态因 60 条上限丢掉 #1..#5 时，有 transcript 应回退补齐 #1 且不混入 #66
    assert.equal(state.userPrompts.length, 60);
    assert.equal(state.userPrompts[0].turnIndex, 6);

    const msgWithTranscript = buildCompactionReinjectMessage({
      sessionId: 'sess-long-65',
      state,
      transcriptPath,
      compactionCount: 1,
    });
    assert.match(msgWithTranscript, /\[#1\] 第 1 轮原始指令/);
    assert.match(msgWithTranscript, /压缩前共 65 轮/);
    assert.doesNotMatch(msgWithTranscript, /压缩后的新消息-66/);

    // 无 transcript 时标题总轮数仍应反映 userPromptSeq=65 而非 60
    const msgWithoutTranscript = buildCompactionReinjectMessage({
      sessionId: 'sess-long-65-notr',
      state,
      transcriptPath: '',
      compactionCount: 1,
    });
    assert.match(msgWithoutTranscript, /压缩前共 65 轮/);
    assert.match(msgWithoutTranscript, /\[#6\] 第 6 轮原始指令/);
  });
});

test('大文件 >256KB 跨块多字节 UTF-8 扫描无乱码，且同长覆写文件头触发 headHash 重扫', () => {
  withTempHookEnv(({ root }) => {
    const filePath = path.join(root, 'big-utf8.jsonl');
    // 构造超过 256KB 的超长多字节中文单行，强制跨越多个分块边界
    const hugePrompt = `开篇🚀${'中文字段边界测试'.repeat(20000)}结尾🎯`;
    const bigLine = makeCodexUserMessageLine([{ provenance: 'user', text: hugePrompt }]);
    assert.ok(Buffer.byteLength(bigLine, 'utf8') > 300 * 1024, '单行应大于 300KB');
    const secondPrompt = '跨块后的第二轮中文指令';
    const content = [
      bigLine,
      makeCodexUserMessageLine([{ provenance: 'user', text: secondPrompt }]),
      makeCompactedLine(1),
    ].join('\n') + '\n';
    writeFileSync(filePath, content, 'utf8');

    const scanState = {};
    const r1 = countTranscriptCompactionsFast(filePath, scanState);
    assert.equal(r1.ok, true);
    assert.equal(r1.count, 1);
    assert.equal(r1.mode, 'full');

    const extracted = extractFallbackUserPromptsFromTranscript(filePath, {
      beforeLastCompaction: true,
    });
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0], hugePrompt);
    assert.equal(extracted[1], secondPrompt);

    // 同长度（甚至更长）覆写文件头：应因 headHash 不匹配回退全量重扫
    const rewriteFile = path.join(root, 'head-rewrite.jsonl');
    const orig = `${makeCodexUserMessageLine([{ provenance: 'user', text: 'A'.repeat(300) }])}\n${makeCompactedLine(1)}\n`;
    writeFileSync(rewriteFile, orig, 'utf8');
    const st = {};
    const firstScan = countTranscriptCompactionsFast(rewriteFile, st);
    assert.equal(firstScan.count, 1);

    const replaced = `${makeCodexUserMessageLine([{ provenance: 'user', text: 'B'.repeat(320) }])}\n${makeCodexUserMessageLine([{ provenance: 'user', text: '无压缩替换行' }])}\n`;
    assert.ok(Buffer.byteLength(replaced, 'utf8') >= Buffer.byteLength(orig, 'utf8'));
    writeFileSync(rewriteFile, replaced, 'utf8');
    const secondScan = countTranscriptCompactionsFast(rewriteFile, st);
    assert.equal(secondScan.mode, 'full', '文件头被覆写时应回退全量重扫');
    assert.equal(secondScan.count, 0);
  });
});

test('CLI 入口: PostCompact 无输出，SessionStart(compact) 输出规范 JSON', () => {
  withTempHookEnv(({ root, stateDir, constraintsDir }) => {
    const sessionId = 'sess-cli-01';
    const { transcriptPath } = setupCompactionFixture({ root, sessionId });
    const env = {
      ...process.env,
      CODEX_HOOK_STATE_DIR: stateDir,
      CODEX_CONSTRAINTS_DIR: constraintsDir,
    };

    const postOut = execFileSync(process.execPath, [COMPACTION_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'PostCompact',
        trigger: 'auto',
        session_id: sessionId,
        turn_id: 'turn-12',
        transcript_path: transcriptPath,
      }),
      encoding: 'utf8',
      env,
    });
    assert.equal(postOut, '', 'PostCompact stdout 必须完全为空');

    const startOut = execFileSync(process.execPath, [COMPACTION_SCRIPT], {
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        source: 'compact',
        session_id: sessionId,
        transcript_path: transcriptPath,
      }),
      encoding: 'utf8',
      env,
    });
    const parsed = JSON.parse(startOut);
    assert.equal(parsed?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(parsed.hookSpecificOutput.additionalContext, /上下文压缩防失忆重注/);
  });
});
