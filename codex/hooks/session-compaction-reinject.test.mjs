import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
  writeSessionState,
} from './lib/hook-utils.mjs';
import {
  buildCompactionReinjectMessage,
  countTranscriptCompactionsFast,
  extractFallbackUserPromptsFromTranscript,
  recordUserPrompt,
} from './lib/compaction-guard.mjs';
import { handleCompactionEvent } from './session-compaction-reinject.mjs';
import { handleSessionContextGuard } from './session-context-guard.mjs';

const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMPACTION_SCRIPT = path.join(HOOKS_DIR, 'session-compaction-reinject.mjs');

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
  assert.equal(getSessionId({}), 'default');

  const safe = sanitizeSessionId('../evil/../../session:id');
  assert.equal(safe.includes('/'), false);
  assert.equal(safe.includes('..'), false);
  assert.equal(sanitizeSessionId('   '), 'default');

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

  assert.deepEqual(buildHookContext('SessionStart', '重注内容'), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: '重注内容',
    },
  });
  assert.equal(buildHookContext('PostCompact', '不应返回'), null);
  assert.deepEqual(buildStopBlock('请先补跑校验'), {
    decision: 'block',
    reason: '请先补跑校验',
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
    assert.equal(state.compactionScan.path, path.resolve(fileA));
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
    assert.equal(state.compactionScan.path, path.resolve(fileB));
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
    const prompt = `第 ${i} 轮用户原话指令`;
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
    assert.doesNotMatch(r2.hookSpecificOutput.additionalContext, /第 12 轮用户原话指令/);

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

test('buildCompactionReinjectMessage: state.userPrompts 为空时回退扫描 transcript，充足时跳过 transcript 且遵守字符上限', () => {
  withTempHookEnv(({ root }) => {
    const sessionId = 'sess-fallback-01';
    const transcriptPath = path.join(root, 'fallback.jsonl');
    const lines = [];
    for (let i = 1; i <= 12; i += 1) {
      lines.push(makeCodexUserMessageLine([{ provenance: 'user', text: `回退轮次-${i}` }]));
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
    assert.doesNotMatch(msg, /回退轮次-12/);

    // state.userPrompts 已有足够条目时直接使用状态缓存，不依赖 transcript 内容
    const state = {};
    for (let i = 1; i <= 12; i += 1) {
      recordUserPrompt(state, `内存记录-${i}`, `t-${i}`);
    }
    const fromState = buildCompactionReinjectMessage({
      sessionId: 'sess-memory-01',
      state,
      transcriptPath,
      compactionCount: 1,
    });
    assert.match(fromState, /内存记录-1/);
    assert.doesNotMatch(fromState, /回退轮次-1/);

    // 约束超 3000 字符与早期原话超 4000 字符均严格截断
    const longSessionId = 'sess-trunc-01';
    const constraintsPath = getSessionConstraintsPath(longSessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, `${'约'.repeat(4200)}\n`, 'utf8');

    const longState = {};
    for (let i = 1; i <= 30; i += 1) {
      recordUserPrompt(longState, `指令${i}_${'甲'.repeat(500)}`, `lt-${i}`);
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
    assert.ok(earlyBody.length <= 4000, `早期原话超限：${earlyBody.length}`);
    assert.match(earlyBody, /未展开/);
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

test('无 transcript_path 时按 turn_id 回退去重且 recordUserPrompt 限制最多 60 条', () => {
  withTempHookEnv(() => {
    const sessionId = 'sess-no-transcript';
    const constraintsPath = getSessionConstraintsPath(sessionId);
    mkdirSync(path.dirname(constraintsPath), { recursive: true });
    writeFileSync(constraintsPath, '- 不使用 worktree\n', 'utf8');

    const startOut = handleCompactionEvent({
      hook_event_name: 'SessionStart',
      source: 'compact',
      session_id: sessionId,
      turn_id: 'turn-fallback-1',
    });
    assert.equal(startOut?.hookSpecificOutput?.hookEventName, 'SessionStart');

    const postOut = handleCompactionEvent({
      hook_event_name: 'PostCompact',
      trigger: 'auto',
      session_id: sessionId,
      turn_id: 'turn-fallback-1',
    });
    assert.equal(postOut, null);
    assert.equal(readSessionState(sessionId).pendingCompactionReinject, false);

    // recordUserPrompt 按 turnId 去重并限制 60 条上限
    const state = {};
    for (let i = 1; i <= 75; i += 1) {
      recordUserPrompt(state, `第 ${i} 轮`, `t-${i}`);
    }
    recordUserPrompt(state, '第 75 轮更新', 't-75');
    assert.equal(state.userPrompts.length, 60);
    assert.equal(state.userPrompts[0].turnIndex, 16);
    assert.equal(state.userPrompts[59].text, '第 75 轮更新');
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
