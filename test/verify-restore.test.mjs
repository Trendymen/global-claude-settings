import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../src/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-restore.mjs');
const HOST = process.platform === 'win32' ? 'win32' : 'darwin';
const FIXED_NOW = () => new Date('2026-12-04T12:00:00.000Z');
const SAMPLE_NODE_BIN = HOST === 'win32' ? 'C:\\Volta\\bin\\node.exe' : '/opt/volta/bin/node';
const SAMPLE_BUN_BIN = HOST === 'win32' ? 'C:\\Users\\Alice\\.bun\\bin\\bun.exe' : '/opt/bun/bin/bun';

const AGENT_FILES = ['architect.toml', 'explorer.toml', 'general.toml', 'reviewer.toml'];

const HOOK_FILES = [
  'ask-user-question-validator.mjs',
  'creatorframework-agents-reminder.mjs',
  'creatorframework-post-tool-tracker.mjs',
  'creatorframework-pre-tool-guard.mjs',
  'creatorframework-root.mjs',
  'creatorframework-rule-sync-reminder.mjs',
  'creatorframework-tscheck-reminder.mjs',
  'enforce-plain-comments.mjs',
  'no-chrome-bring-to-front.mjs',
  'prefer-node-script.mjs',
  'safe-git-grep.mjs',
  'session-compaction-reinject.mjs',
  'session-context-guard.mjs',
  'stop-guard.mjs',
  'subagent-review-tracker.mjs',
  'superpowers-document-review-reminder.mjs',
  'superpowers-reminder.mjs',
];

const HOOK_LIB_FILES = ['compaction-guard.mjs', 'hook-utils.mjs'];

const LEGACY_CODEX_CONFIG_FIXTURE = [
  'model = "gpt-6.2-sol"',
  '',
  '[model_providers.custom]',
  'name = "LocalCustom"',
  'base_url = "https://ci.example/v1"',
  'wire_api = "responses"',
  '',
  '[features]',
  'hooks = false',
  '',
  '[projects."/ci/kept-project"]',
  'trust_level = "trusted"',
  '',
  '[hooks.state."ci:key"]',
  'trusted = true',
  '',
  '[mcp_servers.chrome-devtools]',
  'type = "stdio"',
  'command = "npx"',
  'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics", "--workspace=/"]',
  '',
  '[mcp_servers.node_repl]',
  'type = "stdio"',
  'command = "node"',
  'args = ["repl.js"]',
  '',
].join('\n');

const CLEAN_ENV_KEYS = [
  'CODEX_HOME',
  'VERIFY_TARGET',
  'VERIFY_HOME',
  'ANTIGRAVITY_HOME',
  'CLAUDE_MEM_HOME',
  'VERIFY_CREATORFRAMEWORK_ROOT',
  'VERIFY_EXPECT_BACKUP',
  'VERIFY_EXPECT_PRESERVED_CONFIG',
  'VERIFY_EXPECT_SKILL_BACKUP',
];

function makeIo() {
  return { log: () => {}, error: () => {} };
}

function makeCodexHome({ withBackup = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-restore-fixture-'));
  const codexHome = path.join(root, '.codex');
  fs.mkdirSync(path.join(codexHome, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(codexHome, 'hooks', 'lib'), { recursive: true });
  const hooksPrefix = 'node "' + codexHome.replaceAll('\\', '/') + '/hooks/';
  fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'agents\n');
  fs.writeFileSync(path.join(codexHome, 'config.toml'), hooksPrefix + 'prefer-node-script.mjs"\n');
  for (const name of AGENT_FILES) fs.writeFileSync(path.join(codexHome, 'agents', name), '');
  for (const name of HOOK_FILES) fs.writeFileSync(path.join(codexHome, 'hooks', name), '');
  for (const name of HOOK_LIB_FILES) fs.writeFileSync(path.join(codexHome, 'hooks', 'lib', name), '');
  if (withBackup) fs.mkdirSync(path.join(codexHome, 'AGENTS.md.before-restore-20260819000000000-1'));
  return { root, codexHome };
}

function runVerify(env = {}) {
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (CLEAN_ENV_KEYS.some((target) => target.toLowerCase() === key.toLowerCase())) {
      delete baseEnv[key];
    }
  }
  return spawnSync(process.execPath, [VERIFY_SCRIPT], {
    encoding: 'utf8',
    env: { ...baseEnv, ...env },
  });
}

test('旧兼容用法（仅传 CODEX_HOME）：校验顶层 4 项、17 hook 与 lib、容忍杂物且拒绝 CODEX_HOME/creatorframework.json 与 skills', () => {
  const fixture = makeCodexHome();
  try {
    fs.writeFileSync(path.join(fixture.codexHome, '.DS_Store'), '');
    fs.writeFileSync(path.join(fixture.codexHome, 'hooks', 'Thumbs.db'), '');
    const ok = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(ok.status, 0, ok.stderr);

    // 正向拒绝 CODEX_HOME/creatorframework.json
    fs.writeFileSync(path.join(fixture.codexHome, 'creatorframework.json'), '{"root":"/tmp/cf"}\n');
    const withOldCf = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(withOldCf.status, 1);
    fs.rmSync(path.join(fixture.codexHome, 'creatorframework.json'));

    // 正向拒绝 CODEX_HOME/skills
    fs.mkdirSync(path.join(fixture.codexHome, 'skills'));
    const withSkills = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(withSkills.status, 1);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('hooks 基线漂移与 config.toml / AGENTS.md 残留占位符均被拦截', () => {
  const fixture = makeCodexHome();
  try {
    fs.rmSync(path.join(fixture.codexHome, 'hooks', 'prefer-node-script.mjs'));
    const drift = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(drift.status, 1);
    assert.match(drift.stderr + drift.stdout, /基线清单不符/);
    fs.writeFileSync(path.join(fixture.codexHome, 'hooks', 'prefer-node-script.mjs'), '');

    // 删除 hooks/lib/hook-utils.mjs 或 compaction-guard.mjs 应被拦截
    for (const libName of HOOK_LIB_FILES) {
      const libPath = path.join(fixture.codexHome, 'hooks', 'lib', libName);
      fs.rmSync(libPath);
      const missingLib = runVerify({ CODEX_HOME: fixture.codexHome });
      assert.equal(missingLib.status, 1, `缺少 hooks/lib/${libName} 应返回退出码 1`);
      fs.writeFileSync(libPath, '');
    }

    fs.writeFileSync(
      path.join(fixture.codexHome, 'config.toml'),
      `command = 'node "{{CODEX_HOME}}/hooks/a.mjs"'\n`,
    );
    const placeholder = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(placeholder.status, 1);
    assert.match(placeholder.stderr + placeholder.stdout, /占位符/);

    // 恢复 config.toml 后，向 AGENTS.md 注入 {{HOME}} 残留占位符也应被拦截
    const hooksPrefix = 'node "' + fixture.codexHome.replaceAll('\\', '/') + '/hooks/';
    fs.writeFileSync(path.join(fixture.codexHome, 'config.toml'), hooksPrefix + 'prefer-node-script.mjs"\n');
    fs.writeFileSync(path.join(fixture.codexHome, 'AGENTS.md'), 'path: {{HOME}}/.agents/skills\n');
    const agentsPlaceholder = runVerify({ CODEX_HOME: fixture.codexHome });
    assert.equal(agentsPlaceholder.status, 1);
    assert.match(agentsPlaceholder.stderr + agentsPlaceholder.stdout, /占位符/);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('VERIFY_TARGET=codex 传 VERIFY_CREATORFRAMEWORK_ROOT 缺 VERIFY_HOME 返回退出码 2，补传后校验 ~/.agents/creatorframework.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-codex-cf-'));
  try {
    const homeDir = path.join(root, 'home');
    const cfRoot = path.join(root, 'CreatorFramework');
    assert.equal(
      runCli({
        argv: ['--target', 'codex', '--creatorframework-path', cfRoot],
        platform: HOST,
        homeDir,
        repoRoot: REPO_ROOT,
        io: makeIo(),
        fs,
        now: FIXED_NOW,
      }),
      0,
    );

    // 缺少 VERIFY_HOME -> 退出码 2（不猜测 path.dirname(CODEX_HOME)）
    const missingVerifyHome = runVerify({
      VERIFY_TARGET: 'codex',
      CODEX_HOME: path.join(homeDir, '.codex'),
      VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
    });
    assert.equal(missingVerifyHome.status, 2);

    // 补传 VERIFY_HOME -> 校验 ~/.agents/creatorframework.json 通过
    const matched = runVerify({
      VERIFY_TARGET: 'codex',
      VERIFY_HOME: homeDir,
      VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
    });
    assert.equal(matched.status, 0, matched.stderr);

    // 未传 VERIFY_CREATORFRAMEWORK_ROOT 但文件存在 -> 失败
    const unexpected = runVerify({
      VERIFY_TARGET: 'codex',
      VERIFY_HOME: homeDir,
    });
    assert.equal(unexpected.status, 1);

    // root 不匹配与相对路径 "." -> 均失败
    const mismatched = runVerify({
      VERIFY_TARGET: 'codex',
      VERIFY_HOME: homeDir,
      VERIFY_CREATORFRAMEWORK_ROOT: path.join(root, 'OtherCF'),
    });
    assert.equal(mismatched.status, 1);

    fs.writeFileSync(path.join(homeDir, '.agents', 'creatorframework.json'), JSON.stringify({ root: '.' }));
    const relativeCf = runVerify({
      VERIFY_TARGET: 'codex',
      VERIFY_HOME: homeDir,
      VERIFY_CREATORFRAMEWORK_ROOT: process.cwd(),
    });
    assert.equal(relativeCf.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('VERIFY_TARGET=antigravity（无需 CODEX_HOME）与 VERIFY_TARGET=all 覆盖完整空机恢复、老机保留升级与目录外 skill 备份校验', () => {
  // 1. 纯 Antigravity 空机恢复（无 .codex）
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ag-only-'));
    try {
      const homeDir = path.join(root, 'home');
      assert.equal(
        runCli({
          argv: ['--target', 'antigravity', '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
          platform: HOST,
          homeDir,
          repoRoot: REPO_ROOT,
          io: makeIo(),
          fs,
          now: FIXED_NOW,
        }),
        0,
      );
      const ok = runVerify({ VERIFY_TARGET: 'antigravity', VERIFY_HOME: homeDir });
      assert.equal(ok.status, 0, ok.stderr);
      const freshSettings = JSON.parse(
        fs.readFileSync(path.join(homeDir, '.claude-mem', 'settings.json'), 'utf8'),
      );
      assert.deepEqual(JSON.parse(freshSettings.CLAUDE_MEM_PROJECT_ENVIRONMENTS), [
        {
          name: 'general',
          patterns: ['~/.claude-mem/workspaces/general/**'],
          inherit: ['personal'],
        },
      ]);

      // 空机出现非受管目录 agent-tools/ -> 拦截失败
      const agPluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'codex-migrated');
      fs.mkdirSync(path.join(agPluginDir, 'agent-tools'));
      assert.equal(runVerify({ VERIFY_TARGET: 'antigravity', VERIFY_HOME: homeDir }).status, 1);
      fs.rmSync(path.join(agPluginDir, 'agent-tools'), { recursive: true, force: true });

      // 遗留 plugins/codex-migrated/skills/（含目录或悬空软链）未清理 -> 拦截失败
      const legacySkillsPath = path.join(agPluginDir, 'skills');
      if (HOST !== 'win32') {
        fs.symlinkSync(path.join(root, 'nonexistent-target'), legacySkillsPath);
      } else {
        fs.mkdirSync(legacySkillsPath);
      }
      assert.equal(runVerify({ VERIFY_TARGET: 'antigravity', VERIFY_HOME: homeDir }).status, 1);
      fs.rmSync(legacySkillsPath, { recursive: true, force: true });

      // 若 ~/.agents/skills/ 内出现 .before-restore-* -> 拦截失败
      fs.mkdirSync(path.join(homeDir, '.agents', 'skills', 'requesting-code-review.before-restore-1-1'));
      const polluted = runVerify({ VERIFY_TARGET: 'antigravity', VERIFY_HOME: homeDir });
      assert.equal(polluted.status, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. 全量老机保留升级（VERIFY_TARGET=all + VERIFY_EXPECT_BACKUP=1 + VERIFY_EXPECT_PRESERVED_CONFIG=1）
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-all-upgrade-'));
    try {
      const homeDir = path.join(root, 'home');
      const cfRoot = path.join(root, 'CreatorFramework');
      const codexHome = path.join(homeDir, '.codex');
      const agHome = path.join(homeDir, '.gemini', 'config');
      const pluginDir = path.join(agHome, 'plugins', 'codex-migrated');
      const claudeMemHome = path.join(homeDir, '.claude-mem');
      const oldSkillDir = path.join(homeDir, '.agents', 'skills', 'requesting-code-review');

      fs.mkdirSync(codexHome, { recursive: true });
      fs.mkdirSync(path.join(pluginDir, 'agent-tools'), { recursive: true });
      fs.mkdirSync(claudeMemHome, { recursive: true });
      fs.mkdirSync(oldSkillDir, { recursive: true });

      fs.writeFileSync(path.join(codexHome, 'AGENTS.md'), 'old codex agents\n');
      fs.writeFileSync(path.join(codexHome, 'config.toml'), LEGACY_CODEX_CONFIG_FIXTURE);
      fs.writeFileSync(path.join(oldSkillDir, 'SKILL.md'), 'old skill\n');
      fs.writeFileSync(path.join(pluginDir, 'agent-tools', 'keep.txt'), 'keep\n');
      fs.writeFileSync(
        path.join(agHome, 'config.json'),
        JSON.stringify({
          plugins: {
            superpowers: { enabled: true, installedFrom: 'marketplace' },
            gdrive: { enabled: true, installedFrom: 'marketplace' },
          },
          sidecars: { 'claude-mem-personal-distill': { projectId: 'p1' } },
          userSettings: { remoteControlHostname: 'dev-host-1', themeMode: 'OLD' },
        }),
      );
      fs.writeFileSync(
        path.join(agHome, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { peekaboo: { command: 'npx', args: ['-y', '@steipete/peekaboo'] } } }),
      );
      fs.writeFileSync(path.join(agHome, 'hooks.json'), JSON.stringify({ 'user-group': { Stop: [] } }));
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        JSON.stringify({
          CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'FAKE_OPENAI_COMPAT_KEY_001',
          CLAUDE_MEM_GEMINI_API_KEY: 'FAKE_KEY_001',
          CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: 'uuid-001',
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
            { name: 'demo', patterns: ['**/demo/**'], inherit: ['personal'] },
          ]),
          CLAUDE_MEM_MODE: 'old',
        }),
      );

      assert.equal(
        runCli({
          argv: ['--creatorframework-path', cfRoot, '--node-bin', SAMPLE_NODE_BIN, '--bun-bin', SAMPLE_BUN_BIN],
          platform: HOST,
          homeDir,
          repoRoot: REPO_ROOT,
          io: makeIo(),
          fs,
          now: FIXED_NOW,
        }),
        0,
      );

      const ok = runVerify({
        VERIFY_TARGET: 'all',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_BACKUP: '1',
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(ok.status, 0, ok.stderr);

      // 删除老机 Codex config.toml 保留哨兵项、受管段、或构造假通过变异时均应返回退出码 1
      const codexConfigPath = path.join(codexHome, 'config.toml');
      const origCodexConfig = fs.readFileSync(codexConfigPath, 'utf8');
      const modelMovedIntoFeatures = origCodexConfig
        .replace(/^model\s*=\s*"gpt-6\.2-sol"\r?\n/m, '')
        .replace(/^\[features\]$/m, '[features]\nmodel = "gpt-6.2-sol"');
      const withoutPostCompactHooks = origCodexConfig.replace(
        /\[\[hooks\.PostCompact\.hooks\]\][\s\S]*?(?=\r?\n\[\[|\r?\n\[|$)/,
        '',
      );
      const workspaceOnlyInComment = origCodexConfig.replace(
        ', "--workspace=/"]',
        ']\n# "--workspace=/"',
      );
      const duplicatedFeaturesTable = `${origCodexConfig}\n[features]\nfoo = true\n`;
      const deprecatedTimeoutKey = origCodexConfig.replace(/^timeout\s*=\s*(\d+)/m, 'timeoutSec = $1');

      for (const [label, mutated] of [
        ['model', origCodexConfig.replace('model = "gpt-6.2-sol"', 'model = "gpt-5.6-terra"')],
        ['model-moved-into-features', modelMovedIntoFeatures],
        ['model_providers.custom', origCodexConfig.replace('[model_providers.custom]', '[model_providers.other]')],
        ['base_url', origCodexConfig.replace('base_url = "https://ci.example/v1"', 'base_url = "https://other.example/v1"')],
        ['projects', origCodexConfig.replace('[projects."/ci/kept-project"]', '[projects."/other"]')],
        ['hooks.state', origCodexConfig.replace('[hooks.state."ci:key"]', '[hooks.state."other"]')],
        ['workspace', origCodexConfig.replace('"--workspace=/"', '')],
        ['workspace-only-in-comment', workspaceOnlyInComment],
        ['node_repl', origCodexConfig.replace('[mcp_servers.node_repl]', '[mcp_servers.other_repl]')],
        ['playwright', origCodexConfig.replace('[mcp_servers.playwright]', '[mcp_servers.other_pw]')],
        ['ben-cocos-mcp', origCodexConfig.replace('[mcp_servers.ben-cocos-mcp]', '[mcp_servers.other_cocos]')],
        ['features.hooks=false', origCodexConfig.replace(/^hooks\s*=\s*true$/m, 'hooks = false')],
        ['duplicated-features', duplicatedFeaturesTable],
        ['hooks.Stop-renamed', origCodexConfig.replace('[[hooks.Stop]]', '[[hooks.OtherStop]]')],
        ['hooks.Stop-commented', origCodexConfig.replace('[[hooks.Stop]]', '# [[hooks.Stop]]')],
        ['hooks.PostCompact.hooks-deleted', withoutPostCompactHooks],
        ['hooks-deprecated-timeoutSec', deprecatedTimeoutKey],
      ]) {
        assert.notEqual(mutated, origCodexConfig, `变异用例 ${label} 未改动配置文本`);
        fs.writeFileSync(codexConfigPath, mutated, 'utf8');
        const badCodexCfg = runVerify({
          VERIFY_TARGET: 'codex',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        });
        assert.equal(badCodexCfg.status, 1, `老机保留态破坏 ${label} 应返回退出码 1`);
      }

      // 正向边界：表头带行尾注释且 chrome-devtools args 为多行数组时仍通过
      const validWithCommentsAndMultilineArgs = origCodexConfig
        .replace(/^\[features\]$/m, '[features] # 特性开关')
        .replace(
          /^args\s*=\s*\["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics", "--workspace=\/"\]$/m,
          [
            'args = [',
            '  "-y",',
            '  "chrome-devtools-mcp@latest",',
            '  "--autoConnect",',
            '  "--no-usage-statistics",',
            '  "--workspace=/", # macOS 定制',
            ']',
          ].join('\n'),
        );
      assert.notEqual(validWithCommentsAndMultilineArgs, origCodexConfig);
      fs.writeFileSync(codexConfigPath, validWithCommentsAndMultilineArgs, 'utf8');
      const okWithComments = runVerify({
        VERIFY_TARGET: 'codex',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(okWithComments.status, 0, okWithComments.stderr);

      fs.writeFileSync(codexConfigPath, origCodexConfig, 'utf8');

      const codexHookUtilsPath = path.join(codexHome, 'hooks', 'lib', 'hook-utils.mjs');
      const savedCodexHookUtils = fs.readFileSync(codexHookUtilsPath, 'utf8');
      fs.rmSync(codexHookUtilsPath);
      assert.equal(
        runVerify({
          VERIFY_TARGET: 'codex',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        }).status,
        1,
        '缺少 codex hooks/lib/hook-utils.mjs 应返回退出码 1',
      );
      fs.writeFileSync(codexHookUtilsPath, savedCodexHookUtils, 'utf8');

      // 删除目录外 skill 备份后，VERIFY_EXPECT_SKILL_BACKUP=1 或 EXPECT_BACKUP+EXPECT_PRESERVED 应失败
      fs.rmSync(path.join(homeDir, '.agents', '.restore-backups'), { recursive: true, force: true });
      const missingSkillBackup = runVerify({
        VERIFY_TARGET: 'all',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_SKILL_BACKUP: '1',
      });
      assert.equal(missingSkillBackup.status, 1);

      // 注入已排除的 net-guard-commit.mjs -> 拦截失败
      fs.writeFileSync(path.join(pluginDir, 'hooks', 'net-guard-commit.mjs'), '');
      const forbiddenHook = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(forbiddenHook.status, 1);
      fs.rmSync(path.join(pluginDir, 'hooks', 'net-guard-commit.mjs'));

      // config.json 受管键漂移 -> 拦截失败
      const origConfig = fs.readFileSync(path.join(agHome, 'config.json'), 'utf8');
      const driftedConfig = JSON.parse(origConfig);
      driftedConfig.userSettings.themeMode = 'DRIFTED';
      fs.writeFileSync(path.join(agHome, 'config.json'), JSON.stringify(driftedConfig, null, 2));
      assert.equal(
        runVerify({
          VERIFY_TARGET: 'antigravity',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        }).status,
        1,
      );
      fs.writeFileSync(path.join(agHome, 'config.json'), origConfig);

      // VERIFY_EXPECT_PRESERVED_CONFIG=1 下删除保留的 peekaboo -> 拦截失败
      const origMcp = fs.readFileSync(path.join(agHome, 'mcp_config.json'), 'utf8');
      const missingPeekaboo = JSON.parse(origMcp);
      delete missingPeekaboo.mcpServers.peekaboo;
      fs.writeFileSync(path.join(agHome, 'mcp_config.json'), JSON.stringify(missingPeekaboo, null, 2));
      assert.equal(
        runVerify({
          VERIFY_TARGET: 'antigravity',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        }).status,
        1,
      );
      fs.writeFileSync(path.join(agHome, 'mcp_config.json'), origMcp);

      // settings.json 密钥防泄露：残留占位符、语法损坏与受管键漂移失败时均不得输出 API Key 原文
      const secretVal = 'SECRET_VERIFY_SHOULD_NOT_LEAK_98765';
      const openAiCompatSecretVal = 'SECRET_OPENAI_COMPAT_SHOULD_NOT_LEAK_54321';
      const origSettings = fs.readFileSync(path.join(claudeMemHome, 'settings.json'), 'utf8');
      const baseSettings = JSON.parse(origSettings);
      baseSettings.CLAUDE_MEM_GEMINI_API_KEY = secretVal;
      baseSettings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = openAiCompatSecretVal;

      // VERIFY_EXPECT_PRESERVED_CONFIG=1 下删除或置空 CLAUDE_MEM_OPENAI_COMPAT_API_KEY -> 拦截失败且不泄露另一密钥
      for (const badOpenAiCompatKey of [undefined, '   ']) {
        const missingOpenAiCompat = { ...baseSettings };
        if (badOpenAiCompatKey === undefined) {
          delete missingOpenAiCompat.CLAUDE_MEM_OPENAI_COMPAT_API_KEY;
        } else {
          missingOpenAiCompat.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = badOpenAiCompatKey;
        }
        fs.writeFileSync(path.join(claudeMemHome, 'settings.json'), JSON.stringify(missingOpenAiCompat, null, 2));
        const missingRes = runVerify({
          VERIFY_TARGET: 'antigravity',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        });
        assert.equal(missingRes.status, 1, '保留态缺失或空白 CLAUDE_MEM_OPENAI_COMPAT_API_KEY 应拦截');
        assert.equal(
          (missingRes.stdout + missingRes.stderr).includes(secretVal),
          false,
          '缺少 OpenAI Compatible API Key 报错不得泄露 Gemini API Key',
        );
      }

      // (a) 占位符残留
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        JSON.stringify({ ...baseSettings, CLAUDE_MEM_MEMORY_WATCH_ROOTS: '{{HOME}}/notes' }, null, 2),
      );
      const leakedPlaceholder = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(leakedPlaceholder.status, 1);
      assert.equal((leakedPlaceholder.stdout + leakedPlaceholder.stderr).includes(secretVal), false, '占位符报错不得泄露密钥');
      assert.equal(
        (leakedPlaceholder.stdout + leakedPlaceholder.stderr).includes(openAiCompatSecretVal),
        false,
        '占位符报错不得泄露 OpenAI Compatible 密钥',
      );

      // (b) 密钥附近 JSON 语法损坏
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        `{"CLAUDE_MEM_GEMINI_API_KEY": ${secretVal}, "CLAUDE_MEM_OPENAI_COMPAT_API_KEY": ${openAiCompatSecretVal}}`,
      );
      const leakedSyntax = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(leakedSyntax.status, 1);
      assert.equal((leakedSyntax.stdout + leakedSyntax.stderr).includes(secretVal), false, 'JSON 语法报错不得泄露密钥');
      assert.equal(
        (leakedSyntax.stdout + leakedSyntax.stderr).includes(openAiCompatSecretVal),
        false,
        'JSON 语法报错不得泄露 OpenAI Compatible 密钥',
      );

      // (c) 受管键漂移
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        JSON.stringify({ ...baseSettings, CLAUDE_MEM_MODE: 'drifted-mode' }, null, 2),
      );
      const leakedDrift = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(leakedDrift.status, 1);
      assert.equal((leakedDrift.stdout + leakedDrift.stderr).includes(secretVal), false, '漂移报错不得泄露密钥');
      assert.equal(
        (leakedDrift.stdout + leakedDrift.stderr).includes(openAiCompatSecretVal),
        false,
        '漂移报错不得泄露 OpenAI Compatible 密钥',
      );

      // (d) CLAUDE_MEM_PROJECT_ENVIRONMENTS 必须为合法 JSON 字符串数组且含 general（保留态需含业务项，非保留态允许仅含 general）
      const validGeneralEntry = {
        name: 'general',
        patterns: ['~/.claude-mem/workspaces/general/**'],
        inherit: ['personal'],
      };
      const validDemoEntry = {
        name: 'demo',
        patterns: ['**/demo/**'],
        inherit: ['personal'],
      };
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        JSON.stringify(
          {
            ...baseSettings,
            CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([validDemoEntry, validGeneralEntry]),
          },
          null,
          2,
        ),
      );
      const validPreservedRes = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(validPreservedRes.status, 0, validPreservedRes.stderr);

      // 保留态缺少业务条目（仅含 general）必须拦截且不泄露密钥
      fs.writeFileSync(
        path.join(claudeMemHome, 'settings.json'),
        JSON.stringify(
          {
            ...baseSettings,
            CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([validGeneralEntry]),
          },
          null,
          2,
        ),
      );
      const missingBizRes = runVerify({
        VERIFY_TARGET: 'antigravity',
        VERIFY_HOME: homeDir,
        VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
        VERIFY_EXPECT_PRESERVED_CONFIG: '1',
      });
      assert.equal(missingBizRes.status, 1);
      assert.equal((missingBizRes.stdout + missingBizRes.stderr).includes(secretVal), false);

      // (e) CLAUDE_MEM_PROJECT_ENVIRONMENTS 缺失、空白串、plain object、原始数组、缺 general 或重复 general 时必须拦截且不得泄露密钥或业务项
      const bizSecretName = 'secretBizRepoName';
      const withoutProjectEnvs = { ...baseSettings };
      delete withoutProjectEnvs.CLAUDE_MEM_PROJECT_ENVIRONMENTS;
      for (const invalidSettings of [
        withoutProjectEnvs,
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: '   ' },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: `[broken "${bizSecretName}"` },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: { [bizSecretName]: '/tmp/demo' } },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify({ [bizSecretName]: '/tmp/demo' }) },
        {
          ...baseSettings,
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: [
            { name: bizSecretName, patterns: ['**/demo/**'], inherit: ['personal'] },
            validGeneralEntry,
          ],
        },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([null]) },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify({}) },
        { ...baseSettings, CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([]) },
        {
          ...baseSettings,
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
            { name: bizSecretName, patterns: ['**/demo/**'], inherit: ['personal'] },
          ]),
        },
        {
          ...baseSettings,
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
            { name: bizSecretName, patterns: ['**/demo/**'], inherit: ['personal'] },
            validGeneralEntry,
            validGeneralEntry,
          ]),
        },
        {
          ...baseSettings,
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
            { name: bizSecretName, patterns: ['**/demo/**'], inherit: ['personal'] },
            { name: 'general', patterns: [], inherit: ['personal'] },
          ]),
        },
        {
          ...baseSettings,
          CLAUDE_MEM_PROJECT_ENVIRONMENTS: JSON.stringify([
            { name: bizSecretName, patterns: ['**/demo/**'], inherit: ['personal'] },
            { name: 'general', patterns: ['~/.claude-mem/workspaces/general/**'], inherit: [] },
          ]),
        },
      ]) {
        fs.writeFileSync(path.join(claudeMemHome, 'settings.json'), JSON.stringify(invalidSettings, null, 2));
        const badEnvRes = runVerify({
          VERIFY_TARGET: 'antigravity',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        });
        assert.equal(badEnvRes.status, 1);
        const combinedOut = badEnvRes.stdout + badEnvRes.stderr;
        assert.equal(combinedOut.includes(secretVal), false, 'PROJECT_ENVIRONMENTS 校验报错不得泄露密钥');
        assert.equal(combinedOut.includes(bizSecretName), false, 'PROJECT_ENVIRONMENTS 校验报错不得泄露业务项目名');
      }
      fs.writeFileSync(path.join(claudeMemHome, 'settings.json'), origSettings);

      // (f) 新增受管脚本、prompt.md 与锚点文件缺失、残留占位符或 hooks.json 缺 wrapper 均被拦截
      const sidecarDir = path.join(agHome, 'sidecars', 'claude-mem-personal-distill');
      for (const requiredFile of [
        path.join(claudeMemHome, 'scripts', 'antigravity-hook-wrapper.mjs'),
        path.join(claudeMemHome, 'workspaces', 'general', '.claude-mem-project'),
        path.join(pluginDir, 'hooks', 'enforce-plain-comments.mjs'),
        path.join(pluginDir, 'hooks', 'safe-git-grep.mjs'),
        path.join(pluginDir, 'hooks', 'lib', 'compaction-guard.mjs'),
        path.join(sidecarDir, 'prompt.md'),
        path.join(sidecarDir, 'scheduler-lib.mjs'),
        path.join(sidecarDir, 'scheduler.mjs'),
      ]) {
        const savedContent = fs.readFileSync(requiredFile, 'utf8');
        fs.rmSync(requiredFile);
        assert.equal(
          runVerify({
            VERIFY_TARGET: 'antigravity',
            VERIFY_HOME: homeDir,
            VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
            VERIFY_EXPECT_PRESERVED_CONFIG: '1',
          }).status,
          1,
          `缺少 ${requiredFile} 应被拦截`,
        );
        fs.writeFileSync(requiredFile, savedContent, 'utf8');
      }

      const promptFile = path.join(sidecarDir, 'prompt.md');
      const origPrompt = fs.readFileSync(promptFile, 'utf8');
      for (const placeholder of ['{{NODE_BIN}}', '{{HOME}}']) {
        fs.writeFileSync(promptFile, `${origPrompt}\n${placeholder}\n`, 'utf8');
        assert.equal(
          runVerify({
            VERIFY_TARGET: 'antigravity',
            VERIFY_HOME: homeDir,
            VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
            VERIFY_EXPECT_PRESERVED_CONFIG: '1',
          }).status,
          1,
          `prompt.md 残留 ${placeholder} 应被拦截`,
        );
      }
      fs.writeFileSync(promptFile, origPrompt, 'utf8');

      const origHooks = fs.readFileSync(path.join(agHome, 'hooks.json'), 'utf8');
      const badHooks = JSON.parse(origHooks);
      badHooks['claude-mem'].SessionStart[0].command = '"bun" "worker-service.cjs" hook antigravity-cli context';
      fs.writeFileSync(path.join(agHome, 'hooks.json'), JSON.stringify(badHooks, null, 2));
      assert.equal(
        runVerify({
          VERIFY_TARGET: 'antigravity',
          VERIFY_HOME: homeDir,
          VERIFY_CREATORFRAMEWORK_ROOT: cfRoot,
          VERIFY_EXPECT_PRESERVED_CONFIG: '1',
        }).status,
        1,
        'hooks.json["claude-mem"] 未引用 antigravity-hook-wrapper.mjs 应被拦截',
      );
      fs.writeFileSync(path.join(agHome, 'hooks.json'), origHooks, 'utf8');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('VERIFY_EXPECT_BACKUP 哨兵正向断言备份产物', () => {
  const plain = makeCodexHome();
  try {
    const withoutBackup = runVerify({ CODEX_HOME: plain.codexHome, VERIFY_EXPECT_BACKUP: '1' });
    assert.equal(withoutBackup.status, 1);
  } finally {
    fs.rmSync(plain.root, { recursive: true, force: true });
  }

  const withBackup = makeCodexHome({ withBackup: true });
  try {
    const result = runVerify({ CODEX_HOME: withBackup.codexHome, VERIFY_EXPECT_BACKUP: '1' });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(withBackup.root, { recursive: true, force: true });
  }
});

test('缺少或非法环境变量与相对路径均返回 usage 错误码 2', () => {
  assert.equal(runVerify({}).status, 2);
  assert.equal(runVerify({ VERIFY_TARGET: 'invalid', VERIFY_HOME: '/tmp/h' }).status, 2);
  assert.equal(runVerify({ VERIFY_TARGET: 'all' }).status, 2);
  assert.equal(runVerify({ VERIFY_TARGET: 'antigravity', VERIFY_HOME: 'relative/home' }).status, 2);
  assert.equal(runVerify({ CODEX_HOME: 'relative/.codex' }).status, 2);
  assert.equal(runVerify({ VERIFY_TARGET: 'codex', CODEX_HOME: '/tmp/c', VERIFY_EXPECT_BACKUP: 'yes' }).status, 2);
  assert.equal(runVerify({ VERIFY_TARGET: 'codex', CODEX_HOME: '/tmp/c', VERIFY_EXPECT_SKILL_BACKUP: '1' }).status, 2);

  const fixture = makeCodexHome();
  try {
    assert.equal(
      runVerify({
        CODEX_HOME: fixture.codexHome,
        VERIFY_HOME: fixture.root,
        VERIFY_CREATORFRAMEWORK_ROOT: 'relative/CreatorFramework',
      }).status,
      2,
    );
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
