import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CliUsageError,
  ConfigMergeError,
  IGNORED_JUNK_NAMES,
  buildInstallIntent,
  parseCliArgs,
  renderCodexConfig,
  resolveFilePlan,
  resolvePullDiagnostics,
  resolveStatusReport,
} from '../src/install-core.mjs';
import { executePlan, runCli, runInstall } from '../src/install.mjs';
import { isInsideCreatorFramework } from '../codex/hooks/creatorframework-root.mjs';

const FIXED_NOW = () => new Date('2026-08-19T00:00:00.000Z');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

const HOST = process.platform === 'win32' ? 'win32' : 'darwin';

const SAMPLE_CF_ROOT = HOST === 'win32' ? 'C:/projects/CreatorFramework' : '/projects/CreatorFramework';
const SAMPLE_CF_ROOT_NORMALIZED = HOST === 'win32'
  ? path.win32.normalize(SAMPLE_CF_ROOT)
  : path.posix.normalize(SAMPLE_CF_ROOT);
const SAMPLE_CF_ROOT_JSON = JSON.stringify({ root: SAMPLE_CF_ROOT_NORMALIZED }, null, 2) + '\n';

function writeCreatorFrameworkConfig(homeDir, root, location = '.agents') {
  const configPath = path.join(homeDir, location, 'creatorframework.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ root }));
}

function runHook(scriptName, { homeDir, cwd, input, env = {} }) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (/^CREATOR_FRAMEWORK_ROOT$/i.test(key) || /^GIT_/i.test(key)) {
      delete cleanEnv[key];
    }
  }
  return spawnSync(process.execPath, [path.join(REPO_ROOT, 'codex', 'hooks', scriptName)], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...cleanEnv, HOME: homeDir, USERPROFILE: homeDir, ...env },
  });
}

function makeIo() {
  const lines = [];
  const errors = [];
  return {
    lines,
    errors,
    log: (line) => lines.push(line),
    error: (line) => errors.push(line),
  };
}

function writePortablePayload(repoRoot) {
  const codexRoot = path.join(repoRoot, 'codex');
  const sharedRoot = path.join(repoRoot, 'shared');
  fs.mkdirSync(path.join(codexRoot, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(codexRoot, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(sharedRoot, 'skills', 'requesting-code-review', 'references'), { recursive: true });
  fs.writeFileSync(path.join(codexRoot, 'AGENTS.md'), 'repo agents\n');
  fs.writeFileSync(path.join(codexRoot, 'config.toml'), 'command = \'node "{{CODEX_HOME}}/hooks/a.mjs"\'\n');
  fs.writeFileSync(path.join(codexRoot, 'agents', 'reviewer.toml'), 'reviewer\n');
  fs.writeFileSync(path.join(codexRoot, 'hooks', 'a.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(sharedRoot, 'skills', 'requesting-code-review', 'SKILL.md'), 'skill\n');
  fs.writeFileSync(path.join(sharedRoot, 'skills', 'requesting-code-review', 'references', 'reviewer-contract.md'), 'contract\n');
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-install-'));
  const repoRoot = path.join(root, 'repo');
  const homeDir = path.join(root, 'home');
  writePortablePayload(repoRoot);
  return { root, repoRoot, homeDir, codexHome: path.join(homeDir, '.codex') };
}

function withFixture(callback) {
  const fixture = makeFixture();
  try {
    return callback(fixture);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

function install(context, argv = []) {
  return runInstall({
    platform: HOST,
    argv,
    io: makeIo(),
    fs,
    now: FIXED_NOW,
    ...context,
  });
}

test('包脚本提供稳定的检查、快捷同步与全部 33 个测试入口', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));

  const expectedTests = [
    'test/placeholders.test.mjs',
    'test/json-merge.test.mjs',
    'test/toml-merge.test.mjs',
    'test/external-skills.test.mjs',
    'test/install.test.mjs',
    'test/antigravity.test.mjs',
    'test/verify-restore.test.mjs',
    'test/doctor.test.mjs',
    'test/audit-rules.test.mjs',
    'test/shared-skills.test.mjs',
    'antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs',
    'antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs',
    'codex/hooks/ask-user-question-validator.test.mjs',
    'codex/hooks/creatorframework-agents-reminder.test.mjs',
    'codex/hooks/creatorframework-delegates.test.mjs',
    'codex/hooks/enforce-plain-comments.test.mjs',
    'codex/hooks/no-chrome-bring-to-front.test.mjs',
    'codex/hooks/prefer-node-script.test.mjs',
    'codex/hooks/safe-git-grep.test.mjs',
    'codex/hooks/session-compaction-reinject.test.mjs',
    'codex/hooks/session-context-guard.test.mjs',
    'codex/hooks/stop-guard.test.mjs',
    'codex/hooks/subagent-review-tracker.test.mjs',
    'codex/hooks/superpowers-document-review-reminder.test.mjs',
    'codex/hooks/superpowers-reminder.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/compaction-guard.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/enforce-plain-comments.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/hook-utils.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/no-chrome-bring-to-front.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/post-tool-and-stop.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/pre-invocation-reminders.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/prefer-node-script.test.mjs',
    'antigravity/plugins/codex-migrated/hooks/safe-git-grep.test.mjs',
  ];
  assert.equal(expectedTests.length, 33);
  assert.equal(pkg.scripts.test, `node --test ${expectedTests.join(' ')}`);

  const expectedCheckScripts = [
    'install.mjs',
    'src/install.mjs',
    'src/install-core.mjs',
    'src/doctor.mjs',
    'src/errors.mjs',
    'src/placeholders.mjs',
    'src/json-merge.mjs',
    'src/toml-merge.mjs',
    'src/external-skills.mjs',
    'src/targets/shared.mjs',
    'src/targets/codex.mjs',
    'src/targets/antigravity.mjs',
    'scripts/verify-restore.mjs',
    'scripts/install-external-skills.mjs',
    'scripts/audit-rules.mjs',
    'shared/skills/cocos-editor-devtools/scripts/creator-debug.mjs',
    'shared/skills/cocos-editor-devtools/scripts/inspector-client.mjs',
    'shared/skills/cocos-editor-devtools/scripts/macos-creator.mjs',
    'shared/skills/cocos-editor-devtools/scripts/macos-inspector.mjs',
    'shared/skills/cocos-editor-devtools/scripts/platform-creator.mjs',
    'shared/skills/cocos-editor-devtools/scripts/platform-inspector.mjs',
    'shared/skills/cocos-editor-devtools/scripts/win-creator.mjs',
    'shared/skills/cocos-editor-devtools/scripts/win-inspector.mjs',
    'shared/skills/cocos-preview-polyfills-recovery/scripts/recover-polyfills.mjs',
    'antigravity/claude-mem/scripts/collect-personal-distill.mjs',
    'antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs',
    'antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs',
    'antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs',
    'codex/hooks/lib/compaction-guard.mjs',
    'codex/hooks/lib/hook-utils.mjs',
    'codex/hooks/ask-user-question-validator.mjs',
    'codex/hooks/creatorframework-agents-reminder.mjs',
    'codex/hooks/creatorframework-post-tool-tracker.mjs',
    'codex/hooks/creatorframework-pre-tool-guard.mjs',
    'codex/hooks/creatorframework-root.mjs',
    'codex/hooks/creatorframework-rule-sync-reminder.mjs',
    'codex/hooks/creatorframework-tscheck-reminder.mjs',
    'codex/hooks/enforce-plain-comments.mjs',
    'codex/hooks/no-chrome-bring-to-front.mjs',
    'codex/hooks/prefer-node-script.mjs',
    'codex/hooks/safe-git-grep.mjs',
    'codex/hooks/session-compaction-reinject.mjs',
    'codex/hooks/session-context-guard.mjs',
    'codex/hooks/stop-guard.mjs',
    'codex/hooks/subagent-review-tracker.mjs',
    'codex/hooks/superpowers-document-review-reminder.mjs',
    'codex/hooks/superpowers-reminder.mjs',
    'antigravity/plugins/codex-migrated/hooks/lib/compaction-guard.mjs',
    'antigravity/plugins/codex-migrated/hooks/lib/hook-utils.mjs',
    'antigravity/plugins/codex-migrated/hooks/enforce-chinese-ui.mjs',
    'antigravity/plugins/codex-migrated/hooks/enforce-plain-comments.mjs',
    'antigravity/plugins/codex-migrated/hooks/no-chrome-bring-to-front.mjs',
    'antigravity/plugins/codex-migrated/hooks/post-tool-tracker.mjs',
    'antigravity/plugins/codex-migrated/hooks/pre-invocation-reminders.mjs',
    'antigravity/plugins/codex-migrated/hooks/prefer-node-script.mjs',
    'antigravity/plugins/codex-migrated/hooks/safe-git-grep.mjs',
    'antigravity/plugins/codex-migrated/hooks/stop-guard.mjs',
  ];
  assert.equal(expectedCheckScripts.length, 57);
  const actualCheckScripts = [...pkg.scripts.check.matchAll(/node --check ([^\s&]+)/g)].map((m) => m[1]);
  assert.deepEqual(actualCheckScripts, expectedCheckScripts);

  assert.equal(pkg.scripts.restore, 'node install.mjs');
  assert.equal(pkg.scripts['restore:codex'], 'node install.mjs --target codex');
  assert.equal(pkg.scripts['restore:antigravity'], 'node install.mjs --target antigravity');
  assert.equal(pkg.scripts.pull, 'node install.mjs --pull-from-home');
  assert.equal(pkg.scripts['pull:codex'], 'node install.mjs --pull-from-home --target codex');
  assert.equal(pkg.scripts['pull:antigravity'], 'node install.mjs --pull-from-home --target antigravity');
  assert.equal(pkg.scripts.status, 'node install.mjs --status');
  assert.equal(pkg.scripts.doctor, 'node install.mjs --doctor');
  assert.equal(pkg.scripts['skills:install'], 'node scripts/install-external-skills.mjs');
  assert.equal(pkg.scripts['audit:rules'], 'node scripts/audit-rules.mjs');
  assert.match(pkg.scripts.check, /node scripts\/audit-rules\.mjs/);
  assert.match(pkg.scripts.check, /npm test/);
});

test('win32 含空格 home 渲染受引号保护的 hook 路径', () => {
  const args = parseCliArgs([]);
  const intent = buildInstallIntent({
    platform: 'win32',
    homeDir: 'C:/Users/Name With Space',
    repoRoot: '/repo',
    args,
  });

  assert.equal(intent.codexHome, 'C:/Users/Name With Space/.codex');
  const rendered = renderCodexConfig(
    'command = \'node "{{CODEX_HOME}}/hooks/x.mjs"\'',
    intent.codexHome,
  );
  assert.equal(
    rendered,
    'command = \'node "C:/Users/Name With Space/.codex/hooks/x.mjs"\'',
  );
});

test('拒绝 pull 与 CreatorFramework 路径同时使用且没有写入计划', () => {
  assert.throws(
    () => parseCliArgs(['--pull-from-home', '--creatorframework-path', 'D:/projects/CreatorFramework']),
    /不能与 --pull-from-home 同时使用/,
  );
});

test('接受并按目标平台规范化 CreatorFramework 绝对路径', () => {
  const windowsDrive = buildInstallIntent({
    platform: 'win32',
    homeDir: 'C:\\Users\\Name',
    repoRoot: '/repo',
    args: parseCliArgs(['--creatorframework-path', 'D:/projects/./CreatorFramework']),
  });
  assert.equal(windowsDrive.creatorFrameworkRoot, 'D:\\projects\\CreatorFramework');
  assert.equal(windowsDrive.creatorFrameworkPath, 'C:/Users/Name/.agents/creatorframework.json');

  const windowsUnc = buildInstallIntent({
    platform: 'win32',
    homeDir: 'C:/Users/Name',
    repoRoot: '/repo',
    args: parseCliArgs(['--creatorframework-path', '\\\\server\\share\\work\\..\\CreatorFramework']),
  });
  assert.equal(windowsUnc.creatorFrameworkRoot, '\\\\server\\share\\CreatorFramework');

  const macos = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--creatorframework-path', '/Users/name/work/../CreatorFramework']),
  });
  assert.equal(macos.codexHome, '/Users/name/.codex');
  assert.equal(macos.creatorFrameworkRoot, '/Users/name/CreatorFramework');
});

test('在目标平台拒绝相对或错误形式的 CreatorFramework 路径', () => {
  for (const [platform, creatorFrameworkPath] of [
    ['win32', 'D:relative'],
    ['win32', 'projects/CreatorFramework'],
    ['darwin', 'Users/name/CreatorFramework'],
    ['darwin', 'C:/projects/CreatorFramework'],
  ]) {
    assert.throws(
      () => buildInstallIntent({
        platform,
        homeDir: platform === 'win32' ? 'C:/Users/name' : '/Users/name',
        repoRoot: '/repo',
        args: parseCliArgs(['--creatorframework-path', creatorFrameworkPath]),
      }),
      (error) => error instanceof CliUsageError && /绝对路径/.test(error.message),
    );
  }
});

test('拒绝所有错误 CLI 参数组合并标记为 usage error', () => {
  const cases = [
    [[], ''],
    [['--unknown'], '未知参数'],
    [['--creatorframework-path'], '缺少参数值'],
    [['--creatorframework-path', ''], '不能为空'],
    [['--creatorframework-path', 'D:/one', '--creatorframework-path', 'D:/two'], '重复'],
    [['--pull-from-home', '--pull-from-home'], '重复'],
    [['--dry-run', '--dry-run'], '重复'],
    [['--no-overwrite', '--no-overwrite'], '重复'],
  ];

  for (const [argv, expectedMessage] of cases) {
    if (argv.length === 0) continue;
    assert.throws(
      () => parseCliArgs(argv),
      (error) => error instanceof CliUsageError
        && error.exitCode === 2
        && error.message.includes(expectedMessage),
      argv.join(' '),
    );
  }
});

test('非字符串 CreatorFramework 参数值一律返回 usage error', () => {
  for (const value of [null, 42, {}, false]) {
    assert.throws(
      () => parseCliArgs(['--creatorframework-path', value]),
      (error) => error instanceof CliUsageError && error.exitCode === 2,
      `value: ${String(value)}`,
    );
  }
});

test('buildInstallIntent 拒绝不完整或非法的 args 形状', () => {
  const invalidArgs = [
    undefined,
    null,
    {},
    { mode: 'invalid', dryRun: false, noOverwrite: false },
    { mode: 'restore', dryRun: 'false', noOverwrite: false },
    { mode: 'restore', dryRun: false, noOverwrite: 0 },
    { mode: 'restore', dryRun: false, noOverwrite: false, creatorFrameworkPath: '' },
    { mode: 'restore', dryRun: false, noOverwrite: false, creatorFrameworkPath: null },
    {
      mode: 'pull',
      dryRun: false,
      noOverwrite: false,
      creatorFrameworkPath: 'D:/projects/CreatorFramework',
    },
  ];

  for (const args of invalidArgs) {
    assert.throws(
      () => buildInstallIntent({
        platform: 'win32',
        homeDir: 'C:/Users/name',
        repoRoot: '/repo',
        args,
      }),
      (error) => error instanceof CliUsageError && error.exitCode === 2,
    );
  }
});

test('拒绝 linux 平台且不产生意图或写入计划', () => {
  assert.throws(
    () => buildInstallIntent({
      platform: 'linux',
      homeDir: '/home/name',
      repoRoot: '/repo',
      args: parseCliArgs([]),
    }),
    (error) => error instanceof CliUsageError
      && error.exitCode === 2
      && /仅支持 darwin 与 win32/.test(error.message),
  );
});

test('restore 为已有目标产生唯一备份后写入', () => {
  const intent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--target', 'codex', '--creatorframework-path', '/projects/CreatorFramework']),
  });
  const hooks = '/Users/name/.codex/hooks';
  const firstBackup = `${hooks}.before-restore-20260819000000000-1`;
  const configTemplate = [
    '[features]',
    'hooks = true',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "{{CODEX_HOME}}/hooks/a.mjs"\'',
    '',
  ].join('\n');
  const plan = resolveFilePlan(intent, {
    timestamp: '20260819000000000',
    sources: {
      '/repo/codex/AGENTS.md': { exists: true, isDirectory: false, raw: 'repo agents\n' },
      '/repo/codex/config.toml': { exists: true, isDirectory: false, raw: configTemplate },
      '/repo/codex/agents': { exists: true, isDirectory: true },
      '/repo/codex/hooks': { exists: true, isDirectory: true },
    },
    paths: {
      [hooks]: true,
      [firstBackup]: true,
    },
  });

  const hooksBackup = plan.find((action) => action.type === 'backup' && action.from === hooks);
  assert.deepEqual(hooksBackup, {
    type: 'backup',
    from: hooks,
    to: `${hooks}.before-restore-20260819000000000-2`,
  });
  assert.ok(plan.some((action) => action.type === 'write-dir' && action.target === hooks));
  assert.deepEqual(
    plan.find((action) => action.target === '/Users/name/.codex/config.toml'),
    {
      type: 'write',
      source: '/repo/codex/config.toml',
      target: '/Users/name/.codex/config.toml',
      content: renderCodexConfig(configTemplate, '/Users/name/.codex'),
      changedKeys: ['features.hooks', 'hooks.UserPromptSubmit'],
    },
  );
  assert.ok(plan.some((action) => action.type === 'write'
    && action.target === '/Users/name/.agents/creatorframework.json'
    && action.content === '{\n  "root": "/projects/CreatorFramework"\n}\n'));
});

test('pull 默认直接覆盖且 --no-overwrite 对两种模式都生成 skip', () => {
  const pullIntent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--pull-from-home']),
  });
  const pullPlan = resolveFilePlan(pullIntent, {
    timestamp: '20260819000000000',
    paths: { '/repo/codex/AGENTS.md': true },
  });
  assert.ok(pullPlan.some((action) => action.type === 'write'
    && action.source === '/Users/name/.codex/AGENTS.md'
    && action.target === '/repo/codex/AGENTS.md'));
  assert.equal(pullPlan.some((action) => action.type === 'backup'), false);

  const restoreNoOverwrite = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--target', 'codex', '--no-overwrite']),
  });
  const configTemplate = '[features]\nhooks = true\n';
  const restorePlan = resolveFilePlan(restoreNoOverwrite, {
    timestamp: '20260819000000000',
    sources: {
      '/repo/codex/AGENTS.md': { exists: true, isDirectory: false, raw: 'repo agents\n' },
      '/repo/codex/config.toml': { exists: true, isDirectory: false, raw: configTemplate },
    },
    paths: { '/Users/name/.codex/AGENTS.md': true },
  });
  assert.deepEqual(restorePlan.find((action) => action.target === '/Users/name/.codex/AGENTS.md'), {
    type: 'skip',
    reason: 'target-exists',
    source: '/repo/codex/AGENTS.md',
    target: '/Users/name/.codex/AGENTS.md',
  });
  assert.deepEqual(restorePlan.find((action) => action.target === '/Users/name/.codex/config.toml'), {
    type: 'write',
    source: '/repo/codex/config.toml',
    target: '/Users/name/.codex/config.toml',
    content: renderCodexConfig(configTemplate, '/Users/name/.codex'),
    changedKeys: ['features.hooks'],
  });

  const pullNoOverwrite = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--pull-from-home', '--no-overwrite']),
  });
  const pullNoOverwritePlan = resolveFilePlan(pullNoOverwrite, {
    timestamp: '20260819000000000',
    paths: { '/repo/codex/hooks': true },
  });
  assert.equal(
    pullNoOverwritePlan.find((action) => action.target === '/repo/codex/hooks').type,
    'skip',
  );
});

test('渲染替换所有 token 并将反斜杠统一为正斜杠', () => {
  const rendered = renderCodexConfig(
    'a = "{{CODEX_HOME}}/hooks/a.mjs"\nb = "{{CODEX_HOME}}/hooks/b.mjs"',
    'C:\\Users\\Name With Space\\.codex',
  );
  assert.equal(rendered.includes('{{CODEX_HOME}}'), false);
  assert.match(rendered, /C:\/Users\/Name With Space\/.codex\/hooks\/a\.mjs/);
  assert.match(rendered, /C:\/Users\/Name With Space\/.codex\/hooks\/b\.mjs/);
});

test('restore 先备份目录再恢复四项可移植载荷', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(path.join(codexHome, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'hooks', 'local-only.mjs'), 'local\n');

  install({ repoRoot, homeDir });

  const backup = `${path.join(codexHome, 'hooks')}.before-restore-20260819000000000-1`;
  assert.equal(fs.readFileSync(path.join(backup, 'local-only.mjs'), 'utf8'), 'local\n');
  assert.equal(fs.readFileSync(path.join(codexHome, 'hooks', 'a.mjs'), 'utf8'), 'export {};\n');
  assert.deepEqual(
    fs.readdirSync(codexHome).filter((name) => !name.includes('.before-restore-')).sort(),
    ['AGENTS.md', 'agents', 'config.toml', 'hooks'],
  );
}));

test('restore 备份已有文件且同名备份按 sequence 递增', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(codexHome, { recursive: true });
  const target = path.join(codexHome, 'AGENTS.md');
  const firstBackup = `${target}.before-restore-20260819000000000-1`;
  fs.writeFileSync(target, 'local agents\n');
  fs.writeFileSync(firstBackup, 'previous backup\n');

  install({ repoRoot, homeDir });

  assert.equal(fs.readFileSync(`${target}.before-restore-20260819000000000-2`, 'utf8'), 'local agents\n');
  assert.equal(fs.readFileSync(firstBackup, 'utf8'), 'previous backup\n');
  assert.equal(fs.readFileSync(target, 'utf8'), 'repo agents\n');
}));

test('省略路径参数时不触碰已有 creatorframework.json', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  const agentsDir = path.join(homeDir, '.agents');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  const existing = '{"root":"/keep/me","extra":true}\n';
  fs.writeFileSync(path.join(agentsDir, 'creatorframework.json'), existing);
  fs.writeFileSync(path.join(codexHome, 'creatorframework.json'), existing);

  install({ repoRoot, homeDir }, ['--target', 'codex']);

  assert.equal(fs.readFileSync(path.join(agentsDir, 'creatorframework.json'), 'utf8'), existing);
  assert.equal(fs.readFileSync(path.join(codexHome, 'creatorframework.json'), 'utf8'), existing);
}));

test('传入有效路径时创建 ~/.agents/creatorframework.json 且不创建 ~/.codex/creatorframework.json', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  install({ repoRoot, homeDir }, ['--target', 'codex', '--creatorframework-path', SAMPLE_CF_ROOT]);

  assert.equal(
    fs.readFileSync(path.join(homeDir, '.agents', 'creatorframework.json'), 'utf8'),
    SAMPLE_CF_ROOT_JSON,
  );
  assert.equal(fs.existsSync(path.join(codexHome, 'creatorframework.json')), false);
}));

test('dry-run 不产生文件变化', () => withFixture(({ repoRoot, homeDir, root }) => {
  const io = makeIo();
  const result = runInstall({
    platform: HOST,
    homeDir,
    repoRoot,
    argv: ['--dry-run'],
    io,
    fs,
    now: FIXED_NOW,
  });

  assert.equal(fs.existsSync(homeDir), false);
  assert.equal(result.some((action) => action.type === 'write'), true);
  assert.equal(io.lines.length > 0, true);
  assert.equal(fs.readdirSync(root).includes('home'), false);
}));

test('restore 提示外部 11 个开源 skills 安装指引且不把它们列为恢复项', () => withFixture(({ repoRoot, homeDir }) => {
  for (const argv of [['--target', 'codex'], ['--target', 'codex', '--dry-run']]) {
    const io = makeIo();
    const exitCode = runCli({
      argv,
      platform: HOST,
      homeDir,
      repoRoot,
      io,
      fs,
      now: FIXED_NOW,
    });

    assert.equal(exitCode, 0);
    const out = io.lines.join('\n');
    assert.match(out, /外部开源 skills/);
    assert.match(out, /shuorenhua/);
    assert.match(out, /npm run skills:install/);
  }

  const pullIo = makeIo();
  assert.equal(runCli({
    argv: ['--pull-from-home', '--target', 'codex'],
    platform: HOST,
    homeDir,
    repoRoot,
    io: pullIo,
    fs,
    now: FIXED_NOW,
  }), 0);
  assert.doesNotMatch(pullIo.lines.join('\n'), /npm run skills:install/);

  const intent = buildInstallIntent({
    platform: HOST,
    homeDir,
    repoRoot,
    args: parseCliArgs([]),
  });
  assert.equal(intent.entries.some((entry) => entry.id.includes('shuorenhua')), false);
}));

test('restore 与 pull 的 no-overwrite 都保留已有目标', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'local agents\n');
  install({ repoRoot, homeDir }, ['--no-overwrite']);
  assert.equal(fs.readFileSync(path.join(codexHome, 'AGENTS.md'), 'utf8'), 'local agents\n');
  assert.equal(fs.existsSync(`${path.join(codexHome, 'AGENTS.md')}.before-restore-20260819000000000-1`), false);

  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'home agents\n');
  fs.writeFileSync(path.join(repoRoot, 'codex', 'AGENTS.md'), 'repo old agents\n');
  install({ repoRoot, homeDir }, ['--pull-from-home', '--no-overwrite']);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'AGENTS.md'), 'utf8'), 'repo old agents\n');
}));

test('默认 pull 直接覆盖仓库可移植项且不建立仓库备份', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(path.join(codexHome, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'home agents\n');
  fs.writeFileSync(path.join(codexHome, 'agents', 'home.toml'), 'home reviewer\n');
  fs.writeFileSync(path.join(codexHome, 'hooks', 'home.mjs'), 'export const home = true;\n');
  fs.writeFileSync(path.join(repoRoot, 'codex', 'AGENTS.md'), 'repo old agents\n');

  install({ repoRoot, homeDir }, ['--pull-from-home']);

  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'AGENTS.md'), 'utf8'), 'home agents\n');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'agents', 'home.toml'), 'utf8'), 'home reviewer\n');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'hooks', 'home.mjs'), 'utf8'), 'export const home = true;\n');
  assert.equal(fs.readdirSync(path.join(repoRoot, 'codex')).some((name) => name.includes('.before-restore-')), false);
}));

test('非法参数在扫描和执行前保持 home 目录未写入', () => withFixture(({ repoRoot, homeDir }) => {
  assert.throws(
    () => install({ repoRoot, homeDir }, ['--creatorframework-path', 'relative/path']),
    (error) => error instanceof CliUsageError && error.exitCode === 2,
  );
  assert.equal(fs.existsSync(homeDir), false);
}));

test('空 repo restore 会跳过缺失源且不移动已有 home 目标', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-install-empty-repo-'));
  try {
    const repoRoot = path.join(root, 'repo');
    const homeDir = path.join(root, 'home');
    const target = path.join(homeDir, '.codex', 'AGENTS.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'local agents\n');

    const plan = install({ repoRoot, homeDir }, ['--target', 'codex']);

    assert.equal(plan.length, 7);
    assert.ok(plan.every((action) => action.type === 'skip' && action.reason === 'source-missing'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'local agents\n');
    assert.equal(fs.existsSync(`${target}.before-restore-20260819000000000-1`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('空 home pull 不创建 repo/codex', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-install-empty-home-'));
  try {
    const repoRoot = path.join(root, 'repo');
    const homeDir = path.join(root, 'home');

    const plan = install({ repoRoot, homeDir }, ['--pull-from-home', '--target', 'codex']);

    assert.equal(plan.length, 6);
    assert.ok(plan.every((action) => action.type === 'skip' && action.reason === 'source-missing'));
    assert.equal(fs.existsSync(path.join(repoRoot, 'codex')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skill 恢复到 ~/.agents/skills 且不双写 ~/.codex/skills', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(path.join(homeDir, '.agents', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(homeDir, '.agents', 'skills', 'find-skills.md'), 'other\n');

  install({ repoRoot, homeDir }, ['--target', 'codex']);

  const skillTarget = path.join(homeDir, '.agents', 'skills', 'requesting-code-review');
  assert.equal(fs.existsSync(path.join(skillTarget, 'SKILL.md')), true);
  assert.equal(fs.readFileSync(path.join(skillTarget, 'references', 'reviewer-contract.md'), 'utf8'), 'contract\n');
  assert.equal(fs.readFileSync(path.join(homeDir, '.agents', 'skills', 'find-skills.md'), 'utf8'), 'other\n');
  assert.equal(fs.existsSync(path.join(codexHome, 'skills')), false);
}));

test('pull 从 ~/.agents/skills 取回 skill 到 shared/skills 且往返一致', () => withFixture(({ repoRoot, homeDir }) => {
  const liveSkill = path.join(homeDir, '.agents', 'skills', 'requesting-code-review');
  fs.mkdirSync(liveSkill, { recursive: true });
  fs.writeFileSync(path.join(liveSkill, 'SKILL.md'), 'live skill\n');

  install({ repoRoot, homeDir }, ['--pull-from-home', '--target', 'codex']);

  assert.equal(fs.readFileSync(path.join(repoRoot, 'shared', 'skills', 'requesting-code-review', 'SKILL.md'), 'utf8'), 'live skill\n');
}));

test('源在执行前消失时不会移动现有 restore 目标', () => withFixture(({ root }) => {
  const target = path.join(root, 'home', '.codex', 'AGENTS.md');
  const source = path.join(root, 'missing-source');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'local agents\n');

  executePlan([
    { type: 'backup', from: target, to: `${target}.before-restore-1-1` },
    { type: 'write', source, target },
  ], fs, makeIo());

  assert.equal(fs.readFileSync(target, 'utf8'), 'local agents\n');
  assert.equal(fs.existsSync(`${target}.before-restore-1-1`), false);
}));

test('未配置 CreatorFramework 路径时两个既有 hook 静默退出', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatorframework-hooks-empty-'));
  try {
    const homeDir = path.join(fixtureRoot, 'home');
    const cwd = path.join(fixtureRoot, 'outside');
    fs.mkdirSync(cwd, { recursive: true });
    const input = JSON.stringify({
      cwd,
      tool_input: { patch: '*** Update File: src/example.ts' },
    });

    for (const scriptName of [
      'creatorframework-agents-reminder.mjs',
      'creatorframework-tscheck-reminder.mjs',
    ]) {
      const result = runHook(scriptName, { homeDir, cwd, input });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('Windows CreatorFramework 路径判断忽略盘符与目录大小写，并支持盘符根', () => {
  assert.equal(
    isInsideCreatorFramework(
      'c:\\projects\\creatorframework\\Assets',
      'C:\\Projects\\CreatorFramework',
      { platform: 'win32' },
    ),
    true,
  );
  assert.equal(
    isInsideCreatorFramework('C:\\Projects\\CreatorFramework', 'c:\\projects\\creatorframework', {
      platform: 'win32',
    }),
    true,
  );
  assert.equal(isInsideCreatorFramework('c:\\workspace', 'C:\\', { platform: 'win32' }), true);
  assert.equal(
    isInsideCreatorFramework('C:\\Projects\\CreatorFrameworkBackup', 'C:\\Projects\\CreatorFramework', {
      platform: 'win32',
    }),
    false,
  );
});

test('配置的 CreatorFramework root 命中后保留 AGENTS 与 tscheck 提醒', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatorframework-hooks-configured-'));
  try {
    const homeDir = path.join(fixtureRoot, 'home');
    const root = path.join(fixtureRoot, 'CreatorFramework');
    const cwd = path.join(root, 'assets');
    fs.mkdirSync(cwd, { recursive: true });
    writeCreatorFrameworkConfig(homeDir, root, '.agents');

    const agentsResult = runHook('creatorframework-agents-reminder.mjs', {
      homeDir,
      cwd,
      input: JSON.stringify({ cwd }),
    });
    assert.equal(agentsResult.status, 0, agentsResult.stderr);
    const agentsOutput = JSON.parse(agentsResult.stdout);
    assert.match(agentsOutput.systemMessage, /CreatorFramework AGENTS 提醒/);
    assert.ok(agentsOutput.systemMessage.includes(root), agentsOutput.systemMessage);

    // 移除 ~/.agents/creatorframework.json 后仍兼容回退读取 ~/.codex/creatorframework.json
    fs.rmSync(path.join(homeDir, '.agents', 'creatorframework.json'));
    writeCreatorFrameworkConfig(homeDir, root, '.codex');
    const fallbackResult = runHook('creatorframework-agents-reminder.mjs', {
      homeDir,
      cwd,
      input: JSON.stringify({ cwd }),
    });
    assert.equal(fallbackResult.status, 0, fallbackResult.stderr);
    assert.match(JSON.parse(fallbackResult.stdout).systemMessage, /CreatorFramework AGENTS 提醒/);

    const tscheckResult = runHook('creatorframework-tscheck-reminder.mjs', {
      homeDir,
      cwd,
      input: JSON.stringify({
        cwd,
        tool_input: { patch: '*** Update File: assets/example.ts' },
      }),
    });
    assert.equal(tscheckResult.status, 0, tscheckResult.stderr);
    assert.match(tscheckResult.stdout, /tscheck 提醒/);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('tscheck 识别项目目录外的 CreatorFramework worktree', (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatorframework-linked-worktree-'));
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const root = path.join(fixtureRoot, 'CreatorFramework');
  const linked = path.join(fixtureRoot, 'linked worktree');
  const symlinked = path.join(fixtureRoot, 'linked subdirectory');
  const outside = path.join(fixtureRoot, 'other repository');
  const homeDir = path.join(fixtureRoot, 'home');
  const fixtureGitEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  fixtureGitEnv.GIT_CONFIG_NOSYSTEM = '1';
  fixtureGitEnv.GIT_CONFIG_GLOBAL = path.join(fixtureRoot, 'gitconfig');
  for (const args of [
    ['init', '--quiet', root],
    ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture'],
    ['-C', root, 'worktree', 'add', '--quiet', '--detach', linked],
    ['init', '--quiet', outside],
  ]) {
    const result = spawnSync('git', args, { encoding: 'utf8', env: fixtureGitEnv });
    assert.equal(result.status, 0, result.stderr);
  }
  writeCreatorFrameworkConfig(homeDir, root);
  const nested = path.join(root, 'assets');
  fs.mkdirSync(nested);
  fs.symlinkSync(nested, symlinked, HOST === 'win32' ? 'junction' : 'dir');

  const projectGitEnv = {
    GIT_DIR: path.join(root, '.git'),
    GIT_COMMON_DIR: path.join(root, '.git'),
    GIT_WORK_TREE: root,
  };
  const cases = [
    ['外置 worktree', linked, true],
    ['项目子目录链接', symlinked, true],
    ['独立仓库', outside, false],
    ['带项目 Git 环境的独立仓库', outside, false, projectGitEnv],
  ];
  for (const [name, cwd, expected, env] of cases) {
    const result = runHook('creatorframework-tscheck-reminder.mjs', {
      homeDir,
      cwd: fixtureRoot,
      input: JSON.stringify({ cwd, tool_input: { patch: '*** Update File: assets/example.ts' } }),
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    if (expected) assert.match(result.stdout, /tscheck 提醒/, `${name}应输出 tscheck 提醒`);
    else assert.equal(result.stdout, '', `${name}应保持静默`);
  }
});

test('规则同步 wrapper 在 root 未命中时不启动子进程', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatorframework-rule-sync-miss-'));
  try {
    const homeDir = path.join(fixtureRoot, 'home');
    const root = path.join(fixtureRoot, 'CreatorFramework');
    const outside = path.join(fixtureRoot, 'outside');
    const marker = path.join(fixtureRoot, 'spawned');
    const targetHook = path.join(root, 'agent-tools', 'hooks', 'check-rule-sync.js');
    fs.mkdirSync(path.dirname(targetHook), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(targetHook, "require('node:fs').writeFileSync(process.env.MARKER, 'spawned');");
    writeCreatorFrameworkConfig(homeDir, root);

    const result = runHook('creatorframework-rule-sync-reminder.mjs', {
      homeDir,
      cwd: outside,
      input: JSON.stringify({ cwd: outside, tool_input: { patch: '*** Update File: a.ts' } }),
      env: { MARKER: marker },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('规则同步 wrapper 命中 root 时完整透传 stdin、stdout 与非零退出状态', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creatorframework-rule-sync-hit-'));
  try {
    const homeDir = path.join(fixtureRoot, 'home');
    const root = path.join(fixtureRoot, 'CreatorFramework');
    const targetHook = path.join(root, 'agent-tools', 'hooks', 'check-rule-sync.js');
    const receivedPath = path.join(fixtureRoot, 'received.json');
    fs.mkdirSync(path.dirname(targetHook), { recursive: true });
    fs.writeFileSync(targetHook, [
      "const { readFileSync, writeFileSync } = require('node:fs');",
      "const received = readFileSync(0, 'utf8');",
      "writeFileSync(process.env.RECEIVED_PATH, JSON.stringify({ received, args: process.argv.slice(2) }));",
      "process.stdout.write(`forwarded:${received}`);",
      'process.exitCode = 17;',
    ].join('\n'));
    writeCreatorFrameworkConfig(homeDir, root);
    const input = '{"cwd":"' + root.replaceAll('\\', '\\\\') + '","tool_input":{"patch":"*** Update File: a.ts"}}\n';

    const result = runHook('creatorframework-rule-sync-reminder.mjs', {
      homeDir,
      cwd: root,
      input,
      env: { RECEIVED_PATH: receivedPath },
    });
    assert.equal(result.status, 17, result.stderr);
    assert.equal(result.stdout, `forwarded:${input}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(receivedPath, 'utf8')), {
      received: input,
      args: ['--platform=codex'],
    });
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('可移植 config 不含机器绑定集成且全仓库静态载荷零本机路径与排除项残留', () => {
  const config = fs.readFileSync(path.join(REPO_ROOT, 'codex', 'config.toml'), 'utf8');
  const agents = fs.readFileSync(path.join(REPO_ROOT, 'codex', 'AGENTS.md'), 'utf8');
  assert.doesNotMatch(config, /\/Applications|computer-use|custom_file_handlers|open-in-target-preferences|icons\//i);
  assert.match(config, /command = 'node "\{\{CODEX_HOME\}\}\/hooks\//);
  assert.doesNotMatch(agents, /\/Users\/liuzhuo/);
  assert.match(agents, /git rev-parse --git-common-dir/);
  assert.match(agents, /<当前 CreatorFramework 根>/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'codex', 'skills')), false, '旧 codex/skills 应已移除');

  // 递归扫描 codex/、antigravity/、shared/
  const forbiddenPatterns = [
    ['/Users/', /\/Users\//],
    ['liuzhuo', /liuzhuo/i],
    ['/opt/homebrew', /\/opt\/homebrew/],
    ['/Applications/', /\/Applications\//],
    ['ben-macbook', /ben-macbook/i],
    ['engram-memory', /engram-memory/i],
  ];
  const winDrivePathRe = /(?<![A-Za-z0-9_])[A-Za-z]:\\/;
  const winUsersPathRe = /[A-Za-z]:[\\/]Users[\\/]/i;
  const uuidV4Re = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
  const hardcodedFallbackIdRe = /FALLBACK_CONVERSATION_ID\s*=\s*['"][^'"]+['"]/;

  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_JUNK_NAMES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.isFile()) out.push(full);
    }
    return out;
  };

  for (const topDir of ['codex', 'antigravity', 'shared']) {
    const files = walk(path.join(REPO_ROOT, topDir));
    assert.ok(files.length > 0, `${topDir}/ 不能为空`);
    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
      const content = fs.readFileSync(filePath, 'utf8');
      for (const [label, regex] of forbiddenPatterns) {
        assert.equal(regex.test(content), false, `${rel} 不得包含不可移植字面量: ${label}`);
      }
      if (!rel.endsWith('.test.mjs')) {
        assert.equal(winDrivePathRe.test(content), false, `${rel} 不得包含 Windows 盘符绝对路径`);
        assert.equal(winUsersPathRe.test(content), false, `${rel} 不得包含 Windows Users 目录路径`);
        if (rel.startsWith('antigravity/sidecars/') || rel.startsWith('antigravity/claude-mem/')) {
          assert.equal(uuidV4Re.test(content), false, `${rel} 不得硬编码 UUID v4 字面量`);
          assert.equal(
            hardcodedFallbackIdRe.test(content),
            false,
            `${rel} 不得硬编码非空 FALLBACK_CONVERSATION_ID`,
          );
        }
      }
    }
  }
});

test('实际恢复保留可移植环境策略与桌面偏好且排除机器环境注入', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-portable-config-'));
  const homeDir = path.join(fixtureRoot, 'home');
  try {
    install({ repoRoot: REPO_ROOT, homeDir });
    const restored = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');

    assert.match(restored, /\[shell_environment_policy\]\s+inherit = "core"/);
    assert.match(restored, /\[sandbox_workspace_write\]\s+network_access = true/);
    assert.match(restored, /composerPlainTextMode = true/);
    assert.match(restored, /open-local-url-in-target-preference = "external-browser"/);
    assert.match(restored, /show-ultra-in-model-picker-slider = false/);
    assert.match(restored, /toys-confetti-enabled = true/);
    assert.match(restored, /appearanceLightCodeThemeId = "codex"/);
    assert.match(restored, /\[desktop\.appearanceLightChromeTheme\]/);
    assert.match(restored, /\[desktop\.appearanceDarkChromeTheme\]/);
    assert.doesNotMatch(restored, /\[shell_environment_policy\.set\]/);
    assert.doesNotMatch(restored, /NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S/);
    assert.doesNotMatch(restored, /CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS/);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('help 只允许单独使用，混合参数返回 usage error', () => {
  const standaloneIo = makeIo();
  assert.equal(runCli({ argv: ['--help'], io: standaloneIo }), 0);
  assert.match(standaloneIo.lines.join('\n'), /--creatorframework-path/);
  assert.match(standaloneIo.lines.join('\n'), /--skip/);

  for (const argv of [
    ['--help', '--unknown'],
    ['-h', '-h'],
    ['--help', '--pull-from-home'],
    ['-h', '--creatorframework-path', SAMPLE_CF_ROOT],
  ]) {
    const io = makeIo();
    assert.equal(
      runCli({
        argv,
        platform: 'darwin',
        homeDir: '/Users/test',
        repoRoot: '/repo',
        io,
      }),
      2,
      argv.join(' '),
    );
    assert.equal(io.lines.length, 0, argv.join(' '));
    assert.equal(io.errors.length, 1, argv.join(' '));
  }
});

test('parseCliArgs 支持 --skip 单项、逗号分隔与重复传参并去重，同时拦截非法值与互斥模式', () => {
  assert.equal(Object.hasOwn(parseCliArgs([]), 'skip'), false);
  assert.deepEqual(parseCliArgs(['--skip', 'codex:config.toml']), {
    mode: 'restore',
    target: 'all',
    dryRun: false,
    noOverwrite: false,
    skip: ['codex:config.toml'],
  });
  assert.deepEqual(
    parseCliArgs([
      '--target',
      'codex',
      '--skip',
      'codex:config.toml, shared:skills/requesting-code-review',
      '--skip',
      'codex:config.toml,codex:hooks',
    ]),
    {
      mode: 'restore',
      target: 'codex',
      dryRun: false,
      noOverwrite: false,
      skip: ['codex:config.toml', 'shared:skills/requesting-code-review', 'codex:hooks'],
    },
  );
  assert.deepEqual(parseCliArgs(['--pull-from-home', '--target', 'codex', '--skip', 'codex:AGENTS.md']), {
    mode: 'pull',
    target: 'codex',
    dryRun: false,
    noOverwrite: false,
    skip: ['codex:AGENTS.md'],
  });

  for (const invalid of [
    ['--skip'],
    ['--skip', ''],
    ['--skip', '   '],
    ['--skip', '--dry-run'],
    ['--skip', 'codex:config.toml,'],
    ['--skip', ',codex:config.toml'],
    ['--skip', 'codex:config.toml,,codex:hooks'],
    ['--skip', 'codex:config.toml,-bad'],
    ['--skip', null],
    ['--skip', 123],
    ['--status', '--skip', 'codex:config.toml'],
    ['--doctor', '--skip', 'codex:config.toml'],
  ]) {
    assert.throws(
      () => parseCliArgs(invalid),
      (error) => error instanceof CliUsageError && error.exitCode === 2,
      `应拒绝参数组合: ${invalid.map(String).join(' ')}`,
    );
  }
});

test('buildInstallIntent 与 runInstall 校验 --skip 条目归属，非法项零探测零写入', () => withFixture(({ repoRoot, homeDir }) => {
  for (const badSkip of [[], 'codex:config.toml', [''], ['   '], ['-bad'], [123]]) {
    assert.throws(
      () => buildInstallIntent({
        platform: 'win32',
        homeDir: 'C:/Users/name',
        repoRoot: '/repo',
        args: { mode: 'restore', target: 'codex', dryRun: false, noOverwrite: false, skip: badSkip },
      }),
      (error) => error instanceof CliUsageError && error.exitCode === 2,
      `应拒绝非法 args.skip: ${JSON.stringify(badSkip)}`,
    );
  }

  for (const argv of [
    ['--target', 'codex', '--skip', 'codex:not-exist'],
    ['--target', 'antigravity', '--skip', 'codex:config.toml'],
    ['--pull-from-home', '--target', 'codex', '--skip', 'codex:config.toml'],
    ['--target', 'codex', '--skip', 'shared:creatorframework.json'],
  ]) {
    assert.throws(
      () => buildInstallIntent({
        platform: HOST,
        homeDir,
        repoRoot,
        args: parseCliArgs(argv),
      }),
      (error) => error instanceof CliUsageError && error.exitCode === 2,
      `应拒绝越界 --skip: ${argv.join(' ')}`,
    );
  }

  const withCfIntent = buildInstallIntent({
    platform: HOST,
    homeDir,
    repoRoot,
    args: parseCliArgs(['--target', 'codex', '--creatorframework-path', SAMPLE_CF_ROOT, '--skip', 'shared:creatorframework.json']),
  });
  assert.deepEqual([...withCfIntent.skipIds], ['shared:creatorframework.json']);

  let probed = false;
  assert.throws(
    () => runInstall({
      platform: HOST,
      homeDir,
      repoRoot,
      argv: ['--target', 'antigravity', '--skip', 'codex:config.toml'],
      io: makeIo(),
      fs,
      now: FIXED_NOW,
      detectRuntimeBins: () => {
        probed = true;
        return {};
      },
    }),
    (error) => error instanceof CliUsageError && error.exitCode === 2,
  );
  assert.equal(probed, false, '非法 --skip 不得触发 detectRuntimeBins 探测');
  assert.equal(fs.existsSync(homeDir), false, '非法 --skip 不得写入 home 目录');
}));

test('restore 使用 --skip 跳过指定项不备份，其余受管项正常更新', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(path.join(codexHome, 'hooks'), { recursive: true });
  const localConfig = 'model = "local-newer"\n';
  fs.writeFileSync(path.join(codexHome, 'config.toml'), localConfig);
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'old local agents\n');
  fs.writeFileSync(path.join(codexHome, 'hooks', 'local.mjs'), 'export const old = 1;\n');

  const dryIo = makeIo();
  const dryPlan = runInstall({
    platform: HOST,
    homeDir,
    repoRoot,
    argv: ['--target', 'codex', '--skip', 'codex:config.toml', '--dry-run'],
    io: dryIo,
    fs,
    now: FIXED_NOW,
  });
  const skippedAction = dryPlan.find((action) => action.target?.endsWith('/.codex/config.toml'));
  assert.equal(skippedAction?.type, 'skip');
  assert.equal(skippedAction?.reason, 'skipped-by-flag');
  assert.equal(skippedAction?.note, 'codex:config.toml');
  assert.equal(skippedAction?.source, path.join(repoRoot, 'codex', 'config.toml').replaceAll('\\', '/'));
  assert.equal(dryPlan.some((action) => action.type === 'backup' && action.from?.endsWith('/.codex/config.toml')), false);
  assert.match(dryIo.lines.join('\n'), /skipped-by-flag.*codex:config\.toml/);
  assert.equal(fs.readFileSync(path.join(codexHome, 'AGENTS.md'), 'utf8'), 'old local agents\n');

  const runIo = makeIo();
  runInstall({
    platform: HOST,
    homeDir,
    repoRoot,
    argv: ['--target', 'codex', '--skip', 'codex:config.toml'],
    io: runIo,
    fs,
    now: FIXED_NOW,
  });

  assert.equal(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), localConfig);
  assert.equal(
    fs.readdirSync(codexHome).some((name) => name.startsWith('config.toml.before-restore-')),
    false,
    '被跳过的 config.toml 不应产生备份',
  );
  assert.equal(fs.readFileSync(path.join(codexHome, 'AGENTS.md'), 'utf8'), 'repo agents\n');
  assert.equal(fs.readFileSync(path.join(codexHome, 'hooks', 'a.mjs'), 'utf8'), 'export {};\n');
  assert.equal(
    fs.readFileSync(path.join(homeDir, '.agents', 'skills', 'requesting-code-review', 'SKILL.md'), 'utf8'),
    'skill\n',
  );
  assert.match(runIo.lines.join('\n'), /skipped-by-flag.*codex:config\.toml/);
}));

test('restore 跳过损坏的受控 JSON 目标时不读取不报错，其余条目正常恢复', () => withFixture(({ repoRoot, homeDir }) => {
  const antigravityRepo = path.join(repoRoot, 'antigravity');
  fs.mkdirSync(antigravityRepo, { recursive: true });
  fs.writeFileSync(path.join(antigravityRepo, 'GEMINI.md'), 'repo gemini\n');
  fs.writeFileSync(path.join(antigravityRepo, 'config.template.json'), '{"plugins":{"swarm":{"enabled":true}}}\n');

  const brokenConfigPath = path.join(homeDir, '.gemini', 'config', 'config.json');
  fs.mkdirSync(path.dirname(brokenConfigPath), { recursive: true });
  fs.writeFileSync(brokenConfigPath, '{broken json');

  const sampleNodeBin = HOST === 'win32' ? 'C:/nvm4w/nodejs/node.exe' : '/opt/volta/bin/node';
  const sampleBunBin = HOST === 'win32' ? 'C:/Users/test/.bun/bin/bun.exe' : '/Users/test/.bun/bin/bun';

  const plan = install(
    { repoRoot, homeDir },
    ['--target', 'antigravity', '--skip', 'antigravity:config.json', '--node-bin', sampleNodeBin, '--bun-bin', sampleBunBin],
  );

  assert.equal(fs.readFileSync(brokenConfigPath, 'utf8'), '{broken json');
  assert.equal(
    fs.readdirSync(path.dirname(brokenConfigPath)).some((name) => name.startsWith('config.json.before-restore-')),
    false,
  );
  assert.equal(fs.readFileSync(path.join(homeDir, '.gemini', 'GEMINI.md'), 'utf8'), 'repo gemini\n');
  assert.ok(
    plan.some((action) => action.type === 'skip' && action.reason === 'skipped-by-flag' && action.note === 'antigravity:config.json'),
  );
}));

test('pull 使用 --skip 跳过指定项，其余可回拉项正常更新仓库', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.mkdirSync(path.join(codexHome, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'home newer agents\n');
  fs.writeFileSync(path.join(codexHome, 'hooks', 'home.mjs'), 'export const pulled = true;\n');

  const plan = install({ repoRoot, homeDir }, ['--pull-from-home', '--target', 'codex', '--skip', 'codex:AGENTS.md']);

  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'AGENTS.md'), 'utf8'), 'repo agents\n');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'codex', 'hooks', 'home.mjs'), 'utf8'), 'export const pulled = true;\n');
  assert.ok(
    plan.some((action) => action.type === 'skip' && action.reason === 'skipped-by-flag' && action.note === 'codex:AGENTS.md'),
  );
}));

test('restore 跳过 antigravity:skills.json 时保留遗留 codex-migrated/skills 且不因冲突文件抛错', () => withFixture(({ repoRoot, homeDir }) => {
  const antigravityRepo = path.join(repoRoot, 'antigravity');
  fs.mkdirSync(antigravityRepo, { recursive: true });
  fs.writeFileSync(path.join(antigravityRepo, 'GEMINI.md'), 'repo gemini\n');
  fs.writeFileSync(path.join(antigravityRepo, 'skills.json'), '{"entries":[]}\n');

  const skillsDir = path.join(homeDir, '.agents', 'skills');
  const legacyDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'codex-migrated', 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(path.dirname(legacyDir), { recursive: true });
  fs.symlinkSync(skillsDir, legacyDir, HOST === 'win32' ? 'junction' : 'dir');

  const sampleNodeBin = HOST === 'win32' ? 'C:/nvm4w/nodejs/node.exe' : '/opt/volta/bin/node';
  const sampleBunBin = HOST === 'win32' ? 'C:/Users/test/.bun/bin/bun.exe' : '/Users/test/.bun/bin/bun';

  // 1. 可清理遗留软链：跳过 skills.json 时必须保留，不生成 prune-legacy-symlinks
  const cleanablePlan = install(
    { repoRoot, homeDir },
    ['--target', 'antigravity', '--skip', 'antigravity:skills.json', '--node-bin', sampleNodeBin, '--bun-bin', sampleBunBin],
  );
  assert.equal(fs.lstatSync(legacyDir).isSymbolicLink(), true, '跳过 skills.json 时不得删除遗留软链');
  assert.equal(cleanablePlan.some((action) => action.type === 'prune-legacy-symlinks'), false);
  assert.ok(
    cleanablePlan.some(
      (action) =>
        action.type === 'skip' &&
        action.reason === 'skipped-by-flag' &&
        action.target.endsWith('/codex-migrated/skills'),
    ),
  );
  assert.equal(fs.readFileSync(path.join(homeDir, '.gemini', 'GEMINI.md'), 'utf8'), 'repo gemini\n');

  // 2. 遗留目录混入真实文件：跳过 skills.json 时不抛 LegacyMigrationError，保留文件且其余项正常恢复
  if (HOST === 'win32') fs.rmdirSync(legacyDir);
  else fs.unlinkSync(legacyDir);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'custom.txt'), 'keep me\n');
  fs.writeFileSync(path.join(antigravityRepo, 'GEMINI.md'), 'repo gemini v2\n');

  const conflictPlan = install(
    { repoRoot, homeDir },
    ['--target', 'antigravity', '--skip', 'antigravity:skills.json', '--node-bin', sampleNodeBin, '--bun-bin', sampleBunBin],
  );
  assert.equal(fs.readFileSync(path.join(legacyDir, 'custom.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(path.join(homeDir, '.gemini', 'GEMINI.md'), 'utf8'), 'repo gemini v2\n');
  assert.ok(
    conflictPlan.some(
      (action) =>
        action.type === 'skip' &&
        action.reason === 'skipped-by-flag' &&
        action.target.endsWith('/codex-migrated/skills'),
    ),
  );
}));

test('--skip 边界契约：合成条目无 source、悬空软链目标与 pull 损坏 JSON 均不阻断', () => withFixture(({ repoRoot, homeDir }) => {
  // 1. 合成条目 shared:creatorframework.json 跳过动作不含 source，悬空软链目标不抛错
  const cfIntent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs([
      '--target',
      'codex',
      '--creatorframework-path',
      '/projects/CreatorFramework',
      '--skip',
      'shared:creatorframework.json,codex:config.toml',
    ]),
  });
  const cfPlan = resolveFilePlan(cfIntent, {
    timestamp: '20260819000000000',
    paths: {
      '/Users/name/.codex/config.toml': { exists: true, isDirectory: false, isSymlink: true, isDanglingSymlink: true },
    },
  });
  const skippedCf = cfPlan.find((action) => action.target === '/Users/name/.agents/creatorframework.json');
  assert.deepEqual(skippedCf, {
    type: 'skip',
    target: '/Users/name/.agents/creatorframework.json',
    reason: 'skipped-by-flag',
    note: 'shared:creatorframework.json',
  });
  assert.equal(Object.hasOwn(skippedCf, 'source'), false);
  const skippedConfig = cfPlan.find((action) => action.target === '/Users/name/.codex/config.toml');
  assert.deepEqual(skippedConfig, {
    type: 'skip',
    source: '/repo/codex/config.toml',
    target: '/Users/name/.codex/config.toml',
    reason: 'skipped-by-flag',
    note: 'codex:config.toml',
  });

  // 2. pull 跳过本机损坏的 antigravity:hooks.json 时零读取不报错，其余项正常回拉
  const antigravityRepo = path.join(repoRoot, 'antigravity');
  fs.mkdirSync(antigravityRepo, { recursive: true });
  fs.writeFileSync(path.join(antigravityRepo, 'hooks.json'), '{"claude-mem":{}}\n');
  fs.writeFileSync(path.join(antigravityRepo, 'GEMINI.md'), 'repo old gemini\n');

  const brokenHooksPath = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  fs.mkdirSync(path.dirname(brokenHooksPath), { recursive: true });
  fs.writeFileSync(brokenHooksPath, '{broken hooks');
  fs.writeFileSync(path.join(homeDir, '.gemini', 'GEMINI.md'), 'home fresh gemini\n');

  const pullPlan = install(
    { repoRoot, homeDir },
    ['--pull-from-home', '--target', 'antigravity', '--skip', 'antigravity:hooks.json'],
  );
  assert.equal(fs.readFileSync(path.join(antigravityRepo, 'hooks.json'), 'utf8'), '{"claude-mem":{}}\n');
  assert.equal(fs.readFileSync(path.join(antigravityRepo, 'GEMINI.md'), 'utf8'), 'home fresh gemini\n');
  assert.ok(
    pullPlan.some(
      (action) =>
        action.type === 'skip' &&
        action.reason === 'skipped-by-flag' &&
        action.note === 'antigravity:hooks.json',
    ),
  );
}));

const CONTROLLED_CODEX_TEMPLATE = [
  'model = "gpt-5.6-terra"',
  'approval_policy = "never"',
  '',
  '[sandbox_workspace_write]',
  'network_access = true',
  '',
  '[shell_environment_policy]',
  'inherit = "core"',
  '',
  '[agents]',
  'max_concurrent_threads_per_session = 63',
  '',
  '[features.multi_agent_v2]',
  'enabled = false',
  '',
  '[features]',
  'enable_request_compression = false',
  'goals = true',
  'multi_agent = true',
  'memories = true',
  'hooks = true',
  'chronicle = true',
  'js_repl = false',
  'standalone_web_search = true',
  '',
  '[tools.update_plan]',
  'enabled = true',
  '',
  '[[hooks.UserPromptSubmit]]',
  'matcher = ".*"',
  '[[hooks.UserPromptSubmit.hooks]]',
  'type = "command"',
  'command = \'node "{{CODEX_HOME}}/hooks/a.mjs"\'',
  'async = false',
  'timeoutSec = 5',
  '',
  '[memories]',
  'generate_memories = true',
  'use_memories = true',
  '',
  '[notice]',
  'hide_rate_limit_model_nudge = true',
  '',
  '[mcp_servers.chrome-devtools]',
  'type = "stdio"',
  'command = "npx"',
  'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"]',
  '',
  '[mcp_servers.playwright]',
  'type = "stdio"',
  'command = "npx"',
  'args = ["@playwright/mcp@latest"]',
  '',
  '[mcp_servers.ben-cocos-mcp]',
  'type = "http"',
  'url = "http://127.0.0.1:3334/mcp"',
  '',
].join('\n');

test('codex:config.toml 老机受控合并无损保留个人段，再次 --status 报 in-sync 且二次 restore 幂等无二次备份', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.writeFileSync(path.join(repoRoot, 'codex', 'config.toml'), CONTROLLED_CODEX_TEMPLATE);
  fs.mkdirSync(codexHome, { recursive: true });

  const normalizedCodexHome = codexHome.replaceAll('\\', '/');
  const existingConfig = [
    'model = "my-personal-model"',
    'approval_policy = "on-request"',
    '',
    '[features]',
    'hooks = false',
    'my_personal_feature = true',
    '',
    '[memories]',
    'generate_memories = false',
    'extract_model = "custom-extract"',
    '',
    '[projects."/work/my-repo"]',
    'trust_level = "trusted"',
    '',
    '[hooks.state."/work/my-repo"]',
    'trusted = true',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    `command = 'node "${normalizedCodexHome}/hooks/old-managed.mjs"'`,
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = "custom"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "/opt/custom/user-hook.mjs"\'',
    '',
    '[mcp_servers.node_repl]',
    'command = "node"',
    'args = ["repl.js"]',
    '',
    '[mcp_servers.chrome-devtools]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--workspace=/"]',
    '',
  ].join('\n');
  const configPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configPath, existingConfig);

  // 第一次 restore：无损保留个人段、更新受控表/Hooks 并补齐缺失受控 MCP
  const firstPlan = install({ repoRoot, homeDir }, ['--target', 'codex']);
  const firstWrite = firstPlan.find((action) => action.type === 'write' && action.target.endsWith('/.codex/config.toml'));
  assert.ok(firstWrite, '首次合并应产生 write 动作');
  const merged = fs.readFileSync(configPath, 'utf8');

  assert.match(merged, /^model = "my-personal-model"/m);
  assert.match(merged, /^approval_policy = "on-request"/m);
  assert.match(merged, /my_personal_feature = true/);
  assert.match(merged, /extract_model = "custom-extract"/);
  assert.match(merged, /\[projects\."\/work\/my-repo"\]/);
  assert.match(merged, /\[hooks\.state\."\/work\/my-repo"\]/);
  assert.match(merged, /\[mcp_servers\.node_repl\]/);
  assert.match(merged, /--workspace=\//);
  assert.match(merged, /\/opt\/custom\/user-hook\.mjs/);
  assert.doesNotMatch(merged, /old-managed\.mjs/);
  assert.doesNotMatch(merged, /\{\{CODEX_HOME\}\}/);
  assert.match(merged, /hooks = true/);
  assert.match(merged, /generate_memories = true/);
  assert.match(merged, new RegExp(`${normalizedCodexHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/hooks/a\\.mjs`));
  assert.match(merged, /\[mcp_servers\.playwright\]/);
  assert.match(merged, /\[mcp_servers\.ben-cocos-mcp\]/);

  const backupsAfterFirst = fs.readdirSync(codexHome).filter((name) => name.startsWith('config.toml.before-restore-'));
  assert.equal(backupsAfterFirst.length, 1);

  // 再次 --status：codex:config.toml 应报告 in-sync
  const statusReport = install({ repoRoot, homeDir }, ['--status', '--target', 'codex']);
  const configStatus = statusReport.items.find((item) => item.id === 'codex:config.toml');
  assert.equal(configStatus?.state, 'in-sync');
  assert.deepEqual(configStatus?.changedKeys, []);

  // 再次 restore：应跳过写入且不生成二次备份
  const secondPlan = install({ repoRoot, homeDir }, ['--target', 'codex']);
  const secondConfigAction = secondPlan.find((action) => action.target?.endsWith('/.codex/config.toml'));
  assert.equal(secondConfigAction?.type, 'skip');
  assert.equal(secondConfigAction?.reason, 'unchanged');
  assert.equal(secondPlan.some((action) => action.type === 'backup' && action.from.endsWith('/.codex/config.toml')), false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), merged);
  const backupsAfterSecond = fs.readdirSync(codexHome).filter((name) => name.startsWith('config.toml.before-restore-'));
  assert.equal(backupsAfterSecond.length, 1);

  // 修改受控表键后 --status 精准报告 diff 与 changedKeys
  fs.writeFileSync(configPath, merged.replace('hooks = true', 'hooks = false'));
  const diffStatusReport = install({ repoRoot, homeDir }, ['--status', '--target', 'codex']);
  const diffConfigStatus = diffStatusReport.items.find((item) => item.id === 'codex:config.toml');
  assert.equal(diffConfigStatus?.state, 'diff');
  assert.ok(diffConfigStatus?.changedKeys.includes('features.hooks'));
}));

test('codex:config.toml 损坏时 restore 返回退出码 3 且零写入，--no-overwrite 则跳过不读取不报错', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  fs.writeFileSync(path.join(repoRoot, 'codex', 'config.toml'), CONTROLLED_CODEX_TEMPLATE);
  fs.mkdirSync(codexHome, { recursive: true });
  const configPath = path.join(codexHome, 'config.toml');
  const agentsPath = path.join(codexHome, 'AGENTS.md');
  const brokenRaw = '[unclosed\nmodel = "broken\n';
  fs.writeFileSync(configPath, brokenRaw);
  fs.writeFileSync(agentsPath, 'local agents before failed restore\n');

  // 1. 普通 restore：在写入任何文件前拦截损坏 TOML（退出码 3，零写入）
  const failIo = makeIo();
  const failCode = runCli({
    argv: ['--target', 'codex'],
    platform: HOST,
    homeDir,
    repoRoot,
    io: failIo,
    fs,
    now: FIXED_NOW,
  });
  assert.equal(failCode, 3);
  assert.equal(fs.readFileSync(agentsPath, 'utf8'), 'local agents before failed restore\n');
  assert.equal(fs.readFileSync(configPath, 'utf8'), brokenRaw);

  // 2. --no-overwrite 且目标已存在：直接跳过，不得读取损坏文件也不报错
  let readTargetCount = 0;
  const spyFs = Object.create(fs);
  spyFs.readFileSync = (filePath, ...rest) => {
    if (path.resolve(String(filePath)) === path.resolve(configPath)) {
      readTargetCount += 1;
    }
    return fs.readFileSync(filePath, ...rest);
  };

  const plan = runInstall({
    platform: HOST,
    homeDir,
    repoRoot,
    argv: ['--target', 'codex', '--no-overwrite'],
    io: makeIo(),
    fs: spyFs,
    now: FIXED_NOW,
  });
  const configAction = plan.find((action) => action.target?.endsWith('/.codex/config.toml'));
  assert.equal(configAction?.type, 'skip');
  assert.equal(configAction?.reason, 'target-exists');
  assert.equal(readTargetCount, 0, '--no-overwrite 且目标已存在时不得读取损坏的 config.toml');
  assert.equal(fs.readFileSync(configPath, 'utf8'), brokenRaw);
  assert.equal(
    fs.readdirSync(codexHome).some((name) => name.startsWith('config.toml.before-restore-')),
    false,
  );
}));

test('codex:config.toml --pull-from-home 只读输出受控段漂移摘要（零敏感值）且损坏文件提前抛退出码 3', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  const repoConfigPath = path.join(repoRoot, 'codex', 'config.toml');
  const repoAgentsPath = path.join(repoRoot, 'codex', 'AGENTS.md');
  fs.writeFileSync(repoConfigPath, CONTROLLED_CODEX_TEMPLATE);
  fs.mkdirSync(codexHome, { recursive: true });

  const secretToken = 'sk-codex-secret-never-print-987654';
  const normalizedCodexHome = codexHome.replaceAll('\\', '/');
  const homeConfigPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(
    homeConfigPath,
    [
      'model = "personal-model"',
      '',
      '[model_providers.custom]',
      `experimental_bearer_token = "${secretToken}"`,
      '',
      '[features]',
      'hooks = false',
      '',
      '[[hooks.UserPromptSubmit]]',
      'matcher = ".*"',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      `command = 'node "${normalizedCodexHome}/hooks/different.mjs"'`,
      '',
      '[mcp_servers.chrome-devtools]',
      'type = "stdio"',
      'command = "npx"',
      'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--workspace=/"]',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'home updated agents\n');

  // 1. 合法但存在漂移：不覆写仓库 config.toml，输出表/Hooks/MCP 键名摘要且不泄露任何敏感值
  const driftIo = makeIo();
  const driftCode = runCli({
    argv: ['--pull-from-home', '--target', 'codex'],
    platform: HOST,
    homeDir,
    repoRoot,
    io: driftIo,
    fs,
    now: FIXED_NOW,
  });
  assert.equal(driftCode, 0, driftIo.errors.join('\n'));
  assert.equal(fs.readFileSync(repoConfigPath, 'utf8'), CONTROLLED_CODEX_TEMPLATE, 'pull 绝不覆写仓库 codex/config.toml');
  assert.equal(fs.readFileSync(repoAgentsPath, 'utf8'), 'home updated agents\n');

  const driftOutput = driftIo.lines.join('\n');
  assert.match(driftOutput, /\[drift\] codex:config\.toml/);
  assert.match(driftOutput, /features\.hooks/);
  assert.match(driftOutput, /hooks\.UserPromptSubmit/);
  assert.match(driftOutput, /mcp_servers\.chrome-devtools/);
  assert.match(driftOutput, /mcp_servers\.ben-cocos-mcp/);
  assert.equal(driftOutput.includes(secretToken), false, '漂移诊断绝不得打印敏感凭据值');
  assert.equal(driftOutput.includes('--workspace=/'), false, '漂移诊断绝不得打印具体参数值');

  // 2. 本机与模板受控段一致时报告“无漂移”，且 --target antigravity 不包含 codex 诊断条目
  fs.writeFileSync(homeConfigPath, renderCodexConfig(CONTROLLED_CODEX_TEMPLATE, normalizedCodexHome));
  const cleanPullIo = makeIo();
  const cleanPullCode = runCli({
    argv: ['--pull-from-home', '--target', 'codex'],
    platform: HOST,
    homeDir,
    repoRoot,
    io: cleanPullIo,
    fs,
    now: FIXED_NOW,
  });
  assert.equal(cleanPullCode, 0, cleanPullIo.errors.join('\n'));
  assert.match(cleanPullIo.lines.join('\n'), /\[drift\] codex:config\.toml .*: 无漂移/);

  const agOnlyIntent = buildInstallIntent({
    platform: HOST,
    homeDir,
    repoRoot,
    args: parseCliArgs(['--pull-from-home', '--target', 'antigravity']),
  });
  assert.equal(agOnlyIntent.diagnosticEntries.some((entry) => entry.id === 'codex:config.toml'), false);

  // 3. 本机 config.toml 损坏（且 repoRaw 缺失）：提前抛 ConfigMergeError（退出码 3）且仓库零写入
  fs.writeFileSync(repoAgentsPath, 'repo agents before broken pull\n');
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'home should not write\n');
  fs.writeFileSync(homeConfigPath, '[unclosed\nmodel = "broken\n');
  fs.rmSync(repoConfigPath);

  const intent = buildInstallIntent({
    platform: HOST,
    homeDir,
    repoRoot,
    args: parseCliArgs(['--pull-from-home', '--target', 'codex']),
  });
  assert.throws(
    () =>
      resolvePullDiagnostics(intent, {
        diagnostics: {
          [homeConfigPath.replaceAll('\\', '/')]: {
            exists: true,
            isDirectory: false,
            raw: '[unclosed\nmodel = "broken\n',
            repoExists: false,
            repoRaw: undefined,
          },
        },
      }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );

  const brokenIo = makeIo();
  const brokenCode = runCli({
    argv: ['--pull-from-home', '--target', 'codex'],
    platform: HOST,
    homeDir,
    repoRoot,
    io: brokenIo,
    fs,
    now: FIXED_NOW,
  });
  assert.equal(brokenCode, 3);
  assert.equal(fs.readFileSync(repoAgentsPath, 'utf8'), 'repo agents before broken pull\n', '校验失败时仓库应零写入');
}));

test('codex:config.toml 缺少模板内容时拒绝降级并明确提示受控 TOML 错误', () => {
  const intent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--target', 'codex']),
  });
  assert.throws(
    () => resolveFilePlan(intent, { timestamp: '20260819000000000', paths: {} }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3 && /受控 TOML/.test(err.message),
  );
});

test('resolveStatusReport 校验 codex:config.toml 仓库模板异常状态并抛出指向仓库路径的 ConfigMergeError', () => {
  const intent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--status', '--target', 'codex']),
  });
  const repoPath = '/repo/codex/config.toml';
  const homePath = '/Users/name/.codex/config.toml';
  const validHome = { exists: true, isDirectory: false, raw: '[features]\nhooks = true\n' };

  for (const [label, badRepoEntry] of [
    ['仓库模板是目录', { exists: true, isDirectory: true }],
    ['仓库模板是悬空符号链接', { exists: true, isDirectory: false, isDanglingSymlink: true }],
    ['仓库模板缺少 raw 字符串', { exists: true, isDirectory: false }],
  ]) {
    assert.throws(
      () =>
        resolveStatusReport(intent, {
          repoEntries: { [repoPath]: badRepoEntry },
          homeEntries: { [homePath]: validHome },
        }),
      (err) =>
        err instanceof ConfigMergeError &&
        err.exitCode === 3 &&
        err.message.includes(repoPath) &&
        !err.message.includes(homePath),
      `${label} 应抛指向仓库路径的 ConfigMergeError`,
    );
  }
});

test('codex:config.toml 仓库模板语法损坏时三处入口均精准报仓库模板路径而非本机路径', () => {
  const repoPath = '/repo/codex/config.toml';
  const homePath = '/Users/name/.codex/config.toml';
  const brokenTemplate = '[unclosed\n[features]\nhooks = true\n';
  const validHomeRaw = '[features]\nhooks = true\n';

  const assertRepoPathError = (err) =>
    err instanceof ConfigMergeError &&
    err.exitCode === 3 &&
    err.message.includes(repoPath) &&
    !err.message.includes(homePath);

  // 1. resolveFilePlan（restore 入口）
  const restoreIntent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--target', 'codex']),
  });
  assert.throws(
    () =>
      resolveFilePlan(restoreIntent, {
        timestamp: '20260819000000000',
        sources: { [repoPath]: { exists: true, isDirectory: false, raw: brokenTemplate } },
        paths: { [homePath]: { exists: true, isDirectory: false, raw: validHomeRaw } },
      }),
    assertRepoPathError,
    'resolveFilePlan 模板损坏时应报仓库模板路径',
  );

  // 2. resolvePullDiagnostics（pull 诊断入口）
  const pullIntent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--pull-from-home', '--target', 'codex']),
  });
  assert.throws(
    () =>
      resolvePullDiagnostics(pullIntent, {
        diagnostics: {
          [homePath]: {
            exists: true,
            isDirectory: false,
            raw: validHomeRaw,
            repoExists: true,
            repoRaw: brokenTemplate,
          },
        },
      }),
    assertRepoPathError,
    'resolvePullDiagnostics 模板损坏时应报仓库模板路径',
  );

  // 3. resolveStatusReport（status 入口）
  const statusIntent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/Users/name',
    repoRoot: '/repo',
    args: parseCliArgs(['--status', '--target', 'codex']),
  });
  assert.throws(
    () =>
      resolveStatusReport(statusIntent, {
        repoEntries: { [repoPath]: { exists: true, isDirectory: false, raw: brokenTemplate } },
        homeEntries: { [homePath]: { exists: true, isDirectory: false, raw: validHomeRaw } },
      }),
    assertRepoPathError,
    'resolveStatusReport 模板损坏时应报仓库模板路径',
  );
});

test('--pull-from-home 默认 --target all 同步输出 Codex 与 Antigravity 联合漂移且互不覆写模板', () => withFixture(({ repoRoot, homeDir, codexHome }) => {
  const repoCodexConfigPath = path.join(repoRoot, 'codex', 'config.toml');
  const repoAgConfigPath = path.join(repoRoot, 'antigravity', 'config.template.json');
  const repoSettingsPath = path.join(repoRoot, 'antigravity', 'claude-mem', 'settings.template.json');
  fs.mkdirSync(path.dirname(repoAgConfigPath), { recursive: true });
  fs.mkdirSync(path.dirname(repoSettingsPath), { recursive: true });

  const agConfigTpl = fs.readFileSync(path.join(REPO_ROOT, 'antigravity', 'config.template.json'), 'utf8');
  const settingsTpl = fs.readFileSync(
    path.join(REPO_ROOT, 'antigravity', 'claude-mem', 'settings.template.json'),
    'utf8',
  );
  fs.writeFileSync(repoCodexConfigPath, CONTROLLED_CODEX_TEMPLATE);
  fs.writeFileSync(repoAgConfigPath, agConfigTpl);
  fs.writeFileSync(repoSettingsPath, settingsTpl);

  const normalizedCodexHome = codexHome.replaceAll('\\', '/');
  const codexSecret = 'sk-codex-joint-secret-111';
  const claudeMemSecret = 'sk-claudemem-joint-secret-222';

  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    [
      '[model_providers.custom]',
      `experimental_bearer_token = "${codexSecret}"`,
      '',
      '[features]',
      'hooks = false',
      '',
      '[[hooks.UserPromptSubmit]]',
      'matcher = ".*"',
      '[[hooks.UserPromptSubmit.hooks]]',
      'type = "command"',
      `command = 'node "${normalizedCodexHome}/hooks/a.mjs"'`,
      '',
    ].join('\n'),
  );

  const agConfigDir = path.join(homeDir, '.gemini', 'config');
  const claudeMemDir = path.join(homeDir, '.claude-mem');
  fs.mkdirSync(agConfigDir, { recursive: true });
  fs.mkdirSync(claudeMemDir, { recursive: true });

  const agHomeObj = JSON.parse(agConfigTpl);
  agHomeObj.userSettings.themeMode =
    agHomeObj.userSettings.themeMode === 'THEME_MODE_DARK' ? 'THEME_MODE_LIGHT' : 'THEME_MODE_DARK';
  fs.writeFileSync(path.join(agConfigDir, 'config.json'), JSON.stringify(agHomeObj, null, 2));

  const settingsHomeObj = JSON.parse(settingsTpl);
  settingsHomeObj.CLAUDE_MEM_MODE =
    settingsHomeObj.CLAUDE_MEM_MODE === 'code--en' ? 'code' : 'code--en';
  settingsHomeObj.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = claudeMemSecret;
  fs.writeFileSync(path.join(claudeMemDir, 'settings.json'), JSON.stringify(settingsHomeObj, null, 2));

  const io = makeIo();
  const code = runCli({
    argv: ['--pull-from-home'],
    platform: HOST,
    homeDir,
    repoRoot,
    io,
    fs,
    now: FIXED_NOW,
  });
  assert.equal(code, 0, io.errors.join('\n'));

  // 三份仓库模板均不得被覆写
  assert.equal(fs.readFileSync(repoCodexConfigPath, 'utf8'), CONTROLLED_CODEX_TEMPLATE);
  assert.equal(fs.readFileSync(repoAgConfigPath, 'utf8'), agConfigTpl);
  assert.equal(fs.readFileSync(repoSettingsPath, 'utf8'), settingsTpl);

  // 三份只读漂移摘要同步输出且零敏感值泄露
  const output = io.lines.join('\n');
  assert.match(output, /\[drift\] codex:config\.toml .*features\.hooks/);
  assert.match(output, /\[drift\] antigravity:config\.json .*userSettings\.themeMode/);
  assert.match(output, /\[drift\] antigravity:claude-mem\/settings\.json .*CLAUDE_MEM_MODE/);
  assert.equal(output.includes(codexSecret), false);
  assert.equal(output.includes(claudeMemSecret), false);
}));
