import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CliUsageError,
  ConfigMergeError,
  LegacyMigrationError,
  buildInstallIntent,
  evaluateLegacySymlinks,
  parseCliArgs,
  resolveFilePlan,
} from '../src/install-core.mjs';
import { detectRuntimeBins, printStatusReport, runCli, runInstall } from '../src/install.mjs';
import { SHARED_SKILLS } from '../src/targets/shared.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = process.platform === 'win32' ? 'win32' : 'darwin';
const FIXED_NOW = () => new Date('2026-12-04T12:00:00.000Z');
const SAMPLE_CF_ROOT = HOST === 'win32' ? 'D:\\Projects\\CreatorFramework' : '/opt/work/CreatorFramework';
const SAMPLE_NODE_BIN = HOST === 'win32' ? 'C:\\Volta\\bin\\node.exe' : '/opt/volta/bin/node';
const SAMPLE_BUN_BIN = HOST === 'win32' ? 'C:\\Users\\Alice\\.bun\\bin\\bun.exe' : '/opt/bun/bin/bun';

function makeIo() {
  const lines = [];
  const errors = [];
  return {
    lines,
    errors,
    log: (line) => lines.push(String(line)),
    error: (line) => errors.push(String(line)),
  };
}

function cleanGitEnv(globalConfigPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalConfigPath) env.GIT_CONFIG_GLOBAL = globalConfigPath;
  return env;
}

function copyRepoPayloads(destRepo) {
  for (const dir of ['shared', 'codex', 'antigravity']) {
    fs.cpSync(path.join(REPO_ROOT, dir), path.join(destRepo, dir), { recursive: true });
  }
}

function listTreeFiles(dir, prefix = '') {
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of listTreeFiles(full, rel)) map.set(k, v);
    } else if (entry.isFile()) {
      map.set(rel, fs.readFileSync(full));
    }
  }
  return map;
}

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-install-test-'));
  const fakeRepo = path.join(root, 'repo');
  const fakeHome = path.join(root, 'home');
  copyRepoPayloads(fakeRepo);
  fs.mkdirSync(fakeHome, { recursive: true });
  return { root, fakeRepo, fakeHome };
}

test('parseCliArgs 覆盖全部合法与互斥参数组合，且非法 --node-bin/--bun-bin 在 detectRuntimeBins 前返回退出码 2', () => {
  assert.deepEqual(parseCliArgs([]), {
    mode: 'restore',
    target: 'all',
    dryRun: false,
    noOverwrite: false,
  });
  assert.deepEqual(
    parseCliArgs([
      '--target',
      'antigravity',
      '--creatorframework-path',
      '/opt/cf',
      '--node-bin',
      '/opt/node',
      '--bun-bin',
      '/opt/bun',
      '--no-overwrite',
      '--dry-run',
    ]),
    {
      mode: 'restore',
      target: 'antigravity',
      dryRun: true,
      noOverwrite: true,
      creatorFrameworkPath: '/opt/cf',
      nodeBin: '/opt/node',
      bunBin: '/opt/bun',
    },
  );
  assert.deepEqual(parseCliArgs(['--status', '--target', 'codex']), {
    mode: 'status',
    target: 'codex',
    dryRun: false,
    noOverwrite: false,
  });
  assert.deepEqual(parseCliArgs(['--status', '--node-bin', '/opt/node', '--bun-bin', '/opt/bun']), {
    mode: 'status',
    target: 'all',
    dryRun: false,
    noOverwrite: false,
    nodeBin: '/opt/node',
    bunBin: '/opt/bun',
  });
  assert.deepEqual(parseCliArgs(['--pull-from-home', '--target', 'antigravity', '--dry-run']), {
    mode: 'pull',
    target: 'antigravity',
    dryRun: true,
    noOverwrite: false,
  });

  const invalidCases = [
    ['--target'],
    ['--target', 'invalid'],
    ['--target', 'all', '--target', 'codex'],
    ['--status', '--pull-from-home'],
    ['--status', '--dry-run'],
    ['--status', '--no-overwrite'],
    ['--status', '--creatorframework-path', '/opt/cf'],
    ['--target', 'codex', '--node-bin', '/opt/node'],
    ['--target', 'codex', '--bun-bin', '/opt/bun'],
    ['--pull-from-home', '--node-bin', '/opt/node'],
    ['--pull-from-home', '--bun-bin', '/opt/bun'],
    ['--node-bin'],
    ['--node-bin', ''],
    ['--bun-bin'],
    ['--bun-bin', '--dry-run'],
  ];
  for (const argv of invalidCases) {
    assert.throws(
      () => parseCliArgs(argv),
      (err) => err instanceof CliUsageError && err.exitCode === 2,
      `应当拒绝参数: ${argv.join(' ')}`,
    );
  }

  // 验证非法 --node-bin / --bun-bin（含相对路径、与 --target codex 或 --pull-from-home 混用）在 detectRuntimeBins 前中止
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    for (const badArgv of [
      ['--node-bin', 'relative/node'],
      ['--bun-bin', 'relative/bun'],
      ['--node-bin', ''],
      ['--target', 'codex', '--node-bin', SAMPLE_NODE_BIN],
      ['--pull-from-home', '--bun-bin', SAMPLE_BUN_BIN],
    ]) {
      let detectCalled = 0;
      const io = makeIo();
      const code = runCli({
        argv: badArgv,
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io,
        fs,
        now: FIXED_NOW,
        detectRuntimeBins: () => {
          detectCalled += 1;
          throw new Error('should not detect runtime bins on invalid CLI args');
        },
      });
      assert.equal(code, 2, `期望退出码 2: ${badArgv.join(' ')}`);
      assert.equal(detectCalled, 0, `不得调用 detectRuntimeBins: ${badArgv.join(' ')}`);
      assert.equal(fs.readdirSync(fakeHome).length, 0);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('detectRuntimeBins 按优先级解析 nodeBin 与 bunBin', () => {
  const existing = new Set([
    '/opt/home/.volta/bin/node',
    '/opt/home/.bun/bin/bun',
    'C:\\Volta\\bin\\node.exe',
    'C:\\Tools\\bun.exe',
  ]);
  const mockFs = { existsSync: (p) => existing.has(p) };

  // macOS: Volta shim 优先于 execPath；home bun 优先于 PATH
  const macRes = detectRuntimeBins({
    platform: 'darwin',
    homeDir: '/opt/home',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    execPath: '/opt/home/.volta/tools/image/node/22.21.1/bin/node',
    fs: mockFs,
  });
  assert.equal(macRes.nodeBin, '/opt/home/.volta/bin/node');
  assert.equal(macRes.bunBin, '/opt/home/.bun/bin/bun');
  assert.equal(macRes.bunDetected, true);

  // Windows: VOLTA_HOME 优先，bun 从 PATH 探测
  const winRes = detectRuntimeBins({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { VOLTA_HOME: 'C:\\Volta', PATH: 'C:\\Windows;C:\\Tools' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    fs: mockFs,
  });
  assert.equal(winRes.nodeBin, 'C:\\Volta\\bin\\node.exe');
  assert.equal(winRes.bunBin, 'C:\\Tools\\bun.exe');
  assert.equal(winRes.bunDetected, true);

  // Windows: PATH 命中 bun.cmd 且同级 node_modules\bun\bin\bun.exe 存在时解引用为 bun.exe
  const winCmdExisting = new Set([
    'C:\\npm\\bun.cmd',
    'C:\\npm\\node_modules\\bun\\bin\\bun.exe',
    'C:\\npm-fallback\\bun.cmd',
  ]);
  const winCmdRes = detectRuntimeBins({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\Windows;C:\\npm' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    fs: { existsSync: (p) => winCmdExisting.has(p) },
  });
  assert.equal(winCmdRes.bunBin, 'C:\\npm\\node_modules\\bun\\bin\\bun.exe');
  assert.equal(winCmdRes.bunDetected, true);
  assert.equal(winCmdRes.bunSource, 'path');

  // 支持直接注入 existsSync，且无同级 bun.exe 时回退 bun.cmd
  const winCmdFallback = detectRuntimeBins({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\npm-fallback' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    existsSync: (p) => winCmdExisting.has(p),
  });
  assert.equal(winCmdFallback.bunBin, 'C:\\npm-fallback\\bun.cmd');
  assert.equal(winCmdFallback.bunDetected, true);

  // 显式指定 --bun-bin 时不擅自改写 bun.cmd
  const winCmdOverride = detectRuntimeBins({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\npm' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    fs: { existsSync: (p) => winCmdExisting.has(p) },
    overrides: { bunBin: 'C:\\npm\\bun.cmd' },
  });
  assert.equal(winCmdOverride.bunBin, 'C:\\npm\\bun.cmd');
  assert.equal(winCmdOverride.bunSource, 'flag');

  // 缺失 bun 时回退约定路径并标记 bunDetected: false
  const fallbackRes = detectRuntimeBins({
    platform: 'darwin',
    homeDir: '/opt/empty',
    env: { PATH: '/usr/bin' },
    execPath: '/usr/local/bin/node',
    fs: { existsSync: () => false },
  });
  assert.equal(fallbackRes.nodeBin, '/usr/local/bin/node');
  assert.equal(fallbackRes.bunBin, '/opt/empty/.bun/bin/bun');
  assert.equal(fallbackRes.bunDetected, false);
});

test('evaluateLegacySymlinks 覆盖全部 7 种遗留形态', () => {
  const macHome = '/opt/home';
  const macLegacy = '/opt/home/.gemini/config/plugins/codex-migrated/skills';
  const winHome = 'C:\\Users\\Alice';
  const winLegacy = 'C:/Users/Alice/.gemini/config/plugins/codex-migrated/skills';

  // 1. 不存在
  assert.deepEqual(evaluateLegacySymlinks(null, { homeDir: macHome, platform: 'darwin' }), {
    status: 'none',
    items: [],
  });
  assert.deepEqual(evaluateLegacySymlinks({ kind: 'missing', path: macLegacy }, { homeDir: macHome, platform: 'darwin' }), {
    status: 'none',
    items: [],
  });

  // 2. 自身是软链：指向 .agents/skills 可清理，指向其他路径冲突
  const selfValid = evaluateLegacySymlinks(
    { kind: 'symlink', path: macLegacy, linkTarget: '/opt/home/.agents/skills/' },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(selfValid.status, 'cleanable-symlinks');
  assert.equal(selfValid.removeSelf, 'symlink');

  const selfBad = evaluateLegacySymlinks(
    { kind: 'symlink', path: macLegacy, linkTarget: '/opt/home/.agents/skills-other' },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(selfBad.status, 'conflict');

  // 3. 自身是普通文件
  const selfFile = evaluateLegacySymlinks(
    { kind: 'file', path: macLegacy },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(selfFile.status, 'conflict');

  // 4. 空目录（容忍 .DS_Store）
  const emptyDir = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: macLegacy,
      children: [{ name: '.DS_Store', path: `${macLegacy}/.DS_Store`, kind: 'file' }],
    },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(emptyDir.status, 'cleanable-symlinks');
  assert.equal(emptyDir.removeSelf, 'empty-dir');

  // 5. 纯指向 .agents/skills/<name> 软链（含尾斜杠、Windows \\?\ 与小写 \\?\unc\、悬空软链、相对软链）
  const winClean = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: winLegacy,
      children: [
        { name: 'shuorenhua', path: `${winLegacy}/shuorenhua`, kind: 'symlink', linkTarget: '\\\\?\\c:\\users\\alice\\.agents\\skills\\shuorenhua\\' },
        { name: 'dangling-skill', path: `${winLegacy}/dangling-skill`, kind: 'symlink', linkTarget: 'C:\\Users\\Alice\\.agents\\skills\\dangling-skill' },
      ],
    },
    { homeDir: winHome, platform: 'win32' },
  );
  assert.equal(winClean.status, 'cleanable-symlinks');
  assert.equal(winClean.removeSelf, 'dir-with-symlinks');
  assert.equal(winClean.symlinkPaths.length, 2);

  // Windows 小写 \\?\unc\ 扩展前缀
  const winUncLegacy = '\\\\server\\share\\alice\\.gemini\\config\\plugins\\codex-migrated\\skills';
  const winUncClean = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: winUncLegacy,
      children: [
        {
          name: 'shuorenhua',
          path: `${winUncLegacy}\\shuorenhua`,
          kind: 'symlink',
          linkTarget: '\\\\?\\unc\\server\\share\\alice\\.agents\\skills\\shuorenhua',
        },
      ],
    },
    { homeDir: '\\\\server\\share\\alice', platform: 'win32' },
  );
  assert.equal(winUncClean.status, 'cleanable-symlinks');

  // 相对软链（指向 ../../../../../.agents/skills/rel-skill）
  const relClean = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: macLegacy,
      children: [
        { name: 'rel-skill', path: `${macLegacy}/rel-skill`, kind: 'symlink', linkTarget: '../../../../../.agents/skills/rel-skill' },
      ],
    },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(relClean.status, 'cleanable-symlinks');

  // 6. 前缀欺骗 (.agents/skills-backup) 或指向根目录本身 -> conflict
  const prefixSpoof = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: macLegacy,
      children: [
        { name: 'evil', path: `${macLegacy}/evil`, kind: 'symlink', linkTarget: '/opt/home/.agents/skills-backup/evil' },
      ],
    },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(prefixSpoof.status, 'conflict');

  // 7. 混入真实文件或目录 -> conflict
  const mixedReal = evaluateLegacySymlinks(
    {
      kind: 'dir',
      path: macLegacy,
      children: [
        { name: 'shuorenhua', path: `${macLegacy}/shuorenhua`, kind: 'symlink', linkTarget: '/opt/home/.agents/skills/shuorenhua' },
        { name: 'custom-note.md', path: `${macLegacy}/custom-note.md`, kind: 'file' },
      ],
    },
    { homeDir: macHome, platform: 'darwin' },
  );
  assert.equal(mixedReal.status, 'conflict');
  assert.ok(mixedReal.items.includes(`${macLegacy}/custom-note.md`));
});

test('端到端：全量恢复 → --status 全项 in-sync → --pull-from-home 逐字节零 diff 往返', () => {
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    const beforeRepoCodex = listTreeFiles(path.join(fakeRepo, 'codex'));
    const beforeRepoAg = listTreeFiles(path.join(fakeRepo, 'antigravity'));
    const beforeRepoShared = listTreeFiles(path.join(fakeRepo, 'shared'));

    const restoreIo = makeIo();
    const restoreCode = runCli({
      argv: ['--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: restoreIo,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(restoreCode, 0, restoreIo.errors.join('\n'));

    // 确认 --status 全部受管项 in-sync
    const statusIo = makeIo();
    const statusReport = runInstall({
      argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: statusIo,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(statusReport.items.length, 29);
    for (const item of statusReport.items) {
      assert.equal(item.state, 'in-sync', `预期 in-sync，实际 ${item.state}: ${item.id}`);
    }
    const restoredHooks = JSON.parse(
      fs.readFileSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json'), 'utf8'),
    );
    assert.match(restoredHooks['claude-mem'].SessionStart[0].command, /antigravity-hook-wrapper\.mjs/);
    assert.equal(
      fs.existsSync(path.join(fakeHome, '.claude-mem', 'workspaces', 'general', '.claude-mem-project')),
      true,
    );
    const restoredPrompt = fs.readFileSync(
      path.join(fakeHome, '.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'prompt.md'),
      'utf8',
    );
    assert.equal(/\{\{(?:HOME|NODE_BIN|BUN_BIN|CODEX_HOME)\}\}/.test(restoredPrompt), false);

    // 确认 --pull-from-home 与恢复前逐字节零 diff
    const pullIo = makeIo();
    const pullCode = runCli({
      argv: ['--pull-from-home'],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: pullIo,
      fs,
      now: FIXED_NOW,
      detectRuntimeBins: () => ({
        nodeBin: SAMPLE_NODE_BIN,
        bunBin: SAMPLE_BUN_BIN,
        bunDetected: true,
      }),
    });
    assert.equal(pullCode, 0, pullIo.errors.join('\n'));

    for (const [label, before, dir] of [
      ['codex', beforeRepoCodex, path.join(fakeRepo, 'codex')],
      ['antigravity', beforeRepoAg, path.join(fakeRepo, 'antigravity')],
      ['shared', beforeRepoShared, path.join(fakeRepo, 'shared')],
    ]) {
      const after = listTreeFiles(dir);
      assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${label} 文件列表应零变化`);
      for (const [rel, buf] of before) {
        assert.equal(
          after.get(rel).toString('utf8'),
          buf.toString('utf8'),
          `往返出现 diff: ${label}/${rel}`,
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('老机保留配置升级：保护本机态、清理遗留 12 条软链、保留 agent-tools、共用 skill 目录外备份并写入 ~/.agents/creatorframework.json', () => {
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    const agConfigDir = path.join(fakeHome, '.gemini', 'config');
    const pluginDir = path.join(agConfigDir, 'plugins', 'codex-migrated');
    const legacySkillsDir = path.join(pluginDir, 'skills');
    const agentSkillsDir = path.join(fakeHome, '.agents', 'skills');
    const claudeMemDir = path.join(fakeHome, '.claude-mem');

    fs.mkdirSync(legacySkillsDir, { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'agent-tools'), { recursive: true });
    fs.mkdirSync(claudeMemDir, { recursive: true });

    // 预置本机 config.json（含市场插件、sidecar、主机名与旧受管值）
    fs.writeFileSync(
      path.join(agConfigDir, 'config.json'),
      JSON.stringify(
        {
          plugins: {
            gdrive: { enabled: true, installedFrom: 'marketplace' },
            superpowers: { enabled: true, installedFrom: 'marketplace-v2' },
            'gemini-api': { enabled: true, installedFrom: 'marketplace-gemini' },
            'engram-memory': { enabled: false },
            'codex-migrated': { enabled: false },
          },
          sidecars: {
            'claude-mem-personal-distill': { projectId: 'local-proj-123', resolvedPermissions: ['allow'] },
          },
          userSettings: {
            remoteControlEnabled: true,
            remoteControlHostname: 'local-workstation-01',
            browserJsExecutionPolicy: 'BROWSER_JS_EXECUTION_POLICY_ASK',
            themeMode: 'THEME_MODE_DARK',
          },
        },
        null,
        2,
      ) + '\n',
    );

    // 预置本机 mcp_config.json（含 peekaboo）
    fs.writeFileSync(
      path.join(agConfigDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { peekaboo: { command: 'npx', args: ['-y', '@steipete/peekaboo'] } } }, null, 2) + '\n',
    );

    // 预置本机 hooks.json（含自定义组）
    fs.writeFileSync(
      path.join(agConfigDir, 'hooks.json'),
      JSON.stringify({ 'custom-user-hooks': { PreToolUse: [] } }, null, 2) + '\n',
    );

    // 预置本机 ~/.claude-mem/settings.json（含敏感密钥、设备 UUID、项目映射与旧受管键）
    const fakeSecret = 'FAKE_TEST_API_KEY_SECRET_999';
    const fakeOpenAiCompatSecret = 'FAKE_TEST_OPENAI_COMPAT_SECRET_888';
    const existingProjectEnvs = [{ name: 'projA', patterns: ['**/projA/**'], inherit: ['personal'] }];
    fs.writeFileSync(
      path.join(claudeMemDir, 'settings.json'),
      JSON.stringify(
        {
          CLAUDE_MEM_OPENAI_COMPAT_API_KEY: fakeOpenAiCompatSecret,
          CLAUDE_MEM_GEMINI_API_KEY: fakeSecret,
          CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: 'device-uuid-0001',
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify(existingProjectEnvs),
          CLAUDE_MEM_MODE: 'old-mode',
        },
        null,
        2,
      ) + '\n',
    );

    // 预置旧版自维护 skill 与 12 条遗留软链
    const oldRcr = path.join(agentSkillsDir, 'requesting-code-review');
    fs.mkdirSync(oldRcr, { recursive: true });
    fs.writeFileSync(path.join(oldRcr, 'SKILL.md'), 'old requesting-code-review\n');

    const linkNames = [
      'requesting-code-review',
      'cocos-editor-devtools',
      'cocos-preview-polyfills-recovery',
      'shuorenhua',
      'find-skills',
      'code-humanizer',
      'remove-ai-comments',
      'codebase-design',
      'domain-modeling',
      'grilling',
      'grill-with-docs',
      'writing-for-agents',
    ];
    for (const name of linkNames) {
      const targetDir = path.join(agentSkillsDir, name);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.symlinkSync(targetDir, path.join(legacySkillsDir, name), HOST === 'win32' ? 'junction' : 'dir');
    }

    // 预置非受管 agent-tools/keep.txt
    fs.writeFileSync(path.join(pluginDir, 'agent-tools', 'keep.txt'), 'keep me\n');

    const io = makeIo();
    const code = runCli({
      argv: ['--creatorframework-path', SAMPLE_CF_ROOT, '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(code, 0, io.errors.join('\n'));
    assert.equal(io.lines.join('\n').includes(fakeSecret), false, '日志绝不得泄露 API Key');
    assert.equal(io.lines.join('\n').includes(fakeOpenAiCompatSecret), false, '日志绝不得泄露 OpenAI Compatible API Key');
    assert.equal(io.lines.join('\n').includes('projA'), false, '日志绝不得泄露业务项目映射');

    // 验证本机态完整保留且受管键已更新
    const mergedConfig = JSON.parse(fs.readFileSync(path.join(agConfigDir, 'config.json'), 'utf8'));
    assert.equal(mergedConfig.plugins.gdrive.installedFrom, 'marketplace');
    assert.equal(mergedConfig.plugins.superpowers.installedFrom, 'marketplace-v2');
    assert.equal(mergedConfig.plugins['gemini-api'].installedFrom, 'marketplace-gemini');
    assert.equal(mergedConfig.plugins['gemini-api'].enabled, true);
    assert.equal(mergedConfig.plugins['engram-memory'].enabled, false);
    assert.equal(mergedConfig.sidecars['claude-mem-personal-distill'].projectId, 'local-proj-123');
    assert.equal(mergedConfig.userSettings.remoteControlHostname, 'local-workstation-01');
    assert.equal(mergedConfig.plugins['codex-migrated'].enabled, true);
    assert.equal(mergedConfig.userSettings.browserJsExecutionPolicy, 'BROWSER_JS_EXECUTION_POLICY_TURBO');
    assert.equal(mergedConfig.userSettings.themeMode, 'THEME_MODE_INHERIT');

    const mergedMcp = JSON.parse(fs.readFileSync(path.join(agConfigDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mergedMcp.mcpServers.peekaboo, { command: 'npx', args: ['-y', '@steipete/peekaboo'] });
    assert.ok(mergedMcp.mcpServers['claude-mem']);

    const mergedHooks = JSON.parse(fs.readFileSync(path.join(agConfigDir, 'hooks.json'), 'utf8'));
    assert.ok(mergedHooks['custom-user-hooks']);
    assert.ok(mergedHooks['claude-mem']);

    const mergedSettings = JSON.parse(fs.readFileSync(path.join(claudeMemDir, 'settings.json'), 'utf8'));
    assert.equal(mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY, fakeOpenAiCompatSecret);
    assert.equal(mergedSettings.CLAUDE_MEM_GEMINI_API_KEY, fakeSecret);
    assert.equal(mergedSettings.CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID, 'device-uuid-0001');
    assert.equal(typeof mergedSettings.CLAUDE_MEM_PROJECT_ENVIRONMENTS, 'string');
    assert.deepEqual(JSON.parse(mergedSettings.CLAUDE_MEM_PROJECT_ENVIRONMENTS), [
      ...existingProjectEnvs,
      {
        name: 'general',
        patterns: ['~/.claude-mem/workspaces/general/**'],
        inherit: ['personal'],
      },
    ]);
    assert.equal(mergedSettings.CLAUDE_MEM_PROVIDER, 'openai-compatible');
    assert.equal(mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_PRESET, 'custom');
    assert.equal(
      mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL,
      'http://localhost:10100/v1',
    );
    assert.equal(mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_MODEL, 'gpt-6.1-terra');
    assert.equal(mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_REASONING_EFFORT, 'medium');
    assert.equal(mergedSettings.CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE, '8');
    assert.equal(mergedSettings.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER, 'gemini');
    assert.equal(mergedSettings.CLAUDE_MEM_MODE, 'code--zh');

    // 验证遗留软链已清理且 ~/.agents/skills/ 与 agent-tools/keep.txt 均完好
    assert.equal(fs.existsSync(legacySkillsDir), false);
    assert.equal(fs.readFileSync(path.join(pluginDir, 'agent-tools', 'keep.txt'), 'utf8'), 'keep me\n');
    assert.equal(fs.existsSync(path.join(agentSkillsDir, 'shuorenhua')), true);

    // 验证共用 skill 备份在扫描目录之外，且 ~/.agents/skills/ 内无 .before-restore-*
    const skillsEntries = fs.readdirSync(agentSkillsDir);
    assert.equal(skillsEntries.some((n) => n.includes('.before-restore-')), false);
    const outOfBandBackups = fs.readdirSync(path.join(fakeHome, '.agents', '.restore-backups', 'skills'));
    assert.ok(outOfBandBackups.some((n) => n.startsWith('requesting-code-review.before-restore-')));

    // 验证 ~/.agents/creatorframework.json 已写，~/.codex/creatorframework.json 未创建
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fakeHome, '.agents', 'creatorframework.json'), 'utf8')).root,
      HOST === 'win32' ? path.win32.normalize(SAMPLE_CF_ROOT) : path.posix.normalize(SAMPLE_CF_ROOT),
    );
    assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'creatorframework.json')), false);

    // 验证重复 restore 幂等跳过，不产生多余备份
    const backupCountBefore = fs.readdirSync(agConfigDir).filter((n) => n.includes('.before-restore-')).length;
    const secondPlan = runInstall({
      argv: ['--creatorframework-path', SAMPLE_CF_ROOT, '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: makeIo(),
      fs,
      now: FIXED_NOW,
    });
    assert.ok(secondPlan.every((a) => a.type === 'skip'));
    const backupCountAfter = fs.readdirSync(agConfigDir).filter((n) => n.includes('.before-restore-')).length;
    assert.equal(backupCountAfter, backupCountBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('restore 侧 JSON 损坏或遗留 skills 混入真实文件均返回退出码 3 且零备份零写入', () => {
  const corruptTargets = [
    ['.gemini', 'config', 'config.json'],
    ['.gemini', 'config', 'skills.json'],
    ['.gemini', 'config', 'hooks.json'],
    ['.gemini', 'config', 'mcp_config.json'],
    ['.claude-mem', 'settings.json'],
  ];

  for (const relSegments of corruptTargets) {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const target = path.join(fakeHome, ...relSegments);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '{broken-json', 'utf8');

      const io = makeIo();
      const code = runCli({
        argv: ['--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io,
        fs,
        now: FIXED_NOW,
      });
      assert.equal(code, 3, `损坏 ${relSegments.join('/')} 应返回 3`);
      assert.equal(fs.existsSync(path.join(fakeHome, '.codex')), false, '失败前不得写入 .codex');
      assert.equal(fs.existsSync(path.join(fakeHome, '.agents')), false, '失败前不得写入 .agents');
      assert.equal(fs.readdirSync(path.dirname(target)).some((n) => n.includes('.before-restore-')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 遗留 codex-migrated/skills/ 混入真实文件 -> 退出码 3，零写入
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const legacyDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'codex-migrated', 'skills');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'real-file.md'), 'do not delete\n');

      const io = makeIo();
      const code = runCli({
        argv: ['--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io,
        fs,
        now: FIXED_NOW,
      });
      assert.equal(code, 3);
      assert.equal(fs.existsSync(path.join(fakeHome, '.codex')), false);
      assert.equal(fs.existsSync(path.join(legacyDir, 'real-file.md')), true);

      // --no-overwrite 时跳过遗留目录清理并提示
      const noOverwriteIo = makeIo();
      const noOverwriteCode = runCli({
        argv: ['--no-overwrite', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: noOverwriteIo,
        fs,
        now: FIXED_NOW,
      });
      assert.equal(noOverwriteCode, 0, noOverwriteIo.errors.join('\n'));
      assert.equal(fs.existsSync(path.join(legacyDir, 'real-file.md')), true);
      assert.match(noOverwriteIo.lines.join('\n'), /no-overwrite/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('pull 侧 5 份 JSON 损坏拦截（退出码 3 零写入）、缺键跳过与只读漂移诊断（零密钥泄露）', () => {
  const corruptPullFiles = [
    [['.gemini', 'config', 'hooks.json'], '{broken'],
    [['.gemini', 'config', 'hooks.json'], JSON.stringify({ 'claude-mem': null })],
    [['.gemini', 'config', 'hooks.json'], JSON.stringify({ 'claude-mem': [] })],
    [['.gemini', 'config', 'hooks.json'], JSON.stringify({ 'claude-mem': 'bad' })],
    [['.gemini', 'config', 'mcp_config.json'], '{broken'],
    [['.gemini', 'config', 'mcp_config.json'], JSON.stringify({ mcpServers: 'not-an-object' })],
    [['.gemini', 'config', 'mcp_config.json'], JSON.stringify({ mcpServers: { 'claude-mem': null } })],
    [['.gemini', 'config', 'mcp_config.json'], JSON.stringify({ mcpServers: { 'claude-mem': [] } })],
    [['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'sidecar.json'], '[]'],
    [['.gemini', 'config', 'config.json'], '{broken'],
    [['.claude-mem', 'settings.json'], '{broken'],
  ];

  for (const [segments, badContent] of corruptPullFiles) {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const geminiHome = path.join(fakeHome, '.gemini', 'GEMINI.md');
      fs.mkdirSync(path.dirname(geminiHome), { recursive: true });
      fs.writeFileSync(geminiHome, 'MODIFIED_BY_HOME\n');

      const badTarget = path.join(fakeHome, ...segments);
      fs.mkdirSync(path.dirname(badTarget), { recursive: true });
      fs.writeFileSync(badTarget, badContent, 'utf8');

      const origRepoGemini = fs.readFileSync(path.join(fakeRepo, 'antigravity', 'GEMINI.md'), 'utf8');
      const io = makeIo();
      const code = runCli({
        argv: ['--pull-from-home', '--target', 'antigravity'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io,
        fs,
        now: FIXED_NOW,
      });
      assert.equal(code, 3, `pull 损坏 ${segments.join('/')} 应返回 3`);
      assert.equal(
        fs.readFileSync(path.join(fakeRepo, 'antigravity', 'GEMINI.md'), 'utf8'),
        origRepoGemini,
        'pull 校验失败前不得写入仓库任何文件',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // hooks.json 缺 "claude-mem" / mcp_config.json 缺 mcpServers["claude-mem"] -> skip (source-missing) 且不覆盖仓库
  // 同时合法但有漂移的 config.json & settings.json 输出只读键名摘要，绝不打印密钥值且不覆写模板
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const agConfigDir = path.join(fakeHome, '.gemini', 'config');
      const claudeMemDir = path.join(fakeHome, '.claude-mem');
      fs.mkdirSync(agConfigDir, { recursive: true });
      fs.mkdirSync(claudeMemDir, { recursive: true });

      const origHooksRepo = fs.readFileSync(path.join(fakeRepo, 'antigravity', 'hooks.json'), 'utf8');
      const origMcpRepo = fs.readFileSync(path.join(fakeRepo, 'antigravity', 'mcp_config.json'), 'utf8');
      const origConfigTpl = fs.readFileSync(path.join(fakeRepo, 'antigravity', 'config.template.json'), 'utf8');
      const origSettingsTpl = fs.readFileSync(path.join(fakeRepo, 'antigravity', 'claude-mem', 'settings.template.json'), 'utf8');

      fs.writeFileSync(path.join(agConfigDir, 'hooks.json'), JSON.stringify({ other: {} }));
      fs.writeFileSync(path.join(agConfigDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { peekaboo: {} } }));

      const configTplObj = JSON.parse(origConfigTpl);
      configTplObj.plugins['gemini-api'] = { enabled: true, installedFrom: 'marketplace-gemini' };
      configTplObj.userSettings.browserJsExecutionPolicy = 'BROWSER_JS_EXECUTION_POLICY_ASK';
      configTplObj.userSettings.themeMode = 'THEME_MODE_DARK';
      configTplObj.userSettings.unclassifiedNewKey = 'secret-or-local';
      fs.writeFileSync(path.join(agConfigDir, 'config.json'), JSON.stringify(configTplObj, null, 2));

      const settingsTplObj = JSON.parse(origSettingsTpl);
      settingsTplObj.CLAUDE_MEM_MODE = 'code--en';
      settingsTplObj.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = 'SUPER_SECRET_OPENAI_COMPAT_67890';
      settingsTplObj.CLAUDE_MEM_GEMINI_API_KEY = 'SUPER_SECRET_KEY_12345';
      settingsTplObj.CLAUDE_MEM_PROJECT_ENVIRONMENTS = JSON.stringify([
        { name: 'projSecretName', patterns: ['**/projSecretName/**'], inherit: ['personal'] },
      ]);
      fs.writeFileSync(path.join(claudeMemDir, 'settings.json'), JSON.stringify(settingsTplObj, null, 2));

      const io = makeIo();
      const plan = runInstall({
        argv: ['--pull-from-home', '--target', 'antigravity'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io,
        fs,
        now: FIXED_NOW,
      });

      const hooksSkip = plan.find((a) => a.target.endsWith('/antigravity/hooks.json'));
      const mcpSkip = plan.find((a) => a.target.endsWith('/antigravity/mcp_config.json'));
      assert.equal(hooksSkip.type, 'skip');
      assert.equal(hooksSkip.reason, 'source-missing');
      assert.equal(mcpSkip.type, 'skip');
      assert.equal(mcpSkip.reason, 'source-missing');

      assert.equal(fs.readFileSync(path.join(fakeRepo, 'antigravity', 'hooks.json'), 'utf8'), origHooksRepo);
      assert.equal(fs.readFileSync(path.join(fakeRepo, 'antigravity', 'mcp_config.json'), 'utf8'), origMcpRepo);
      assert.equal(fs.readFileSync(path.join(fakeRepo, 'antigravity', 'config.template.json'), 'utf8'), origConfigTpl);
      assert.equal(fs.readFileSync(path.join(fakeRepo, 'antigravity', 'claude-mem', 'settings.template.json'), 'utf8'), origSettingsTpl);

      const output = io.lines.join('\n');
      assert.match(output, /受管键差异=\[[^\]]*userSettings\.browserJsExecutionPolicy[^\]]*\]/);
      assert.match(output, /userSettings\.themeMode/);
      assert.match(output, /userSettings\.unclassifiedNewKey/);
      assert.equal(output.includes('plugins.gemini-api'), false);
      assert.match(output, /CLAUDE_MEM_MODE/);
      assert.equal(output.includes('CLAUDE_MEM_PROJECT_ENVIRONMENTS'), false);
      assert.equal(output.includes('projSecretName'), false);
      assert.equal(output.includes('SUPER_SECRET_KEY_12345'), false);
      assert.equal(output.includes('SUPER_SECRET_OPENAI_COMPAT_67890'), false);
      assert.equal(output.includes('CLAUDE_MEM_GEMINI_API_KEY'), false);
      assert.equal(output.includes('CLAUDE_MEM_OPENAI_COMPAT_API_KEY'), false);

      // 对照：同一缺 general 的 settings.json 在 --status 下应准确检出 CLAUDE_MEM_PROJECT_ENVIRONMENTS 差异且零泄密
      const statusIo = makeIo();
      const statusReport = runInstall({
        argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: statusIo,
        fs,
        now: FIXED_NOW,
      });
      const configStatus = statusReport.items.find((i) => i.id === 'antigravity:config.json');
      assert.equal(configStatus.state, 'diff');
      assert.deepEqual(configStatus.changedKeys.sort(), [
        'userSettings.browserJsExecutionPolicy',
        'userSettings.themeMode',
      ]);
      const settingsStatus = statusReport.items.find((i) => i.id === 'antigravity:claude-mem/settings.json');
      assert.equal(settingsStatus.state, 'diff');
      assert.deepEqual(settingsStatus.changedKeys.sort(), ['CLAUDE_MEM_MODE', 'CLAUDE_MEM_PROJECT_ENVIRONMENTS']);
      assert.equal(statusIo.lines.join('\n').includes('projSecretName'), false);
      assert.equal(statusIo.lines.join('\n').includes('SUPER_SECRET_KEY_12345'), false);
      assert.equal(statusIo.lines.join('\n').includes('SUPER_SECRET_OPENAI_COMPAT_67890'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('--status 专项：非 Git 目录与未提交新文件优雅降级 file: mtime、遗留冲突返回 0、损坏 JSON 返回 3', () => {
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    // 1. 非 Git 目录降级输出 file:
    const nonGitIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: nonGitIo,
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.match(nonGitIo.lines.join('\n'), /file:/);
    assert.doesNotMatch(nonGitIo.lines.join('\n'), /git:/);

    // 2. Git 仓库中已提交文件用 git:，未提交新文件（git log 返回空 stdout）降级 file:
    const gitCfg = path.join(root, 'empty.gitconfig');
    fs.writeFileSync(gitCfg, '');
    const gitEnv = cleanGitEnv(gitCfg);
    execFileSync('git', ['init', '-q'], { cwd: fakeRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: fakeRepo, env: gitEnv });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: fakeRepo, env: gitEnv });
    execFileSync('git', ['add', 'codex', 'shared'], { cwd: fakeRepo, env: gitEnv });
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: fakeRepo, env: gitEnv });

    const mixedReport = runInstall({
      argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: makeIo(),
      fs,
      now: FIXED_NOW,
    });
    const codexAgentsItem = mixedReport.items.find((i) => i.id === 'codex:AGENTS.md');
    const untrackedAgItem = mixedReport.items.find((i) => i.id === 'antigravity:GEMINI.md');
    assert.equal(codexAgentsItem.repoTime?.source, 'git');
    assert.equal(untrackedAgItem.repoTime?.source, 'file');

    // 3. 遗留 skills/ 冲突在 --status 中输出 conflict 行并返回 0
    const legacyDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'codex-migrated', 'skills');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'real.md'), 'conflict\n');
    const conflictIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: conflictIo,
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.match(conflictIo.lines.join('\n'), /conflict/);

    // 4. 本机 JSON 损坏（含 sidecar.json）-> --status 返回退出码 3
    const sidecarPath = path.join(fakeHome, '.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'sidecar.json');
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(sidecarPath, '{corrupt-sidecar', 'utf8');
    assert.equal(
      runCli({
        argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      }),
      3,
    );
    fs.rmSync(sidecarPath);

    const cfgPath = path.join(fakeHome, '.gemini', 'config', 'config.json');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, '{corrupt', 'utf8');
    const corruptIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--status', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: corruptIo,
        fs,
        now: FIXED_NOW,
      }),
      3,
    );

    // 5. --status --target codex 不检查遗留软链，也不应误输出 legacy-symlinks: none
    const codexStatusIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--status', '--target', 'codex'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: codexStatusIo,
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.doesNotMatch(codexStatusIo.lines.join('\n'), /legacy-symlinks/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('单端隔离：--target codex 不创建 .gemini/.claude-mem 且跳过 runtime 探测；--target antigravity 不创建 .codex', () => {
  // codex-only
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      let detectCalled = 0;
      const code = runCli({
        argv: ['--target', 'codex'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
        detectRuntimeBins: () => {
          detectCalled += 1;
          return {};
        },
      });
      assert.equal(code, 0);
      assert.equal(detectCalled, 0, '--target codex 不应触发 runtime 探测');
      assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'AGENTS.md')), true);
      for (const skill of SHARED_SKILLS) {
        assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', skill, 'SKILL.md')), true);
      }
      assert.equal(fs.existsSync(path.join(fakeHome, '.gemini')), false);
      assert.equal(fs.existsSync(path.join(fakeHome, '.claude-mem')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // antigravity-only
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const code = runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      });
      assert.equal(code, 0);
      assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'GEMINI.md')), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.claude-mem', 'settings.json')), true);
      for (const skill of SHARED_SKILLS) {
        assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'skills', skill, 'SKILL.md')), true);
      }
      assert.equal(fs.existsSync(path.join(fakeHome, '.codex')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 验证错误类型已从 install-core 导出
  assert.equal(new ConfigMergeError('x').exitCode, 3);
  assert.equal(new LegacyMigrationError('x').exitCode, 3);
  const intent = buildInstallIntent({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    args: parseCliArgs(['--target', 'antigravity']),
  });
  assert.equal(intent.target, 'antigravity');

  // 受控 JSON 条目在缺少 sources.raw 时禁止穿透降级为整文件覆盖
  assert.throws(
    () => resolveFilePlan(intent, { timestamp: '20261204120000000', paths: {} }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
});

test('边界保护：源类型错位 fail-fast 返回 3 零写入；悬空软链目标可安全跳过或替换而不穿透外部文件', () => {
  // 1. pull 侧源端目录项实际是普通文件 -> 返回退出码 3 且不删仓库原有目录
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const codexHome = path.join(fakeHome, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'agents'), 'not a directory\n', 'utf8');

      const origReviewer = fs.readFileSync(path.join(fakeRepo, 'codex', 'agents', 'reviewer.toml'), 'utf8');
      const code = runCli({
        argv: ['--pull-from-home', '--target', 'codex'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      });
      assert.equal(code, 3);
      assert.equal(fs.readFileSync(path.join(fakeRepo, 'codex', 'agents', 'reviewer.toml'), 'utf8'), origReviewer);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. 悬空软链目标：--no-overwrite 识别并跳过；restore 备份悬空软链并安全写入且不穿透外部路径
  if (HOST !== 'win32') {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const codexHome = path.join(fakeHome, '.codex');
      const outsidePath = path.join(root, 'outside-do-not-create.md');
      fs.mkdirSync(codexHome, { recursive: true });
      const targetAgents = path.join(codexHome, 'AGENTS.md');
      fs.symlinkSync(outsidePath, targetAgents);

      // --no-overwrite 跳过悬空软链，不穿透写入 outsidePath
      assert.equal(
        runCli({
          argv: ['--target', 'codex', '--no-overwrite'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: makeIo(),
          fs,
          now: FIXED_NOW,
        }),
        0,
      );
      assert.equal(fs.existsSync(outsidePath), false);
      assert.equal(fs.lstatSync(targetAgents).isSymbolicLink(), true);

      // 正常 restore 移走悬空软链为备份并写入新文件，不创建 outsidePath
      assert.equal(
        runCli({
          argv: ['--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: makeIo(),
          fs,
          now: FIXED_NOW,
        }),
        0,
      );
      assert.equal(fs.existsSync(outsidePath), false);
      assert.equal(fs.lstatSync(targetAgents).isFile(), true);
      assert.equal(fs.readdirSync(codexHome).some((n) => n.startsWith('AGENTS.md.before-restore-')), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('.gitattributes 锁定文本 LF 行尾，且 CRLF JSON 模板经 restore -> pull 归一后二次往返零 diff', () => {
  const gitattributes = fs.readFileSync(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
  assert.match(gitattributes, /^\*\s+text=auto\s+eol=lf$/m);

  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    const jsonTemplates = [
      path.join('antigravity', 'hooks.json'),
      path.join('antigravity', 'mcp_config.json'),
      path.join('antigravity', 'sidecars', 'claude-mem-personal-distill', 'sidecar.json'),
    ];
    for (const rel of jsonTemplates) {
      const full = path.join(fakeRepo, rel);
      const lf = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      fs.writeFileSync(full, lf.replace(/\n/g, '\r\n'), 'utf8');
    }

    const detectBins = () => ({
      nodeBin: SAMPLE_NODE_BIN,
      bunBin: SAMPLE_BUN_BIN,
      bunDetected: true,
    });

    // 首次 restore -> pull 将 CRLF 模板无损归一为标准 LF JSON
    assert.equal(
      runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.equal(
      runCli({
        argv: ['--pull-from-home', '--target', 'antigravity'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
        detectRuntimeBins: detectBins,
      }),
      0,
    );

    const normalized = new Map();
    for (const rel of jsonTemplates) {
      const text = fs.readFileSync(path.join(fakeRepo, rel), 'utf8');
      assert.equal(text.includes('\r\n'), false, `归一后不应残留 CRLF: ${rel}`);
      assert.doesNotThrow(() => JSON.parse(text), `归一后 JSON 应合法: ${rel}`);
      normalized.set(rel, text);
    }

    // 二次 restore -> pull 逐字节零 diff
    assert.equal(
      runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.equal(
      runCli({
        argv: ['--pull-from-home', '--target', 'antigravity'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
        detectRuntimeBins: detectBins,
      }),
      0,
    );
    for (const rel of jsonTemplates) {
      assert.equal(fs.readFileSync(path.join(fakeRepo, rel), 'utf8'), normalized.get(rel));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('祖先目录被常规文件占位（ENOTDIR）与受管目录内符号链接均以退出码 3 拦截且零写入', () => {
  // 1. ~/.agents/skills 本身为常规文件 -> --status 与 restore 均以退出码 3 拦截
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const agentsDir = path.join(fakeHome, '.agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(path.join(agentsDir, 'skills'), 'not-a-directory', 'utf8');

      const statusIo = makeIo();
      assert.equal(
        runCli({
          argv: ['--status', '--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: statusIo,
          fs,
          now: FIXED_NOW,
        }),
        3,
      );
      assert.match(statusIo.errors.join('\n'), /配置校验失败/);

      if (HOST !== 'win32') {
        const restoreIo = makeIo();
        assert.equal(
          runCli({
            argv: ['--target', 'codex'],
            platform: HOST,
            homeDir: fakeHome,
            repoRoot: fakeRepo,
            io: restoreIo,
            fs,
            now: FIXED_NOW,
          }),
          3,
        );
        assert.equal(fs.existsSync(path.join(fakeHome, '.codex')), false, 'ENOTDIR 拦截后不得写入目标');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. 受管目录内部包含符号链接（Windows 用 junction）-> restore / --status / --pull-from-home 均返回 3 且零写入
  {
    const { root, fakeRepo, fakeHome } = makeTempFixture();
    try {
      const outsideDir = path.join(root, 'outside-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside', 'utf8');

      const repoSkillLink = path.join(fakeRepo, 'shared', 'skills', 'requesting-code-review', 'linked-sub');
      fs.symlinkSync(outsideDir, repoSkillLink, HOST === 'win32' ? 'junction' : 'dir');

      const restoreIo = makeIo();
      assert.equal(
        runCli({
          argv: ['--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: restoreIo,
          fs,
          now: FIXED_NOW,
        }),
        3,
      );
      assert.match(restoreIo.errors.join('\n'), /符号链接/);
      assert.equal(fs.existsSync(path.join(fakeHome, '.codex')), false, '受管目录含软链时不得执行任何写入');

      const statusIo = makeIo();
      assert.equal(
        runCli({
          argv: ['--status', '--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: statusIo,
          fs,
          now: FIXED_NOW,
        }),
        3,
      );

      // 移除 repo 软链并正常恢复后，在 home 受管目录注入软链 -> --pull-from-home 返回 3 且不改写仓库
      if (HOST === 'win32') {
        fs.rmdirSync(repoSkillLink);
      } else {
        fs.unlinkSync(repoSkillLink);
      }
      assert.equal(
        runCli({
          argv: ['--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: makeIo(),
          fs,
          now: FIXED_NOW,
        }),
        0,
      );
      const homeSkillLink = path.join(fakeHome, '.agents', 'skills', 'requesting-code-review', 'linked-sub');
      fs.symlinkSync(outsideDir, homeSkillLink, HOST === 'win32' ? 'junction' : 'dir');

      const pullIo = makeIo();
      assert.equal(
        runCli({
          argv: ['--pull-from-home', '--target', 'codex'],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: pullIo,
          fs,
          now: FIXED_NOW,
        }),
        3,
      );
      assert.match(pullIo.errors.join('\n'), /符号链接/);
      assert.equal(fs.existsSync(repoSkillLink), false, 'pull 拦截后仓库目录不得被写入软链');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('claude-mem settings.template.json 36 键与 CLAUDE_MEM_OPENAI_COMPAT_API_KEY 排除保护', () => {
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    const tplPath = path.join(fakeRepo, 'antigravity', 'claude-mem', 'settings.template.json');
    const tpl = JSON.parse(fs.readFileSync(tplPath, 'utf8'));
    assert.equal(Object.keys(tpl).length, 36);
    assert.equal(tpl.CLAUDE_MEM_PROVIDER, 'openai-compatible');
    assert.equal(Object.hasOwn(tpl, 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY'), false);

    // 先完整恢复，再向本机 settings.json 填入 CLAUDE_MEM_OPENAI_COMPAT_API_KEY
    assert.equal(
      runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      }),
      0,
    );

    const liveSettingsPath = path.join(fakeHome, '.claude-mem', 'settings.json');
    const liveSettings = JSON.parse(fs.readFileSync(liveSettingsPath, 'utf8'));
    const secretVal = 'LOCAL_OPENAI_COMPAT_KEY_KEEP_ME';
    liveSettings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = secretVal;
    fs.writeFileSync(liveSettingsPath, JSON.stringify(liveSettings, null, 2) + '\n', 'utf8');

    // --status 应保持 in-sync，且 prerequisites 识别为已配置
    const statusIo = makeIo();
    const report = runInstall({
      argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: statusIo,
      fs,
      now: FIXED_NOW,
    });
    const settingsItem = report.items.find((i) => i.id === 'antigravity:claude-mem/settings.json');
    assert.equal(settingsItem.state, 'in-sync');
    assert.equal(report.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY');
    assert.equal(report.prerequisites.claudeMemApiKeyConfigured, true);
    assert.equal(statusIo.lines.join('\n').includes(secretVal), false);

    // --pull-from-home 不报漂移、不覆写模板且不泄露密钥
    const origTplRaw = fs.readFileSync(tplPath, 'utf8');
    const pullIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--pull-from-home', '--target', 'antigravity'],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: pullIo,
        fs,
        now: FIXED_NOW,
        detectRuntimeBins: () => ({ nodeBin: SAMPLE_NODE_BIN, bunBin: SAMPLE_BUN_BIN, bunDetected: true }),
      }),
      0,
    );
    const pullOut = pullIo.lines.join('\n');
    assert.match(pullOut, /\[drift\] antigravity:claude-mem\/settings\.json.*无漂移/);
    assert.equal(pullOut.includes('CLAUDE_MEM_OPENAI_COMPAT_API_KEY'), false);
    assert.equal(pullOut.includes(secretVal), false);
    assert.equal(fs.readFileSync(tplPath, 'utf8'), origTplRaw);

    // 再次 restore 幂等跳过且保留原密钥值
    const secondPlan = runInstall({
      argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: makeIo(),
      fs,
      now: FIXED_NOW,
    });
    const settingsAction = secondPlan.find((a) => a.target === liveSettingsPath.replaceAll('\\', '/'));
    assert.equal(settingsAction.type, 'skip');
    assert.equal(JSON.parse(fs.readFileSync(liveSettingsPath, 'utf8')).CLAUDE_MEM_OPENAI_COMPAT_API_KEY, secretVal);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('provider-aware prerequisites：按 CLAUDE_MEM_PROVIDER 切换 API Key 检查与状态/恢复引导', () => {
  const { root, fakeRepo, fakeHome } = makeTempFixture();
  try {
    const settingsPath = path.join(fakeHome, '.claude-mem', 'settings.json');

    // 1. settings.json 不存在：--status 与 --dry-run 默认按模板检查 CLAUDE_MEM_OPENAI_COMPAT_API_KEY
    const emptyStatusIo = makeIo();
    const emptyStatus = runInstall({
      argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: emptyStatusIo,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(emptyStatus.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY');
    assert.equal(emptyStatus.prerequisites.claudeMemApiKeyConfigured, false);
    assert.match(emptyStatusIo.lines.join('\n'), /CLAUDE_MEM_OPENAI_COMPAT_API_KEY=missing/);

    const dryRunIo = makeIo();
    runInstall({
      argv: ['--target', 'antigravity', '--dry-run', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: dryRunIo,
      fs,
      now: FIXED_NOW,
    });
    assert.match(
      dryRunIo.lines.join('\n'),
      /尚未配置 CLAUDE_MEM_OPENAI_COMPAT_API_KEY，请在完成恢复后手工填入/,
    );
    assert.equal(fs.existsSync(settingsPath), false, 'dry-run 不应创建 settings.json');

    // 2. CLAUDE_MEM_PROVIDER 为 gemini：检查 CLAUDE_MEM_GEMINI_API_KEY（缺失与已配）
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: 'gemini',
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'unused-when-gemini',
      }) + '\n',
      'utf8',
    );
    const geminiMissingIo = makeIo();
    const geminiMissing = runInstall({
      argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: geminiMissingIo,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(geminiMissing.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_GEMINI_API_KEY');
    assert.equal(geminiMissing.prerequisites.claudeMemApiKeyConfigured, false);
    assert.match(geminiMissingIo.lines.join('\n'), /CLAUDE_MEM_GEMINI_API_KEY=missing/);

    // --no-overwrite 保留本机 gemini 配置，post-restore 引导应提示 CLAUDE_MEM_GEMINI_API_KEY
    const noOverwriteIo = makeIo();
    runInstall({
      argv: ['--target', 'antigravity', '--no-overwrite', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: noOverwriteIo,
      fs,
      now: FIXED_NOW,
    });
    assert.match(noOverwriteIo.lines.join('\n'), /尚未配置 CLAUDE_MEM_GEMINI_API_KEY/);

    // 填入 CLAUDE_MEM_GEMINI_API_KEY 后 --status 报告已配置
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: 'gemini',
        CLAUDE_MEM_GEMINI_API_KEY: 'fake-gemini-key',
      }) + '\n',
      'utf8',
    );
    const geminiOkIo = makeIo();
    const geminiOk = runInstall({
      argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: geminiOkIo,
      fs,
      now: FIXED_NOW,
    });
    assert.equal(geminiOk.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_GEMINI_API_KEY');
    assert.equal(geminiOk.prerequisites.claudeMemApiKeyConfigured, true);
    assert.match(geminiOkIo.lines.join('\n'), /CLAUDE_MEM_GEMINI_API_KEY=configured/);

    // 3. 未设置/未知/原型键名 provider 的回退，以及空白密钥与损坏/非对象 settings.json 容错
    for (const settingsObj of [
      { CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-default-key' },
      { CLAUDE_MEM_PROVIDER: 'custom-other', CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-default-key' },
      { CLAUDE_MEM_PROVIDER: 'constructor', CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-default-key' },
      { CLAUDE_MEM_PROVIDER: '__proto__', CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-default-key' },
    ]) {
      fs.writeFileSync(settingsPath, JSON.stringify(settingsObj) + '\n', 'utf8');
      const fallbackStatus = runInstall({
        argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      });
      assert.equal(fallbackStatus.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY');
      assert.equal(fallbackStatus.prerequisites.claudeMemApiKeyConfigured, true);
    }

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: 'openai-compatible',
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: '   ',
      }) + '\n',
      'utf8',
    );
    const blankKeyStatus = runInstall({
      argv: ['--status', '--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
      platform: HOST,
      homeDir: fakeHome,
      repoRoot: fakeRepo,
      io: makeIo(),
      fs,
      now: FIXED_NOW,
    });
    assert.equal(blankKeyStatus.prerequisites.claudeMemApiKeyName, 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY');
    assert.equal(blankKeyStatus.prerequisites.claudeMemApiKeyConfigured, false);

    for (const badContent of ['{bad json', '[]\n', 'null\n']) {
      fs.writeFileSync(settingsPath, badContent, 'utf8');
      const noOverwriteIo = makeIo();
      assert.equal(
        runCli({
          argv: ['--target', 'antigravity', '--no-overwrite', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
          platform: HOST,
          homeDir: fakeHome,
          repoRoot: fakeRepo,
          io: noOverwriteIo,
          fs,
          now: FIXED_NOW,
        }),
        0,
      );
      assert.match(noOverwriteIo.lines.join('\n'), /尚未配置 CLAUDE_MEM_OPENAI_COMPAT_API_KEY/);
    }

    // 4. 真实 restore 将 CLAUDE_MEM_PROVIDER 切为模板默认 openai-compatible：
    // 若仅配了 CLAUDE_MEM_GEMINI_API_KEY，恢复后应提示补填 CLAUDE_MEM_OPENAI_COMPAT_API_KEY
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: 'gemini',
        CLAUDE_MEM_GEMINI_API_KEY: 'fake-gemini-key',
      }) + '\n',
      'utf8',
    );
    const restoreIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: restoreIo,
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.match(restoreIo.lines.join('\n'), /尚未配置 CLAUDE_MEM_OPENAI_COMPAT_API_KEY/);

    // 填入 CLAUDE_MEM_OPENAI_COMPAT_API_KEY 后再次 restore，不再输出缺失提示
    const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    restored.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = 'fake-openai-compat-key';
    fs.writeFileSync(settingsPath, JSON.stringify(restored, null, 2) + '\n', 'utf8');
    const configuredRestoreIo = makeIo();
    assert.equal(
      runCli({
        argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
        platform: HOST,
        homeDir: fakeHome,
        repoRoot: fakeRepo,
        io: configuredRestoreIo,
        fs,
        now: FIXED_NOW,
      }),
      0,
    );
    assert.doesNotMatch(configuredRestoreIo.lines.join('\n'), /尚未配置/);

    // 5. printStatusReport 直接调用时按 claudeMemApiKeyName 输出，缺省回退默认键名
    const directIo = makeIo();
    printStatusReport(
      {
        items: [],
        prerequisites: {
          bunDetected: true,
          thedotmackInstalled: true,
          claudeMemApiKeyConfigured: false,
        },
      },
      directIo,
    );
    assert.match(directIo.lines.join('\n'), /CLAUDE_MEM_OPENAI_COMPAT_API_KEY=missing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
