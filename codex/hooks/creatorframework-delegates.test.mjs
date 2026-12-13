import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOKS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRE_TOOL_GUARD = path.join(HOOKS_DIR, 'creatorframework-pre-tool-guard.mjs');
const POST_TOOL_TRACKER = path.join(HOOKS_DIR, 'creatorframework-post-tool-tracker.mjs');
const AGENTS_REMINDER = path.join(HOOKS_DIR, 'creatorframework-agents-reminder.mjs');
const TSCHECK_REMINDER = path.join(HOOKS_DIR, 'creatorframework-tscheck-reminder.mjs');
const RULE_SYNC_REMINDER = path.join(HOOKS_DIR, 'creatorframework-rule-sync-reminder.mjs');

function cleanEnv(globalCfg) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^GIT_/i.test(key) ||
      /^CREATOR_FRAMEWORK_ROOT$/i.test(key) ||
      /^CODEX_HOOK_STATE_DIR$/i.test(key) ||
      /^CF_CODEX_HOOK_STATE_DIR$/i.test(key)
    ) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalCfg) env.GIT_CONFIG_GLOBAL = globalCfg;
  return env;
}

function setupWorkspaceFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-cf-delegates-'));
  const homeDir = path.join(root, 'home');
  const mainRepo = path.join(root, 'CreatorFramework');
  const linkedWt = path.join(root, 'cf-linked-wt');
  const otherRepo = path.join(root, 'other-repo');
  const gitCfg = path.join(root, 'empty.gitconfig');
  const stateDir = path.join(root, 'hook-state');
  const cfStateDir = path.join(root, 'cf-state');

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(otherRepo, { recursive: true });
  writeFileSync(gitCfg, '', 'utf8');

  const gitEnv = cleanEnv(gitCfg);
  for (const args of [
    ['init', '--quiet', mainRepo],
    [
      '-C',
      mainRepo,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'init',
    ],
    ['-C', mainRepo, 'worktree', 'add', '--quiet', '--detach', linkedWt],
    ['init', '--quiet', otherRepo],
  ]) {
    execFileSync('git', args, { encoding: 'utf8', env: gitEnv });
  }

  const cfCfgPath = path.join(homeDir, '.codex', 'creatorframework.json');
  mkdirSync(path.dirname(cfCfgPath), { recursive: true });
  writeFileSync(cfCfgPath, JSON.stringify({ root: mainRepo }), 'utf8');

  return { root, homeDir, mainRepo, linkedWt, otherRepo, stateDir, cfStateDir };
}

function runScript(scriptPath, { cwd, homeDir, stateDir, cfStateDir, payload, extraEnv = {} }) {
  return spawnSync(process.execPath, [scriptPath], {
    cwd,
    encoding: 'utf8',
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: {
      ...cleanEnv(),
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOOK_STATE_DIR: stateDir,
      CF_CODEX_HOOK_STATE_DIR: cfStateDir,
      ...extraEnv,
    },
  });
}

test('creatorframework-root: getHookCwd 支持 workspace_cwd 与缺失 cwd 回退，resolveCfCodexHookScript 优先当前 worktree 后回退主仓根且保留 worktree execCwd', async () => {
  const { getHookCwd, isSamePath, resolveCfCodexHookScript, runCreatorFrameworkDelegate } = await import(
    './creatorframework-root.mjs'
  );
  const { runCreatorFrameworkAgentsReminder } = await import('./creatorframework-agents-reminder.mjs');
  const { runCreatorFrameworkTscheckReminder } = await import('./creatorframework-tscheck-reminder.mjs');
  const fixture = setupWorkspaceFixture();
  const prevCfRoot = process.env.CREATOR_FRAMEWORK_ROOT;
  delete process.env.CREATOR_FRAMEWORK_ROOT;
  const isolatedEnv = cleanEnv();

  try {
    // 1. workspace_cwd 紧跟 cwd 之后，空串或不存在目录时回退有效 workspace_cwd
    assert.equal(getHookCwd({ cwd: '', workspace_cwd: fixture.linkedWt }), fixture.linkedWt);
    assert.equal(getHookCwd({ workspace_cwd: fixture.linkedWt }), fixture.linkedWt);
    assert.equal(
      getHookCwd({
        cwd: path.join(fixture.root, 'does-not-exist'),
        workspace_cwd: fixture.linkedWt,
      }),
      fixture.linkedWt,
    );
    assert.equal(getHookCwd({ cwd: fixture.mainRepo, workspace_cwd: fixture.linkedWt }), fixture.mainRepo);

    // 2. 仅主仓存在 cf-codex-hook.mjs 时，linked worktree 回退主仓脚本但 execCwd 保持当前 linked worktree
    const mainScript = path.join(fixture.mainRepo, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(mainScript), { recursive: true });
    writeFileSync(mainScript, 'process.stdout.write(JSON.stringify({ from: "main" }));\n', 'utf8');

    const resolvedFallback = resolveCfCodexHookScript(fixture.linkedWt, fixture.mainRepo, {
      env: isolatedEnv,
    });
    assert.ok(resolvedFallback);
    assert.equal(path.basename(resolvedFallback.scriptPath), 'cf-codex-hook.mjs');
    assert.ok(resolvedFallback.scriptPath.includes('CreatorFramework'));
    assert.equal(isSamePath(resolvedFallback.execCwd, fixture.linkedWt), true);

    // 2b. 无关 git 仓库即便存在同名脚本，也不会被 resolveCfCodexHookScript 当作 CreatorFramework worktree 候选
    const otherScript = path.join(fixture.otherRepo, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(otherScript), { recursive: true });
    writeFileSync(otherScript, 'process.stdout.write("unrelated");\n', 'utf8');
    const resolvedFromOther = resolveCfCodexHookScript(fixture.otherRepo, fixture.mainRepo, {
      env: isolatedEnv,
    });
    assert.ok(resolvedFromOther);
    assert.equal(isSamePath(resolvedFromOther.scriptPath, mainScript), true);
    assert.equal(isSamePath(resolvedFromOther.execCwd, fixture.mainRepo), true);

    // 3. linked worktree 也有 cf-codex-hook.mjs 时，优先当前 worktree
    const wtScript = path.join(fixture.linkedWt, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(wtScript), { recursive: true });
    writeFileSync(
      wtScript,
      [
        "import { readFileSync } from 'node:fs';",
        "const raw = readFileSync(0, 'utf8');",
        'process.stdout.write(JSON.stringify({ from: "wt", args: process.argv.slice(2), raw }));',
      ].join('\n'),
      'utf8',
    );

    const resolvedWt = resolveCfCodexHookScript(fixture.linkedWt, fixture.mainRepo, {
      env: isolatedEnv,
    });
    assert.ok(resolvedWt);
    assert.ok(resolvedWt.scriptPath.includes('cf-linked-wt'));
    assert.equal(isSamePath(resolvedWt.execCwd, fixture.linkedWt), true);

    // 4. runCreatorFrameworkDelegate 原样转发 stdin 并返回结果对象，不直接写 stdout
    const rawPayload = JSON.stringify({
      cwd: path.join(fixture.root, 'missing-cwd'),
      workspace_cwd: fixture.linkedWt,
      tool_name: 'Bash',
    });
    const delegateRes = runCreatorFrameworkDelegate({
      rawInput: rawPayload,
      homeDir: fixture.homeDir,
      env: isolatedEnv,
      args: ['--event=pre-tool-use'],
    });
    assert.equal(delegateRes.delegated, true);
    assert.equal(delegateRes.status, 0);
    const parsed = JSON.parse(delegateRes.stdout);
    assert.equal(parsed.from, 'wt');
    assert.deepEqual(parsed.args, ['--event=pre-tool-use']);
    assert.equal(parsed.raw, rawPayload);

    // 5. 非 CreatorFramework 目录直接返回 delegated: false
    const nonCfRes = runCreatorFrameworkDelegate({
      input: { cwd: fixture.otherRepo },
      homeDir: fixture.homeDir,
      env: isolatedEnv,
      args: ['--event=pre-tool-use'],
    });
    assert.deepEqual(nonCfRes, { delegated: false, stdout: '', stderr: '', status: 0 });

    // 6. 移除委托脚本后，agents-reminder 与 tscheck-reminder 回退路径正确传递显式入参 cwd
    rmSync(mainScript, { force: true });
    rmSync(wtScript, { force: true });

    const agentsFallbackByCwd = runCreatorFrameworkAgentsReminder({
      input: { cwd: fixture.otherRepo },
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      env: isolatedEnv,
    });
    assert.match(agentsFallbackByCwd?.systemMessage ?? '', /CreatorFramework AGENTS 提醒/);

    const tscheckFallbackByCwd = runCreatorFrameworkTscheckReminder({
      input: {
        cwd: fixture.otherRepo,
        tool_input: { command: '*** Update File: assets/scripts/Demo.ts\n+const ok = true;' },
      },
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      env: isolatedEnv,
    });
    assert.match(tscheckFallbackByCwd?.systemMessage ?? '', /\[tscheck 提醒\]/);
  } finally {
    if (prevCfRoot === undefined) delete process.env.CREATOR_FRAMEWORK_ROOT;
    else process.env.CREATOR_FRAMEWORK_ROOT = prevCfRoot;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('pre-tool-guard、post-tool-tracker、agents-reminder、tscheck-reminder、rule-sync-reminder 委托转发与回退行为', () => {
  const fixture = setupWorkspaceFixture();

  try {
    const traceFile = path.join(fixture.root, 'delegate-trace.jsonl');
    const wtHookScript = path.join(fixture.linkedWt, 'agent-tools', 'hooks', 'cf-codex-hook.mjs');
    mkdirSync(path.dirname(wtHookScript), { recursive: true });
    writeFileSync(
      wtHookScript,
      [
        "import { appendFileSync, readFileSync } from 'node:fs';",
        "const raw = readFileSync(0, 'utf8');",
        "const input = JSON.parse(raw || '{}');",
        "const eventArg = process.argv.find((a) => a.startsWith('--event=')) || '';",
        `appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ eventArg, toolName: input.tool_name || '', sessionId: input.session_id || '' }) + '\\n');`,
        "if (eventArg === '--event=pre-tool-use') {",
        "  if (input.tool_input?.command?.includes('--no-verify')) {",
        "    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '禁止 --no-verify' } }));",
        "  } else if (input.tool_input?.command?.includes('bare-allow')) {",
        "    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }));",
        '  }',
        "} else if (eventArg === '--event=user-prompt-submit') {",
        "  if (input.session_id === 'sess-silent') {",
        '    // 模拟已提醒过：静默退出',
        '  } else {',
        "    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '[委托 AGENTS 提醒]' } }));",
        '  }',
        "} else if (eventArg === '--event=post-tool-use') {",
        "  if (input.tool_name === 'apply_patch') {",
        "    process.stdout.write(JSON.stringify({ systemMessage: '[委托 tscheck 提醒]' }));",
        "  } else if (input.tool_input?.command?.includes('emit-context')) {",
        "    process.stdout.write(JSON.stringify({ systemMessage: '[委托 post-tool 跟踪]' }));",
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const ruleSyncScript = path.join(fixture.linkedWt, 'agent-tools', 'hooks', 'check-rule-sync.js');
    writeFileSync(ruleSyncScript, "process.stdout.write(JSON.stringify({ systemMessage: '[rule-sync ok]' }));\n", 'utf8');

    // 1. pre-tool-guard: 命中 deny 转发输出；普通放行或裸 allow 静默退出；非 CF 目录静默退出
    const denyRes = runScript(PRE_TOOL_GUARD, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's1',
        workspace_cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'git commit --no-verify -m "x"' },
      },
    });
    assert.equal(denyRes.status, 0, denyRes.stderr);
    assert.equal(JSON.parse(denyRes.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const bareAllowRes = runScript(PRE_TOOL_GUARD, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's1',
        cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'bare-allow' },
      },
    });
    assert.equal(bareAllowRes.status, 0, bareAllowRes.stderr);
    assert.equal(bareAllowRes.stdout, '');

    const nonCfPreRes = runScript(PRE_TOOL_GUARD, {
      cwd: fixture.otherRepo,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's1',
        cwd: fixture.otherRepo,
        tool_name: 'Bash',
        tool_input: { command: 'git commit --no-verify -m "x"' },
      },
    });
    assert.equal(nonCfPreRes.status, 0, nonCfPreRes.stderr);
    assert.equal(nonCfPreRes.stdout, '');

    // 2. post-tool-tracker: 委托 post-tool-use 并转发有效 stdout；静默与非 CF 均空输出
    const postTrackerSilent = runScript(POST_TOOL_TRACKER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's2',
        cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'node agent-tools/tscheck.mjs --changed' },
      },
    });
    assert.equal(postTrackerSilent.status, 0, postTrackerSilent.stderr);
    assert.equal(postTrackerSilent.stdout, '');

    const postTrackerEmit = runScript(POST_TOOL_TRACKER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's2',
        cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'emit-context' },
      },
    });
    assert.equal(postTrackerEmit.status, 0, postTrackerEmit.stderr);
    assert.equal(JSON.parse(postTrackerEmit.stdout).systemMessage, '[委托 post-tool 跟踪]');

    const nonCfPost = runScript(POST_TOOL_TRACKER, {
      cwd: fixture.otherRepo,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's2',
        cwd: fixture.otherRepo,
        tool_name: 'Bash',
        tool_input: { command: 'emit-context' },
      },
    });
    assert.equal(nonCfPost.status, 0, nonCfPost.stderr);
    assert.equal(nonCfPost.stdout, '');

    // 3. agents-reminder: 优先委托；若委托静默退出绝不再叠加旧提醒
    const agentsDelegated = runScript(AGENTS_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: { session_id: 's3', cwd: fixture.linkedWt, prompt: '帮我改代码' },
    });
    assert.equal(agentsDelegated.status, 0, agentsDelegated.stderr);
    assert.equal(
      JSON.parse(agentsDelegated.stdout).hookSpecificOutput.additionalContext,
      '[委托 AGENTS 提醒]',
    );

    const agentsDelegatedSilent = runScript(AGENTS_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: { session_id: 'sess-silent', cwd: fixture.linkedWt, prompt: '继续' },
    });
    assert.equal(agentsDelegatedSilent.status, 0, agentsDelegatedSilent.stderr);
    assert.equal(agentsDelegatedSilent.stdout, '');

    // 4. tscheck-reminder: 优先委托；非 .ts 编辑静默
    const tscheckDelegated = runScript(TSCHECK_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's4',
        cwd: fixture.linkedWt,
        tool_name: 'apply_patch',
        tool_input: { command: '*** Update File: assets/scripts/Demo.ts\n+const x = 1;' },
      },
    });
    assert.equal(tscheckDelegated.status, 0, tscheckDelegated.stderr);
    assert.equal(JSON.parse(tscheckDelegated.stdout).systemMessage, '[委托 tscheck 提醒]');

    const tscheckNonTs = runScript(TSCHECK_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's4',
        cwd: fixture.linkedWt,
        tool_name: 'apply_patch',
        tool_input: { command: '*** Update File: README.md\n+hello' },
      },
    });
    assert.equal(tscheckNonTs.status, 0, tscheckNonTs.stderr);
    assert.equal(tscheckNonTs.stdout, '');

    // 5. rule-sync-reminder: 使用 workspace_cwd 回退正常委托
    const ruleSyncRes = runScript(RULE_SYNC_REMINDER, {
      cwd: fixture.otherRepo,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        cwd: path.join(fixture.root, 'missing-dir'),
        workspace_cwd: fixture.linkedWt,
        tool_input: { patch: '*** Update File: AGENTS.md' },
      },
    });
    assert.equal(ruleSyncRes.status, 0, ruleSyncRes.stderr);
    assert.equal(JSON.parse(ruleSyncRes.stdout).systemMessage, '[rule-sync ok]');

    // 校验所有委托确实发生并带正确 --event 参数
    const traces = readFileSync(traceFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.ok(traces.some((item) => item.eventArg === '--event=pre-tool-use'));
    assert.ok(traces.some((item) => item.eventArg === '--event=post-tool-use' && item.toolName === 'Bash'));
    assert.ok(traces.some((item) => item.eventArg === '--event=user-prompt-submit'));
    assert.ok(traces.some((item) => item.eventArg === '--event=post-tool-use' && item.toolName === 'apply_patch'));

    // 6. 移除委托脚本后：pre-tool-guard / post-tool-tracker 静默，agents-reminder / tscheck-reminder 安全回退既有轻量提醒
    rmSync(wtHookScript, { force: true });

    const preMissing = runScript(PRE_TOOL_GUARD, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's-fallback',
        cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'git commit --no-verify -m "x"' },
      },
    });
    assert.equal(preMissing.status, 0, preMissing.stderr);
    assert.equal(preMissing.stdout, '');

    const postMissing = runScript(POST_TOOL_TRACKER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's-fallback',
        cwd: fixture.linkedWt,
        tool_name: 'Bash',
        tool_input: { command: 'node agent-tools/tscheck.mjs --changed' },
      },
    });
    assert.equal(postMissing.status, 0, postMissing.stderr);
    assert.equal(postMissing.stdout, '');

    const agentsFallback = runScript(AGENTS_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: { session_id: 's-fallback', cwd: fixture.linkedWt, prompt: '你好' },
    });
    assert.equal(agentsFallback.status, 0, agentsFallback.stderr);
    assert.match(JSON.parse(agentsFallback.stdout).systemMessage, /CreatorFramework AGENTS 提醒/);

    const tscheckFallback = runScript(TSCHECK_REMINDER, {
      cwd: fixture.linkedWt,
      homeDir: fixture.homeDir,
      stateDir: fixture.stateDir,
      cfStateDir: fixture.cfStateDir,
      payload: {
        session_id: 's-fallback',
        cwd: fixture.linkedWt,
        tool_name: 'apply_patch',
        tool_input: { command: '*** Update File: assets/scripts/Demo.ts\n+const x = 1;' },
      },
    });
    assert.equal(tscheckFallback.status, 0, tscheckFallback.stderr);
    assert.match(JSON.parse(tscheckFallback.stdout).systemMessage, /\[tscheck 提醒\]/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
