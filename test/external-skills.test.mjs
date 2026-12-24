import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXTERNAL_SKILL_TOKEN_RE,
  ExternalSkillsUsageError,
  assertSupportedPlatform,
  buildExternalSkillsInstallPlan,
  findMissingExternalSkills,
  parseExternalSkillsCliArgs,
  validateExternalSkillsManifest,
} from '../src/external-skills.mjs';
import {
  diagnoseWhitelistedDrift,
  mergeFlatWhitelistedKeys,
  mergeNestedKey,
  mergeSkillsJson,
  mergeWhitelistedPaths,
} from '../src/json-merge.mjs';
import { SHARED_SKILLS, buildSharedEntries } from '../src/targets/shared.mjs';
import {
  MANAGED_CODEX_MCP_SERVERS,
  MANAGED_CODEX_TOML_TABLE_KEYS,
  buildCodexDiagnosticEntries,
  buildCodexEntries,
} from '../src/targets/codex.mjs';
import { renderCodexConfig } from '../src/placeholders.mjs';
import { diagnoseCodexConfigTomlDrift, mergeCodexConfigToml } from '../src/toml-merge.mjs';
import {
  CLAUDE_MEM_EXCLUDED_KEYS,
  CLAUDE_MEM_MANAGED_KEYS,
  CODEX_MIGRATED_SUBENTRIES,
  MANAGED_ANTIGRAVITY_CONFIG_PATHS,
  REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS,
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

  for (const badSource of [
    'owner/repo; rm -rf /',
    'owner/repo with space',
    '$(whoami)/repo',
    '--flag',
    'a/../b',
    '/etc/passwd',
    './local-repo',
    'owner/repo&calc',
    'owner/repo|dir',
    'owner/%COMSPEC%',
    'owner/repo^foo',
    'owner/repo>out',
    'owner/repo!var!',
  ]) {
    assert.throws(
      () => validateExternalSkillsManifest({ ...base, sources: [{ source: badSource, skills: [{ name: 'ok' }] }] }, SHARED_SKILLS),
      /非法|source|白名单/,
      `应当拒绝非法 source: ${badSource}`,
    );
  }

  for (const badSkill of [
    'foo; rm -rf /',
    'bad skill',
    '$(id)',
    '-bad',
    'a/b',
    '..',
    'bad&cmd',
    'bad|pipe',
    '%PATH%',
    'a^b',
    'a>b',
    'a!b!',
  ]) {
    assert.throws(
      () => validateExternalSkillsManifest({ ...base, sources: [{ source: 'owner/repo', skills: [{ name: badSkill }] }] }, SHARED_SKILLS),
      /非法|skill|白名单/,
      `应当拒绝非法 skill: ${badSkill}`,
    );
  }

  // 非法或重复 defaultAgents
  for (const badAgents of [['codex/sub'], ['.'], ['..'], ['--agent'], ['codex', 'codex']]) {
    assert.throws(
      () => validateExternalSkillsManifest({ ...base, defaultAgents: badAgents }, SHARED_SKILLS),
      /非法|agent|重复/,
      `应当拒绝非法 defaultAgents: ${JSON.stringify(badAgents)}`,
    );
  }

  // 与自维护 skill 冲突（含大小写变体）
  for (const conflictSkill of ['requesting-code-review', 'Requesting-Code-Review']) {
    assert.throws(
      () =>
        validateExternalSkillsManifest(
          { ...base, sources: [{ source: 'owner/repo', skills: [{ name: conflictSkill }] }] },
          SHARED_SKILLS,
        ),
      /自维护|冲突/,
    );
  }

  // 重复 skill 名（含大小写变体）
  assert.throws(
    () =>
      validateExternalSkillsManifest(
        {
          ...base,
          sources: [
            { source: 'owner/a', skills: [{ name: 'dup-skill' }] },
            { source: 'owner/b', skills: [{ name: 'Dup-Skill' }] },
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

  // findMissingExternalSkills 校验非支持平台
  assert.throws(
    () => findMissingExternalSkills(manifest, [], { platform: 'linux' }),
    (err) => err instanceof ExternalSkillsUsageError && err.exitCode === 2,
  );
  assert.doesNotThrow(() => assertSupportedPlatform('darwin'));
  assert.doesNotThrow(() => assertSupportedPlatform('win32'));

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
    ['--only', '-h'],
    ['--only', ' --force'],
    ['--only', 'shuorenhua,-x'],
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

  // 2c. 非支持平台在任何磁盘读取/目录探测前直接返回退出码 2
  let readFileCalls = 0;
  let readdirCalls = 0;
  assert.equal(
    runExternalSkillsCli(['--dry-run'], {
      platform: 'linux',
      homeDir: '/opt/fake-home',
      manifestPath: MANIFEST_PATH,
      readFileSync: () => {
        readFileCalls += 1;
        throw new Error('should not read manifest on unsupported platform');
      },
      readdirSync: () => {
        readdirCalls += 1;
        throw new Error('should not scan home on unsupported platform');
      },
      stdout: makeBufferStream(),
      stderr: makeBufferStream(),
    }),
    2,
  );
  assert.equal(readFileCalls, 0);
  assert.equal(readdirCalls, 0);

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

  // 2d. Dirent 与 symlink statSync 校验（双平台可运行，覆盖有效目录软链、悬空软链、指向文件软链、普通文件与隐藏目录）
  const mockDirent = (name, { dir = false, link = false } = {}) => ({
    name,
    isDirectory: () => dir,
    isSymbolicLink: () => link,
  });
  const direntOut = makeBufferStream();
  const direntErr = makeBufferStream();
  const direntCode = runExternalSkillsCli(['--dry-run'], {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    manifestPath: MANIFEST_PATH,
    readdirSync: () => [
      mockDirent('SHUORENHUA', { dir: true }),
      mockDirent('.restore-backups', { dir: true }),
      mockDirent('code-humanizer', {}),
      mockDirent('find-skills', { link: true }),
      mockDirent('grilling', { link: true }),
      mockDirent('remove-ai-comments', { link: true }),
    ],
    statSync: (p) => {
      if (p.endsWith('find-skills')) return { isDirectory: () => true };
      if (p.endsWith('remove-ai-comments')) return { isDirectory: () => false };
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    stdout: direntOut,
    stderr: direntErr,
  });
  assert.equal(direntCode, 0, direntErr.toString());
  assert.match(direntOut.toString(), /跳过已安装 \(2\): find-skills, shuorenhua/);
  assert.match(direntOut.toString(), /code-humanizer/);
  assert.match(direntOut.toString(), /grilling/);
  assert.match(direntOut.toString(), /remove-ai-comments/);

  // 真实临时目录软链扫描（非 win32）
  if (process.platform !== 'win32') {
    const scanTmp = mkdtempSync(path.join(tmpdir(), 'ext-skills-scan-'));
    try {
      const skillsDir = path.join(scanTmp, '.agents', 'skills');
      const linkTargetDir = path.join(scanTmp, 'real-target-dir');
      const linkTargetFile = path.join(scanTmp, 'real-target-file.txt');
      mkdirSync(path.join(skillsDir, 'shuorenhua'), { recursive: true });
      mkdirSync(path.join(skillsDir, '.restore-backups'), { recursive: true });
      mkdirSync(linkTargetDir, { recursive: true });
      writeFileSync(linkTargetFile, 'not a dir\n', 'utf8');
      writeFileSync(path.join(skillsDir, 'code-humanizer'), 'regular file\n', 'utf8');
      symlinkSync(linkTargetDir, path.join(skillsDir, 'find-skills'));
      symlinkSync(path.join(scanTmp, 'missing-target'), path.join(skillsDir, 'grilling'));
      symlinkSync(linkTargetFile, path.join(skillsDir, 'remove-ai-comments'));

      const scanOut = makeBufferStream();
      const scanErr = makeBufferStream();
      const scanCode = runExternalSkillsCli(['--dry-run'], {
        platform: 'darwin',
        homeDir: scanTmp,
        manifestPath: MANIFEST_PATH,
        stdout: scanOut,
        stderr: scanErr,
      });
      assert.equal(scanCode, 0, scanErr.toString());
      const scanText = scanOut.toString();
      assert.match(scanText, /跳过已安装 \(2\): find-skills, shuorenhua/);
      // 普通文件、悬空软链与指向文件的软链不得被误判为已安装
      assert.match(scanText, /code-humanizer/);
      assert.match(scanText, /grilling/);
      assert.match(scanText, /remove-ai-comments/);
    } finally {
      rmSync(scanTmp, { recursive: true, force: true });
    }
  }

  // 2e. spawnSync 返回 error 与 signal 时均记录失败并继续后续组
  const errorAndSignalSources = [];
  const errSigErr = makeBufferStream();
  const errSigCode = runExternalSkillsCli(['--only', 'shuorenhua,find-skills,grilling', '--force'], {
    platform: 'darwin',
    homeDir: '/opt/fake-home',
    manifestPath: MANIFEST_PATH,
    readdirSync: () => [],
    spawnSync: (_cmd, args) => {
      const source = args[3];
      errorAndSignalSources.push(source);
      if (source === 'vercel-labs/skills') return { error: new Error('ENOENT npx') };
      if (source === 'MrGeDiao/shuorenhua') return { status: null, signal: 'SIGTERM' };
      return { status: 0 };
    },
    stdout: makeBufferStream(),
    stderr: errSigErr,
  });
  assert.equal(errSigCode, 1);
  assert.equal(errorAndSignalSources.length, 3);
  assert.match(errSigErr.toString(), /ENOENT npx/);
  assert.match(errSigErr.toString(), /signal SIGTERM/);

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
  // 1. config.template.json ↔ MANAGED_ANTIGRAVITY_CONFIG_PATHS (16 项)
  const configTemplate = loadJson('antigravity/config.template.json');
  const templatePaths = collectLeafPaths(configTemplate);
  const declaredPaths = MANAGED_ANTIGRAVITY_CONFIG_PATHS.map((segments) => segments.join('.')).sort();
  assert.equal(MANAGED_ANTIGRAVITY_CONFIG_PATHS.length, 16);
  assert.deepEqual(templatePaths, declaredPaths);

  // 2. settings.template.json ↔ CLAUDE_MEM_MANAGED_KEYS (36 项)，零敏感/UUID/项目映射键
  const settingsTemplate = loadJson('antigravity/claude-mem/settings.template.json');
  const templateKeys = Object.keys(settingsTemplate).sort();
  const declaredKeys = [...CLAUDE_MEM_MANAGED_KEYS].sort();
  assert.equal(CLAUDE_MEM_MANAGED_KEYS.length, 36);
  assert.deepEqual(templateKeys, declaredKeys);
  assert.equal(settingsTemplate.CLAUDE_MEM_PROVIDER, 'openai-compatible');
  assert.equal(settingsTemplate.CLAUDE_MEM_OPENAI_COMPAT_PRESET, 'custom');
  assert.equal(
    settingsTemplate.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL,
    'http://localhost:10100/v1',
  );
  assert.equal(settingsTemplate.CLAUDE_MEM_OPENAI_COMPAT_MODEL, 'gpt-6.1-terra');
  assert.equal(settingsTemplate.CLAUDE_MEM_OPENAI_COMPAT_REASONING_EFFORT, 'medium');
  assert.equal(settingsTemplate.CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE, '8');
  assert.equal(settingsTemplate.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER, 'gemini');
  assert.equal(settingsTemplate.CLAUDE_MEM_GEMINI_MODEL, 'gemini-flash-latest');
  assert.equal(settingsTemplate.CLAUDE_MEM_GEMINI_RATE_LIMITING_ENABLED, 'true');
  assert.equal(CLAUDE_MEM_EXCLUDED_KEYS.includes('CLAUDE_MEM_OPENAI_COMPAT_API_KEY'), true);
  assert.equal(CLAUDE_MEM_EXCLUDED_KEYS.includes('CLAUDE_MEM_GEMINI_API_KEY'), true);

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
  const codexConfigEntry = codexRestore.find((e) => e.id === 'codex:config.toml');
  assert.deepEqual(codexConfigEntry?.mergeSpec, {
    type: 'codex-toml',
    tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS,
    mcpServers: MANAGED_CODEX_MCP_SERVERS,
  });
  assert.equal(Object.keys(MANAGED_CODEX_TOML_TABLE_KEYS).length, 8);
  assert.equal(
    Object.values(MANAGED_CODEX_TOML_TABLE_KEYS).reduce((sum, list) => sum + list.length, 0),
    16,
  );
  assert.deepEqual(MANAGED_CODEX_MCP_SERVERS, [
    'mcp_servers.chrome-devtools',
    'mcp_servers.playwright',
    'mcp_servers.ben-cocos-mcp',
  ]);
  const codexPull = buildCodexEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'pull',
  });
  assert.equal(codexPull.length, 3);
  assert.equal(codexPull.some((e) => e.id.endsWith('config.toml')), false);

  const codexDiag = buildCodexDiagnosticEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
  });
  assert.equal(codexDiag.length, 1);
  assert.deepEqual(codexDiag[0], {
    id: 'codex:config.toml',
    scope: 'codex',
    kind: 'file',
    repoPath: '/opt/repo/codex/config.toml',
    homePath: '/opt/home/.codex/config.toml',
    mergeSpec: {
      type: 'codex-toml',
      tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS,
      mcpServers: MANAGED_CODEX_MCP_SERVERS,
    },
  });
  const codexDiagWin = buildCodexDiagnosticEntries({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    repoRoot: 'D:\\repo',
  });
  assert.equal(codexDiagWin[0].repoPath, 'D:/repo/codex/config.toml');
  assert.equal(codexDiagWin[0].homePath, 'C:/Users/Alice/.codex/config.toml');

  const codexTemplateRaw = readFileSync(path.join(REPO_ROOT, 'codex', 'config.toml'), 'utf8');
  const codexTemplateRendered = renderCodexConfig(codexTemplateRaw, '/opt/home/.codex');
  const mergedCodex = mergeCodexConfigToml({
    existingRaw: undefined,
    templateRendered: codexTemplateRendered,
    codexHome: '/opt/home/.codex',
    tableKeys: codexDiag[0].mergeSpec.tableKeys,
    mcpServers: codexDiag[0].mergeSpec.mcpServers,
    filePath: codexDiag[0].homePath,
  });
  assert.equal(mergedCodex.changed, true);
  const codexDrift = diagnoseCodexConfigTomlDrift({
    existingRaw: mergedCodex.content,
    templateRendered: codexTemplateRendered,
    codexHome: '/opt/home/.codex',
    tableKeys: codexDiag[0].mergeSpec.tableKeys,
    mcpServers: codexDiag[0].mergeSpec.mcpServers,
    filePath: codexDiag[0].homePath,
  });
  assert.equal(codexDrift.differs, false);

  const agRestore = buildAntigravityEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'restore',
  });
  assert.equal(agRestore.length, 22);
  const promptEntry = agRestore.find((e) => e.id === 'antigravity:sidecars/claude-mem-personal-distill/prompt.md');
  assert.equal(promptEntry?.placeholderMode, 'sidecar-prompt');
  for (const noneId of [
    'antigravity:sidecars/claude-mem-personal-distill/scheduler-lib.mjs',
    'antigravity:sidecars/claude-mem-personal-distill/scheduler.mjs',
    'antigravity:sidecars/claude-mem-personal-distill/scheduler.test.mjs',
    'antigravity:claude-mem/scripts/antigravity-hook-wrapper.mjs',
    'antigravity:claude-mem/scripts/antigravity-hook-wrapper.test.mjs',
    'antigravity:claude-mem/workspaces/general/.claude-mem-project',
  ]) {
    const found = agRestore.find((e) => e.id === noneId);
    assert.equal(found?.placeholderMode, 'none', `预期 placeholderMode 为 none: ${noneId}`);
  }
  const agPull = buildAntigravityEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'pull',
  });
  assert.equal(agPull.length, 19);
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

  // 5. 直接与 src/json-merge.mjs 对接验证 mergeSpec 契约一致性
  const configDiagEntry = agDiag.find((e) => e.id === 'antigravity:config.json');
  const settingsDiagEntry = agDiag.find((e) => e.id === 'antigravity:claude-mem/settings.json');
  assert.equal(configDiagEntry.mergeSpec.mode, 'paths');
  assert.equal(settingsDiagEntry.mergeSpec.mode, 'flat');
  assert.deepEqual(settingsDiagEntry.mergeSpec.requiredProjectEnvironments, REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS);

  const configDrift = diagnoseWhitelistedDrift(
    JSON.stringify(configTemplate),
    configTemplate,
    configDiagEntry.mergeSpec,
    { filePath: configDiagEntry.homePath },
  );
  assert.equal(configDrift.differs, false);

  const settingsDrift = diagnoseWhitelistedDrift(
    JSON.stringify({
      ...settingsTemplate,
      CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'openai-compat-secret-placeholder',
      CLAUDE_MEM_GEMINI_API_KEY: 'secret-placeholder',
    }),
    settingsTemplate,
    settingsDiagEntry.mergeSpec,
    { filePath: settingsDiagEntry.homePath },
  );
  assert.equal(settingsDrift.differs, false);

  const settingsStatusDrift = diagnoseWhitelistedDrift(
    JSON.stringify({
      ...settingsTemplate,
      CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'openai-compat-secret-placeholder',
      CLAUDE_MEM_GEMINI_API_KEY: 'secret-placeholder',
    }),
    settingsTemplate,
    settingsDiagEntry.mergeSpec,
    { filePath: settingsDiagEntry.homePath, includeRequiredProjectEnvironments: true },
  );
  assert.deepEqual(settingsStatusDrift, {
    differs: true,
    changedKeys: ['CLAUDE_MEM_PROJECT_ENVIRONMENTS'],
    unknownKeys: [],
  });

  const mergedConfig = mergeWhitelistedPaths(undefined, configTemplate, configDiagEntry.mergeSpec.managedPaths, {
    filePath: configDiagEntry.homePath,
  });
  assert.equal(mergedConfig.changed, true);

  const mergedSettings = mergeFlatWhitelistedKeys(
    undefined,
    settingsTemplate,
    settingsDiagEntry.mergeSpec.managedKeys,
    {
      filePath: settingsDiagEntry.homePath,
      requiredProjectEnvironments: settingsDiagEntry.mergeSpec.requiredProjectEnvironments,
    },
  );
  assert.equal(mergedSettings.changed, true);

  const skillsEntry = agRestore.find((e) => e.id === 'antigravity:skills.json');
  assert.equal(skillsEntry.placeholderMode, 'none');
  const mergedSkills = mergeSkillsJson(undefined, {
    homeDir: '/opt/home',
    platform: 'darwin',
    filePath: skillsEntry.homePath,
  });
  assert.equal(mergedSkills.changed, true);

  const hooksEntry = agRestore.find((e) => e.id === 'antigravity:hooks.json');
  const hooksTemplate = loadJson('antigravity/hooks.json');
  const mergedHooks = mergeNestedKey(
    undefined,
    hooksEntry.mergeSpec.containerKey,
    hooksEntry.mergeSpec.entryKey,
    hooksTemplate[hooksEntry.mergeSpec.entryKey],
    { filePath: hooksEntry.homePath },
  );
  assert.equal(mergedHooks.changed, true);

  // 6. status 模式、pull 方向与非法入参校验
  const sharedStatus = buildSharedEntries({
    platform: 'darwin',
    homeDir: ' /opt/home ',
    repoRoot: ' /opt/repo ',
    mode: 'status',
  });
  assert.equal(sharedStatus.length, 3);
  assert.equal(sharedStatus[0].homePath, '/opt/home/.agents/skills/requesting-code-review');

  const sharedPull = buildSharedEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'pull',
  });
  assert.equal(sharedPull[0].source, '/opt/home/.agents/skills/requesting-code-review');
  assert.equal(sharedPull[0].target, '/opt/repo/shared/skills/requesting-code-review');

  assert.throws(
    () =>
      buildSharedEntries({
        platform: 'darwin',
        homeDir: '/opt/home',
        repoRoot: '/opt/repo',
        mode: 'pull',
        creatorFrameworkPath: '/opt/cf',
      }),
    /creatorFrameworkPath|pull/,
  );

  const agStatus = buildAntigravityEntries({
    platform: 'darwin',
    homeDir: '/opt/home',
    repoRoot: '/opt/repo',
    mode: 'status',
  });
  assert.equal(agStatus.length, 22);
  assert.equal(agPull[0].source, '/opt/home/.gemini/GEMINI.md');
  assert.equal(agPull[0].target, '/opt/repo/antigravity/GEMINI.md');

  const codexStatus = buildCodexEntries({
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    repoRoot: 'D:\\repo',
    mode: 'status',
  });
  assert.equal(codexStatus.length, 4);
  assert.equal(codexPull[0].source, '/opt/home/.codex/AGENTS.md');
  assert.equal(codexPull[0].target, '/opt/repo/codex/AGENTS.md');

  assert.throws(
    () => buildCodexEntries({ platform: 'linux', homeDir: '/opt/home', repoRoot: '/opt/repo', mode: 'restore' }),
    RangeError,
  );
  assert.throws(
    () => buildCodexDiagnosticEntries({ platform: 'linux', homeDir: '/opt/home', repoRoot: '/opt/repo' }),
    RangeError,
  );
  assert.throws(
    () => buildCodexDiagnosticEntries({ platform: 'darwin', homeDir: '   ', repoRoot: '/opt/repo' }),
    TypeError,
  );
  assert.throws(
    () => buildAntigravityEntries({ platform: 'darwin', homeDir: '   ', repoRoot: '/opt/repo', mode: 'restore' }),
    TypeError,
  );
});
