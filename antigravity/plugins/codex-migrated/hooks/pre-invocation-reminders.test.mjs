import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { handlePreInvocation } from './pre-invocation-reminders.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.join(__dirname, 'pre-invocation-reminders.mjs');

function cleanGitEnv(globalConfigPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalConfigPath) {
    env.GIT_CONFIG_GLOBAL = globalConfigPath;
  }
  return env;
}

function initGitRepo(dir, globalConfigPath) {
  const env = cleanGitEnv(globalConfigPath);
  execFileSync('git', ['init', '-q'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, env });
  writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: dir, env });
}

function runHook(script, payload, env = {}, globalConfigPath) {
  const baseEnv = cleanGitEnv(globalConfigPath);
  for (const key of Object.keys(baseEnv)) {
    if (/^CREATOR_FRAMEWORK_ROOT$/i.test(key)) delete baseEnv[key];
  }
  const res = spawnSync(process.execPath, [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('pre-invocation: Superpowers 路由触发、排除问句与同轮次去重', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-preinv-sp-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const plainDir = path.join(tmp, 'plain');
    mkdirSync(plainDir, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    const excluded = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-1', cwd: plainDir, lastUserInput: '请解释一下这个架构为什么这样写' },
      env,
    );
    assert.deepEqual(excluded, {});

    const first = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-1', cwd: plainDir, lastUserInput: '帮我排查登录接口报错 bug' },
      env,
    );
    assert.equal(first.injectSteps?.length, 1);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /systematic-debugging/);

    const second = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-1', cwd: plainDir, lastUserInput: '帮我排查登录接口报错 bug' },
      env,
    );
    assert.deepEqual(second, {});

    const third = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-1', cwd: plainDir, lastUserInput: '帮我新增一个导出按钮功能' },
      env,
    );
    assert.equal(third.injectSteps?.length, 1);
    assert.match(third.injectSteps[0].systemMessage.systemMessage, /brainstorming/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('pre-invocation: 已挂载 .agents/hooks.json 的仓库跳过不重复，未挂载 worktree 与普通本地仓正常兜底', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-preinv-cf-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const cfMain = path.join(tmp, 'CreatorFramework');
    const cfWorktree = path.join(tmp, 'cf-wt');
    const otherLocalRepo = path.join(tmp, 'other-local');
    const plainRepo = path.join(tmp, 'plain-repo');
    mkdirSync(cfMain, { recursive: true });
    mkdirSync(otherLocalRepo, { recursive: true });
    mkdirSync(plainRepo, { recursive: true });

    const emptyGitConfig = path.join(tmp, 'empty.gitconfig');
    writeFileSync(emptyGitConfig, '', 'utf8');

    initGitRepo(cfMain, emptyGitConfig);
    mkdirSync(path.join(cfMain, '.agents'), { recursive: true });
    writeFileSync(path.join(cfMain, '.agents', 'hooks.json'), '{}\n');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-test', cfWorktree], {
      cwd: cfMain,
      env: cleanGitEnv(emptyGitConfig),
    });

    initGitRepo(otherLocalRepo, emptyGitConfig);
    writeFileSync(path.join(otherLocalRepo, 'AGENTS.local.md'), '# local rules\n');
    initGitRepo(plainRepo, emptyGitConfig);

    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: cfMain };

    // 1. 普通仓库不误报（即使外部环境携带 GIT_DIR/GIT_WORK_TREE 指向 CF 也不误判）
    assert.deepEqual(
      runHook(
        HOOK_SCRIPT,
        { conversationId: 'conv-cf', cwd: plainRepo, lastUserInput: '你好' },
        { ...env, GIT_DIR: path.join(cfMain, '.git'), GIT_WORK_TREE: cfMain },
        emptyGitConfig,
      ),
      {},
    );

    // 2. 主仓含 .agents/hooks.json 时全局跳过（交给项目原生 hook）
    assert.deepEqual(
      runHook(HOOK_SCRIPT, { conversationId: 'conv-cf', cwd: cfMain, lastUserInput: '你好' }, env),
      {},
    );

    // 3. 未挂载 .agents/hooks.json 的 CF worktree 触发兜底提醒并去重
    const wtFirst = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-cf', cwd: cfWorktree, lastUserInput: '你好' },
      env,
    );
    assert.equal(wtFirst.injectSteps?.length, 1);
    assert.match(wtFirst.injectSteps[0].systemMessage.systemMessage, /CreatorFramework AGENTS 兜底提醒/);
    assert.match(wtFirst.injectSteps[0].systemMessage.systemMessage, /docs\/ai\/rules/);

    assert.deepEqual(
      runHook(HOOK_SCRIPT, { conversationId: 'conv-cf', cwd: cfWorktree, lastUserInput: '继续' }, env),
      {},
    );

    // 4. 切换到另一个含 AGENTS.local.md 且无 .agents/hooks.json 的仓库正常提醒一次
    const otherFirst = runHook(
      HOOK_SCRIPT,
      { conversationId: 'conv-cf', cwd: otherLocalRepo, lastUserInput: '继续' },
      env,
    );
    assert.equal(otherFirst.injectSteps?.length, 1);
    assert.match(otherFirst.injectSteps[0].systemMessage.systemMessage, /项目 AGENTS 提醒/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('pre-invocation: 空与非法 stdin 容错返回 {}', () => {
  assert.deepEqual(runHook(HOOK_SCRIPT, '', {}), {});
  assert.deepEqual(runHook(HOOK_SCRIPT, '{not valid json', {}), {});
});

function makeTranscriptUserLine(text, step) {
  return JSON.stringify({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-08T10:00:00+08:00.\n</ADDITIONAL_METADATA>`,
  });
}

function makeTranscriptCheckpointLine(step) {
  return JSON.stringify({
    step_index: step,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    content: '# Resuming from a compaction',
  });
}

test('pre-invocation: 无压缩跳过（含 >10 条用户输入与约束文件），第 1/2/3 次 CHECKPOINT 按需重注且同 CHECKPOINT 不重复', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-preinv-cp-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const plainDir = path.join(tmp, 'plain');
    const artifactDir = path.join(tmp, 'artifacts');
    const noCpArtifactDir = path.join(tmp, 'artifacts-nocp');
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(artifactDir, { recursive: true });
    mkdirSync(noCpArtifactDir, { recursive: true });
    const noCpTranscriptPath = path.join(tmp, 'transcript-nocp.jsonl');
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    // 1. 0 次 CHECKPOINT：即使同时已有 12 条 USER_INPUT 和非空 session_constraints.md 也不触发重注
    const twelveLines = [];
    for (let i = 1; i <= 12; i++) {
      twelveLines.push(makeTranscriptUserLine(`无压缩会话第 ${i} 轮原始请求`, i));
    }
    writeFileSync(noCpTranscriptPath, `${twelveLines.join('\n')}\n`, 'utf8');
    writeFileSync(
      path.join(noCpArtifactDir, 'session_constraints.md'),
      '- 本次任务许可全面自动化测试，并主仓库追踪\n',
      'utf8',
    );

    const beforeCp = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-nocp',
        cwd: plainDir,
        transcriptPath: noCpTranscriptPath,
        artifactDirectoryPath: noCpArtifactDir,
        lastUserInput: '继续',
      },
      env,
    );
    assert.deepEqual(beforeCp, {});

    // 2. 第 1 次 CHECKPOINT：无 session_constraints.md 且压缩前 USER_INPUT <= 10，不注入无意义噪音
    const initialLines = [];
    for (let i = 1; i <= 8; i++) {
      const text =
        i === 1
          ? '第 1 轮原始请求：本会话禁止修改业务仓库'
          : i === 2
            ? '第 2 轮敏感请求：本会话禁止修改代码，OPENAI_API_KEY=EXAMPLE_SECRET_123456'
            : i === 3
              ? '第 3 轮原始请求：记住以后每次优先核对变更范围'
              : `第 ${i} 轮普通请求`;
      initialLines.push(makeTranscriptUserLine(text, i));
    }
    initialLines.push(makeTranscriptCheckpointLine(100));
    writeFileSync(transcriptPath, `${initialLines.join('\n')}\n`, 'utf8');
    const cp1 = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-cp',
        cwd: plainDir,
        transcriptPath,
        artifactDirectoryPath: artifactDir,
        lastUserInput: '继续',
      },
      env,
    );
    assert.deepEqual(cp1, {});

    // 3. 写入 session_constraints.md（含敏感行）并发生第 2 次 CHECKPOINT（此时压缩前仍 <= 10 条）
    const constraintsPath = path.join(artifactDir, 'session_constraints.md');
    writeFileSync(
      constraintsPath,
      '- 本次任务许可全面自动化测试，并主仓库追踪\n- Bearer EXAMPLE_TOKEN_99887766\n',
      'utf8',
    );
    appendFileSync(
      transcriptPath,
      [
        makeTranscriptUserLine('第 9 轮原始请求', 101),
        makeTranscriptUserLine('第 10 轮原始请求', 102),
        makeTranscriptCheckpointLine(200),
      ].join('\n') + '\n',
      'utf8',
    );
    const cp2 = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-cp',
        cwd: plainDir,
        transcriptPath,
        artifactDirectoryPath: artifactDir,
        lastUserInput: '继续',
      },
      env,
    );
    assert.equal(cp2.injectSteps?.length, 1);
    const cp2Msg = cp2.injectSteps[0].systemMessage.systemMessage;
    assert.match(cp2Msg, /第 2 次 CHECKPOINT 压缩/);
    assert.match(cp2Msg, /本次任务许可全面自动化测试，并主仓库追踪/);
    assert.doesNotMatch(cp2Msg, /EXAMPLE_TOKEN_99887766/);
    assert.doesNotMatch(cp2Msg, /已被 10 条滑动窗口挤出/);

    // 同一 CHECKPOINT 下重复调用及追加普通日志均不重复注入
    assert.deepEqual(
      runHook(
        HOOK_SCRIPT,
        {
          conversationId: 'conv-cp',
          cwd: plainDir,
          transcriptPath,
          artifactDirectoryPath: artifactDir,
          lastUserInput: '继续',
        },
        env,
      ),
      {},
    );
    appendFileSync(transcriptPath, `${JSON.stringify({ type: 'GENERIC', content: 'tool result' })}\n`, 'utf8');
    assert.deepEqual(
      runHook(
        HOOK_SCRIPT,
        {
          conversationId: 'conv-cp',
          cwd: plainDir,
          transcriptPath,
          artifactDirectoryPath: artifactDir,
          lastUserInput: '继续',
        },
        env,
      ),
      {},
    );

    // 4. 追加第 11–13 轮及损坏行，再触发第 3 次 CHECKPOINT：同时命中 constraints 与前 3 条被挤出的早期原文
    appendFileSync(
      transcriptPath,
      [
        '{broken-jsonl-line',
        makeTranscriptUserLine('第 11 轮原始请求', 201),
        makeTranscriptUserLine('第 12 轮原始请求', 202),
        makeTranscriptUserLine('第 13 轮原始请求', 203),
        makeTranscriptCheckpointLine(300),
      ].join('\n') + '\n',
      'utf8',
    );
    const cp3 = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-cp',
        cwd: plainDir,
        transcriptPath,
        artifactDirectoryPath: artifactDir,
        lastUserInput: '继续',
      },
      env,
    );
    assert.equal(cp3.injectSteps?.length, 1);
    const cp3Msg = cp3.injectSteps[0].systemMessage.systemMessage;
    assert.match(cp3Msg, /第 3 次 CHECKPOINT 压缩/);
    assert.match(cp3Msg, /会话持久化约束/);
    assert.match(cp3Msg, /已被 10 条滑动窗口挤出的早期重要指令/);
    assert.match(cp3Msg, /\[#1\] 第 1 轮原始请求：本会话禁止修改业务仓库/);
    assert.match(cp3Msg, /\[#3\] 第 3 轮原始请求：记住以后每次优先核对变更范围/);
    assert.doesNotMatch(cp3Msg, /EXAMPLE_SECRET_123456/);
    assert.doesNotMatch(cp3Msg, /第 4 轮普通请求/);
    assert.doesNotMatch(cp3Msg, /ADDITIONAL_METADATA/);

    // 5. 同路径 transcript 原地截断重写后（仅剩 1 次 CHECKPOINT），必须重置去重并正常注入新约束
    writeFileSync(
      transcriptPath,
      [
        makeTranscriptUserLine('重写后的新会话请求：本会话禁止修改配置', 1),
        makeTranscriptCheckpointLine(10),
      ].join('\n') + '\n',
      'utf8',
    );
    const afterTruncate = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-cp',
        cwd: plainDir,
        transcriptPath,
        artifactDirectoryPath: artifactDir,
        lastUserInput: '继续',
      },
      env,
    );
    assert.equal(afterTruncate.injectSteps?.length, 1, '同路径 transcript 截断重写后应正常触发重注');
    assert.match(afterTruncate.injectSteps[0].systemMessage.systemMessage, /第 1 次 CHECKPOINT 压缩/);
    assert.match(
      afterTruncate.injectSteps[0].systemMessage.systemMessage,
      /本次任务许可全面自动化测试，并主仓库追踪/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('pre-invocation: 高信号授权触发持久化提醒并按 promptHash 去重，问句不误报且缺路径容错', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-preinv-persist-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const plainDir = path.join(tmp, 'plain');
    const artifactDir = path.join(tmp, 'artifacts');
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(artifactDir, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    // 问句排除
    assert.deepEqual(
      runHook(
        HOOK_SCRIPT,
        {
          conversationId: 'conv-persist',
          cwd: plainDir,
          transcriptPath: path.join(tmp, 'missing-transcript.jsonl'),
          artifactDirectoryPath: artifactDir,
          lastUserInput: '请解释一下为什么默认禁止提交测试文件？',
        },
        env,
      ),
      {},
    );

    // 授权句命中并携带实际 session_constraints.md 路径
    const hit = runHook(
      HOOK_SCRIPT,
      {
        conversationId: 'conv-persist',
        cwd: plainDir,
        transcriptPath: path.join(tmp, 'missing-transcript.jsonl'),
        artifactDirectoryPath: artifactDir,
        lastUserInput: '3.本次任务许可全面自动化测试，并主仓库追踪',
      },
      env,
    );
    assert.equal(hit.injectSteps?.length, 1);
    const msg = hit.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /会话约束持久化提醒/);
    assert.ok(msg.includes(path.join(artifactDir, 'session_constraints.md')));

    // 同 promptHash 去重
    assert.deepEqual(
      runHook(
        HOOK_SCRIPT,
        {
          conversationId: 'conv-persist',
          cwd: plainDir,
          transcriptPath: path.join(tmp, 'missing-transcript.jsonl'),
          artifactDirectoryPath: artifactDir,
          lastUserInput: '3.本次任务许可全面自动化测试，并主仓库追踪',
        },
        env,
      ),
      {},
    );

    // 空 conversationId 不得读取或污染 default.json，但独立的高信号提醒仍正常输出
    const stateDir = path.join(dataDir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const defaultStatePath = path.join(stateDir, 'default.json');
    writeFileSync(defaultStatePath, JSON.stringify({ sentinel: 'untouched' }), 'utf8');
    const withoutId = runHook(
      HOOK_SCRIPT,
      {
        cwd: plainDir,
        artifactDirectoryPath: artifactDir,
        lastUserInput: '本次任务许可全面自动化测试',
      },
      env,
    );
    assert.equal(withoutId.injectSteps?.length, 1);
    assert.match(withoutId.injectSteps[0].systemMessage.systemMessage, /会话约束持久化提醒/);
    assert.deepEqual(JSON.parse(readFileSync(defaultStatePath, 'utf8')), { sentinel: 'untouched' });

    // 锁竞争超时降级时必须读取磁盘既有状态，不重放历史已去重提醒，且不丢失新提醒
    const prevPluginData = process.env.PLUGIN_DATA;
    const prevCfRoot = process.env.CREATOR_FRAMEWORK_ROOT;
    process.env.PLUGIN_DATA = dataDir;
    process.env.CREATOR_FRAMEWORK_ROOT = path.join(tmp, 'cf-none');
    try {
      const lockPath = path.join(stateDir, 'conv-persist.lock');
      writeFileSync(lockPath, 'held-by-other-process\n', 'utf8');
      const lockedRepeat = handlePreInvocation(
        {
          conversationId: 'conv-persist',
          cwd: plainDir,
          transcriptPath: path.join(tmp, 'missing-transcript.jsonl'),
          artifactDirectoryPath: artifactDir,
          lastUserInput: '3.本次任务许可全面自动化测试，并主仓库追踪',
        },
        { lockOptions: { maxAttempts: 1, staleMs: 60_000 } },
      );
      assert.deepEqual(lockedRepeat, {}, '锁竞争降级时不得重放已去重的历史提醒');

      const lockedNew = handlePreInvocation(
        {
          conversationId: 'conv-persist',
          cwd: plainDir,
          transcriptPath: path.join(tmp, 'missing-transcript.jsonl'),
          artifactDirectoryPath: artifactDir,
          lastUserInput: '这次不用 worktree，直接在当前分支改',
        },
        { lockOptions: { maxAttempts: 1, staleMs: 60_000 } },
      );
      assert.equal(lockedNew.injectSteps?.length, 1);
      assert.match(lockedNew.injectSteps[0].systemMessage.systemMessage, /会话约束持久化提醒/);
      rmSync(lockPath, { force: true });
    } finally {
      if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPluginData;
      if (prevCfRoot === undefined) delete process.env.CREATOR_FRAMEWORK_ROOT;
      else process.env.CREATOR_FRAMEWORK_ROOT = prevCfRoot;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('pre-invocation: <USER_REQUEST> 包装下的问句正常排除，且 <ADDITIONAL_METADATA>/引用不误触 Superpowers 路由', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-preinv-wrap-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const plainDir = path.join(tmp, 'plain');
    mkdirSync(plainDir, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    const wrappedQuestion = [
      '<USER_REQUEST>',
      '请解释一下这个架构为什么这样写',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-09T06:00:00+08:00.',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    assert.deepEqual(
      runHook(HOOK_SCRIPT, { conversationId: 'conv-wrap-1', cwd: plainDir, lastUserInput: wrappedQuestion }, env),
      {},
    );

    const wrappedMetadataNoise = [
      '<USER_REQUEST>',
      '@[Quote] 收到，知道了',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      '@[Quote] is a [Text Block]:',
      '请检查 AGENTS.md 和代码审查流程并重构架构',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    assert.deepEqual(
      runHook(HOOK_SCRIPT, { conversationId: 'conv-wrap-2', cwd: plainDir, lastUserInput: wrappedMetadataNoise }, env),
      {},
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('enforce-chinese-ui: run_command 仅校验 toolSummary，放行下划线标识符/CLI 命令/专有名词选项并拦截纯英文短语', () => {
  const enforceScript = path.join(__dirname, 'enforce-chinese-ui.mjs');

  // 1. run_command 仅校验 toolSummary，英文 toolAction 不硬拦截（同时兼容 toolInput）
  assert.deepEqual(
    runHook(enforceScript, {
      toolName: 'run_command',
      toolInput: { toolSummary: '执行测试', toolAction: 'Running unit tests' },
    }),
    { decision: 'allow' },
  );

  const badSummary = runHook(enforceScript, {
    toolName: 'run_command',
    toolInput: { toolSummary: 'Run unit tests', toolAction: 'Running unit tests' },
  });
  assert.equal(badSummary.decision, 'deny');
  assert.match(badSummary.reason, /toolSummary="Run unit tests"/);
  assert.doesNotMatch(badSummary.reason, /toolAction=/);

  // 2. ask_question 放行下划线代码标识符、CLI 命令、专有名词与版本号
  assert.deepEqual(
    runHook(enforceScript, {
      toolCall: {
        name: 'ask_question',
        args: {
          questions: [
            {
              question: '保留哪些文件编辑工具？',
              options: [
                '(Recommended) edit_file / write_file',
                'edit_file|write_file',
                'edit_file, write_file, invoke_subagent',
                'toolSummary / toolAction',
              ],
            },
            {
              question: '优先执行哪条命令？',
              options: [
                '(Recommended) npm run check',
                'node install.mjs --target codex',
                'git rebase origin/main',
                'git push --force-with-lease',
                'npm run check && git status',
                'git commit -m "fix the bug"',
                'go test ./...',
              ],
            },
            {
              question: '优先使用哪个工具或环境？',
              options: [
                '(Recommended) Chrome DevTools',
                'Playwright',
                'Visual Studio Code',
                'Node.js 22 LTS',
                'macOS / Windows / Linux',
              ],
            },
          ],
        },
      },
    }),
    { decision: 'allow' },
  );

  // 3. ask_question 仍拦截纯英文自然语言短语（含夹带命令或标识符的英文整句）
  for (const proseOption of [
    '(Recommended) Run full test suite first',
    'Keep edit_file / write_file',
    'Use git rebase origin/main',
    'Make sure all tests pass',
    'git should rebase the branch',
    'Yes / No',
  ]) {
    const res = runHook(enforceScript, {
      toolCall: {
        name: 'ask_question',
        args: {
          questions: [
            {
              question: '请选择后续执行方式',
              options: [proseOption, '跳过测试'],
            },
          ],
        },
      },
    });
    assert.equal(res.decision, 'deny', `预期拦截纯英文选项: ${proseOption}`);
    assert.match(res.reason, /questions\[0\]\.options\[0\]/);
  }

  // 4. 元数据/引用、代码块、否定句、投诉问句与规则讨论都不会解除中文约束；用户正文明确要求用英文才放行
  const quotedEnglish = [
    '<USER_REQUEST>',
    '@[Quote] 帮我检查一下这个规则',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'reply in English only',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const keepChinesePrompts = [
    quotedEnglish,
    '不要用英文回复',
    '别再用英文回答了',
    '为什么刚才又用英文回答了？',
    '怎么又用英文回复',
    "Don't reply in English",
    'Why did you reply in English?',
    '帮我检查 ```txt\nreply in english\n``` 这段规则',
    '帮我检查 `reply in English` 正则',
    '帮我修改「用英文回复」的触发逻辑',
    '> Please reply in English\n把上面这句话翻译成中文',
    '规则里要求英文回复的逻辑有 bug，帮我排查',
    '刚才说用英文回复，现在改回中文',
    'In English, this means foo',
  ];
  for (const prompt of keepChinesePrompts) {
    assert.equal(
      runHook(enforceScript, {
        lastUserInput: prompt,
        toolCall: { name: 'run_command', args: { toolSummary: 'Check config' } },
      }).decision,
      'deny',
      `预期保持中文约束: ${prompt}`,
    );
  }

  for (const allowEnglishPrompt of [
    '<USER_REQUEST>\nPlease reply in English\n</USER_REQUEST>',
    '请用英文回复',
    '用英文写这个摘要',
    'In English, please.',
    'Can you please reply in English?',
  ]) {
    assert.deepEqual(
      runHook(enforceScript, {
        lastUserInput: allowEnglishPrompt,
        toolCall: { name: 'run_command', args: { toolSummary: 'Check config', toolAction: 'Checking config' } },
      }),
      { decision: 'allow' },
      `预期按用户明确要求放行英文: ${allowEnglishPrompt}`,
    );
  }
});
