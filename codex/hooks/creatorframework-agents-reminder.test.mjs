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

test('isDirectExecution 与 isInsideCreatorFramework 兼容 Windows 正斜杠、盘符大小写、空格编码、..cache 与符号链接', async () => {
  const { isDirectExecution, isInsideCreatorFramework } = await import('./creatorframework-root.mjs');
  const { symlinkSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');

  // 模拟 codex/config.toml 在 Windows 下以正斜杠传入 {{CODEX_HOME}}/hooks/*.mjs
  assert.equal(
    isDirectExecution(
      'file:///C:/Work/Alice/.codex/hooks/superpowers-reminder.mjs',
      'C:/Work/Alice/.codex/hooks/superpowers-reminder.mjs',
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

test('agents 与 rule-sync hook 识别外置 CreatorFramework worktree 且隔离宿主 GIT_* 环境变量污染', () => {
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

    // 3. 外置 worktree 命中 rule-sync wrapper 并优先执行 worktree 内脚本
    const ruleSyncHook = fileURLToPath(new URL('./creatorframework-rule-sync-reminder.mjs', import.meta.url));
    const wtScript = path.join(linked, 'agent-tools', 'hooks', 'check-rule-sync.js');
    mkdirSync(path.dirname(wtScript), { recursive: true });
    writeFileSync(wtScript, "process.stdout.write('wt-rule-sync-ok:' + process.cwd());\n", 'utf8');
    const ruleSyncRes = spawnSync(process.execPath, [ruleSyncHook], {
      cwd: linked,
      encoding: 'utf8',
      input: JSON.stringify({ cwd: linked, tool_input: { patch: '*** Update File: AGENTS.md' } }),
      env: { ...cleanSubprocessEnv(), HOME: fixture.homeDir, USERPROFILE: fixture.homeDir },
    });
    assert.equal(ruleSyncRes.status, 0, ruleSyncRes.stderr);
    assert.match(ruleSyncRes.stdout, /^wt-rule-sync-ok:/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('tscheck 模块可安全 import 不阻塞 stdin；prefer-node-script 消除引号与跨行 patch 误报并放行 Python 工程', async () => {
  const { hasTypeScriptEdit } = await import('./creatorframework-tscheck-reminder.mjs');
  const { buildPreferNodeReminder } = await import('./prefer-node-script.mjs');

  assert.equal(hasTypeScriptEdit({ tool_input: { patch: '*** Update File: src/a.ts' } }), true);
  assert.equal(hasTypeScriptEdit({ tool_input: { patch: '*** Update File: README.md' } }), false);

  const tmp = mkdtempSync(path.join(tmpdir(), 'codex-prefer-node-'));
  try {
    const jsDir = path.join(tmp, 'js-app');
    const pyDir = path.join(tmp, 'py-app');
    mkdirSync(jsDir, { recursive: true });
    mkdirSync(pyDir, { recursive: true });
    writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');

    // 引号内提到 python3 不误报
    assert.equal(
      buildPreferNodeReminder({ cwd: jsDir, tool_input: { command: 'echo "do not use python3"' } }),
      '',
    );
    assert.equal(
      buildPreferNodeReminder({ cwd: jsDir, tool_input: { command: 'git commit -m "fix python3 hook"' } }),
      '',
    );

    // 编辑非 Python 文件，正文里提及 .py 或 requirements.txt 不跨行误报
    assert.equal(
      buildPreferNodeReminder({
        cwd: jsDir,
        tool_input: {
          patch: '*** Begin Patch\n*** Update File: README.md\n+avoid helper.py and requirements.txt\n*** End Patch',
        },
      }),
      '',
    );

    // 成熟 Python 工程内直接放行
    assert.equal(
      buildPreferNodeReminder({ cwd: pyDir, tool_input: { command: 'python3 -m pytest' } }),
      '',
    );

    // 非 Python 工程内真实调用 python3 或写入 .py patch 正常提醒
    assert.match(
      buildPreferNodeReminder({ cwd: jsDir, tool_input: { command: 'python3 -c "print(1)"' } }),
      /脚本语言优先级/,
    );
    assert.match(
      buildPreferNodeReminder({
        cwd: jsDir,
        tool_input: { patch: '*** Begin Patch\n*** Add File: scripts/demo.py\n+print(1)\n*** End Patch' },
      }),
      /patch 中写入 Python 源文件/,
    );

    // CLI 入口容错（隔离 CODEX_HOOK_STATE_DIR，避免写入宿主机状态目录并保持多次跑测幂等）
    const preferNodeStateDir = path.join(tmp, 'prefer-node-state');
    const preferNodeEnv = {
      ...cleanSubprocessEnv(),
      CODEX_HOOK_STATE_DIR: preferNodeStateDir,
    };
    const preferNodePath = fileURLToPath(new URL('./prefer-node-script.mjs', import.meta.url));
    const cliHit = spawnSync(process.execPath, [preferNodePath], {
      cwd: jsDir,
      encoding: 'utf8',
      input: JSON.stringify({ cwd: jsDir, tool_input: { command: 'python3 -c "print(1)"' } }),
      env: preferNodeEnv,
    });
    assert.equal(cliHit.status, 0, cliHit.stderr);
    assert.match(JSON.parse(cliHit.stdout).systemMessage, /脚本语言优先级/);

    const cliBad = spawnSync(process.execPath, [preferNodePath], {
      cwd: jsDir,
      encoding: 'utf8',
      input: '{invalid',
      env: preferNodeEnv,
    });
    assert.equal(cliBad.status, 0, cliBad.stderr);
    assert.equal(cliBad.stdout, '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
