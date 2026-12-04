import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXTERNAL_SKILL_TOKEN_RE,
  ExternalSkillsUsageError,
  buildExternalSkillsInstallPlan,
  findMissingExternalSkills,
  parseExternalSkillsCliArgs,
  validateExternalSkillsManifest,
} from '../src/external-skills.mjs';
import { SHARED_SKILLS, buildSharedEntries } from '../src/targets/shared.mjs';
import { buildCodexEntries } from '../src/targets/codex.mjs';
import {
  CLAUDE_MEM_MANAGED_KEYS,
  CODEX_MIGRATED_SUBENTRIES,
  MANAGED_ANTIGRAVITY_CONFIG_PATHS,
  buildAntigravityDiagnosticEntries,
  buildAntigravityEntries,
  getAntigravityLegacySkillsDir,
} from '../src/targets/antigravity.mjs';
import { runExternalSkillsCli } from '../scripts/install-external-skills.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'shared', 'external-skills.json');
const INSTALL_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'install-external-skills.mjs');

function loadJson(relativePath) {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, relativePath), 'utf8'));
}

function collectLeafPaths(obj, prefix = []) {
  const result = [];
  for (const [key, value] of Object.entries(obj)) {
    const next = [...prefix, key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      result.push(...collectLeafPaths(value, next));
    } else {
      result.push(next.join('.'));
    }
  }
  return result.sort();
}

function makeBufferStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    toString() {
      return text;
    },
  };
}

test('真实 shared/external-skills.json 通过白名单校验、正好 11 项且与自维护 skills 零交集', () => {
  const manifest = loadJson('shared/external-skills.json');
  const validated = validateExternalSkillsManifest(manifest, SHARED_SKILLS);

  assert.equal(validated.totalSkills, 11);
  assert.equal(validated.sources.length, 5);
  assert.ok(validated.skillNames.includes('shuorenhua'));
  assert.ok(validated.skillNames.includes('find-skills'));
  assert.ok(validated.skillNames.includes('codebase-design'));

  for (const name of validated.skillNames) {
    assert.ok(EXTERNAL_SKILL_TOKEN_RE.test(name), `skill 名称未通过白名单正则: ${name}`);
    assert.equal(SHARED_SKILLS.includes(name), false, `外部清单不得包含自维护 skill: ${name}`);
  }
  assert.deepEqual(SHARED_SKILLS, [
    'requesting-code-review',
    'cocos-editor-devtools',
    'cocos-preview-polyfills-recovery',
  ]);
});

test('validateExternalSkillsManifest 拒绝 shell 元字符、参数注入、路径穿越与自维护冲突', () => {
  const base = {
    schemaVersion: 1,
    defaultAgents: ['codex'],
    sources: [{ source: 'owner/repo', skills: [{ name: 'valid-skill' }] }],
  };

  for (const badSource of ['owner/repo; rm -rf /', 'owner/repo with space', '$(whoami)/repo', '--flag', 'a/../b']) {
    assert.throws(
      () => validateExternalSkillsManifest({ ...base, sources: [{ source: badSource, skills: [{ name: 'ok' }] }] }, SHARED_SKILLS),
      /非法|source|白名单/,
      `应当拒绝非法 source: ${badSource}`,
    );
  }

  for (const badSkill of ['foo; rm -rf /', 'bad skill', '$(id)', '-bad', 'a/b', '..']) {
    assert.throws(
      () => validateExternalSkillsManifest({ ...base, sources: [{ source: 'owner/repo', skills: [{ name: badSkill }] }] }, SHARED_SKILLS),
      /非法|skill|白名单/,
      `应当拒绝非法 skill: ${badSkill}`,
    );
  }

  // 与自维护 skill 冲突
  assert.throws(
    () =>
      validateExternalSkillsManifest(
        { ...base, sources: [{ source: 'owner/repo', skills: [{ name: 'requesting-code-review' }] }] },
        SHARED_SKILLS,
      ),
    /自维护|冲突/,
  );

  // 重复 skill 名
  assert.throws(
    () =>
      validateExternalSkillsManifest(
        {
          ...base,
          sources: [
            { source: 'owner/a', skills: [{ name: 'dup-skill' }] },
            { source: 'owner/b', skills: [{ name: 'dup-skill' }] },
          ],
        },
        SHARED_SKILLS,
      ),
    /重复/,
  );
});

test('buildExternalSkillsInstallPlan 支持跳过已安装、force、only 精准过滤、未知 skill 退出码 2 与双平台命令', () => {
  const manifest = loadJson('shared/external-skills.json');

  // 默认跳过已安装
  const missingInfo = findMissingExternalSkills(manifest, ['shuorenhua', 'find-skills']);
  assert.equal(missingInfo.total, 11);
  assert.deepEqual(missingInfo.installed, ['find-skills', 'shuorenhua']);
  assert.equal(missingInfo.missing.length, 9);

  const partialDarwin = buildExternalSkillsInstallPlan(manifest, {
    installedSkillNames: ['shuorenhua', 'find-skills'],
    platform: 'darwin',
  });
  assert.equal(partialDarwin.steps.length, 3);
  assert.deepEqual(partialDarwin.skippedSkills, ['find-skills', 'shuorenhua']);
  for (const step of partialDarwin.steps) {
    assert.equal(step.command, 'npx');
    assert.equal(step.shell, false);
    assert.deepEqual(step.args.slice(0, 4), ['-y', 'skills', 'add', step.source]);
    assert.equal(step.args.at(-1), '-y');
    assert.ok(step.args.includes('--global'));
    assert.ok(step.args.includes('--agent'));
    assert.ok(step.args.includes('codex'));
  }

  // force: true 全量安装 + win32 使用 npx.cmd & shell: true
  const forcedWin = buildExternalSkillsInstallPlan(manifest, {
    installedSkillNames: ['shuorenhua', 'find-skills'],
    force: true,
    platform: 'win32',
  });
  assert.equal(forcedWin.steps.length, 5);
  assert.deepEqual(forcedWin.skippedSkills, []);
  for (const step of forcedWin.steps) {
    assert.equal(step.command, 'npx.cmd');
    assert.equal(step.shell, true);
  }

  // only 精准过滤
  const onlyPlan = buildExternalSkillsInstallPlan(manifest, {
    installedSkillNames: [],
    only: ['shuorenhua', 'grilling'],
    platform: 'darwin',
  });
  assert.equal(onlyPlan.steps.length, 2);
  assert.deepEqual(
    onlyPlan.steps.map((s) => ({ source: s.source, skills: s.skills })),
    [
      { source: 'MrGeDiao/shuorenhua', skills: ['shuorenhua'] },
      { source: 'mattpocock/skills', skills: ['grilling'] },
    ],
  );

  // win32 下已安装检测大小写不敏感
  const winCaseMissing = findMissingExternalSkills(manifest, ['SHUORENHUA', 'Find-Skills'], {
    platform: 'win32',
  });
  assert.deepEqual(winCaseMissing.installed, ['find-skills', 'shuorenhua']);
  assert.equal(winCaseMissing.missing.length, 9);

  // 未知 skill 名抛出退出码 2 错误
  assert.throws(
    () =>
      buildExternalSkillsInstallPlan(manifest, {
        installedSkillNames: [],
        only: ['shuorenhua', 'nonexistent-skill'],
        platform: 'darwin',
      }),
    (err) => err instanceof ExternalSkillsUsageError && err.exitCode === 2,
  );
});

test('parseExternalSkillsCliArgs 覆盖合法参数、help 独立性与错误退出码 2', () => {
  assert.deepEqual(parseExternalSkillsCliArgs([]), {
    help: false,
    dryRun: false,
    force: false,
  });
  assert.deepEqual(parseExternalSkillsCliArgs(['--dry-run', '--force', '--only', 'shuorenhua,grilling']), {
    help: false,
    dryRun: true,
    force: true,
    only: ['shuorenhua', 'grilling'],
  });
  assert.deepEqual(parseExternalSkillsCliArgs(['--help']), {
    help: true,
    dryRun: false,
    force: false,
  });

  for (const badArgs of [
    ['--help', '--dry-run'],
    ['--only'],
    ['--only', ''],
    ['--only', 'shuorenhua,,grilling'],
    ['--only', '--force'],
    ['--dry-run', '--dry-run'],
    ['--unknown'],
  ]) {
    assert.throws(
      () => parseExternalSkillsCliArgs(badArgs),
      (err) => err instanceof ExternalSkillsUsageError && err.exitCode === 2,
      `应当拒绝参数: ${JSON.stringify(badArgs)}`,
    );
  }
});

test('runExternalSkillsCli: --dry-run 零子进程输出 5 组计划返回 0；单组失败继续后续组并返回 1', () => {
  // 1. --dry-run 零子进程调用（通过注入空已安装目录）
  let spawnCalls = 0;
  const dryOut = makeBufferStream();
  const dryErr = makeBufferStream();
  const dryCode = runExternalSkillsCli(['--dry-run'], {
    platform: 'darwin',
    homeDir: '/opt/fake-home',
    manifestPath: MANIFEST_PATH,
    readdirSync: () => {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    spawnSync: () => {
      spawnCalls += 1;
      return { status: 0 };
    },
    stdout: dryOut,
    stderr: dryErr,
  });
  assert.equal(dryCode, 0, dryErr.toString());
  assert.equal(spawnCalls, 0);
  const dryText = dryOut.toString();
  for (const src of [
    'vercel-labs/skills',
    'leonardnju/code-humanizer',
    'chambersxdu/enhance-comment',
    'MrGeDiao/shuorenhua',
    'mattpocock/skills',
  ]) {
    assert.match(dryText, new RegExp(src.replace('/', '\\/')));
  }

  // 2. 真实子进程冒烟 --dry-run（隔离空 HOME，不带 --force，零网络输出 5 组计划且退出码 0）
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'ext-skills-home-'));
  try {
    const cliOut = execFileSync(process.execPath, [INSTALL_SCRIPT_PATH, '--dry-run'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome },
    });
    assert.match(cliOut, /计划执行 5 组外部 skill 安装/);
    assert.match(cliOut, /npx(?:\.cmd)? -y skills add MrGeDiao\/shuorenhua/);
    assert.match(cliOut, /npx(?:\.cmd)? -y skills add mattpocock\/skills/);
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }

  // 2b. -h 输出用法并返回 0；全员已安装时零子进程返回 0
  const helpOut = makeBufferStream();
  assert.equal(runExternalSkillsCli(['-h'], { stdout: helpOut, stderr: makeBufferStream() }), 0);
  assert.match(helpOut.toString(), /用法:/);

  const allInstalled = loadJson('shared/external-skills.json').sources.flatMap((g) => g.skills.map((s) => s.name));
  let allSkipSpawn = 0;
  const allSkipOut = makeBufferStream();
  assert.equal(
    runExternalSkillsCli([], {
      platform: 'darwin',
      homeDir: '/opt/fake-home',
      manifestPath: MANIFEST_PATH,
      readdirSync: () => allInstalled,
      spawnSync: () => {
        allSkipSpawn += 1;
        return { status: 0 };
      },
      stdout: allSkipOut,
      stderr: makeBufferStream(),
    }),
    0,
  );
  assert.equal(allSkipSpawn, 0);
  assert.match(allSkipOut.toString(), /无需执行安装/);

  // 2c. 非支持平台返回退出码 2；非 ENOENT 读取异常返回退出码 1
  assert.equal(
    runExternalSkillsCli(['--dry-run'], {
      platform: 'linux',
      homeDir: '/opt/fake-home',
      manifestPath: MANIFEST_PATH,
      readdirSync: () => [],
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
    }),
    2,
  );
  assert.equal(
    runExternalSkillsCli(['--dry-run'], {
      platform: 'darwin',
      homeDir: '/opt/fake-home',
      manifestPath: MANIFEST_PATH,
      readdirSync: () => {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
    }),
    1,
  );

  // 3. 注入假 spawnSync：第 2 组失败时仍执行第 3~5 组，最终返回退出码 1
  const executedSources = [];
  const runOut = makeBufferStream();
  const runErr = makeBufferStream();
  const runCode = runExternalSkillsCli(['--force'], {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    manifestPath: MANIFEST_PATH,
    readdirSync: () => [],
    spawnSync: (cmd, args, opts) => {
      assert.equal(cmd, 'npx.cmd');
      assert.equal(opts.shell, true);
      const source = args[3];
      executedSources.push(source);
      if (source === 'leonardnju/code-humanizer') {
        return { status: 1 };
      }
      return { status: 0 };
    },
    stdout: runOut,
    stderr: runErr,
  });
  assert.equal(runCode, 1);
  assert.equal(executedSources.length, 5);
  assert.match(runErr.toString(), /leonardnju\/code-humanizer/);

  // 4. 未知 --only 返回退出码 2 且不调用 spawnSync
  let unknownSpawn = 0;
  const errOut = makeBufferStream();
  const unknownCode = runExternalSkillsCli(['--only', 'does-not-exist'], {
    platform: 'darwin',
    homeDir: '/opt/fake-home',
    manifestPath: MANIFEST_PATH,
    readdirSync: () => [],
    spawnSync: () => {
      unknownSpawn += 1;
      return { status: 0 };
    },
    stdout: makeBufferStream(),
    stderr: errOut,
  });
  assert.equal(unknownCode, 2);
  assert.equal(unknownSpawn, 0);
});

test('Target Adapter 模板白名单与声明精确对齐且不含敏感/设备 UUID 键', () => {
  // 1. config.template.json ↔ MANAGED_ANTIGRAVITY_CONFIG_PATHS (15 项)
  const configTemplate = loadJson('antigravity/config.template.json');
  const templatePaths = collectLeafPaths(configTemplate);
  const declaredPaths = MANAGED_ANTIGRAVITY_CONFIG_PATHS.map((segments) => segments.join('.')).sort();
  assert.equal(MANAGED_ANTIGRAVITY_CONFIG_PATHS.length, 15);
  assert.deepEqual(templatePaths, declaredPaths);

  // 2. settings.template.json ↔ CLAUDE_MEM_MANAGED_KEYS (30 项)，零敏感/UUID/项目映射键
  const settingsTemplate = loadJson('antigravity/claude-mem/settings.template.json');
  const templateKeys = Object.keys(settingsTemplate).sort();
  const declaredKeys = [...CLAUDE_MEM_MANAGED_KEYS].sort();
  assert.equal(CLAUDE_MEM_MANAGED_KEYS.length, 30);
  assert.deepEqual(templateKeys, declaredKeys);

  const forbiddenKeyRe = /(KEY|TOKEN|SECRET|PASSWORD|DEVICE_ID|PROJECT_ENVIRONMENTS)/i;
  for (const key of templateKeys) {
    assert.equal(forbiddenKeyRe.test(key), false, `settings.template.json 禁止包含敏感/机器绑定键: ${key}`);
  }

  // 3. CODEX_MIGRATED_SUBENTRIES (6 项)
  assert.equal(CODEX_MIGRATED_SUBENTRIES.length, 6);
  assert.deepEqual(
    CODEX_MIGRATED_SUBENTRIES.map((item) => item.name).sort(),
    ['agents', 'hooks', 'hooks.json', 'mcp_config.json', 'plugin.json', 'rules'],
  );

  // 4. 三层 build*Entries 在 restore / pull / status 与 win32 / darwin 下的条目结构一致
  const sharedRestore = buildSharedEntries({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    repoRoot: 'D:\\repo',
    mode: 'restore',
    creatorFrameworkPath: 'D:\\Work\\CreatorFramework',
  });
  assert.equal(sharedRestore.length, 4);
  for (const entry of sharedRestore.slice(0, 3)) {
    assert.equal(entry.scope, 'shared');
    assert.equal(entry.kind, 'dir');
    assert.equal(entry.backupMode, 'out-of-band');
    assert.equal(entry.backupRoot, 'C:/Users/Alice/.agents/.restore-backups/skills');
    assert.equal(entry.placeholderMode, 'home-text');
  }
  const cfEntry = sharedRestore[3];
  assert.equal(cfEntry.target, 'C:/Users/Alice/.agents/creatorframework.json');
  assert.deepEqual(JSON.parse(cfEntry.content), { root: 'D:\\Work\\CreatorFramework' });

  const codexRestore = buildCodexEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'restore',
  });
  assert.equal(codexRestore.length, 4);
  const codexPull = buildCodexEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'pull',
  });
  assert.equal(codexPull.length, 3);
  assert.equal(codexPull.some((e) => e.id.endsWith('config.toml')), false);

  const agRestore = buildAntigravityEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'restore',
  });
  assert.equal(agRestore.length, 15);
  const agPull = buildAntigravityEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'pull',
  });
  assert.equal(agPull.length, 12);
  assert.equal(agPull.some((e) => e.id === 'antigravity:config.json'), false);
  assert.equal(agPull.some((e) => e.id === 'antigravity:skills.json'), false);
  assert.equal(agPull.some((e) => e.id === 'antigravity:claude-mem/settings.json'), false);

  const agDiag = buildAntigravityDiagnosticEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
  });
  assert.equal(agDiag.length, 2);
  assert.equal(
    getAntigravityLegacySkillsDir({ platform: 'win32', homeDir: 'C:\\Users\\Alice' }),
    'C:/Users/Alice/.gemini/config/plugins/codex-migrated/skills',
  );
});
