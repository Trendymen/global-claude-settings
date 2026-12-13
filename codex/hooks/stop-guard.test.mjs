import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState, writeSessionState } from './lib/hook-utils.mjs';

const stopGuardScriptPath = fileURLToPath(new URL('./stop-guard.mjs', import.meta.url));
const docReviewScriptPath = fileURLToPath(
  new URL('./superpowers-document-review-reminder.mjs', import.meta.url),
);

function withIsolatedEnv(fn) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'codex-stop-guard-'));
  const stateDir = path.join(tmpDir, 'hook-state');
  const cfStateDir = path.join(tmpDir, 'cf-hook-state');
  const homeDir = path.join(tmpDir, 'home');
  mkdirSync(homeDir, { recursive: true });

  const prevStateDir = process.env.CODEX_HOOK_STATE_DIR;
  const prevCfStateDir = process.env.CF_CODEX_HOOK_STATE_DIR;
  const prevCfRoot = process.env.CREATOR_FRAMEWORK_ROOT;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  process.env.CF_CODEX_HOOK_STATE_DIR = cfStateDir;
  delete process.env.CREATOR_FRAMEWORK_ROOT;

  try {
    return fn({ tmpDir, stateDir, cfStateDir, homeDir });
  } finally {
    if (prevStateDir === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = prevStateDir;
    if (prevCfStateDir === undefined) delete process.env.CF_CODEX_HOOK_STATE_DIR;
    else process.env.CF_CODEX_HOOK_STATE_DIR = prevCfStateDir;
    if (prevCfRoot === undefined) delete process.env.CREATOR_FRAMEWORK_ROOT;
    else process.env.CREATOR_FRAMEWORK_ROOT = prevCfRoot;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cleanGitEnv(globalCfg) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) || /^CREATOR_FRAMEWORK_ROOT$/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalCfg) env.GIT_CONFIG_GLOBAL = globalCfg;
  return env;
}

test('stop_hook_active 为 true 时一律直接放行且不消费待办', async () => {
  const { handleStop } = await import('./stop-guard.mjs');

  withIsolatedEnv(({ homeDir }) => {
    writeSessionState('sess-active', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/a.md'],
        modes: ['SPEC_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 0,
      },
    });

    let delegateCalled = false;
    const res = handleStop(
      {
        session_id: 'sess-active',
        stop_hook_active: true,
        permission_mode: 'plan',
        last_assistant_message: '方案 A：甲。\n方案 B：乙。\n你选哪个？',
      },
      {
        homeDir,
        runDelegate: () => {
          delegateCalled = true;
          return { delegated: true, status: 0, stdout: JSON.stringify({ decision: 'block', reason: 'p2' }), stderr: '' };
        },
      },
    );

    assert.equal(res, null);
    assert.equal(delegateCalled, false);
    assert.deepEqual(readSessionState('sess-active').pendingStopDocReview?.modes, ['SPEC_DOCUMENT']);
  });
});

test('P1 优先级最高：同时存在未审 Spec、未跑 tscheck 和漏弹选项时先拦截 Spec 并清空待办', async () => {
  const { handleStop } = await import('./stop-guard.mjs');

  withIsolatedEnv(({ homeDir }) => {
    writeSessionState('sess-p1', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/priority.md'],
        modes: ['SPEC_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 0,
      },
    });

    let delegateCalled = false;
    const first = handleStop(
      {
        session_id: 'sess-p1',
        stop_hook_active: false,
        permission_mode: 'plan',
        turn_id: 'turn-1',
        last_assistant_message: '方案 A：直接改。\n方案 B：重构。\n你确认按哪套方案推进？',
      },
      {
        homeDir,
        runDelegate: () => {
          delegateCalled = true;
          return {
            delegated: true,
            status: 0,
            stdout: JSON.stringify({ decision: 'block', reason: '[tscheck 未执行提醒] 未跑 tscheck' }),
            stderr: '',
          };
        },
      },
    );

    assert.equal(delegateCalled, false);
    assert.equal(first?.decision, 'block');
    assert.match(first?.reason ?? '', /REVIEW_MODE: SPEC_DOCUMENT/);
    assert.match(first?.reason ?? '', /docs\/superpowers\/specs\/priority\.md/);
    assert.equal(readSessionState('sess-p1').pendingStopDocReview, null);

    // 下一次进入时 P1 已清空，轮到 P2 拦截
    const second = handleStop(
      {
        session_id: 'sess-p1',
        stop_hook_active: false,
        permission_mode: 'plan',
        turn_id: 'turn-2',
        last_assistant_message: '方案 A：直接改。\n方案 B：重构。\n你确认按哪套方案推进？',
      },
      {
        homeDir,
        runDelegate: () => {
          delegateCalled = true;
          return {
            delegated: true,
            status: 0,
            stdout: JSON.stringify({ decision: 'block', reason: '[tscheck 未执行提醒] 未跑 tscheck' }),
            stderr: '',
          };
        },
      },
    );
    assert.equal(delegateCalled, true);
    assert.equal(second?.decision, 'block');
    assert.match(second?.reason ?? '', /tscheck 未执行提醒/);
  });
});

test('P1 连续修改 Spec 与 Plan 合并去重，并支持 transcript 偏移后按 mode 精确 RE_REVIEW 核销与安全归零', async () => {
  const { handleStop } = await import('./stop-guard.mjs');

  withIsolatedEnv(({ tmpDir, stateDir, homeDir }) => {
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const auditLogPath = path.join(tmpDir, 'audit.jsonl');

    // 先写入一段写文档之前的历史 RE_REVIEW 记录（偏移之前，不应误核销后续写入）
    const oldReReview = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'send_message',
        arguments: JSON.stringify({
          Recipient: 'rev-old',
          Message: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: RE_REVIEW',
        }),
      },
    });
    writeFileSync(transcriptPath, `${oldReReview}\n`, 'utf8');

    const baseEnv = {
      ...process.env,
      CODEX_HOOK_STATE_DIR: stateDir,
      CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG: auditLogPath,
    };

    // 连续编辑 Spec 与 Plan
    const specWrite = spawnSync(process.execPath, [docReviewScriptPath], {
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'sess-merge',
        tool_name: 'apply_patch',
        transcript_path: transcriptPath,
        tool_input: {
          command: '*** Begin Patch\n*** Add File: docs/superpowers/specs/a.md\n+spec\n*** End Patch',
        },
      }),
      env: baseEnv,
    });
    assert.equal(specWrite.status, 0, specWrite.stderr);

    appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } })}\n`,
      'utf8',
    );

    const planWrite = spawnSync(process.execPath, [docReviewScriptPath], {
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'sess-merge',
        tool_name: 'apply_patch',
        transcript_path: transcriptPath,
        tool_input: {
          command: '*** Begin Patch\n*** Update File: docs/superpowers/plans/b.md\n+plan\n*** End Patch',
        },
      }),
      env: baseEnv,
    });
    assert.equal(planWrite.status, 0, planWrite.stderr);

    const afterWrites = readSessionState('sess-merge');
    assert.deepEqual(afterWrites.pendingStopDocReview?.paths, [
      'docs/superpowers/specs/a.md',
      'docs/superpowers/plans/b.md',
    ]);
    assert.deepEqual(afterWrites.pendingStopDocReview?.modes, ['SPEC_DOCUMENT', 'PLAN_DOCUMENT']);
    assert.ok(afterWrites.pendingStopDocReview.transcriptOffsetAtWrite > oldReReview.length);

    // 0. 仅有偏移之前的历史 RE_REVIEW 时不误核销，应同时报出两个模式（用副本会话验证）
    writeSessionState('sess-old-only', {
      pendingStopDocReview: { ...afterWrites.pendingStopDocReview },
    });
    const oldOnlyRes = handleStop(
      {
        session_id: 'sess-old-only',
        stop_hook_active: false,
        transcript_path: transcriptPath,
        last_assistant_message: '文档修改完成。',
      },
      { homeDir, runDelegate: () => ({ delegated: false, status: 0, stdout: '', stderr: '' }) },
    );
    assert.equal(oldOnlyRes?.decision, 'block');
    assert.match(oldOnlyRes?.reason ?? '', /REVIEW_MODE: SPEC_DOCUMENT/);
    assert.match(oldOnlyRes?.reason ?? '', /REVIEW_MODE: PLAN_DOCUMENT/);

    // 1. 偏移之后仅追加 SPEC_DOCUMENT 的 send_message RE_REVIEW（外加 explorer spawn_agent 与 CODE_QUALITY RE_REVIEW 干扰项）
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'spawn_agent',
            arguments: JSON.stringify({
              agent_type: 'explorer',
              prompt: 'REVIEW_MODE: PLAN_DOCUMENT\nREVIEW_PHASE: RE_REVIEW',
            }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'send_message',
            arguments: JSON.stringify({
              Recipient: 'rev-code',
              Message: 'REVIEW_MODE: CODE_QUALITY\nREVIEW_PHASE: RE_REVIEW',
            }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'send_message',
            arguments: JSON.stringify({
              Recipient: 'rev-spec',
              Message: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: RE_REVIEW',
            }),
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const partialRes = handleStop(
      {
        session_id: 'sess-merge',
        stop_hook_active: false,
        transcript_path: transcriptPath,
        last_assistant_message: '文档修改完成。',
      },
      { homeDir, runDelegate: () => ({ delegated: false, status: 0, stdout: '', stderr: '' }) },
    );
    assert.equal(partialRes?.decision, 'block');
    assert.match(partialRes?.reason ?? '', /REVIEW_MODE: PLAN_DOCUMENT/);
    assert.doesNotMatch(partialRes?.reason ?? '', /REVIEW_MODE: SPEC_DOCUMENT/);
    assert.equal(readSessionState('sess-merge').pendingStopDocReview, null);

    // 2. 两者均核销（spawn_agent 核销 SPEC + custom_tool_call exec 核销 PLAN）-> 放行
    const transcriptAll = path.join(tmpDir, 'transcript-all.jsonl');
    writeFileSync(transcriptAll, `${JSON.stringify({ type: 'session_meta', payload: {} })}\n`, 'utf8');
    const offsetBefore = Buffer.byteLength(
      `${JSON.stringify({ type: 'session_meta', payload: {} })}\n`,
      'utf8',
    );
    writeSessionState('sess-both-cleared', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/a.md', 'docs/superpowers/plans/b.md'],
        modes: ['SPEC_DOCUMENT', 'PLAN_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: offsetBefore,
        transcriptPath: transcriptAll,
      },
    });
    appendFileSync(
      transcriptAll,
      [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'spawn_agent',
            arguments: JSON.stringify({
              agent_type: 'reviewer',
              prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: RE_REVIEW',
            }),
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            input: 'send_message({ Message: "REVIEW_MODE: PLAN_DOCUMENT\\nREVIEW_PHASE: RE_REVIEW" })',
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const allClearedRes = handleStop(
      {
        session_id: 'sess-both-cleared',
        stop_hook_active: false,
        transcript_path: transcriptAll,
        last_assistant_message: '两份文档均已复审通过。',
      },
      { homeDir, runDelegate: () => ({ delegated: false, status: 0, stdout: '', stderr: '' }) },
    );
    assert.equal(allClearedRes, null);
    assert.equal(readSessionState('sess-both-cleared').pendingStopDocReview, null);

    // 3. transcript 重建变短（size < offset）时安全归零扫描，不崩溃且能识别新日志里的 RE_REVIEW
    const shrunkTranscript = path.join(tmpDir, 'shrunk.jsonl');
    writeSessionState('sess-shrunk', {
      pendingStopDocReview: {
        paths: ['docs/superpowers/specs/shrunk.md'],
        modes: ['SPEC_DOCUMENT'],
        updatedAt: '2026-12-13T00:00:00.000Z',
        transcriptOffsetAtWrite: 999999,
        transcriptPath: shrunkTranscript,
      },
    });
    writeFileSync(
      shrunkTranscript,
      `${JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'functions.exec',
          input: 'REVIEW_MODE: SPEC_DOCUMENT REVIEW_PHASE: RE_REVIEW',
        },
      })}\n`,
      'utf8',
    );

    const shrunkRes = handleStop(
      {
        session_id: 'sess-shrunk',
        stop_hook_active: false,
        transcript_path: shrunkTranscript,
        last_assistant_message: '已完成。',
      },
      { homeDir, runDelegate: () => ({ delegated: false, status: 0, stdout: '', stderr: '' }) },
    );
    assert.equal(shrunkRes, null);
    assert.equal(readSessionState('sess-shrunk').pendingStopDocReview, null);
  });
});

test('P2 → P3 串行裁决：委托返回 block 时直接返回 P2，委托静默或非 CF 工作区时进入 P3', async () => {
  const { handleStop } = await import('./stop-guard.mjs');

  withIsolatedEnv(({ tmpDir, stateDir, homeDir }) => {
    const gitCfg = path.join(tmpDir, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    const cfRoot = path.join(tmpDir, 'CreatorFramework');
    mkdirSync(cfRoot, { recursive: true });
    execFileSync('git', ['init', '--quiet', cfRoot], { env: cleanGitEnv(gitCfg) });

    const cfgPath = path.join(homeDir, '.codex', 'creatorframework.json');
    mkdirSync(path.dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ root: cfRoot }), 'utf8');

    const fakeDelegate = path.join(cfRoot, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(fakeDelegate), { recursive: true });
    writeFileSync(
      fakeDelegate,
      [
        "import { readFileSync } from 'node:fs';",
        "const raw = readFileSync(0, 'utf8');",
        "const input = JSON.parse(raw || '{}');",
        "if (input.session_id === 'sess-p2-block') {",
        "  process.stdout.write(JSON.stringify({ decision: 'block', reason: '[tscheck 未执行提醒] 请先运行 tscheck' }));",
        '}',
      ].join('\n'),
      'utf8',
    );

    // 1. CLI 端到端验证：委托脚本返回 block 时，直接输出 P2 而不是 P3
    const p2Cli = spawnSync(process.execPath, [stopGuardScriptPath], {
      cwd: cfRoot,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'sess-p2-block',
        cwd: cfRoot,
        permission_mode: 'plan',
        turn_id: 'turn-p2',
        last_assistant_message: '方案 A：保留。\n方案 B：删除。\n你选哪个？',
      }),
      env: {
        ...cleanGitEnv(),
        HOME: homeDir,
        USERPROFILE: homeDir,
        CODEX_HOOK_STATE_DIR: stateDir,
      },
    });
    assert.equal(p2Cli.status, 0, p2Cli.stderr);
    const p2Out = JSON.parse(p2Cli.stdout);
    assert.equal(p2Out.decision, 'block');
    assert.match(p2Out.reason, /tscheck 未执行提醒/);

    // 2. 委托脚本静默退出时，继续进入 P3 兜底
    const p3Cli = spawnSync(process.execPath, [stopGuardScriptPath], {
      cwd: cfRoot,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'sess-p2-pass',
        cwd: cfRoot,
        permission_mode: 'plan',
        turn_id: 'turn-p3',
        last_assistant_message: '方案 A：保留。\n方案 B：删除。\n你选哪个？',
      }),
      env: {
        ...cleanGitEnv(),
        HOME: homeDir,
        USERPROFILE: homeDir,
        CODEX_HOOK_STATE_DIR: stateDir,
      },
    });
    assert.equal(p3Cli.status, 0, p3Cli.stderr);
    const p3Out = JSON.parse(p3Cli.stdout);
    assert.equal(p3Out.decision, 'block');
    assert.match(p3Out.reason, /functions\.request_user_input/);
    assert.doesNotMatch(p3Out.reason, /ask_question/);

    // 3. 非 CreatorFramework 工作区直接进入 P3
    const otherDir = path.join(tmpDir, 'other-repo');
    mkdirSync(otherDir, { recursive: true });
    const otherRes = handleStop(
      {
        session_id: 'sess-non-cf',
        cwd: otherDir,
        permission_mode: 'default',
        turn_id: 'turn-other',
        last_assistant_message: '方案已梳理完毕，请确认以下两点：',
      },
      { homeDir },
    );
    assert.equal(otherRes?.decision, 'block');
    assert.match(otherRes?.reason ?? '', /冒号/);
  });
});

test('P3 提问兜底分模式：冒号悬空全模式拦截，多方案反问按模式与 transcript 放行或拦截并按 turn_id 去重', async () => {
  const { detectMissedPromptTool, handleStop } = await import('./stop-guard.mjs');

  withIsolatedEnv(({ tmpDir, homeDir }) => {
    const noDelegate = () => ({ delegated: false, status: 0, stdout: '', stderr: '' });
    const choiceMessage = '方案 A（推荐）：规则提权。\n方案 B：仅加强说明。\n你选哪个？';
    const colonMessage = '背景已核对完毕。请确认以下两点：';

    // 1. 冒号悬空在 default 且无提问工具时仍返回 block
    const colonDetected = detectMissedPromptTool(colonMessage, { permission_mode: 'default' });
    assert.ok(colonDetected);
    assert.equal(colonDetected.kind, 'dangling_colon');
    assert.doesNotMatch(colonDetected.reason, /ask_question/);

    const colonRes = handleStop(
      {
        session_id: 'sess-colon',
        permission_mode: 'default',
        turn_id: 'turn-c1',
        last_assistant_message: colonMessage,
      },
      { homeDir, runDelegate: noDelegate },
    );
    assert.equal(colonRes?.decision, 'block');
    assert.doesNotMatch(colonRes?.reason ?? '', /ask_question/);

    // 2. 多方案反问在 default 且无 request_user_input_async 线索时返回 null 不误拦
    const defaultTranscript = path.join(tmpDir, 'default-tx.jsonl');
    writeFileSync(
      defaultTranscript,
      `${JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '普通聊天提到 request_user_input_async 不算工具声明' }],
        },
      })}\n`,
      'utf8',
    );

    assert.equal(
      detectMissedPromptTool(choiceMessage, {
        permission_mode: 'default',
        transcript_path: defaultTranscript,
      }),
      null,
    );
    assert.equal(
      handleStop(
        {
          session_id: 'sess-default-no-tool',
          permission_mode: 'default',
          transcript_path: defaultTranscript,
          turn_id: 'turn-d1',
          last_assistant_message: choiceMessage,
        },
        { homeDir, runDelegate: noDelegate },
      ),
      null,
    );

    // 3. 多方案反问在 permission_mode === "plan" 时拦截，引用 Codex 工具名，且按 turn_id 去重
    const planFirst = handleStop(
      {
        session_id: 'sess-plan-dedupe',
        permission_mode: 'plan',
        turn_id: 'turn-plan-1',
        last_assistant_message: choiceMessage,
      },
      { homeDir, runDelegate: noDelegate },
    );
    assert.equal(planFirst?.decision, 'block');
    assert.match(planFirst?.reason ?? '', /functions\.request_user_input_async/);
    assert.match(planFirst?.reason ?? '', /functions\.request_user_input/);
    assert.doesNotMatch(planFirst?.reason ?? '', /ask_question/);

    // 相同 turn_id 再次触发时放行防死循环
    const planDup = handleStop(
      {
        session_id: 'sess-plan-dedupe',
        permission_mode: 'plan',
        turn_id: 'turn-plan-1',
        last_assistant_message: choiceMessage,
      },
      { homeDir, runDelegate: noDelegate },
    );
    assert.equal(planDup, null);

    // 新 turn_id 可以再次检测
    const planNext = handleStop(
      {
        session_id: 'sess-plan-dedupe',
        permission_mode: 'plan',
        turn_id: 'turn-plan-2',
        last_assistant_message: choiceMessage,
      },
      { homeDir, runDelegate: noDelegate },
    );
    assert.equal(planNext?.decision, 'block');

    // 4. default 模式下若 transcript 含 request_user_input_async 调用/声明线索，则拦截多方案反问
    const asyncTranscript = path.join(tmpDir, 'async-tx.jsonl');
    writeFileSync(
      asyncTranscript,
      `${JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input_async',
          arguments: '{}',
        },
      })}\n`,
      'utf8',
    );
    const asyncRes = handleStop(
      {
        session_id: 'sess-async-tx',
        permission_mode: 'default',
        transcript_path: asyncTranscript,
        turn_id: 'turn-async-1',
        last_assistant_message: choiceMessage,
      },
      { homeDir, runDelegate: noDelegate },
    );
    assert.equal(asyncRes?.decision, 'block');
    assert.match(asyncRes?.reason ?? '', /functions\.request_user_input_async/);
    assert.doesNotMatch(asyncRes?.reason ?? '', /ask_question/);

    // 4b. default 模式下 session_meta 声明 request_user_input_async 也可识别
    const metaTranscript = path.join(tmpDir, 'meta-tx.jsonl');
    writeFileSync(
      metaTranscript,
      `${JSON.stringify({
        type: 'session_meta',
        payload: { tools: [{ name: 'functions.request_user_input_async' }] },
      })}\n`,
      'utf8',
    );
    const metaDetected = detectMissedPromptTool(choiceMessage, {
      permission_mode: 'default',
      transcript_path: metaTranscript,
    });
    assert.equal(metaDetected?.kind, 'choices');

    // 5. 排除纯是非题、开放输入、已完成陈述与代码块误报
    const negatives = [
      '我对比了方案 A 和方案 B，已按推荐的方案 A 整理好修改点。需要我直接开始改吗？',
      '请告诉我你想修改哪个文件，或者贴一下目标路径？',
      '接下来我会按这几步做：\n1. 修改规则文件\n2. 补充测试\n这样可以吗？',
      '```md\n方案 A / 方案 B\n你确认按哪套方案推进？\n```\n> 方案 A 还是方案 B？\n以上仅为示例。',
      '请确认以下两点：\n- 第一点已完成\n- 第二点已跳过',
      '请确认以下配置：\n```json\n{"ok": true}\n```',
      '',
    ];
    for (const sample of negatives) {
      assert.equal(
        detectMissedPromptTool(sample, { permission_mode: 'plan' }),
        null,
        `不应误报：\n${sample}`,
      );
    }
  });
});
