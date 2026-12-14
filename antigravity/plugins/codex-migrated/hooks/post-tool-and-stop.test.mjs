import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectMissedAskQuestion, readLatestPlannerResponse } from './stop-guard.mjs';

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
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'reviewer',
            Role: 'Spec Reviewer',
            Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: INITIAL\nREVIEW_SCOPE_ID: spec-1',
          },
        },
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

test('post-tool + stop-guard: 仅监听 edit_file/write_file，并支持 Subagents 数组与 send_message RE_REVIEW 精准清除', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-docreview-v2-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    // 0. 非 edit_file/write_file 工具名（如 replace_file_content/write_to_file）不触发待审记录
    for (const ignoredTool of ['replace_file_content', 'multi_replace_file_content', 'write_to_file']) {
      runHook(
        POST_TOOL_SCRIPT,
        {
          conversationId: 'conv-ignored-tools',
          cwd: repo,
          toolCall: {
            name: ignoredTool,
            args: { TargetFile: path.join(repo, 'docs/superpowers/specs/ignored.md') },
          },
        },
        env,
      );
    }
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-ignored-tools', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );

    // 1. write_file 触发文档待审，再以 Subagents 数组派发 reviewer 清除
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-batch',
        cwd: repo,
        toolCall: {
          name: 'write_file',
          args: { path: path.join(repo, 'docs/superpowers/specs/batch-design.md') },
        },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-batch',
        cwd: repo,
        toolCall: {
          name: 'invoke_subagent',
          args: {
            Subagents: [
              { TypeName: 'explorer', Prompt: '检查目录' },
              {
                TypeName: 'reviewer',
                Role: 'Spec Reviewer',
                Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: INITIAL',
              },
            ],
          },
        },
      },
      env,
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-batch', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );

    // 2. edit_file 同时修订 Spec 与 Plan；普通 send_message 与 CODE_QUALITY RE_REVIEW 不误清，SPEC_DOCUMENT RE_REVIEW 仅清 Spec
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview',
        cwd: repo,
        toolCall: {
          name: 'edit_file',
          args: { path: path.join(repo, 'docs/superpowers/specs/rev.md') },
        },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview',
        cwd: repo,
        toolCall: {
          name: 'edit_file',
          args: { path: path.join(repo, 'docs/superpowers/plans/rev-plan.md') },
        },
      },
      env,
    );

    // 普通 send_message 不清除
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview',
        cwd: repo,
        toolCall: { name: 'send_message', args: { Recipient: 'general-1', Message: '请继续修单测' } },
      },
      env,
    );
    // 代码复审 RE_REVIEW 不清除文档门禁
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview',
        cwd: repo,
        toolCall: {
          name: 'send_message',
          args: { Recipient: 'rev-1', Message: 'REVIEW_MODE: CODE_QUALITY\nREVIEW_PHASE: RE_REVIEW' },
        },
      },
      env,
    );
    // 仅复审 SPEC_DOCUMENT -> 保留 PLAN_DOCUMENT 待审
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview',
        cwd: repo,
        toolCall: {
          name: 'send_message',
          args: { Recipient: 'rev-spec', Message: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: RE_REVIEW' },
        },
      },
      env,
    );
    const stopRemaining = runHook(
      STOP_SCRIPT,
      { conversationId: 'conv-rereview', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      env,
    );
    assert.equal(stopRemaining.decision, 'continue');
    assert.match(stopRemaining.reason, /REVIEW_MODE: PLAN_DOCUMENT/);
    assert.doesNotMatch(stopRemaining.reason, /REVIEW_MODE: SPEC_DOCUMENT/);

    // 单文档修订后 send_message PLAN_DOCUMENT RE_REVIEW -> 彻底清零不拦截
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview-done',
        cwd: repo,
        toolCall: {
          name: 'edit_file',
          args: { path: path.join(repo, 'docs/superpowers/plans/only-plan.md') },
        },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-rereview-done',
        cwd: repo,
        toolCall: {
          name: 'send_message',
          args: { Recipient: 'rev-plan', Message: 'REVIEW_MODE: PLAN_DOCUMENT\nREVIEW_PHASE: RE_REVIEW' },
        },
      },
      env,
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-rereview-done', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );

    // 3. invoke_subagent 精确核销：普通/代码 reviewer 与非 reviewer 不误清，SPEC_DOCUMENT 只清 Spec 留 Plan，双审清完
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/specs/p-spec.md') } },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/plans/p-plan.md') } },
      },
      env,
    );

    // 无 Prompt 的 reviewer 不清除
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise',
        cwd: repo,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'reviewer' } },
      },
      env,
    );
    // CODE_QUALITY / SPEC_COMPLIANCE reviewer 不清除文档审查待办
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise',
        cwd: repo,
        toolCall: {
          name: 'invoke_subagent',
          args: {
            Subagents: [
              { TypeName: 'reviewer', Prompt: 'REVIEW_MODE: CODE_QUALITY\nREVIEW_PHASE: INITIAL' },
              { TypeName: 'reviewer', Prompt: 'REVIEW_MODE: SPEC_COMPLIANCE\nREVIEW_PHASE: INITIAL' },
              { TypeName: 'explorer', Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_MODE: PLAN_DOCUMENT' },
            ],
          },
        },
      },
      env,
    );
    // 仅派 SPEC_DOCUMENT -> 只清 Spec，保留 Plan
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise',
        cwd: repo,
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'reviewer',
            Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: INITIAL',
          },
        },
      },
      env,
    );
    const stopAfterSpecOnly = runHook(
      STOP_SCRIPT,
      { conversationId: 'conv-precise', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
      env,
    );
    assert.equal(stopAfterSpecOnly.decision, 'continue');
    assert.match(stopAfterSpecOnly.reason, /REVIEW_MODE: PLAN_DOCUMENT/);
    assert.doesNotMatch(stopAfterSpecOnly.reason, /REVIEW_MODE: SPEC_DOCUMENT/);

    // 双文档待审时，Subagents 数组同时派 SPEC_DOCUMENT 和 PLAN_DOCUMENT 一次清完
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise-both',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/specs/both-s.md') } },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise-both',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/plans/both-p.md') } },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-precise-both',
        cwd: repo,
        toolCall: {
          name: 'invoke_subagent',
          args: {
            Subagents: [
              { TypeName: 'reviewer', Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: INITIAL' },
              { TypeName: 'reviewer', Prompt: 'REVIEW_MODE: PLAN_DOCUMENT\nREVIEW_PHASE: INITIAL' },
            ],
          },
        },
      },
      env,
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-precise-both', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );

    // 4. 同轮写完文档立刻派发 Reviewer（不区分大小写）应同步清除 pendingReminders.docReview，下次 PreInvocation 不注入过时提醒
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-sync-clear',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/specs/sync-s.md') } },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-sync-clear',
        cwd: repo,
        toolCall: {
          name: 'invoke_subagent',
          args: {
            TypeName: 'Reviewer',
            Prompt: 'REVIEW_MODE: SPEC_DOCUMENT\nREVIEW_PHASE: INITIAL',
          },
        },
      },
      env,
    );
    assert.deepEqual(
      runHook(
        PRE_INVOCATION_SCRIPT,
        { conversationId: 'conv-sync-clear', cwd: repo, lastUserInput: '继续' },
        env,
      ),
      {},
      '已派发 reviewer 核销后，PreInvocation 不应再注入过时文档审查提醒',
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-sync-clear', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );

    // 5. input.error 为布尔 true 或非空对象时跳过登记
    for (const errValue of [true, { message: 'write failed' }]) {
      runHook(
        POST_TOOL_SCRIPT,
        {
          conversationId: 'conv-err-types',
          cwd: repo,
          error: errValue,
          toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/specs/err-s.md') } },
        },
        env,
      );
    }
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        { conversationId: 'conv-err-types', terminationReason: 'NO_TOOL_CALL', continuationActive: false },
        env,
      ),
      {},
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectMissedAskQuestion: 精准命中纯文本多选提问，放行是非题、步骤清单、陈述收尾与代码块', () => {
  const positives = [
    [
      '- **方案 A（推荐）**：静止态 3ms 预算内最多 4 张，滑动仍锁 1 张。',
      '- **方案 B（最保守）**：全程仍锁每帧 1 张。',
      '',
      '改动完成后会做前后对比验证。你确认按哪套方案推进？',
    ].join('\n'),
    [
      '可选执行方式：',
      '- Inline Execution：当前会话直接实现，逐 Task 独立审查。',
      '- Subagent-Driven：按 Task 派子代理执行。',
      '你想用 Inline Execution 还是 Subagent-Driven 执行？',
    ].join('\n'),
    '方式一：只改规则；方式二：规则加 Hook 兜底。\n你倾向哪种方式？',
    'A. 保留现状\nB. 直接重构\n你选A还是B？',
    '- **A.** 方案一\n- **B.** 方案二\n选 A 还是 B？（推荐 A）',
    'Option 1: Keep cache.\nOption 2: Clear cache.\nWhich option do you prefer?',
  ];

  for (const sample of positives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中漏弹 ask_question：\n${sample}`);
  }

  const negatives = [
    // 是非题（哪怕前文提到过方案 A/B）
    '我对比了方案 A 和方案 B，已按推荐的方案 A 整理好修改点。需要我直接开始改吗？',
    // 普通步骤编号清单 + 确认
    '接下来我会按这几步做：\n1. 修改规则文件\n2. 补充测试\n这样可以吗？',
    // 开放输入问句（无多选项结构）
    '请告诉我你想修改哪个文件，或者贴一下目标路径？',
    // 前文设问 + 末尾陈述句（非提问收尾）
    '为什么选方案 A 还是方案 B？因为方案 A 更稳。\n现在已经按方案 A 改完并验证通过。',
    // 纯结论汇报无问句
    '对比了方案 A 和方案 B，最终选定方案 A 并已完成提交。',
    // 代码块和引用块里的多选与问句不误判
    '```md\n方案 A / 方案 B\n你确认按哪套方案推进？\n```\n> 方案 A 还是方案 B？\n以上仅为日志示例。',
    // 空内容
    '',
  ];

  for (const sample of negatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误报：\n${sample}`);
  }
});

test('stop-guard: 漏弹 ask_question 触发一次 continue，支持同 step 去重、大文件尾部读取与文档待办优先', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-stop-askq-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const missedContent =
      '方案 A（推荐）：规则提权 + Hook 兜底。\n方案 B：仅加强规则文案。\n你确认按哪套方案推进？';

    // 构造超过 64KB 的历史日志（含中文多字节字符）测试尾部窗口读取
    const filler = JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      content: '历史日志填充内容'.repeat(4500),
    });
    const lines = [
      filler,
      JSON.stringify({ step_index: 109, type: 'USER_INPUT', content: '帮我分析' }),
      JSON.stringify({ step_index: 110, type: 'PLANNER_RESPONSE', content: missedContent }),
      JSON.stringify({ step_index: 111, type: 'SYSTEM_MESSAGE', content: '系统状态记录' }),
    ];
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const parsed = readLatestPlannerResponse(transcriptPath);
    assert.equal(parsed?.stepIndex, 110);
    assert.equal(parsed?.content, missedContent);

    // 1. 首次 NO_TOOL_CALL 命中拦截
    const first = runHook(
      STOP_SCRIPT,
      {
        conversationId: 'conv-askq',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
        transcriptPath,
      },
      env,
    );
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /ask_question/);

    // 2. 相同 step_index 再次触发放行（防死循环）
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-askq',
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
          transcriptPath,
        },
        env,
      ),
      {},
    );

    // 3. continuationActive=true 与非 NO_TOOL_CALL 均放行
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-askq-cont',
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: true,
          transcriptPath,
        },
        env,
      ),
      {},
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-askq-cancel',
          terminationReason: 'USER_CANCELED',
          continuationActive: false,
          transcriptPath,
        },
        env,
      ),
      {},
    );

    // 4. 末尾是工具结果或用户输入时放行
    const toolTailPath = path.join(tmp, 'tool-tail.jsonl');
    writeFileSync(
      toolTailPath,
      [
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: missedContent }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'tool output' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-tool-tail',
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
          transcriptPath: toolTailPath,
        },
        env,
      ),
      {},
    );

    // 5. 同时存在 Spec/Plan 文档待审与漏弹 ask_question 时，文档审查门禁优先
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-priority',
        cwd: repo,
        toolCall: { name: 'write_file', args: { Path: path.join(repo, 'docs/superpowers/specs/s.md') } },
      },
      env,
    );
    const priorityRes = runHook(
      STOP_SCRIPT,
      {
        conversationId: 'conv-priority',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
        transcriptPath,
      },
      env,
    );
    assert.equal(priorityRes.decision, 'continue');
    assert.match(priorityRes.reason, /REVIEW_MODE: SPEC_DOCUMENT/);

    // 6. transcriptPath 缺失或不存在时 fail-open 放行
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-missing-tx',
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
          transcriptPath: path.join(tmp, 'not-exist.jsonl'),
        },
        env,
      ),
      {},
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('stop-guard: 识别冒号悬空收尾并在 64KB 窗口被尾部系统事件占满时扩大至 256KB 窗口', () => {
  const danglingPositives = [
    '背景已核对完毕。请确认以下两点：',
    '**下面请先选择方案：**',
    '目前有两种改法，有以下几个方向需要你拍板：',
    'Please confirm the next approach:',
  ];
  for (const sample of danglingPositives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中冒号悬空收尾：\n${sample}`);
  }

  const danglingNegatives = [
    '请确认以下两点：\n- 第一点已完成\n- 第二点已跳过',
    '请确认以下配置：\n```json\n{"ok": true}\n```',
    '改动已完成，详见上面的测试结果。',
  ];
  for (const sample of danglingNegatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误报冒号悬空：\n${sample}`);
  }

  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-stop-window-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };
    const transcriptPath = path.join(tmp, 'large-tail.jsonl');

    // 构造：前序日志 + ~55KB PLANNER_RESPONSE（冒号悬空收尾）+ ~20KB 尾部 SYSTEM_MESSAGE
    // 64KB 窗口会截断 PLANNER_RESPONSE 且只完整读到 SYSTEM_MESSAGE，必须自动扩大到 256KB 窗口
    const prior = JSON.stringify({ step_index: 1, type: 'GENERIC', content: 'A'.repeat(20 * 1024) });
    const plannerContent = `${'背景说明。'.repeat(3800)}\n请确认以下两点：`;
    const planner = JSON.stringify({ step_index: 88, type: 'PLANNER_RESPONSE', content: plannerContent });
    const trailingSys = JSON.stringify({ step_index: 89, type: 'SYSTEM_MESSAGE', content: 'S'.repeat(20 * 1024) });
    writeFileSync(transcriptPath, `${[prior, planner, trailingSys].join('\n')}\n`, 'utf8');

    const latest = readLatestPlannerResponse(transcriptPath);
    assert.equal(latest?.stepIndex, 88);
    assert.equal(latest?.content, plannerContent);

    const stopRes = runHook(
      STOP_SCRIPT,
      {
        conversationId: 'conv-window-fallback',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
        transcriptPath,
      },
      env,
    );
    assert.equal(stopRes.decision, 'continue');
    assert.match(stopRes.reason, /冒号引出待确认或待选择事项/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
