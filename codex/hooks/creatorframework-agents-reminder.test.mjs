import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hookPath = fileURLToPath(new URL('./user-prompt.mjs', import.meta.url));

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
    env: {
      ...env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOOK_STATE_DIR: path.join(homeDir, '.codex', 'hook-state'),
      CF_CODEX_HOOK_STATE_DIR: path.join(homeDir, '.codex', 'cf-hook-state'),
    },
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
    assert.match(output.systemMessage, /AGENTS.override.md/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('无关仓库存在个人规则时也不提示 CreatorFramework', () => {
  const fixture = makeFixture();
  try {
    const gitCfg = path.join(fixture.root, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    execFileSync('git', ['init', '--quiet', fixture.root], { env: cleanSubprocessEnv(gitCfg) });
    writeFileSync(path.join(fixture.root, 'AGENTS.local.md'), '# local rules\n', 'utf8');

    const result = runHook({ homeDir: fixture.homeDir, cwd: fixture.root, input: { cwd: fixture.root } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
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

test('isDirectExecution 与 isInsideCreatorFramework 兼容 Windows 正斜杠、盘符大小写、空格编码、..cache 与符号链接', async () => {
  const { isDirectExecution, isInsideCreatorFramework } = await import('./creatorframework-root.mjs');
  const { symlinkSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');

  // 模拟 codex/config.toml 在 Windows 下以正斜杠传入 {{CODEX_HOME}}/hooks/*.mjs
  assert.equal(
    isDirectExecution(
      'file:///C:/Work/Alice/.codex/hooks/user-prompt.mjs',
      'C:/Work/Alice/.codex/hooks/user-prompt.mjs',
      { platform: 'win32', realpath: (p) => p },
    ),
    true,
  );
  assert.equal(
    isDirectExecution(
      'file:///C:/Program%20Files/hooks/superpowers-document-review-reminder.mjs',
      'c:\\program files\\hooks\\superpowers-document-review-reminder.mjs',
      { platform: 'win32', realpath: (p) => p },
    ),
    true,
  );
  assert.equal(
    isDirectExecution(
      'file:///C:/Work/Alice/.codex/hooks/a.mjs',
      'C:/Work/Alice/.codex/hooks/b.mjs',
      { platform: 'win32', realpath: (p) => p },
    ),
    false,
  );
  assert.equal(isDirectExecution('file:///opt/hooks/a.mjs', ''), false);
  assert.equal(isDirectExecution('file:///opt/hooks/a.mjs', null), false);
  assert.equal(isDirectExecution('file:///opt/hooks/a.mjs', undefined, { platform: 'darwin' }), false);

  assert.equal(
    isInsideCreatorFramework('D:\\CreatorFramework\\..cache\\a.ts', 'D:\\CreatorFramework', {
      platform: 'win32',
      realpath: (p) => p,
    }),
    true,
  );
  assert.equal(
    isInsideCreatorFramework('D:\\CreatorFramework-backup\\a.ts', 'D:\\CreatorFramework', {
      platform: 'win32',
      realpath: (p) => p,
    }),
    false,
  );

  if (process.platform !== 'win32') {
    const tmp = mkdtempSync(path.join(tmpdir(), 'codex-hook-direct-'));
    try {
      const realScript = path.join(tmp, 'real.mjs');
      const linkScript = path.join(tmp, 'link.mjs');
      writeFileSync(realScript, '// hook\n', 'utf8');
      symlinkSync(realScript, linkScript);
      assert.equal(isDirectExecution(pathToFileURL(realScript).href, linkScript), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('识别外置 CreatorFramework worktree 并隔离宿主 GIT_* 环境变量污染', () => {
  const fixture = makeFixture();
  try {
    const gitCfg = path.join(fixture.root, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    const gitEnv = cleanSubprocessEnv(gitCfg);
    const linked = path.join(fixture.root, 'external-cf-worktree');
    const unrelated = path.join(fixture.root, 'unrelated-repo');
    mkdirSync(fixture.projectRoot, { recursive: true });
    mkdirSync(unrelated, { recursive: true });

    for (const args of [
      ['init', '--quiet', fixture.projectRoot],
      ['-C', fixture.projectRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
        'commit', '--quiet', '--allow-empty', '-m', 'init'],
      ['-C', fixture.projectRoot, 'worktree', 'add', '--quiet', '--detach', linked],
      ['init', '--quiet', unrelated],
    ]) {
      const res = execFileSync('git', args, { encoding: 'utf8', env: gitEnv });
      assert.equal(typeof res, 'string');
    }

    writeCreatorFrameworkRoot(fixture.homeDir, fixture.projectRoot);

    // 1. 外置 worktree 命中 CreatorFramework AGENTS 提醒
    const wtAgents = runHook({ homeDir: fixture.homeDir, cwd: linked, input: { cwd: linked } });
    assert.equal(wtAgents.status, 0, wtAgents.stderr);
    assert.match(JSON.parse(wtAgents.stdout).systemMessage, /CreatorFramework AGENTS 提醒/);

    // 2. 无关仓库即便被外部 GIT_DIR/GIT_WORK_TREE 污染也不误触发
    const pollutedEnv = {
      ...cleanSubprocessEnv(),
      HOME: fixture.homeDir,
      USERPROFILE: fixture.homeDir,
      GIT_DIR: path.join(fixture.projectRoot, '.git'),
      GIT_COMMON_DIR: path.join(fixture.projectRoot, '.git'),
      GIT_WORK_TREE: fixture.projectRoot,
    };
    const polluted = spawnSync(process.execPath, [hookPath], {
      cwd: unrelated,
      encoding: 'utf8',
      input: JSON.stringify({ cwd: unrelated }),
      env: pollutedEnv,
    });
    assert.equal(polluted.status, 0, polluted.stderr);
    assert.equal(polluted.stdout, '');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('只识别补丁路径中的 TypeScript 文件', async () => {
  const { hasTypeScriptEdit } = await import('./post-tool-tracker.mjs');
  for (const file of ['src/a.ts', 'src/other.tsx']) {
    assert.equal(hasTypeScriptEdit({ tool_input: { command: '*** Update File: ' + file } }), true);
  }
  assert.equal(hasTypeScriptEdit({ tool_input: { command: '*** Update File: README.md\n+see src/a.ts' } }), false);
});
