import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
