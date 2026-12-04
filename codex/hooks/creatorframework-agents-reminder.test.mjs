import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hookPath = fileURLToPath(new URL('./creatorframework-agents-reminder.mjs', import.meta.url));

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'ocx-agents-local-hook-'));
  const homeDir = path.join(root, 'home');
  const projectRoot = path.join(root, 'CreatorFramework');
  return { root, homeDir, projectRoot };
}

function writeCreatorFrameworkRoot(homeDir, root) {
  const configPath = path.join(homeDir, '.codex', 'creatorframework.json');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ root }), 'utf8');
}

function cleanSubprocessEnv(globalConfigPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) || /^CREATOR_FRAMEWORK_ROOT$/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalConfigPath) {
    env.GIT_CONFIG_GLOBAL = globalConfigPath;
  }
  return env;
}

function runHook({ homeDir, cwd, input }) {
  const env = cleanSubprocessEnv();
  return spawnSync(process.execPath, [hookPath], {
    cwd,
    encoding: 'utf8',
    input: JSON.stringify(input),
    env: { ...env, HOME: homeDir, USERPROFILE: homeDir },
  });
}

test('未配置 CreatorFramework 根时静默退出', () => {
  const fixture = makeFixture();
  try {
    const gitCfg = path.join(fixture.root, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    execFileSync('git', ['init', '--quiet', fixture.root], { env: cleanSubprocessEnv(gitCfg) });
    const result = runHook({ homeDir: fixture.homeDir, cwd: fixture.root, input: { cwd: fixture.root } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('CreatorFramework 内提醒读取 AGENTS.local 与 AGENTS', () => {
  const fixture = makeFixture();
  try {
    const gitCfg = path.join(fixture.root, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    writeCreatorFrameworkRoot(fixture.homeDir, fixture.projectRoot);
    const cwd = path.join(fixture.projectRoot, 'assets');
    mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init', '--quiet', fixture.projectRoot], { env: cleanSubprocessEnv(gitCfg) });

    const result = runHook({ homeDir: fixture.homeDir, cwd, input: { cwd } });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.match(output.systemMessage, /CreatorFramework AGENTS 提醒/);
    assert.match(output.systemMessage, /AGENTS.local.md/);
    assert.match(output.systemMessage, /AGENTS.md/);
    assert.match(output.systemMessage, /沿当前 worktree 根到目标文件所在目录逐级查找/);
    assert.match(output.systemMessage, /AGENTS.override.md/);
    assert.match(output.systemMessage, /新增修改目录、移动文件或扩大审查范围时补查/);
    assert.match(output.systemMessage, /审查包必须列出覆盖全部待审查文件的适用规则路径及关键约束/);
    assert.match(output.systemMessage, /本 hook 仅作提醒，不拒绝工具调用、不阻断提交、不增加审批/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('任意含 AGENTS.local.md 的 git worktree 都触发项目提醒', () => {
  const fixture = makeFixture();
  try {
    const gitCfg = path.join(fixture.root, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    execFileSync('git', ['init', '--quiet', fixture.root], { env: cleanSubprocessEnv(gitCfg) });
    writeFileSync(path.join(fixture.root, 'AGENTS.local.md'), '# local rules\n', 'utf8');

    const result = runHook({ homeDir: fixture.homeDir, cwd: fixture.root, input: { cwd: fixture.root } });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.match(output.systemMessage, /项目 AGENTS 提醒/);
    assert.match(output.systemMessage, /当前 worktree 根/);
    assert.match(output.systemMessage, /AGENTS.local.md/);
    assert.match(output.systemMessage, /AGENTS.md/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('loadCreatorFrameworkRoot 优先读取 ~/.agents/creatorframework.json，回退 ~/.codex 并支持环境变量覆写', async () => {
  const { loadCreatorFrameworkRoot } = await import('./creatorframework-root.mjs');
  const fixture = makeFixture();
  try {
    const codexRoot = path.join(fixture.root, 'cf-codex');
    const agentsRoot = path.join(fixture.root, 'cf-agents');
    const envRoot = path.join(fixture.root, 'cf-env');

    assert.equal(loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: {} }), '');

    writeCreatorFrameworkRoot(fixture.homeDir, codexRoot);
    assert.equal(loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: {} }), codexRoot);

    const agentsConfig = path.join(fixture.homeDir, '.agents', 'creatorframework.json');
    mkdirSync(path.dirname(agentsConfig), { recursive: true });
    writeFileSync(agentsConfig, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: {} }), agentsRoot);

    // ~/.agents/creatorframework.json 损坏或 root 为空白时安全回退 ~/.codex/creatorframework.json
    writeFileSync(agentsConfig, '{invalid json', 'utf8');
    assert.equal(loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: {} }), codexRoot);
    writeFileSync(agentsConfig, JSON.stringify({ root: '   ' }), 'utf8');
    assert.equal(loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: {} }), codexRoot);

    writeFileSync(agentsConfig, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(
      loadCreatorFrameworkRoot({ homeDir: fixture.homeDir, env: { CREATOR_FRAMEWORK_ROOT: envRoot } }),
      envRoot,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
