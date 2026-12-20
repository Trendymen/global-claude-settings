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

test('stop-guard: 识别无问号句号收尾的待拍板多方案（decision_options）并避免误报分析或结案汇报', () => {
  const positives = [
    // 1. 真实回归样例：拍板点标题 + 先对齐这一项 + 缩进优缺点含“不含已冻结的…” + 句号收尾
    [
      '### 第 1 个拍板点：两仓各自的轨道（Tracks）划分',
      '',
      '先对齐这一项：',
      '',
      '- **方案 A（推荐）：按领域拆为 3 条高内聚轨道**',
      '  - 优点：职责清晰，互不干扰，不含已冻结的旧规则与历史迁移脚本。',
      '  - 缺点：需要分别维护 3 条水位线。',
      '- **方案 B：整仓单轨同步**',
      '  - 优点：结构简单，只需记录一条水位线。',
      '  - 缺点：容易混入无关改动，不含已冻结的模板外文件。',
      '- **方案 C：按文件类型拆轨**',
      '  - 优点：单类文件粒度细。',
      '  - 缺点：规则与钩子难以联动，不含已冻结的历史存档。',
    ].join('\n'),
    // 2. 子标题多方案 + 拍板点标题
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '#### 方案 A（推荐）：两仓均以当前 HEAD 为基线',
      '最干净，避免把历史记录重新纳入队列，不含已冻结的旧分支。',
      '',
      '#### 方案 B：回退单向水位线以纳入两笔历史提交',
      '可以补跑历史提交，但需要人工核对冲突，不含已冻结的旧配置。',
    ].join('\n'),
    // 3. 无标题直接引导确认执行方式 + Inline Execution / Subagent-Driven
    [
      '需要你先确认执行方式：',
      '- **Inline Execution（推荐）**：当前会话直接实现，逐 Task 独立审查。',
      '- **Subagent-Driven**：按 Task 派子代理执行，隔离上下文。',
    ].join('\n'),
    // 4a. 多方案在前 + 空行后简短待拍板收尾
    [
      '- **方案 A（推荐）**：保留原目录结构。',
      '- **方案 B**：迁移到新模块目录。',
      '',
      '以上两个选项请先拍板。',
    ].join('\n'),
    // 4b. 多方案在前 + 分割线后简短待拍板收尾
    [
      '- **方案 A（推荐）**：保留原目录结构。',
      '- **方案 B**：迁移到新模块目录。',
      '',
      '---',
      '',
      '以上两个选项请先拍板。',
    ].join('\n'),
    // 5a. 英文 Key decision + Option 1/2
    [
      '### Key decision: Sync track layout',
      '',
      '- Option 1 (Recommended): Split into three domain tracks.',
      '- Option 2: Keep a single combined track.',
    ].join('\n'),
    // 5b. 英文无标题多选项 + 后置选择引导
    [
      'Option 1: Keep existing cache.',
      'Option 2: Rebuild cache from scratch.',
      '',
      'Please choose one option to proceed.',
    ].join('\n'),
    // 6. 单行顶格内联引导 + 多方案
    '待拍板：方案 A（三轨拆分）或 方案 B（整仓单轨）。',
    // 7. 拍板多方案 + 简短推荐理由尾段（未结案且不超过 400 字）
    [
      '### 核心决策点：日志落盘策略',
      '',
      '- **方案 A（推荐）**：按会话独立落盘。',
      '- **方案 B**：写入单一全局文件。',
      '',
      '默认推荐方案 A，因为并发读写更安全。',
    ].join('\n'),
  ];

  for (const sample of positives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中 decision_options：\n${sample}`);
  }

  const longNonDecisionTail = '补充说明：'.concat('这里继续展开排查细节与历史背景记录。'.repeat(25));
  const negatives = [
    // 1. 纯分析对比汇报（无强决策引导语）
    [
      '### 方案对比分析',
      '',
      '- **方案 A**：延迟低，但内存占用略高。',
      '- **方案 B**：内存更省，但冷启动偏慢。',
    ].join('\n'),
    // 2a. 标题含已决词
    [
      '### 第 1 个拍板点（已确认）：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
    ].join('\n'),
    // 2b. 标题含回顾词
    [
      '### 历史决策点回顾',
      '',
      '- **方案 A**：按领域拆分。',
      '- **方案 B**：整仓单轨。',
    ].join('\n'),
    // 3a. 末尾独立结案段（最终选定 / 已落地）
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '最终选定方案 A，已落地实现并通过验证。',
    ].join('\n'),
    // 3b. 末尾独立结案段（纯调研结论）
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '以上为调研结论。',
    ].join('\n'),
    // 3c. 末尾无引导语且超过 400 字符的长段
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      longNonDecisionTail,
    ].join('\n'),
    // 4a. 前面有拍板点与多方案，但 --- 后是新章节
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '---',
      '',
      '### 验证结果',
      '',
      '全部单测已通过。',
    ].join('\n'),
    // 4b. 前面有拍板点与多方案，无分割线直接进入新章节
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '### 验证结果',
      '',
      '全部单测已通过。',
    ].join('\n'),
    // 5a. 带拍板点与多方案，但末尾以问号结尾的是非题仍应放行
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A（推荐）**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '需要我先按推荐方案开始修改吗？',
    ].join('\n'),
    // 5b. 末尾带强调符加问号的开放追问
    '### 待确认项\n- 方案 A：甲\n- 方案 B：乙\n**你还有其他补充路径吗？**',
    // 5c. 代码块和引用块里的拍板点与多方案不误报
    [
      '```md',
      '### 第 1 个拍板点：轨道划分',
      '- 方案 A：三轨',
      '- 方案 B：单轨',
      '```',
      '> 先对齐这一项：方案 A / 方案 B。',
      '以上仅为示例记录。',
    ].join('\n'),
    // 5d. 子标题多方案后接独立结案段
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '#### 方案 A：两仓均以当前 HEAD 为基线',
      '最干净。',
      '',
      '#### 方案 B：回退单向水位线',
      '可纳入两笔历史提交。',
      '',
      '最终选定方案 A，已提交落地。',
    ].join('\n'),
    // 5e. 分割线后超过 3 行的尾段不跨分割线合并
    [
      '- **方案 A**：保留原路径。',
      '- **方案 B**：迁移到新路径。',
      '',
      '---',
      '',
      '第一行补充背景。',
      '第二行补充测试结论。',
      '第三行补充影响范围。',
      '第四行请先拍板。',
    ].join('\n'),
  ];

  for (const sample of negatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误报 decision_options：\n${sample}`);
  }

  // 6. handleStop 端到端验证 decision_options 提示文案与同 stepIndex 去重
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-stop-decision-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };
    const transcriptPath = path.join(tmp, 'decision.jsonl');
    const content = positives[0];
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 205, type: 'PLANNER_RESPONSE', content })}\n`,
      'utf8',
    );

    const first = runHook(
      STOP_SCRIPT,
      {
        conversationId: 'conv-decision-options',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
        transcriptPath,
      },
      env,
    );
    assert.equal(first.decision, 'continue');
    assert.match(first.reason, /ask_question/);
    assert.match(first.reason, /引出了待拍板或待确认事项并列出了多个方案/);
    assert.match(first.reason, /\(Recommended\)/);

    // 同 step_index 再次触发放行
    assert.deepEqual(
      runHook(
        STOP_SCRIPT,
        {
          conversationId: 'conv-decision-options',
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
          transcriptPath,
        },
        env,
      ),
      {},
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('stop-guard: 覆盖分割线独立决策块、表格对比、内联回退、已决缺口、线性去强调与边界回归', () => {
  const longTableCell = '这里是超长表格对比细节说明。'.repeat(30);
  const longTailMentioningOptions = `${'补充排查记录：'.concat('这里继续展开分析细节。'.repeat(38))}以上记录提及了方案 A 与方案 B。`;

  const positives = [
    // 1a. 背景段 + --- + 独立单行待拍板多方案
    [
      '先简要同步当前两个仓库的历史目录背景。',
      '',
      '---',
      '',
      '待拍板：方案 A（三轨拆分）或 方案 B（整仓单轨）。',
    ].join('\n'),
    // 1b. 已决旧段 + --- + 独立待拍板多方案块
    [
      '### 第 1 个拍板点（已确认）：轨道划分',
      '- 方案 A：三轨拆分',
      '- 方案 B：整仓单轨',
      '',
      '---',
      '',
      '待拍板：',
      '- 方案 A：以当前 HEAD 为基线',
      '- 方案 B：回退单向水位线',
    ].join('\n'),
    // 2e. 前置引导交代背景已完成并引出方案 A/B 拍板
    [
      '背景调研已完成，下面请先在方案 A 和方案 B 之间拍板：',
      '- 方案 A：按领域拆为 3 条轨道。',
      '- 方案 B：整仓单轨同步。',
    ].join('\n'),
    // 2f. 单行内联前半句交代背景已完成 + 后半句待拍板
    '背景调研已完成，下面待拍板：方案 A 或 方案 B。',
    // 3a. 横向对比表格（含“已实现基础骨架”与超 400 字数据行）
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '| 维度 | 方案 A（推荐） | 方案 B |',
      '| --- | --- | --- |',
      '| 现状 | 已实现基础骨架，不影响旧配置 | 需要整体迁移 |',
      `| 细节 | ${longTableCell} | 结构简单 |`,
    ].join('\n'),
    // 3b. 纵向对比表格
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '| 方案 | 优点 | 缺点 |',
      '| --- | --- | --- |',
      '| 方案 A（推荐） | 职责清晰 | 需维护三条水位线 |',
      '| 方案 B | 结构简单 | 容易混入无关改动 |',
    ].join('\n'),
    // 4e. 列表多方案后无空行“说明：以上两个选项请先拍板。”
    [
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '说明：以上两个选项请先拍板。',
    ].join('\n'),
    // 6a. 缩进子项互引方案 A 且同级缩进含“已实现的旧脚本”
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A（推荐）**：按领域拆为 3 条轨道。',
      '  - 优点：职责清晰。',
      '- **方案 B**：整仓单轨同步。',
      '  - 方案 A 相比本方案需要维护三条水位线。',
      '  - 缺点：容易影响已实现的旧脚本。',
    ].join('\n'),
    // 6b. 中英混排带空格的执行方式选项
    [
      '需要你先确认执行方式：',
      '- 使用 Inline Execution：当前会话直接实现，逐 Task 独立审查。',
      '- 使用 Subagent-Driven：按 Task 派子代理执行，隔离上下文。',
    ].join('\n'),
    // 7c. 英文 ? 切句后接强决策引导
    [
      '背景已确认无误? 请选择以下方案：',
      '- 方案 A：保留原路径。',
      '- 方案 B：迁移到新路径。',
    ].join('\n'),
  ];

  for (const sample of positives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中 decision_options：\n${sample}`);
  }

  const negatives = [
    // 2a. 方案列表后接提及方案 A/B 的纯调研结论段
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '以上为方案 A 与方案 B 的调研结论，仅供参考。',
    ].join('\n'),
    // 2b. 超过 400 字无强引导长尾段中提及方案 A/B
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      longTailMentioningOptions,
    ].join('\n'),
    // 2c. 独立结案段后再附一行提及方案 A/B
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '最终选定方案 A，已落地实现。',
      '后续如调整再对照方案 A 与方案 B 的差异。',
    ].join('\n'),
    // 2d. 单行内联纯调研汇报
    [
      '### 第 1 个拍板点：轨道划分',
      '',
      '以上为方案 A 与方案 B 的调研结论，仅供参考。',
    ].join('\n'),
    // 3c. 横向表格后接独立结案段
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '| 维度 | 方案 A（推荐） | 方案 B |',
      '| --- | --- | --- |',
      '| 特点 | 职责清晰 | 结构简单 |',
      '',
      '最终选定方案 A，已落地实现。',
    ].join('\n'),
    // 4a. 末尾“已采用方案 A。”
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '已采用方案 A。',
    ].join('\n'),
    // 4b. 末尾英文“Option 1 was chosen.”
    [
      '### Key decision: Sync track layout',
      '',
      '- Option 1: Split into three tracks.',
      '- Option 2: Keep a single track.',
      '',
      'Option 1 was chosen.',
    ].join('\n'),
    // 4c. 拍板点标题 + 首段正文声明已决
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '结论：已选定方案 A，以下列出两套方案对比备查：',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
    ].join('\n'),
    // 4d. 子标题多方案后空行“说明：最终选定方案 A，已落地实现。”
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '#### 方案 A：两仓均以当前 HEAD 为基线',
      '最干净。',
      '',
      '#### 方案 B：回退单向水位线',
      '可纳入两笔历史提交。',
      '',
      '说明：最终选定方案 A，已落地实现。',
    ].join('\n'),
    // 7a. 纯机制说明“自动选择执行方式：”不误报
    [
      '调度器会根据任务大小自动选择执行方式：',
      '- Inline Execution：轻量任务本地直跑。',
      '- Subagent-Driven：大型任务派子代理执行。',
    ].join('\n'),
    // 7b-1. 中文带括号补充是非题放行
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '- **方案 A（推荐）**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '需要我先按推荐方案开始修改吗？（如无异议我直接动工）',
    ].join('\n'),
    // 7b-2. 英文带括号补充是非题放行
    [
      '### Key decision: Sync track layout',
      '',
      '- Option 1 (Recommended): Split into three tracks.',
      '- Option 2: Keep a single track.',
      '',
      'Should I proceed? (reversible)',
    ].join('\n'),
    // 5b. 下划线强调符包裹的是非题放行
    [
      '### 待确认项',
      '- 方案 A：甲',
      '- 方案 B：乙',
      '__需要你确认吗？__',
    ].join('\n'),
  ];

  for (const sample of negatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误报 decision_options：\n${sample}`);
  }

  // 5a. 50 个连续 * 居中分隔线线性耗时验证（消除指数回溯 ReDoS）
  const starBurstSample = [
    '### 方案对比分析',
    `${'*'.repeat(50)}分隔说明`,
    '- 方案 A：延迟低。',
    '- 方案 B：内存省。',
  ].join('\n');
  const startMs = performance.now();
  assert.equal(detectMissedAskQuestion(starBurstSample), false);
  const elapsedMs = performance.now() - startMs;
  assert.ok(elapsedMs < 500, `去尾强调符应在线性时间内完成，实际耗时 ${elapsedMs.toFixed(1)}ms`);
  assert.equal(detectMissedAskQuestion('**下面请先选择方案：**'), true);
});

test('stop-guard: 复审回归覆盖前置背景进度词、跨逗号强引导、强属性前缀与单表头过滤', () => {
  const positives = [
    // 1a. 拍板点标题 + 前置背景排查已完成 + 尾段请先拍板
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '背景排查已完成，以下为两套候选方案：',
      '- **方案 A（推荐）**：以当前 HEAD 为基线。',
      '- **方案 B**：回退单向水位线。',
      '',
      '以上两个选项请先拍板。',
    ].join('\n'),
    // 1b. 拍板点标题 + 前期现状核对已完成（无尾段引导，标题引导不被工程进度词重置）
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '前期现状核对已完成，两套备选如下：',
      '- **方案 A（推荐）**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
    ].join('\n'),
    // 1c. 拍板点标题 + 前序第 1 个拍板点已确认（孤立已确认不推翻本节标题引导）
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '第 1 个拍板点已确认，下面对比初始水位线基线的两套候选：',
      '',
      '- **方案 A（推荐）**：以当前 HEAD 为基线。',
      '- **方案 B**：回退单向水位线。',
    ].join('\n'),
    // 1d. 强引导句后接已完成背景句（不被泛用已完成重置）
    [
      '下面进入第 2 个拍板点。刚才已完成两仓日志检查，未发现异常。',
      '',
      '- **方案 A（推荐）**：以当前 HEAD 为基线。',
      '- **方案 B**：回退单向水位线。',
    ].join('\n'),
    // 2a. 跨逗号强决策引导：以上两套方案，供你选择。
    [
      '- **方案 A（推荐）**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
      '',
      '以上两套方案，供你选择。',
    ].join('\n'),
    // 2b. 跨逗号强决策引导：以下两个选项，请确认：
    [
      '以下两个选项，请确认：',
      '- **方案 A**：保留原路径。',
      '- **方案 B**：迁移到新目录。',
    ].join('\n'),
    // 2c. 跨逗号强决策引导：下面两种方式，需要你确认。
    [
      '下面两种方式，需要你确认。',
      '- Inline Execution：当前会话直接实现。',
      '- Subagent-Driven：按 Task 派子代理执行。',
    ].join('\n'),
    // 2d. 跨逗号强决策引导：请你先看下差异，拍板一下。
    [
      '请你先看下差异，拍板一下。',
      '- **方案 A**：三轨拆分。',
      '- **方案 B**：整仓单轨。',
    ].join('\n'),
    // 2e. 背景已完成 + 跨逗号强决策引导：背景调研已完成，以上两套方案，供你选择。
    [
      '- **方案 A**：三轨拆分。',
      '- **方案 B**：整仓单轨。',
      '',
      '背景调研已完成，以上两套方案，供你选择。',
    ].join('\n'),
    // 3a. 子标题方案后接强属性“- 优点：可补跑已提交的历史记录。”不被截断
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '#### 方案 A（推荐）：两仓均以当前 HEAD 为基线',
      '最干净，避免重复回放。',
      '',
      '#### 方案 B：回退单向水位线',
      '可以追溯旧提交。',
      '',
      '- 优点：可补跑已提交的历史记录。',
      '- 缺点：需要额外人工核对冲突。',
    ].join('\n'),
    // 3b. 顶格方案后接强属性“优点：兼容已实现的旧脚本。”不被截断
    [
      '### 第 1 个拍板点：同步轨道划分',
      '方案 A：按领域拆为 3 条轨道。',
      '方案 B：整仓单轨同步。',
      '优点：兼容已实现的旧脚本。',
    ].join('\n'),
    // 4b. 顶格句点分隔符选项“Option 1. ... / Option 2. ...”
    [
      'Option 1. Keep existing cache.',
      'Option 2. Rebuild cache from scratch.',
      '',
      'Please choose one option to proceed.',
    ].join('\n'),
  ];

  for (const sample of positives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中 decision_options：\n${sample}`);
  }

  const negatives = [
    // 2f. 同句后半段转为最终选定结案
    [
      '先拍板方案，最终选定方案 A。',
      '- **方案 A**：按领域拆为 3 条轨道。',
      '- **方案 B**：整仓单轨同步。',
    ].join('\n'),
    // 3c. 子标题后强属性列表下紧跟无空行结案“说明：最终选定方案 A，已落地实现。”
    [
      '### 第 2 个拍板点：初始水位线基线',
      '',
      '#### 方案 A：两仓均以当前 HEAD 为基线',
      '最干净。',
      '',
      '#### 方案 B：回退单向水位线',
      '可以追溯旧提交。',
      '',
      '- 优点：可补跑旧记录。',
      '说明：最终选定方案 A，已落地实现。',
    ].join('\n'),
    // 4a. 横向单表头对比表后接顶格“方案 A：已选定并落地实现。”结案句
    [
      '### 第 1 个拍板点：两仓轨道划分',
      '',
      '| 维度 | 方案 A（推荐） | 方案 B |',
      '| --- | --- | --- |',
      '| 特点 | 职责清晰 | 结构简单 |',
      '',
      '方案 A：已选定并落地实现。',
    ].join('\n'),
  ];

  for (const sample of negatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误报 decision_options：\n${sample}`);
  }
});

test('stop-guard: 识别 Subagent-driven 与 Native（Inline）执行方式选择，且不误伤 Native 技术词', () => {
  const positives = [
    // 1a. Subagent-driven + Native 粗体列表配中文二选一问句
    [
      '- **Subagent-driven**：每个 Task 派独立子代理实现并审查。',
      '- **Native**：主代理直接实现，逐 Task 独立审查。',
      '',
      '你想用 Subagent-driven 还是 Native 执行？',
    ].join('\n'),
    // 1b. Subagent-driven + Native 粗体列表配「哪种执行方式」问句
    [
      '- **Subagent-driven**：每个 Task 派独立子代理实现并审查。',
      '- **Native**：主代理直接实现，逐 Task 独立审查。',
      '',
      '你更倾向哪种执行方式？',
    ].join('\n'),
    // 1c. 反向语序 + 反引号 Native（Inline）问句
    [
      '- `Subagent-driven`：按 Task 派独立子代理实现。',
      '- `Native`（Inline）：主代理直接实现。',
      '',
      '你想用 `Native`（Inline）还是 `Subagent-driven`？',
    ].join('\n'),
    // 2. 上游 writing-plans 原文模板（Subagent-driven + Native + which approach should we use?）
    [
      'Plan complete and saved to `docs/superpowers/plans/2026-feature.md`. Please review the plan. Which execution approach would you prefer?',
      '',
      '- **Subagent-driven** - A fresh subagent implements each task and a fresh reviewer checks it before the next one starts, then a whole-branch review at the end.',
      '- **Native** - I implement every task myself in this session, the way this harness runs work, then one fresh reviewer checks the whole branch.',
      '',
      'For this plan I recommend Subagent-driven, because the tasks are independent. Does the plan capture what you want, and which approach should we use?',
    ].join('\n'),
    // 3a. 横向表格列出 Subagent-driven 与 Native + 无问号确认执行方式
    [
      '| 维度 | Subagent-driven | Native |',
      '| --- | --- | --- |',
      '| 实现方式 | 每 Task 派独立子代理 | 主代理直接实现 |',
      '',
      '请先确认执行方式。',
    ].join('\n'),
    // 3b. 纵向表格列出 Subagent-driven 与 Native（Inline） + 无问号确认执行方式
    [
      '| 执行方式 | 说明 |',
      '| --- | --- |',
      '| **Subagent-driven** | 每 Task 派独立子代理 |',
      '| `Native`（Inline） | 主代理直接实现 |',
      '',
      '请先确认执行方式。',
    ].join('\n'),
    // 4a. 粗体 Native（Inline）配无问号强引导
    [
      '- **Subagent-driven**：按 Task 派独立子代理实现并审查。',
      '- **Native（Inline）**：由主代理直接实现，逐 Task 独立审查。',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 4b. 反引号 `Native`（Inline）配无问号强引导
    [
      '- `Subagent-driven`：按 Task 派独立子代理实现并审查。',
      '- `Native`（Inline）：由主代理直接实现，逐 Task 独立审查。',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 4c. Native (Inline Execution) 与纯连字符列表写法
    [
      '- Subagent-driven - Fresh subagent per task.',
      '- Native (Inline Execution) - Implement in current session.',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 4d. 顶格反引号 plain 选项写法
    [
      '`Subagent-driven`：按 Task 派独立子代理实现并审查。',
      '`Native`（Inline）：由主代理直接实现，逐 Task 独立审查。',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 4e. 纯粗体 - **Native** - ... 列表写法配无问号强引导
    [
      '- **Subagent-driven** - A fresh subagent implements each task.',
      '- **Native** - I implement every task myself in this session.',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
  ];

  for (const sample of positives) {
    assert.equal(detectMissedAskQuestion(sample), true, `应命中 Native 执行方式选择：\n${sample}`);
  }

  const negatives = [
    // 1. 技术陈述中同时出现 Subagent-driven 与 React Native / native API / native build / native code / Native UI
    [
      '本次 Subagent-driven 调研同步了移动端兼容性现状：',
      '- React Native：现有业务仍在使用 0.72 版本。',
      '- Native API：底层桥接接口需要补充判空。',
      '- native build：原生包编译耗时偏长，已开启增量缓存。',
      '- native code：调试符号表已归档。',
      '- Native UI：列表组件渲染正常。',
      '- The renderer is written in native, not WebGL.',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 2. 表格中出现 React Native / Native API / native build / Native UI 不得误判为执行方式选项
    [
      'Subagent-driven 架构梳理结果如下：',
      '',
      '| 模块 | 现状 |',
      '| --- | --- |',
      '| React Native | 现有移动端框架 |',
      '| Native API | 需要桥接层封装 |',
      '| native build | 原生构建耗时较长 |',
      '| Native UI | 原生控件库 |',
      '',
      '请确认本次执行方式。',
    ].join('\n'),
    // 3. 末尾问句中出现 native API / native build 与 Subagent-driven 共现不误判
    '排查发现 Subagent-driven 流水线里 native build 报错，你打算先看 native API 还是 native build？',
    // 4. 技术框架二选一（无多选项结构）且 React Native 不得当成 Native 执行方式
    '移动端跨端框架调研：目前有 React Native 和 Flutter，你想用 React Native 还是 Subagent-driven？',
    // 5. 列表行首 `- Native API ...` 与 `- **Native API**：...` 不得截断已决结案识别
    [
      '### 第 1 个拍板点：同步轨道划分',
      '',
      '- **方案 A**：保留原路径。',
      '- **方案 B**：迁移到新路径。',
      '- Native API 封装与本次改动无关，最终选定方案 A 并已落地实现。',
    ].join('\n'),
    // 6. 上游 writing-plans 模板后已结案时放行
    [
      '- **Subagent-driven** - Fresh subagent per task.',
      '- **Native** - Implement in current session.',
      '',
      '最终选定 Native，已落地实现。',
    ].join('\n'),
  ];

  for (const sample of negatives) {
    assert.equal(detectMissedAskQuestion(sample), false, `不应误伤 Native 技术文本：\n${sample}`);
  }
});

test('post-tool + pre-invocation: chrome-devtools 连接超时触发一次性计算机使用授权提醒，成功或非超时不误报', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-chrome-timeout-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const repo = path.join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    // 1. 其他 MCP 服务超时不应触发
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-chrome-1',
        cwd: repo,
        error: 'Tool "search" timed out after 60000ms waiting for the browser connection',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'claude-mem', ToolName: 'search', Arguments: {} },
        },
      },
      env,
    );
    const preOther = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-chrome-1', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.deepEqual(preOther, {});

    // 2. chrome-devtools 非连接超时业务报错（含常规页面/元素/脚本 timed out）不应触发
    const nonConnectionErrors = [
      { tool: 'evaluate_script', error: 'No page found with id 80' },
      { tool: 'wait_for', error: 'Timed out after 5000ms waiting for text "Connect to server"' },
      { tool: 'navigate_page', error: 'Navigation timed out after 30000ms for https://chrome.google.com' },
      { tool: 'click', error: 'Timed out waiting for element #chrome-devtools-btn' },
      { tool: 'evaluate_script', error: 'Timed out after 10000ms evaluating script: connection.send()' },
    ];
    for (const sample of nonConnectionErrors) {
      runHook(
        POST_TOOL_SCRIPT,
        {
          conversationId: 'conv-chrome-1',
          cwd: repo,
          error: sample.error,
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: sample.tool, Arguments: {} },
          },
        },
        env,
      );
      const preNonTimeout = runHook(
        PRE_INVOCATION_SCRIPT,
        { conversationId: 'conv-chrome-1', cwd: repo, lastUserInput: '继续' },
        env,
      );
      assert.deepEqual(preNonTimeout, {}, `常规超时不应误判为连接超时: ${sample.error}`);
    }

    // 3. chrome-devtools 连接超时应写入提醒，并在下一次 PreInvocation 一次性注入
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-chrome-1',
        cwd: repo,
        error:
          'Tool "list_pages" timed out after 60000ms waiting for the browser connection to be established.',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'list_pages', Arguments: {} },
        },
      },
      env,
    );
    const preFirst = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-chrome-1', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.equal(preFirst.injectSteps?.length, 1);
    const msg = preFirst.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /Chrome 远程调试超时提醒/);
    assert.match(msg, /计算机使用工具/);
    assert.match(msg, /取消|拒绝/);
    assert.match(msg, /list_pages/);
    assert.doesNotMatch(msg, /peekaboo/i);

    // 消费后再次触发不应重复注入
    const preSecond = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-chrome-1', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.deepEqual(preSecond, {});

    // 4. 超时后若在 PreInvocation 前已恢复成功，应自动清除残余提醒
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-chrome-2',
        cwd: repo,
        error: 'Failed to connect to Chrome browser',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'list_pages', Arguments: {} },
        },
      },
      env,
    );
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-chrome-2',
        cwd: repo,
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'list_pages', Arguments: {} },
        },
      },
      env,
    );
    const preCleared = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-chrome-2', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.deepEqual(preCleared, {});

    // 5. MCP 结构化响应（result / toolResponse / tool_response）中的超时错误应识别；
    //    非超时结构化错误不清除已有提醒；成功正文提及连接失败文案不误报且正常清除
    for (const [idx, respKey] of ['result', 'toolResponse', 'tool_response'].entries()) {
      const convId = `conv-chrome-mcp-${idx}`;
      runHook(
        POST_TOOL_SCRIPT,
        {
          conversationId: convId,
          cwd: repo,
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'list_pages', Arguments: {} },
          },
          [respKey]: {
            isError: true,
            content: [{ type: 'text', text: 'Timed out waiting for the browser connection to be established.' }],
          },
        },
        env,
      );

      // 中间发生非超时结构化错误（is_error: true）不得误判为成功并清掉待发提醒
      runHook(
        POST_TOOL_SCRIPT,
        {
          conversationId: convId,
          cwd: repo,
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'evaluate_script', Arguments: {} },
          },
          [respKey]: {
            is_error: true,
            output: 'No page found with id 80',
          },
        },
        env,
      );

      const preMcp = runHook(
        PRE_INVOCATION_SCRIPT,
        { conversationId: convId, cwd: repo, lastUserInput: '继续' },
        env,
      );
      assert.equal(preMcp.injectSteps?.length, 1, `${respKey} 结构化超时错误应触发提醒`);
      assert.match(preMcp.injectSteps[0].systemMessage.systemMessage, /Chrome 远程调试超时提醒/);
    }

    // 成功响应正文里包含连接失败字样（无 isError/error/success:false）不得误触发
    runHook(
      POST_TOOL_SCRIPT,
      {
        conversationId: 'conv-chrome-ok-body',
        cwd: repo,
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'codex-migrated_chrome-devtools', ToolName: 'evaluate_script', Arguments: {} },
        },
        result: {
          content: [{ type: 'text', text: 'Failed to connect to Chrome browser' }],
        },
      },
      env,
    );
    const preOkBody = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-chrome-ok-body', cwd: repo, lastUserInput: '继续' },
      env,
    );
    assert.deepEqual(preOkBody, {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
