import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  formatParityCheckReport,
  formatParityDiffReport,
  formatParityMarkReport,
  parseParityCliArgs,
  printParityUsage,
  runParityCli,
} from '../scripts/parity-sync.mjs';
import {
  DEFAULT_TRAILER_KEY,
  DIRECTION_KEYS,
  PARITY_LEDGER_FILENAME,
  PARITY_SCHEMA_VERSION,
  ParityRuntimeError,
  ParityUsageError,
  applyParityMark,
  auditParityLedger,
  cleanGitEnv,
  collectParityDiff,
  defaultRunGit,
  matchPathPattern,
  normalizeDirectionInput,
  normalizeRelPath,
  parseGitNumstatLog,
  parseSyncFromTrailers,
  readParityLedger,
  resolveTrackDirectionTargets,
  validateLedgerSchema,
  validatePathPattern,
} from '../src/parity-sync.mjs';

const VALID_SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VALID_SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsure(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeLedger(repoRoot, ledger) {
  writeFileEnsure(
    path.join(repoRoot, PARITY_LEDGER_FILENAME),
    `${JSON.stringify(ledger, null, 2)}\n`,
  );
}

function makeBaseLedger(overrides = {}) {
  return {
    schemaVersion: PARITY_SCHEMA_VERSION,
    repoId: 'test-parity-repo',
    trailerKey: DEFAULT_TRAILER_KEY,
    globalIgnorePaths: ['**/*.test.mjs'],
    tracks: [
      {
        id: 'hooks',
        description: '双端钩子同步轨道',
        antigravityPaths: ['ag/hooks/'],
        codexPaths: ['codex/hooks/'],
        sharedWatchPaths: [],
        platformOnlyPaths: {
          antigravity: ['ag/hooks/ag-only.mjs'],
          codex: [],
        },
        ignorePaths: [],
        directions: {
          antigravityToCodex: {
            watermarkCommit: VALID_SHA_A,
            deferred: [],
          },
          codexToAntigravity: {
            watermarkCommit: VALID_SHA_A,
            deferred: [],
          },
        },
      },
    ],
    ...overrides,
  };
}

function populateBaseFiles(repoRoot) {
  writeFileEnsure(path.join(repoRoot, 'ag', 'hooks', 'main.mjs'), 'export const a = 1;\n');
  writeFileEnsure(path.join(repoRoot, 'ag', 'hooks', 'ag-only.mjs'), 'export const agOnly = 1;\n');
  writeFileEnsure(path.join(repoRoot, 'codex', 'hooks', 'main.mjs'), 'export const b = 1;\n');
  writeFileEnsure(path.join(repoRoot, 'codex', 'AGENTS.md'), '# Codex Rules\n');
  writeFileEnsure(path.join(repoRoot, 'payload', 'skills', 'alpha', 'SKILL.md'), '# Alpha\n');
  writeFileEnsure(path.join(repoRoot, 'payload', 'skills', 'alpha', 'agents', 'openai.yaml'), 'name: alpha\n');
}

function runGitChecked(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: cleanGitEnv(process.env),
  });
  assert.equal(
    res.status,
    0,
    `git ${args.join(' ')} 失败: status=${res.status}, stderr=${res.stderr}, stdout=${res.stdout}`,
  );
  return res.stdout.trim();
}

function gitCommitAll(repoRoot, message) {
  runGitChecked(repoRoot, ['add', '-A']);
  runGitChecked(repoRoot, [
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    message,
  ]);
  return runGitChecked(repoRoot, ['rev-parse', 'HEAD']);
}

function initGitRepo(repoRoot) {
  runGitChecked(repoRoot, ['init']);
  populateBaseFiles(repoRoot);
  return gitCommitAll(repoRoot, 'chore: 初始基线提交');
}

test('导出常量、错误类、defaultRunGit 与 cleanGitEnv 清理全部 GIT_* 干扰变量且保留非 Git 变量', () => {
  assert.equal(PARITY_SCHEMA_VERSION, 1);
  assert.equal(DEFAULT_TRAILER_KEY, 'Sync-From');
  assert.equal(PARITY_LEDGER_FILENAME, 'parity-sync.json');
  assert.deepEqual(DIRECTION_KEYS, ['antigravityToCodex', 'codexToAntigravity', 'sharedWatch']);
  assert.equal(Object.isFrozen(DIRECTION_KEYS), true);

  const usageErr = new ParityUsageError('参数错误');
  assert.ok(usageErr instanceof Error);
  assert.equal(usageErr.name, 'ParityUsageError');
  assert.equal(usageErr.exitCode, 2);

  const runtimeErr = new ParityRuntimeError('运行错误');
  assert.ok(runtimeErr instanceof Error);
  assert.equal(runtimeErr.name, 'ParityRuntimeError');
  assert.equal(runtimeErr.exitCode, 1);

  const rawEnv = {
    PATH: '/usr/bin:/bin',
    CUSTOM_FLAG: 'keep-me',
    GIT_DIR: '/tmp/fake.git',
    GIT_WORK_TREE: '/tmp/fake-wt',
    GIT_INDEX_FILE: '/tmp/fake-index',
    GIT_COMMON_DIR: '/tmp/fake-common',
    GIT_OBJECT_DIRECTORY: '/tmp/fake-objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/fake-alt',
    GIT_PREFIX: 'sub/',
    GIT_CONFIG_PARAMETERS: "'core.autocrlf=false'",
    git_dir: '/tmp/lower-case.git',
    GIT_EXEC_PATH: '/usr/libexec/git-core',
    GIT_SSH: '/usr/bin/ssh',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
    GIT_TERMINAL_PROMPT: '0',
  };
  const cleaned = cleanGitEnv(rawEnv);

  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.CUSTOM_FLAG, 'keep-me');
  assert.equal(cleaned.GIT_EXEC_PATH, '/usr/libexec/git-core');
  assert.equal(cleaned.GIT_SSH, '/usr/bin/ssh');
  assert.equal(cleaned.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes');
  assert.equal(cleaned.GIT_TERMINAL_PROMPT, '0');

  for (const removedKey of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'GIT_CONFIG_PARAMETERS',
    'git_dir',
  ]) {
    assert.equal(Object.hasOwn(cleaned, removedKey), false, `应清理 ${removedKey}`);
  }
  assert.equal(rawEnv.GIT_DIR, '/tmp/fake.git', '不应原地修改入参 env');

  const ver = defaultRunGit(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.error, null);
  assert.match(ver.stdout, /git version/i);
});

test('validatePathPattern 与 matchPathPattern 覆盖精确文件、目录前缀、单双星 glob、Windows 路径归一及非法语法拒绝', () => {
  assert.equal(normalizeRelPath('codex\\hooks\\a.mjs'), 'codex/hooks/a.mjs');
  assert.equal(normalizeRelPath('./codex\\hooks\\sub\\a.mjs'), 'codex/hooks/sub/a.mjs');
  assert.equal(normalizeRelPath('codex//hooks/a.mjs'), 'codex/hooks/a.mjs');

  const exact = validatePathPattern('codex/AGENTS.md');
  assert.deepEqual(exact, {
    ok: true,
    isGlob: false,
    isDirPrefix: false,
    staticPrefix: 'codex/AGENTS.md',
  });

  const dirPrefix = validatePathPattern('codex/hooks/');
  assert.deepEqual(dirPrefix, {
    ok: true,
    isGlob: false,
    isDirPrefix: true,
    staticPrefix: 'codex/hooks',
  });

  const singleStar = validatePathPattern('payload/skills/*/SKILL.md');
  assert.deepEqual(singleStar, {
    ok: true,
    isGlob: true,
    isDirPrefix: false,
    staticPrefix: 'payload/skills',
  });

  const doubleStarDir = validatePathPattern('**/agents/openai.yaml');
  assert.deepEqual(doubleStarDir, {
    ok: true,
    isGlob: true,
    isDirPrefix: false,
    staticPrefix: '',
  });

  const doubleStarTest = validatePathPattern('**/*.test.mjs');
  assert.deepEqual(doubleStarTest, {
    ok: true,
    isGlob: true,
    isDirPrefix: false,
    staticPrefix: '',
  });

  // 匹配断言
  assert.equal(matchPathPattern('codex\\hooks\\a.mjs', 'codex/hooks/'), true);
  assert.equal(matchPathPattern('codex/hooks/sub/a.mjs', 'codex/hooks/'), true);
  assert.equal(matchPathPattern('codex/hooks-extra/a.mjs', 'codex/hooks/'), false);
  assert.equal(matchPathPattern('codex/hooks/', 'codex/hooks/'), false);
  assert.equal(matchPathPattern('codex/hooks/sub/', 'codex/hooks/'), false);

  // 含盘符或 .. 穿越的待测路径统一拒绝
  const winDriveTestFile = ['C:', 'foo', 'a.test.mjs'].join('\\');
  assert.equal(matchPathPattern(winDriveTestFile, '**/*.test.mjs'), false);
  assert.equal(matchPathPattern('../outside/a.test.mjs', '**/*.test.mjs'), false);
  assert.equal(matchPathPattern('codex/hooks/../a.mjs', 'codex/hooks/'), false);

  // 目录前缀 glob 正反例
  assert.equal(matchPathPattern('codex/sub/a.mjs', 'codex/*/'), true);
  assert.equal(matchPathPattern('codex/sub/nested/a.mjs', 'codex/*/'), true);
  assert.equal(matchPathPattern('codex/sub', 'codex/*/'), false);
  assert.equal(matchPathPattern('codex/sub/', 'codex/*/'), false);
  assert.equal(matchPathPattern('codex/a.mjs', 'codex/*/'), false);

  assert.equal(matchPathPattern('codex/AGENTS.md', 'codex/AGENTS.md'), true);
  assert.equal(matchPathPattern('codex\\AGENTS.md', 'codex/AGENTS.md'), true);
  assert.equal(matchPathPattern('codex/AGENTS.md.bak', 'codex/AGENTS.md'), false);

  assert.equal(matchPathPattern('codex/hooks/sub/a.test.mjs', '**/*.test.mjs'), true);
  assert.equal(matchPathPattern('root.test.mjs', '**/*.test.mjs'), true);
  assert.equal(matchPathPattern('codex/hooks/sub/a.mjs', '**/*.test.mjs'), false);

  assert.equal(matchPathPattern('payload/skills/foo/SKILL.md', 'payload/skills/*/SKILL.md'), true);
  assert.equal(matchPathPattern('payload/skills/a/b/SKILL.md', 'payload/skills/*/SKILL.md'), false);

  assert.equal(matchPathPattern('agents/openai.yaml', '**/agents/openai.yaml'), true);
  assert.equal(matchPathPattern('payload/skills/foo/agents/openai.yaml', '**/agents/openai.yaml'), true);
  assert.equal(matchPathPattern('payload/skills/foo/agents/other.yaml', '**/agents/openai.yaml'), false);

  assert.equal(matchPathPattern('payload/skills/alpha/SKILL.md', 'payload/skills/**'), true);
  assert.equal(matchPathPattern('payload/skills', 'payload/skills/**'), false);
  assert.equal(matchPathPattern('a/b/c.mjs', 'a/**/c.mjs'), true);
  assert.equal(matchPathPattern('a/c.mjs', 'a/**/c.mjs'), true);

  // 非法语法拒绝（用拼接构造盘符路径，避免触发源码字面量扫描）
  const drivePattern = ['C:', 'foo'].join('/');
  const invalidPatterns = [
    '',
    '   ',
    'codex\\hooks\\a.mjs',
    '/etc/passwd',
    drivePattern,
    'a//b',
    '../a',
    './a',
    'a/../b',
    'a/./b',
    'a**b',
    'a/***/b',
    'a?.mjs',
    'a[0].mjs',
    '{a,b}.mjs',
  ];
  for (const bad of invalidPatterns) {
    const res = validatePathPattern(bad);
    assert.equal(res.ok, false, `非法模式应被拒绝: ${JSON.stringify(bad)}`);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
    assert.equal(matchPathPattern('codex/AGENTS.md', bad), false);
  }
});

test('validateLedgerSchema 强制严格白名单拒绝未知键、校验方向与槽位一一对应、SHA 与 deferred 约束', () => {
  const valid = validateLedgerSchema(makeBaseLedger());
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.deepEqual(valid.errors, []);

  // 顶层未知键
  const topUnknown = validateLedgerSchema(makeBaseLedger({ extraKey: true }));
  assert.equal(topUnknown.ok, false);
  assert.ok(topUnknown.errors.some((e) => e.ruleId === 'parity-schema-unknown-key'));

  // 轨道未知键
  const trackUnknownLedger = makeBaseLedger();
  trackUnknownLedger.tracks[0].unknownTrackProp = 123;
  const trackUnknown = validateLedgerSchema(trackUnknownLedger);
  assert.equal(trackUnknown.ok, false);
  assert.ok(trackUnknown.errors.some((e) => e.ruleId === 'parity-schema-unknown-key'));

  // 方向未知键（如拼写错误 waterMarkCommit）
  const dirUnknownLedger = makeBaseLedger();
  dirUnknownLedger.tracks[0].directions.antigravityToCodex.waterMarkCommit = VALID_SHA_A;
  const dirUnknown = validateLedgerSchema(dirUnknownLedger);
  assert.equal(dirUnknown.ok, false);
  assert.ok(dirUnknown.errors.some((e) => e.ruleId === 'parity-schema-unknown-key'));

  // deferred 元素未知键
  const deferredUnknownLedger = makeBaseLedger();
  deferredUnknownLedger.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: VALID_SHA_B, note: '暂缓原因', extra: 1 },
  ];
  const deferredUnknown = validateLedgerSchema(deferredUnknownLedger);
  assert.equal(deferredUnknown.ok, false);
  assert.ok(deferredUnknown.errors.some((e) => e.ruleId === 'parity-schema-unknown-key'));

  // 方向与槽位一一对应：antigravityPaths 为空却声明 antigravityToCodex
  const emptyAgWithDir = makeBaseLedger();
  emptyAgWithDir.tracks[0].antigravityPaths = [];
  emptyAgWithDir.tracks[0].platformOnlyPaths.antigravity = [];
  const resEmptyAg = validateLedgerSchema(emptyAgWithDir);
  assert.equal(resEmptyAg.ok, false);
  assert.ok(resEmptyAg.errors.some((e) => e.ruleId === 'parity-schema-direction-mismatch'));

  // codexPaths 非空却缺 codexToAntigravity
  const missingC2a = makeBaseLedger();
  delete missingC2a.tracks[0].directions.codexToAntigravity;
  const resMissingC2a = validateLedgerSchema(missingC2a);
  assert.equal(resMissingC2a.ok, false);
  assert.ok(resMissingC2a.errors.some((e) => e.ruleId === 'parity-schema-direction-mismatch'));

  // sharedWatchPaths 非空且仅启用 codexToAntigravity + sharedWatch 的非对称轨道放行
  const asymmetricLedger = makeBaseLedger({
    globalIgnorePaths: undefined,
    tracks: [
      {
        id: 'templates-skills',
        description: '仅 Codex 侧与共享观察轨道',
        antigravityPaths: [],
        codexPaths: ['codex/AGENTS.md'],
        sharedWatchPaths: ['payload/skills/*/SKILL.md'],
        directions: {
          codexToAntigravity: { watermarkCommit: VALID_SHA_A, deferred: [] },
          sharedWatch: { watermarkCommit: VALID_SHA_A, deferred: [] },
        },
      },
    ],
  });
  delete asymmetricLedger.globalIgnorePaths;
  assert.equal(validateLedgerSchema(asymmetricLedger).ok, true);

  // sharedWatchPaths 为空却声明 sharedWatch 拒绝
  const extraSharedDir = makeBaseLedger();
  extraSharedDir.tracks[0].directions.sharedWatch = { watermarkCommit: VALID_SHA_A, deferred: [] };
  const resExtraShared = validateLedgerSchema(extraSharedDir);
  assert.equal(resExtraShared.ok, false);
  assert.ok(resExtraShared.errors.some((e) => e.ruleId === 'parity-schema-direction-mismatch'));

  // 重复轨道 id 拒绝
  const dupTrackId = makeBaseLedger();
  dupTrackId.tracks.push(structuredClone(dupTrackId.tracks[0]));
  const resDupTrack = validateLedgerSchema(dupTrackId);
  assert.equal(resDupTrack.ok, false);
  assert.ok(resDupTrack.errors.some((e) => e.ruleId === 'parity-schema-duplicate-track-id'));

  // 非 40 位小写 hex SHA（短 SHA、大写 hex）
  const badShaShort = makeBaseLedger();
  badShaShort.tracks[0].directions.antigravityToCodex.watermarkCommit = 'd8eda4a';
  assert.equal(validateLedgerSchema(badShaShort).ok, false);

  const badShaUpper = makeBaseLedger();
  badShaUpper.tracks[0].directions.antigravityToCodex.watermarkCommit = VALID_SHA_A.toUpperCase();
  assert.equal(validateLedgerSchema(badShaUpper).ok, false);

  // 重复 deferred[].sha
  const dupDeferred = makeBaseLedger();
  dupDeferred.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: VALID_SHA_B, note: '第一次登记' },
    { sha: VALID_SHA_B, note: '重复登记' },
  ];
  const resDupDeferred = validateLedgerSchema(dupDeferred);
  assert.equal(resDupDeferred.ok, false);
  assert.ok(resDupDeferred.errors.some((e) => e.ruleId === 'parity-schema-deferred-duplicate'));

  // 空白 note 与缺失 description
  const blankNote = makeBaseLedger();
  blankNote.tracks[0].directions.antigravityToCodex.deferred = [{ sha: VALID_SHA_B, note: '   \t ' }];
  assert.equal(validateLedgerSchema(blankNote).ok, false);

  const missingDesc = makeBaseLedger();
  missingDesc.tracks[0].description = '   ';
  assert.equal(validateLedgerSchema(missingDesc).ok, false);

  // 个人路径防泄漏：用拼接构造避免源码字面量误报
  const posixReal = `/${'Users'}/${'alice'}/work`;
  const linuxReal = `/${'home'}/${'bob'}/cfg`;
  const winSlashReal = ['D:', 'Users', 'carol', 'repo'].join('/');
  const winBackslashLowerReal = ['E:', 'users', 'dave', 'repo'].join('\\');
  const mixedPlaceholderAndReal = `先用 /${'Users'}/<name>/ok 再带 /${'Users'}/${'mallory'}/leak`;
  const winMixedPlaceholderAndReal =
    `${['C:', 'Users', '<name>', 'ok'].join('\\')} 以及 ${['D:', 'users', 'eve', 'leak'].join('\\')}`;
  const placeholderSuffixReal = `不要写 /${'Users'}/<name>${'alice'}/bad`;
  const placeholderPrefixReal = `不要写 /${'Users'}/${'alice'}<name>/bad`;

  const leakCases = [
    { text: posixReal, secretToken: 'alice' },
    { text: linuxReal, secretToken: 'bob' },
    { text: winSlashReal, secretToken: 'carol' },
    { text: winBackslashLowerReal, secretToken: 'dave' },
    { text: mixedPlaceholderAndReal, secretToken: 'mallory' },
    { text: winMixedPlaceholderAndReal, secretToken: 'eve' },
    { text: placeholderSuffixReal, secretToken: 'alice' },
    { text: placeholderPrefixReal, secretToken: 'alice' },
  ];

  for (const { text: leaked, secretToken } of leakCases) {
    const leakDesc = makeBaseLedger();
    leakDesc.tracks[0].description = `备注包含 ${leaked}`;
    const descRes = validateLedgerSchema(leakDesc);
    assert.equal(descRes.ok, false, `description 中真实路径应被拦截: ${leaked}`);
    const descErr = descRes.errors.find((e) => e.ruleId === 'parity-personal-path');
    assert.ok(descErr);
    assert.equal(descErr.message.includes(secretToken), false, 'description 报错禁止回显真实用户名');
    assert.equal(descErr.message.includes(leaked), false, 'description 报错禁止回显原路径');

    const leakNote = makeBaseLedger();
    leakNote.tracks[0].directions.antigravityToCodex.deferred = [
      { sha: VALID_SHA_B, note: `待处理 ${leaked}` },
    ];
    const noteRes = validateLedgerSchema(leakNote);
    assert.equal(noteRes.ok, false, `note 中真实路径应被拦截: ${leaked}`);
    const noteErr = noteRes.errors.find((e) => e.ruleId === 'parity-personal-path');
    assert.ok(noteErr);
    assert.equal(noteErr.message.includes(secretToken), false, 'note 报错禁止回显真实用户名');
    assert.equal(noteErr.message.includes(leaked), false, 'note 报错禁止回显原路径');
  }

  // 路径字段中包含真实个人路径必须拦截，且错误消息不得回显真实用户名或原路径
  const leakedPathItem = `prefix/${'Users'}/${'alice'}/secret.md`;
  const leakInPath = makeBaseLedger();
  leakInPath.tracks[0].ignorePaths = [leakedPathItem];
  const pathLeakRes = validateLedgerSchema(leakInPath);
  assert.equal(pathLeakRes.ok, false);
  const pathLeakErr = pathLeakRes.errors.find((e) => e.ruleId === 'parity-personal-path');
  assert.ok(pathLeakErr);
  assert.equal(pathLeakErr.message.includes('alice'), false, '路径字段报错禁止回显真实用户名');
  assert.equal(pathLeakErr.message.includes(leakedPathItem), false, '路径字段报错禁止回显原路径');

  // 合法占位符（含紧跟中文标点、括号、分号及英文句末标点）全部放行
  const safePlaceholderLedger = makeBaseLedger();
  const winPlaceholderWithCnPeriod = `${['C:', 'Users', '<name>'].join('\\')}。说明`;
  safePlaceholderLedger.tracks[0].description =
    `参考 (/${'Users'}/<name>) 的路径；不要写死 /${'Users'}/<name>，改用占位；${winPlaceholderWithCnPeriod}；示例 /${'home'}/{{USER}}; 完毕，见 /${'Users'}/<name>.`;
  safePlaceholderLedger.tracks[0].directions.antigravityToCodex.deferred = [
    {
      sha: VALID_SHA_B,
      note: `仅含占位 /${'Users'}/{{HOME}}/x、(${['D:', 'users', '{{USER}}'].join('/')}) 与 【/${'home'}/<name>】`,
    },
  ];
  const safeRes = validateLedgerSchema(safePlaceholderLedger);
  assert.equal(safeRes.ok, true, JSON.stringify(safeRes.errors));
});

test('readParityLedger 复用静态 1–5 项全量校验且跳过第 6 项 Git 校验', (t) => {
  const tmpDir = makeTempDir('parity-read-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. 文件缺失抛出 ParityRuntimeError(exitCode=1)
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 2. 非法 JSON 抛出 ParityRuntimeError
  writeFileEnsure(path.join(tmpDir, PARITY_LEDGER_FILENAME), '{ invalid json');
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 3. 未知键抛出 ParityRuntimeError
  populateBaseFiles(tmpDir);
  writeLedger(tmpDir, makeBaseLedger({ extraField: 'nope' }));
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 4. 磁盘文件/目录类型错配（目录漏写 /）抛出 ParityRuntimeError
  const badDirType = makeBaseLedger();
  badDirType.tracks[0].codexPaths = ['codex/hooks'];
  writeLedger(tmpDir, badDirType);
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 5. 同轨槽位重叠抛出 ParityRuntimeError
  const overlapLedger = makeBaseLedger();
  overlapLedger.tracks[0].codexPaths = ['codex/hooks/', 'ag/hooks/main.mjs'];
  writeLedger(tmpDir, overlapLedger);
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 6. platformOnlyPaths 越界抛出 ParityRuntimeError
  const outOfBoundsLedger = makeBaseLedger();
  outOfBoundsLedger.tracks[0].platformOnlyPaths.antigravity = ['codex/AGENTS.md'];
  writeLedger(tmpDir, outOfBoundsLedger);
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 7. 静态合法但无 .git 且 watermarkCommit 为伪 SHA 时正常返回
  writeLedger(tmpDir, makeBaseLedger());
  const readOk = readParityLedger({ repoRoot: tmpDir });
  assert.equal(readOk.ledgerPath, path.join(tmpDir, PARITY_LEDGER_FILENAME));
  assert.equal(readOk.ledger.repoId, 'test-parity-repo');
  assert.equal(typeof readOk.rawText, 'string');

  // 8. 在真实 Git 仓库中即使 watermarkCommit 不存在或非 HEAD 祖先，readParityLedger 仍跳过第 6 项正常返回
  const gitRepo = makeTempDir('parity-read-git-');
  t.after(() => fs.rmSync(gitRepo, { recursive: true, force: true }));
  initGitRepo(gitRepo);

  // 创建旁路分支提交后切回，使其成为存在但非 HEAD 祖先的 SHA
  runGitChecked(gitRepo, ['checkout', '-b', 'side-only']);
  writeFileEnsure(path.join(gitRepo, 'side.txt'), 'side\n');
  const nonAncestorSha = gitCommitAll(gitRepo, 'chore: 侧分支提交');
  runGitChecked(gitRepo, ['checkout', '-']);

  const badWatermarkLedger = makeBaseLedger();
  badWatermarkLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = VALID_SHA_A;
  badWatermarkLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = nonAncestorSha;
  writeLedger(gitRepo, badWatermarkLedger);

  const loadedInGit = readParityLedger({ repoRoot: gitRepo });
  assert.equal(loadedInGit.ledger.tracks[0].directions.antigravityToCodex.watermarkCommit, VALID_SHA_A);
  assert.equal(loadedInGit.ledger.tracks[0].directions.codexToAntigravity.watermarkCommit, nonAncestorSha);
});

test('auditParityLedger 在无 .git 夹具上执行静态 1–5 项校验并降级跳过第 6 项', (t) => {
  const tmpDir = makeTempDir('parity-audit-static-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  populateBaseFiles(tmpDir);

  // 1. 合法账本 + globalIgnorePaths / ignorePaths 0 匹配不报错 + 无 .git 返回 parity-git-skipped-no-repo
  const cleanLedger = makeBaseLedger({
    globalIgnorePaths: ['**/*.test.mjs', 'nonexistent/dir/'],
  });
  cleanLedger.tracks[0].ignorePaths = ['never/matches/*.md'];
  writeLedger(tmpDir, cleanLedger);

  const okRes = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
  assert.deepEqual(okRes.errors, []);
  assert.deepEqual(okRes.warnings, []);
  assert.ok(okRes.infos.some((i) => i.ruleId === 'parity-git-skipped-no-repo'));
  assert.deepEqual(okRes.summary, { tracks: 1, directions: 2, deferredCount: 0 });

  // 2. 正向非 glob 目录漏写 / 报 error
  const dirMissingSlash = makeBaseLedger();
  dirMissingSlash.tracks[0].codexPaths = ['codex/hooks'];
  writeLedger(tmpDir, dirMissingSlash);
  const resDirMissingSlash = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resDirMissingSlash.ok, false);
  assert.ok(resDirMissingSlash.errors.some((e) => e.ruleId === 'parity-path-type-mismatch'));

  // 3. 正向非 glob 文件误加 / 报 error
  const fileWithSlash = makeBaseLedger();
  fileWithSlash.tracks[0].codexPaths = ['codex/AGENTS.md/'];
  writeLedger(tmpDir, fileWithSlash);
  const resFileWithSlash = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resFileWithSlash.ok, false);
  assert.ok(resFileWithSlash.errors.some((e) => e.ruleId === 'parity-path-type-mismatch'));

  // 4. 正向 glob 静态前缀不存在报 error
  const missingGlobPrefix = makeBaseLedger();
  missingGlobPrefix.tracks[0].codexPaths = ['missing-dir/*/SKILL.md'];
  writeLedger(tmpDir, missingGlobPrefix);
  const resMissingPrefix = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resMissingPrefix.ok, false);
  assert.ok(resMissingPrefix.errors.some((e) => e.ruleId === 'parity-glob-prefix-missing'));

  // 5. 正向 glob 静态前缀存在但匹配 0 文件报 error
  const emptyGlobMatch = makeBaseLedger();
  emptyGlobMatch.tracks[0].codexPaths = ['payload/skills/*/NONEXISTENT.md'];
  writeLedger(tmpDir, emptyGlobMatch);
  const resEmptyGlob = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resEmptyGlob.ok, false);
  assert.ok(resEmptyGlob.errors.some((e) => e.ruleId === 'parity-glob-no-match'));

  // 6. 同轨 antigravityPaths 与 codexPaths 有交集报 error
  const overlapLedger = makeBaseLedger();
  overlapLedger.tracks[0].codexPaths = ['codex/hooks/', 'ag/hooks/main.mjs'];
  writeLedger(tmpDir, overlapLedger);
  const resOverlap = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resOverlap.ok, false);
  assert.ok(resOverlap.errors.some((e) => e.ruleId === 'parity-track-side-overlap'));

  // 7. platformOnlyPaths 匹配 0 文件（空目录）报 error
  fs.mkdirSync(path.join(tmpDir, 'ag', 'hooks', 'empty-sub'), { recursive: true });
  const emptyPlatformOnly = makeBaseLedger();
  emptyPlatformOnly.tracks[0].platformOnlyPaths.antigravity = ['ag/hooks/empty-sub/'];
  writeLedger(tmpDir, emptyPlatformOnly);
  const resEmptyPlatformOnly = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resEmptyPlatformOnly.ok, false);
  assert.ok(resEmptyPlatformOnly.errors.some((e) => e.ruleId === 'parity-platform-only-empty'));

  // 8. platformOnlyPaths 越界匹配轨道外文件（非同侧严格子集）报 error
  const outOfBoundsPlatformOnly = makeBaseLedger();
  outOfBoundsPlatformOnly.tracks[0].platformOnlyPaths.antigravity = ['codex/hooks/main.mjs'];
  writeLedger(tmpDir, outOfBoundsPlatformOnly);
  const resOutOfBounds = auditParityLedger({ repoRoot: tmpDir });
  assert.equal(resOutOfBounds.ok, false);
  assert.ok(resOutOfBounds.errors.some((e) => e.ruleId === 'parity-platform-only-out-of-bounds'));

  // 9. 无 .git 但显式注入自定义 runGit 时仍执行第 6 项 Git 校验（兼容只读 mock 夹具）
  writeLedger(tmpDir, cleanLedger);
  const calledArgs = [];
  const customRunGit = (args) => {
    calledArgs.push(args);
    return { status: 0, stdout: '', stderr: '', error: null };
  };
  const mockGitRes = auditParityLedger({ repoRoot: tmpDir, runGit: customRunGit });
  assert.equal(mockGitRes.ok, true);
  assert.deepEqual(mockGitRes.errors, []);
  assert.deepEqual(mockGitRes.warnings, []);
  assert.ok(mockGitRes.infos.some((i) => i.ruleId === 'parity-ledger-info'));
  assert.ok(calledArgs.some((args) => args.includes('cat-file')));
  assert.ok(calledArgs.some((args) => args.includes('merge-base')));

  // 10. rev-parse 失败（退出码非 0 或 spawn error）时直接记录 parity-git-check-failed 并中止 SHA 循环
  const failedCalls = [];
  const brokenGitRes = auditParityLedger({
    repoRoot: tmpDir,
    runGit: (args) => {
      failedCalls.push(args);
      return { status: 128, stdout: '', stderr: 'fatal: not a git repository', error: null };
    },
  });
  assert.equal(brokenGitRes.ok, false);
  assert.equal(brokenGitRes.errors.length, 1);
  assert.equal(brokenGitRes.errors[0].ruleId, 'parity-git-check-failed');
  assert.match(brokenGitRes.errors[0].message, /not a git repository/);
  assert.equal(failedCalls.length, 1, 'rev-parse 失败后应直接中止，不再循环调用 cat-file');

  const spawnErrCalls = [];
  const spawnErrGitRes = auditParityLedger({
    repoRoot: tmpDir,
    runGit: (args) => {
      spawnErrCalls.push(args);
      return { status: 1, stdout: '', stderr: '', error: new Error('spawn git ENOENT') };
    },
  });
  assert.equal(spawnErrGitRes.ok, false);
  assert.equal(spawnErrGitRes.errors.length, 1);
  assert.equal(spawnErrGitRes.errors[0].ruleId, 'parity-git-check-failed');
  assert.match(spawnErrGitRes.errors[0].message, /spawn git ENOENT/);
  assert.equal(spawnErrCalls.length, 1);

  // 11. merge-base 返回异常退出码（如 unborn HEAD 返回 128）或 error 时附带简短错误原因
  const unbornHeadRes = auditParityLedger({
    repoRoot: tmpDir,
    runGit: (args) => {
      if (args.includes('rev-parse')) return { status: 0, stdout: 'false\n', stderr: '', error: null };
      if (args.includes('cat-file')) return { status: 0, stdout: '', stderr: '', error: null };
      if (args.includes('merge-base')) {
        return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name HEAD', error: null };
      }
      return { status: 0, stdout: '', stderr: '', error: null };
    },
  });
  assert.equal(unbornHeadRes.ok, false);
  const ancErr = unbornHeadRes.errors.find((e) => e.ruleId === 'parity-git-not-ancestor');
  assert.ok(ancErr);
  assert.match(ancErr.message, /Not a valid object name HEAD/);

  // 12. 文件系统权限异常（EACCES）由 auditParityLedger 转为结构化错误且 readParityLedger 统一抛 ParityRuntimeError
  const makeEacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

  const eaccesLedgerFs = {
    ...fs,
    lstatSync: (target) => {
      if (path.basename(target) === PARITY_LEDGER_FILENAME) throw makeEacces();
      return fs.lstatSync(target);
    },
  };
  const eaccesAuditLedger = auditParityLedger({ repoRoot: tmpDir, fsImpl: eaccesLedgerFs });
  assert.equal(eaccesAuditLedger.ok, false);
  assert.ok(eaccesAuditLedger.errors.some((e) => e.ruleId === 'parity-fs-error'));
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir, fsImpl: eaccesLedgerFs }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  const eaccesWalkFs = {
    ...fs,
    readdirSync: () => {
      throw makeEacces();
    },
  };
  const eaccesAuditWalk = auditParityLedger({ repoRoot: tmpDir, fsImpl: eaccesWalkFs });
  assert.equal(eaccesAuditWalk.ok, false);
  assert.ok(eaccesAuditWalk.errors.some((e) => e.ruleId === 'parity-fs-error'));
  assert.throws(
    () => readParityLedger({ repoRoot: tmpDir, fsImpl: eaccesWalkFs }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  const eaccesGitDotFs = {
    ...fs,
    lstatSync: (target) => {
      if (path.basename(target) === '.git') throw makeEacces();
      return fs.lstatSync(target);
    },
  };
  const eaccesAuditGitDot = auditParityLedger({ repoRoot: tmpDir, fsImpl: eaccesGitDotFs });
  assert.equal(eaccesAuditGitDot.ok, false);
  assert.ok(eaccesAuditGitDot.errors.some((e) => e.ruleId === 'parity-fs-error'));
});

test('auditParityLedger 在真实 Git 仓库与 git worktree 上校验对象存在性与 HEAD 祖先关系', (t) => {
  const repoDir = makeTempDir('parity-audit-git-');
  const wtDir = path.join(makeTempDir('parity-audit-wt-parent-'), 'wt-checkout');
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(path.dirname(wtDir), { recursive: true, force: true });
  });

  const c1 = initGitRepo(repoDir);
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const c2 = gitCommitAll(repoDir, 'feat: 第二笔提交');

  // 构造旁路分支提交（存在但非当前 HEAD 祖先）
  runGitChecked(repoDir, ['checkout', '-b', 'side-branch', c1]);
  writeFileEnsure(path.join(repoDir, 'side-only.txt'), 'side branch\n');
  const nonAncestorSha = gitCommitAll(repoDir, 'feat: 旁路分支提交');
  runGitChecked(repoDir, ['checkout', '-']);

  // 普通 .git 目录：合法祖先 SHA 通过
  const okLedger = makeBaseLedger();
  okLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = c1;
  okLedger.tracks[0].directions.antigravityToCodex.deferred = [{ sha: c2, note: '稍后评估' }];
  okLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = c2;
  writeLedger(repoDir, okLedger);

  const okRes = auditParityLedger({ repoRoot: repoDir });
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
  assert.deepEqual(okRes.errors, []);
  assert.deepEqual(okRes.warnings, []);
  assert.ok(okRes.infos.some((i) => i.ruleId === 'parity-ledger-info'));
  assert.equal(okRes.infos.some((i) => i.ruleId === 'parity-git-skipped-no-repo'), false);
  assert.deepEqual(okRes.summary, { tracks: 1, directions: 2, deferredCount: 1 });

  // 普通 .git 目录：不存在 SHA 报 error
  const missingShaLedger = makeBaseLedger();
  missingShaLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = VALID_SHA_A;
  missingShaLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = c2;
  writeLedger(repoDir, missingShaLedger);
  const missingRes = auditParityLedger({ repoRoot: repoDir });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.errors.some((e) => e.ruleId === 'parity-git-commit-missing'));

  // 普通 .git 目录：存在但非 HEAD 祖先 SHA 报 error
  const nonAncLedger = makeBaseLedger();
  nonAncLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = nonAncestorSha;
  nonAncLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = c2;
  writeLedger(repoDir, nonAncLedger);
  const nonAncRes = auditParityLedger({ repoRoot: repoDir });
  assert.equal(nonAncRes.ok, false);
  assert.ok(nonAncRes.errors.some((e) => e.ruleId === 'parity-git-not-ancestor'));

  // git worktree add 产生的 .git 普通文件同样执行完整第 6 项 Git 校验
  runGitChecked(repoDir, ['worktree', 'add', '-b', 'wt-branch', wtDir, c2]);
  assert.equal(fs.lstatSync(path.join(wtDir, '.git')).isFile(), true, 'worktree 的 .git 应为普通文件');

  writeLedger(wtDir, okLedger);
  const wtOkRes = auditParityLedger({ repoRoot: wtDir });
  assert.equal(wtOkRes.ok, true, JSON.stringify(wtOkRes.errors));
  assert.deepEqual(wtOkRes.errors, []);
  assert.deepEqual(wtOkRes.warnings, []);
  assert.ok(wtOkRes.infos.some((i) => i.ruleId === 'parity-ledger-info'));
  assert.equal(wtOkRes.infos.some((i) => i.ruleId === 'parity-git-skipped-no-repo'), false);

  writeLedger(wtDir, nonAncLedger);
  const wtNonAncRes = auditParityLedger({ repoRoot: wtDir });
  assert.equal(wtNonAncRes.ok, false);
  assert.ok(wtNonAncRes.errors.some((e) => e.ruleId === 'parity-git-not-ancestor'));
});

test('auditParityLedger 在真实浅克隆仓库中对缺失旧对象降级 info 且对本地非祖先对象仍报 error', (t) => {
  const originRepo = makeTempDir('parity-shallow-origin-');
  const shallowParent = makeTempDir('parity-shallow-clone-');
  const shallowRepo = path.join(shallowParent, 'repo');
  t.after(() => {
    fs.rmSync(originRepo, { recursive: true, force: true });
    fs.rmSync(shallowParent, { recursive: true, force: true });
  });

  const c1 = initGitRepo(originRepo);
  writeFileEnsure(path.join(originRepo, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const c2 = gitCommitAll(originRepo, 'feat: 最新提交');

  runGitChecked(shallowParent, ['clone', '--no-local', '--depth=1', originRepo, shallowRepo]);
  const isShallowOut = runGitChecked(shallowRepo, ['rev-parse', '--is-shallow-repository']);
  assert.equal(isShallowOut, 'true', '克隆出的仓库必须是浅克隆');

  // 旧水位线 c1 在浅克隆本地缺失：降级为 info（parity-git-skipped-shallow），不报 error 或 warn
  const missingOldLedger = makeBaseLedger();
  missingOldLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = c1;
  missingOldLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = c2;
  writeLedger(shallowRepo, missingOldLedger);

  const shallowRes = auditParityLedger({ repoRoot: shallowRepo });
  assert.equal(shallowRes.ok, true, JSON.stringify(shallowRes.errors));
  assert.deepEqual(shallowRes.errors, []);
  assert.deepEqual(shallowRes.warnings, []);
  assert.ok(shallowRes.infos.some((i) => i.ruleId === 'parity-git-skipped-shallow'));

  // 在浅克隆本地新建旁路提交后切回：对象本地存在但非 HEAD 祖先，必须仍报 error
  runGitChecked(shallowRepo, ['checkout', '-b', 'shallow-side']);
  writeFileEnsure(path.join(shallowRepo, 'shallow-side.txt'), 'side\n');
  const localNonAncestor = gitCommitAll(shallowRepo, 'feat: 浅克隆本地旁路提交');
  runGitChecked(shallowRepo, ['checkout', '-']);
  assert.equal(
    runGitChecked(shallowRepo, ['rev-parse', '--is-shallow-repository']),
    'true',
    '切回后仍为浅克隆',
  );

  const localNonAncLedger = makeBaseLedger();
  localNonAncLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = localNonAncestor;
  localNonAncLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = c2;
  writeLedger(shallowRepo, localNonAncLedger);

  const shallowFailRes = auditParityLedger({ repoRoot: shallowRepo });
  assert.equal(shallowFailRes.ok, false);
  assert.ok(shallowFailRes.errors.some((e) => e.ruleId === 'parity-git-not-ancestor'));
});

function gitCommitAllowEmpty(repoRoot, message) {
  runGitChecked(repoRoot, [
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-m',
    message,
  ]);
  return runGitChecked(repoRoot, ['rev-parse', 'HEAD']);
}

function makeMultiTrackLedger(watermarkSha) {
  return {
    schemaVersion: PARITY_SCHEMA_VERSION,
    repoId: 'test-multi-track',
    trailerKey: DEFAULT_TRAILER_KEY,
    globalIgnorePaths: ['**/*.test.mjs'],
    tracks: [
      {
        id: 'hooks',
        description: '双端钩子同步轨道',
        antigravityPaths: ['ag/hooks/'],
        codexPaths: ['codex/hooks/'],
        sharedWatchPaths: [],
        platformOnlyPaths: {
          antigravity: ['ag/hooks/ag-only.mjs'],
          codex: [],
        },
        ignorePaths: [],
        directions: {
          antigravityToCodex: { watermarkCommit: watermarkSha, deferred: [] },
          codexToAntigravity: { watermarkCommit: watermarkSha, deferred: [] },
        },
      },
      {
        id: 'rules',
        description: '双端规则同步轨道',
        antigravityPaths: ['ag/rules/'],
        codexPaths: ['codex/AGENTS.md'],
        sharedWatchPaths: [],
        platformOnlyPaths: { antigravity: [], codex: [] },
        ignorePaths: [],
        directions: {
          antigravityToCodex: { watermarkCommit: watermarkSha, deferred: [] },
          codexToAntigravity: { watermarkCommit: watermarkSha, deferred: [] },
        },
      },
      {
        id: 'templates-skills',
        description: '仅 Codex 侧与共享观察的非对称轨道',
        antigravityPaths: [],
        codexPaths: ['payload/skills/*/agents/openai.yaml'],
        sharedWatchPaths: ['payload/skills/*/SKILL.md'],
        platformOnlyPaths: { antigravity: [], codex: [] },
        ignorePaths: [],
        directions: {
          codexToAntigravity: { watermarkCommit: watermarkSha, deferred: [] },
          sharedWatch: { watermarkCommit: watermarkSha, deferred: [] },
        },
      },
    ],
  };
}

function initMultiTrackGitRepo(repoRoot) {
  runGitChecked(repoRoot, ['init']);
  populateBaseFiles(repoRoot);
  writeFileEnsure(path.join(repoRoot, 'ag', 'rules', 'core.md'), '# AG Rules\n');
  return gitCommitAll(repoRoot, 'chore: 初始化多轨测试仓库');
}

function findEntry(diffRes, trackId, direction) {
  const found = diffRes.entries.find((e) => e.trackId === trackId && e.direction === direction);
  assert.ok(found, `未找到目标槽位: ${trackId}.${direction}`);
  return found;
}

test('parseGitNumstatLog 解析常规提交、多提交、空提交、中文与含空格路径、二进制文件 (-\\t-\\t) 及合并提交标记', (t) => {
  const repoDir = makeTempDir('parity-numstat-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initGitRepo(repoDir);

  // 1. 常规提交：含前导空格与中文的路径、二进制文件
  const spacedCnName = ' 前导空格 中文 文件.txt';
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', spacedCnName), '第一行\n第二行\n');
  fs.writeFileSync(path.join(repoDir, 'ag', 'hooks', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  const c1 = gitCommitAll(repoDir, 'feat: 中文与二进制提交\n\n详细说明段落');

  // 2. 空提交
  const c2 = gitCommitAllowEmpty(repoDir, 'chore: 空提交验证');

  // 3. 合并提交（--no-ff）
  runGitChecked(repoDir, ['checkout', '-b', 'merge-src']);
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'merged.mjs'), 'export const m = 1;\n');
  gitCommitAll(repoDir, 'feat: 旁路分支改动');
  runGitChecked(repoDir, ['checkout', '-']);
  runGitChecked(repoDir, [
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'merge',
    '--no-ff',
    'merge-src',
    '-m',
    'merge: 合入旁路分支',
  ]);
  const c3 = runGitChecked(repoDir, ['rev-parse', 'HEAD']);

  const logRes = defaultRunGit([
    '-C',
    repoDir,
    '-c',
    'core.quotepath=false',
    'log',
    '--format=%x1e%H%x1f%P%x1f%aI%x1f%s%x1f%B%x1d',
    '-m',
    '--first-parent',
    '--numstat',
    '--no-renames',
    '-z',
    '--reverse',
    `${baseSha}..HEAD`,
  ]);
  assert.equal(logRes.status, 0, logRes.stderr);

  const parsed = parseGitNumstatLog(logRes.stdout);
  assert.equal(parsed.length, 3);

  // 第 1 笔：中文与前导空格路径未被 trim，二进制为 null/null/true
  assert.equal(parsed[0].sha, c1);
  assert.equal(parsed[0].isMerge, false);
  assert.equal(parsed[0].parents.length, 1);
  assert.equal(parsed[0].subject, 'feat: 中文与二进制提交');
  assert.match(parsed[0].body, /详细说明段落/);
  const cnFile = parsed[0].files.find((f) => f.path === `ag/hooks/${spacedCnName}`);
  assert.ok(cnFile, `应保留前导空格和中文路径，实际: ${JSON.stringify(parsed[0].files)}`);
  assert.equal(cnFile.added, 2);
  assert.equal(cnFile.deleted, 0);
  assert.equal(cnFile.binary, false);

  const binFile = parsed[0].files.find((f) => f.path === 'ag/hooks/blob.bin');
  assert.ok(binFile);
  assert.equal(binFile.added, null);
  assert.equal(binFile.deleted, null);
  assert.equal(binFile.binary, true);

  // 第 2 笔：空提交
  assert.equal(parsed[1].sha, c2);
  assert.equal(parsed[1].isMerge, false);
  assert.deepEqual(parsed[1].files, []);

  // 第 3 笔：合并提交
  assert.equal(parsed[2].sha, c3);
  assert.equal(parsed[2].isMerge, true);
  assert.equal(parsed[2].parents.length, 2);
  assert.equal(parsed[2].files.length, 1);
  assert.equal(parsed[2].files[0].path, 'codex/hooks/merged.mjs');

  // 合成原始 -z --numstat 串验证顶级文件前导空格与边界输入
  const synthetic = [
    `\u001e${VALID_SHA_A}\u001f${VALID_SHA_B}\u001f2026-12-15T10:00:00+08:00\u001f标题\u001f标题\n\u001d\u0000\n`,
    `3\t1\t  leading-space.txt\u0000`,
    `-\t-\tdir/名称 含空格.png\u0000`,
  ].join('');
  const synParsed = parseGitNumstatLog(synthetic);
  assert.equal(synParsed.length, 1);
  assert.equal(synParsed[0].files[0].path, '  leading-space.txt');
  assert.equal(synParsed[0].files[0].added, 3);
  assert.equal(synParsed[0].files[0].deleted, 1);
  assert.equal(synParsed[0].files[1].path, 'dir/名称 含空格.png');
  assert.equal(synParsed[0].files[1].binary, true);
  assert.equal(synParsed[0].files[1].added, null);
  assert.equal(synParsed[0].files[1].deleted, null);
  assert.deepEqual(parseGitNumstatLog(''), []);
});

test('parseSyncFromTrailers 严格校验末尾空行分段、拒绝单段无空行与正文混排段落、支持标准带轨与简写多行格式', () => {
  // 1. 标准带轨 + 简写多行 + 混合其他 Git trailer + 大小写归一化 + CRLF
  const multiBody = [
    'feat(codex): 同步两笔 Antigravity 钩子改动',
    '',
    '正文中提到 Sync-From: antigravity@1111111 (hooks) 不应被解析。',
    '',
    'Signed-off-by: Test User <test@example.com>',
    'Sync-From: Antigravity@ABCDEF1 (hooks)',
    'sync-from: codex@0123456789abcdef',
    '',
  ].join('\r\n');
  const parsedMulti = parseSyncFromTrailers(multiBody);
  assert.equal(parsedMulti.length, 2);
  assert.equal(parsedMulti[0].valid, true);
  assert.equal(parsedMulti[0].sourceSide, 'antigravity');
  assert.equal(parsedMulti[0].sha, 'abcdef1');
  assert.equal(parsedMulti[0].trackId, 'hooks');
  assert.equal(parsedMulti[1].valid, true);
  assert.equal(parsedMulti[1].sourceSide, 'codex');
  assert.equal(parsedMulti[1].sha, '0123456789abcdef');
  assert.equal(parsedMulti[1].trackId, undefined);

  // 2. 缺失空行的单段提交：严格返回 []
  const singleParagraph = 'feat: 无空行单段提交\nSync-From: antigravity@abcdef1 (hooks)\n';
  assert.deepEqual(parseSyncFromTrailers(singleParagraph), []);

  // 3. 末尾段落混入普通正文行：整段非严格 trailer 块，返回 []
  const mixedTailParagraph = [
    'feat: 正文与 trailer 混排',
    '',
    '这里是一行普通说明文字',
    'Sync-From: antigravity@abcdef1 (hooks)',
  ].join('\n');
  assert.deepEqual(parseSyncFromTrailers(mixedTailParagraph), []);

  // 4. 末尾纯 trailer 段落中包含损坏语法的 Sync-From 行：返回 valid: false
  const malformedTail = [
    'feat: 损坏格式测试',
    '',
    'Sync-From: antigravity@abcdef1 (hooks)',
    'Sync-From: unknown@abcdef1 (hooks)',
    'Sync-From: antigravity@12345',
    'Sync-From: antigravity@abcdef1 (bad_track)',
  ].join('\n');
  const parsedBad = parseSyncFromTrailers(malformedTail);
  assert.equal(parsedBad.length, 4);
  assert.equal(parsedBad[0].valid, true);
  assert.equal(parsedBad[1].valid, false);
  assert.ok(parsedBad[1].reason);
  assert.equal(parsedBad[2].valid, false);
  assert.equal(parsedBad[3].valid, false);

  // 5. 自定义 trailerKey
  const customBody = 'feat: 自定义键\n\nParity-Source: antigravity@abcdef1 (rules)\n';
  assert.deepEqual(parseSyncFromTrailers(customBody), []);
  const customParsed = parseSyncFromTrailers(customBody, 'Parity-Source');
  assert.equal(customParsed.length, 1);
  assert.equal(customParsed[0].valid, true);
  assert.equal(customParsed[0].trackId, 'rules');
});

test('collectParityDiff 单端增量切片、globalIgnorePaths 默认过滤与 --include-tests 展开、platformOnlyPaths 折叠与混合提交保留标注', (t) => {
  const repoDir = makeTempDir('parity-diff-basic-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initGitRepo(repoDir);
  const ledger = makeBaseLedger();
  ledger.tracks[0].directions.antigravityToCodex.watermarkCommit = baseSha;
  ledger.tracks[0].directions.codexToAntigravity.watermarkCommit = baseSha;
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入账本基线');

  // 提交 1：仅改 .test.mjs
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.test.mjs'), 'export const t = 1;\n');
  const testOnlySha = gitCommitAll(repoDir, 'test(ag): 仅新增钩子测试');

  // 提交 2：仅改 platformOnlyPaths 文件
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'ag-only.mjs'), 'export const agOnly = 2;\n');
  const platformOnlySha = gitCommitAll(repoDir, 'fix(ag): 仅调整平台特化脚本');

  // 提交 3：同时改 platformOnlyPaths 与普通跨端文件（混合提交）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'ag-only.mjs'), 'export const agOnly = 3;\n');
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\nexport const extra = true;\n');
  writeFileEnsure(path.join(repoDir, 'unrelated.txt'), 'not tracked in hooks\n');
  const mixedSha = gitCommitAll(repoDir, 'feat(ag): 同时改普通脚本与特化脚本');

  // 默认 includeTests: false
  const diffDefault = collectParityDiff({ repoRoot: repoDir, tracks: ['hooks'], dir: 'a2c', patch: true });
  assert.equal(diffDefault.ok, true);
  assert.equal(diffDefault.repoId, 'test-parity-repo');
  assert.equal(diffDefault.isShallow, false);

  const a2c = findEntry(diffDefault, 'hooks', 'antigravityToCodex');
  assert.deepEqual(
    a2c.pending.map((c) => c.sha),
    [mixedSha],
    '默认应过滤纯测试提交，且仅保留混合提交在 pending',
  );
  assert.deepEqual(
    a2c.platformOnly.map((c) => c.sha),
    [platformOnlySha],
    '纯特化提交应归入 platformOnly',
  );
  assert.equal(a2c.bothSides.length, 0);
  assert.equal(a2c.echoSuppressed.length, 0);

  // 混合提交内文件标注与精准 patch 切片（不含 unrelated.txt）
  const mixedEntry = a2c.pending[0];
  const mainFile = mixedEntry.files.find((f) => f.path === 'ag/hooks/main.mjs');
  const agOnlyFile = mixedEntry.files.find((f) => f.path === 'ag/hooks/ag-only.mjs');
  assert.ok(mainFile && mainFile.platformOnly === false);
  assert.ok(agOnlyFile && agOnlyFile.platformOnly === true);
  assert.equal(typeof mixedEntry.patch, 'string');
  assert.match(mixedEntry.patch, /ag\/hooks\/main\.mjs/);
  assert.doesNotMatch(mixedEntry.patch, /unrelated\.txt/);

  // includeTests: true 后纯测试提交进入 pending
  const diffWithTests = collectParityDiff({
    repoRoot: repoDir,
    tracks: ['hooks'],
    dir: 'a2c',
    includeTests: true,
  });
  const a2cWithTests = findEntry(diffWithTests, 'hooks', 'antigravityToCodex');
  assert.deepEqual(
    a2cWithTests.pending.map((c) => c.sha),
    [testOnlySha, mixedSha],
  );
});

test('collectParityDiff 双端同改折叠、跨轨双端互不干扰、sharedWatch 隔离与非对称轨道筛选', (t) => {
  const repoDir = makeTempDir('parity-diff-multi-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initMultiTrackGitRepo(repoDir);
  const ledger = makeMultiTrackLedger(baseSha);
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入多轨账本');

  // normalizeDirectionInput 与 resolveTrackDirectionTargets 基础断言
  assert.equal(normalizeDirectionInput('a2c'), 'antigravityToCodex');
  assert.equal(normalizeDirectionInput('antigravityToCodex'), 'antigravityToCodex');
  assert.equal(normalizeDirectionInput('c2a'), 'codexToAntigravity');
  assert.equal(normalizeDirectionInput('shared'), 'sharedWatch');
  assert.equal(normalizeDirectionInput('both'), 'both');
  assert.equal(normalizeDirectionInput('all'), 'all');
  assert.throws(() => normalizeDirectionInput('invalid'), (err) => err instanceof ParityUsageError && err.exitCode === 2);

  // 1. 同轨双端同改（hooks: ag + codex）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 10;\n');
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 10;\n');
  const sameTrackBothSha = gitCommitAll(repoDir, 'feat: hooks 同轨双端同改');

  // 2. 跨轨双端改动（hooks 的 AG + rules 的 Codex）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 11;\n');
  writeFileEnsure(path.join(repoDir, 'codex', 'AGENTS.md'), '# Codex Rules v2\n');
  const crossTrackSha = gitCommitAll(repoDir, 'feat: 跨轨双端改动');

  // 3. 仅改 sharedWatchPaths
  writeFileEnsure(path.join(repoDir, 'payload', 'skills', 'alpha', 'SKILL.md'), '# Alpha v2\n');
  const sharedOnlySha = gitCommitAll(repoDir, 'docs: 更新共享 skill 文档');

  const fullDiff = collectParityDiff({ repoRoot: repoDir });
  assert.equal(fullDiff.entries.length, 6, '3 轨共启用 6 个方向槽（templates-skills 无 a2c）');

  const hooksA2c = findEntry(fullDiff, 'hooks', 'antigravityToCodex');
  const hooksC2a = findEntry(fullDiff, 'hooks', 'codexToAntigravity');
  const rulesA2c = findEntry(fullDiff, 'rules', 'antigravityToCodex');
  const rulesC2a = findEntry(fullDiff, 'rules', 'codexToAntigravity');
  const tplC2a = findEntry(fullDiff, 'templates-skills', 'codexToAntigravity');
  const tplShared = findEntry(fullDiff, 'templates-skills', 'sharedWatch');

  assert.deepEqual(hooksA2c.bothSides.map((c) => c.sha), [sameTrackBothSha]);
  assert.deepEqual(hooksC2a.bothSides.map((c) => c.sha), [sameTrackBothSha]);
  assert.deepEqual(hooksA2c.pending.map((c) => c.sha), [crossTrackSha]);
  assert.deepEqual(hooksC2a.pending.map((c) => c.sha), []);

  assert.deepEqual(rulesA2c.pending.map((c) => c.sha), []);
  assert.deepEqual(rulesC2a.pending.map((c) => c.sha), [crossTrackSha]);
  assert.equal(rulesC2a.bothSides.length, 0);

  assert.deepEqual(tplC2a.pending.map((c) => c.sha), []);
  assert.deepEqual(tplC2a.bothSides.map((c) => c.sha), []);
  assert.deepEqual(tplShared.pending.map((c) => c.sha), [sharedOnlySha]);
  assert.equal(tplShared.bothSides.length, 0);

  // 非对称轨道筛选：tracks: ['all'], dir: 'a2c' 自动跳过无 a2c 的 templates-skills
  const a2cAll = collectParityDiff({ repoRoot: repoDir, tracks: ['all'], dir: 'a2c' });
  assert.deepEqual(
    a2cAll.entries.map((e) => `${e.trackId}.${e.direction}`),
    ['hooks.antigravityToCodex', 'rules.antigravityToCodex'],
  );

  // 显式指定未启用 a2c 的 templates-skills 抛出 ParityUsageError(exitCode=2)
  assert.throws(
    () => collectParityDiff({ repoRoot: repoDir, tracks: ['templates-skills'], dir: 'a2c' }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );

  // 全仓无轨道支持所选方向抛出 ParityUsageError(exitCode=2)
  const noSharedLedger = makeBaseLedger();
  noSharedLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = baseSha;
  noSharedLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = baseSha;
  assert.throws(
    () => resolveTrackDirectionTargets(noSharedLedger, { tracks: ['all'], dir: 'shared' }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
  assert.throws(
    () => resolveTrackDirectionTargets(ledger, { tracks: ['hooks'], dir: 'both', singleOnly: true }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
  assert.throws(
    () => resolveTrackDirectionTargets(ledger, { tracks: ['all'], dir: 'a2c', singleOnly: true }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
});

test('collectParityDiff 合并提交 (-m --first-parent) 与重命名 (--no-renames) 切片完整性', (t) => {
  const repoDir = makeTempDir('parity-diff-merge-rename-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initGitRepo(repoDir);
  writeFileEnsure(path.join(repoDir, 'outside.mjs'), 'export const outside = 1;\n');
  const prepSha = gitCommitAll(repoDir, 'chore: 准备目录外文件');

  const ledger = makeBaseLedger();
  ledger.tracks[0].directions.antigravityToCodex.watermarkCommit = prepSha;
  ledger.tracks[0].directions.codexToAntigravity.watermarkCommit = prepSha;
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入账本');

  // 1. 临时分支修改源端文件后 --no-ff 合并回主分支
  runGitChecked(repoDir, ['checkout', '-b', 'feat-ag-branch']);
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 99;\n');
  gitCommitAll(repoDir, 'feat(ag): 分支内修改钩子');
  runGitChecked(repoDir, ['checkout', '-']);
  runGitChecked(repoDir, [
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'merge',
    '--no-ff',
    'feat-ag-branch',
    '-m',
    'merge: 合入 AG 钩子特性分支',
  ]);
  const mergeSha = runGitChecked(repoDir, ['rev-parse', 'HEAD']);

  // 2. git mv 移入受管目录
  runGitChecked(repoDir, ['mv', 'outside.mjs', 'ag/hooks/moved-in.mjs']);
  const moveInSha = gitCommitAll(repoDir, 'refactor: 将文件移入受管目录');

  // 3. git mv 移出受管目录
  runGitChecked(repoDir, ['mv', 'ag/hooks/moved-in.mjs', 'moved-out.mjs']);
  const moveOutSha = gitCommitAll(repoDir, 'refactor: 将文件移出受管目录');

  const diffRes = collectParityDiff({ repoRoot: repoDir, tracks: ['hooks'], dir: 'a2c', patch: true });
  const a2c = findEntry(diffRes, 'hooks', 'antigravityToCodex');
  assert.deepEqual(
    a2c.pending.map((c) => c.sha),
    [mergeSha, moveInSha, moveOutSha],
    '合并提交应只计 1 笔且移入/移出均应命中',
  );

  // 合并提交：isMerge 为 true 且 patch 非空包含真实改动
  assert.equal(a2c.pending[0].isMerge, true);
  assert.equal(typeof a2c.pending[0].patch, 'string');
  assert.ok(a2c.pending[0].patch.length > 0);
  assert.match(a2c.pending[0].patch, /\+export const a = 99;/);

  // 移入与移出均在 --no-renames 下拆出对应受管路径
  assert.ok(a2c.pending[1].files.some((f) => f.path === 'ag/hooks/moved-in.mjs'));
  assert.ok(a2c.pending[2].files.some((f) => f.path === 'ag/hooks/moved-in.mjs'));
  assert.ok(baseSha.length === 40);
});

test('collectParityDiff Sync-From 回声抑制与多 trailer 异常防误吞', (t) => {
  const repoDir = makeTempDir('parity-diff-echo-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initMultiTrackGitRepo(repoDir);

  // 源端常规提交（hooks）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const agHookSha = gitCommitAll(repoDir, 'feat(ag): hooks 改动');

  // 源端合并提交（hooks，验证省略 trackId 反查源提交携带 -m --first-parent）
  runGitChecked(repoDir, ['checkout', '-b', 'ag-merge-src']);
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 3;\n');
  gitCommitAll(repoDir, 'feat(ag): 分支内修改 hooks');
  runGitChecked(repoDir, ['checkout', '-']);
  runGitChecked(repoDir, [
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'merge',
    '--no-ff',
    'ag-merge-src',
    '-m',
    'merge(ag): 合入 hooks 改动',
  ]);
  const agHookMergeSha = runGitChecked(repoDir, ['rev-parse', 'HEAD']);

  // 源端另一轨道提交（rules）
  writeFileEnsure(path.join(repoDir, 'ag', 'rules', 'core.md'), '# AG Rules v2\n');
  const agRulesSha = gitCommitAll(repoDir, 'docs(ag): rules 改动');

  // 将水位线锚定在此时刻，随后产生各类 Codex 侧提交
  const wmSha = agRulesSha;
  const ledger = makeMultiTrackLedger(wmSha);
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入回声测试账本');

  // 1. 标准带轨格式 -> 应抑制
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 2;\n');
  const echoExplicitSha = gitCommitAll(
    repoDir,
    `feat(codex): 同步 hooks 改动\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)`,
  );

  // 2. 省略 trackId 指向同轨 merge commit -> 应通过 -m --first-parent 反查并抑制
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 3;\n');
  const echoMergeInferredSha = gitCommitAll(
    repoDir,
    `feat(codex): 同步 hooks 合并提交\n\nSync-From: antigravity@${agHookMergeSha.slice(0, 7)}`,
  );

  // 3. 省略 trackId 但源提交仅改了 rules 轨 -> hooks 轨不得抑制，保留在 pending
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 4;\n');
  const otherTrackSha = gitCommitAll(
    repoDir,
    `feat(codex): 误引另一轨道源提交\n\nSync-From: antigravity@${agRulesSha.slice(0, 7)}`,
  );

  // 4. 同提交带 1 条有效 + 1 条不存在 SHA -> 拒绝抑制，保留在 pending 且 warnings 非空
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 5;\n');
  const badShaMixed = gitCommitAll(
    repoDir,
    `feat(codex): 含缺失 SHA 的多 trailer\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)\nSync-From: antigravity@deadbee (hooks)`,
  );

  // 5. 同提交带 1 条有效 + 1 条未知 trackId -> 拒绝抑制
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 6;\n');
  const unknownTrackMixed = gitCommitAll(
    repoDir,
    `feat(codex): 含未知轨道的多 trailer\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)\nSync-From: antigravity@${agHookSha.slice(0, 7)} (ghost-track)`,
  );

  // 6. 同提交带 1 条有效 + 1 条语法损坏行 -> 拒绝抑制
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 7;\n');
  const malformedMixed = gitCommitAll(
    repoDir,
    `feat(codex): 含损坏格式的多 trailer\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)\nSync-From: broken-trailer-value`,
  );

  // 7. 同轨双端同改提交即使带合法 Sync-From 仍归 bothSides 不归 echoSuppressed
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 8;\n');
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 8;\n');
  const bothWithTrailerSha = gitCommitAll(
    repoDir,
    `feat: 双端同改却带 Sync-From\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)`,
  );

  const diffRes = collectParityDiff({ repoRoot: repoDir, tracks: ['hooks'], dir: 'c2a' });
  const c2a = findEntry(diffRes, 'hooks', 'codexToAntigravity');

  assert.deepEqual(
    c2a.echoSuppressed.map((c) => c.sha),
    [echoExplicitSha, echoMergeInferredSha],
  );
  assert.deepEqual(
    c2a.bothSides.map((c) => c.sha),
    [bothWithTrailerSha],
  );
  assert.deepEqual(
    c2a.pending.map((c) => c.sha),
    [otherTrackSha, badShaMixed, unknownTrackMixed, malformedMixed],
  );
  assert.ok(c2a.warnings.length >= 3, '异常 trailer 必须产出告警');

  // 8. 歧义短 SHA 模拟（包装真实 defaultRunGit，仅拦截目标短 SHA 的 rev-parse）
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 9;\n');
  const ambiguousShaCommit = gitCommitAll(
    repoDir,
    `feat(codex): 含歧义前缀 SHA\n\nSync-From: antigravity@${agHookSha.slice(0, 7)} (hooks)\nSync-From: antigravity@1234567 (hooks)`,
  );
  const ambigDiff = collectParityDiff({
    repoRoot: repoDir,
    tracks: ['hooks'],
    dir: 'c2a',
    runGit: (args, opts) => {
      if (args.includes('rev-parse') && args.includes('1234567^{commit}')) {
        return {
          status: 128,
          stdout: '',
          stderr: 'error: short SHA1 1234567 is ambiguous\n',
          error: null,
        };
      }
      return defaultRunGit(args, opts);
    },
  });
  const ambigC2a = findEntry(ambigDiff, 'hooks', 'codexToAntigravity');
  assert.ok(
    ambigC2a.pending.some((c) => c.sha === ambiguousShaCommit),
    '歧义短 SHA 必须拒绝抑制并保留在 pending',
  );
  assert.ok(ambigC2a.warnings.some((w) => /1234567|ambiguous|歧义/i.test(w)));
  assert.ok(baseSha.length === 40);
});

test('collectParityDiff deferred 跨水位线相对位置查询与异常仓库退出码边界', (t) => {
  // 1. 正常完整仓库：before-watermark / at-watermark / after-watermark 与 pending.deferred 标记
  const repoDir = makeTempDir('parity-diff-deferred-');
  const noGitDir = makeTempDir('parity-diff-nogit-');
  const shallowParent = makeTempDir('parity-diff-shallow-');
  const shallowRepo = path.join(shallowParent, 'repo');
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(noGitDir, { recursive: true, force: true });
    fs.rmSync(shallowParent, { recursive: true, force: true });
  });

  const c1 = initGitRepo(repoDir);
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const c2 = gitCommitAll(repoDir, 'feat(ag): 第二笔位于水位线');
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 3;\n');
  const c3 = gitCommitAll(repoDir, 'feat(ag): 第三笔在水位线之后');

  const ledger = makeBaseLedger();
  ledger.tracks[0].directions.antigravityToCodex.watermarkCommit = c2;
  ledger.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: c1, note: '水位线前暂缓' },
    { sha: c2, note: '水位线处暂缓' },
    { sha: c3, note: '水位线后暂缓' },
  ];
  ledger.tracks[0].directions.codexToAntigravity.watermarkCommit = c3;
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入 deferred 账本');

  const diffRes = collectParityDiff({ repoRoot: repoDir, tracks: ['hooks'], dir: 'a2c' });
  const a2c = findEntry(diffRes, 'hooks', 'antigravityToCodex');
  assert.equal(a2c.deferred.length, 3);
  assert.equal(a2c.deferred[0].sha, c1);
  assert.equal(a2c.deferred[0].relativePosition, 'before-watermark');
  assert.equal(a2c.deferred[0].subject, 'chore: 初始基线提交');
  assert.equal(a2c.deferred[0].shallowUnavailable, false);

  assert.equal(a2c.deferred[1].sha, c2);
  assert.equal(a2c.deferred[1].relativePosition, 'at-watermark');
  assert.equal(a2c.deferred[1].subject, 'feat(ag): 第二笔位于水位线');

  assert.equal(a2c.deferred[2].sha, c3);
  assert.equal(a2c.deferred[2].relativePosition, 'after-watermark');
  assert.equal(a2c.deferred[2].subject, 'feat(ag): 第三笔在水位线之后');

  assert.equal(a2c.pending.length, 1);
  assert.equal(a2c.pending[0].sha, c3);
  assert.equal(a2c.pending[0].deferred, true);

  // 2. 无 .git 目录执行 collectParityDiff 抛出 ParityRuntimeError(exitCode=1)
  populateBaseFiles(noGitDir);
  writeLedger(noGitDir, makeBaseLedger());
  assert.throws(
    () => collectParityDiff({ repoRoot: noGitDir }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 3. 完整仓库下 HEAD 早于 watermarkCommit（或分叉非祖先）抛出 ParityRuntimeError
  const headBeforeWmRepo = makeTempDir('parity-diff-head-behind-');
  t.after(() => fs.rmSync(headBeforeWmRepo, { recursive: true, force: true }));
  const h1 = initGitRepo(headBeforeWmRepo);
  writeFileEnsure(path.join(headBeforeWmRepo, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const h2 = gitCommitAll(headBeforeWmRepo, 'feat: 较新提交');
  runGitChecked(headBeforeWmRepo, ['checkout', '-b', 'older-head', h1]);
  const aheadWmLedger = makeBaseLedger();
  aheadWmLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = h2;
  aheadWmLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = h1;
  writeLedger(headBeforeWmRepo, aheadWmLedger);
  assert.throws(
    () => collectParityDiff({ repoRoot: headBeforeWmRepo }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 4. 真实浅克隆（--no-local --depth=1）边界验证
  runGitChecked(shallowParent, ['clone', '--no-local', '--depth=1', repoDir, shallowRepo]);
  assert.equal(runGitChecked(shallowRepo, ['rev-parse', '--is-shallow-repository']), 'true');
  const shallowHead = runGitChecked(shallowRepo, ['rev-parse', 'HEAD']);

  // 4a. watermarkCommit 不可达 -> 抛 ParityRuntimeError 且含 git fetch --unshallow 提示
  const shallowMissingWm = makeBaseLedger();
  shallowMissingWm.tracks[0].directions.antigravityToCodex.watermarkCommit = c1;
  shallowMissingWm.tracks[0].directions.codexToAntigravity.watermarkCommit = shallowHead;
  writeLedger(shallowRepo, shallowMissingWm);
  assert.throws(
    () => collectParityDiff({ repoRoot: shallowRepo }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1 && /git fetch --unshallow/.test(err.message),
  );

  // 4b. watermarkCommit 可达但更早 deferred[].sha 不可达 -> 不抛错，标 shallowUnavailable 与 unknown (shallow)
  const shallowMissingDeferred = makeBaseLedger();
  shallowMissingDeferred.tracks[0].directions.antigravityToCodex.watermarkCommit = shallowHead;
  shallowMissingDeferred.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: c1, note: '浅克隆中已截断的历史暂缓项' },
  ];
  shallowMissingDeferred.tracks[0].directions.codexToAntigravity.watermarkCommit = shallowHead;
  writeLedger(shallowRepo, shallowMissingDeferred);

  const shallowDiffOk = collectParityDiff({ repoRoot: shallowRepo, tracks: ['hooks'], dir: 'a2c' });
  assert.equal(shallowDiffOk.ok, true);
  assert.equal(shallowDiffOk.isShallow, true);
  const shallowA2c = findEntry(shallowDiffOk, 'hooks', 'antigravityToCodex');
  assert.equal(shallowA2c.deferred.length, 1);
  assert.equal(shallowA2c.deferred[0].sha, c1);
  assert.equal(shallowA2c.deferred[0].shallowUnavailable, true);
  assert.equal(shallowA2c.deferred[0].relativePosition, 'unknown (shallow)');
});

test('applyParityMark 推进、--force-rewind 恢复坏水位线、多槽位原子预检、deferred 保留与脏区/冲突护栏', (t) => {
  const repoDir = makeTempDir('parity-mark-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const c1 = initMultiTrackGitRepo(repoDir);
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const c2 = gitCommitAll(repoDir, 'feat(ag): 第二笔提交');
  writeFileEnsure(path.join(repoDir, 'ag', 'rules', 'core.md'), '# AG Rules v2\n');
  const c3 = gitCommitAll(repoDir, 'docs(ag): 第三笔提交');

  // 创建旁路分支非祖先提交
  runGitChecked(repoDir, ['checkout', '-b', 'side-fork', c1]);
  writeFileEnsure(path.join(repoDir, 'side-only.txt'), 'side\n');
  const sideSha = gitCommitAll(repoDir, 'feat: 分叉旁路提交');
  runGitChecked(repoDir, ['checkout', '-']);

  const ledgerPath = path.join(repoDir, PARITY_LEDGER_FILENAME);
  const ledger = makeMultiTrackLedger(c1);
  ledger.tracks[0].directions.antigravityToCodex.deferred = [{ sha: c1, note: '既有暂缓项必须保留' }];
  writeLedger(repoDir, ledger);
  gitCommitAll(repoDir, 'chore: 写入初始账本');

  // 1. dryRun: true 零落盘
  const beforeDryText = fs.readFileSync(ledgerPath, 'utf8');
  const dryRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks'],
    dir: 'a2c',
    to: c2,
    dryRun: true,
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.changed, true);
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDryText, 'dryRun 不得修改磁盘文件');

  // 2. 正常推进：写回 40 位小写 SHA、2 空格 JSON + LF 尾换行，且保留既有 deferred
  const advRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks'],
    dir: 'a2c',
    to: c2.slice(0, 7),
  });
  assert.equal(advRes.ok, true);
  assert.equal(advRes.changed, true);
  const writtenRaw = fs.readFileSync(ledgerPath, 'utf8');
  assert.equal(writtenRaw.includes('\r\n'), false, '必须使用纯 LF 换行');
  assert.equal(writtenRaw.endsWith('\n'), true, '必须带 LF 尾换行');
  const writtenObj = JSON.parse(writtenRaw);
  assert.equal(writtenRaw, `${JSON.stringify(writtenObj, null, 2)}\n`, '必须是 2 空格缩进 JSON');
  assert.equal(writtenObj.tracks[0].directions.antigravityToCodex.watermarkCommit, c2);
  assert.deepEqual(writtenObj.tracks[0].directions.antigravityToCodex.deferred, [
    { sha: c1, note: '既有暂缓项必须保留' },
  ]);

  // 3. 幂等推进：changed === false
  const idempotentRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks'],
    dir: 'a2c',
    to: c2,
  });
  assert.equal(idempotentRes.ok, true);
  assert.equal(idempotentRes.changed, false);

  // 4. 回退或非祖先旧水位线默认抛 ParityRuntimeError，传 forceRewind: true 成功恢复
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'advance',
        tracks: ['hooks'],
        dir: 'a2c',
        to: c1,
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 构造损坏旧水位线（非祖先 SHA 与完全不存在 SHA），验证 readParityLedger 跳过第 6 项允许 --force-rewind 恢复
  const brokenWmLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  brokenWmLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = sideSha;
  brokenWmLedger.tracks[1].directions.antigravityToCodex.watermarkCommit = VALID_SHA_A;
  writeLedger(repoDir, brokenWmLedger);

  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'advance',
        tracks: ['hooks'],
        dir: 'a2c',
        to: c3,
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  const rewindRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks', 'rules'],
    dir: 'a2c',
    to: c3,
    forceRewind: true,
  });
  assert.equal(rewindRes.ok, true);
  assert.equal(rewindRes.changed, true);
  const afterRewind = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  assert.equal(afterRewind.tracks[0].directions.antigravityToCodex.watermarkCommit, c3);
  assert.equal(afterRewind.tracks[1].directions.antigravityToCodex.watermarkCommit, c3);

  // 5. 多槽位原子预检：第 1 槽位可前进，第 2 槽位回退失败 -> 第 1 槽位亦零写入
  const atomicSetup = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  atomicSetup.tracks[0].directions.antigravityToCodex.watermarkCommit = c1; // 可前进到 c2
  atomicSetup.tracks[1].directions.antigravityToCodex.watermarkCommit = c3; // 推进到 c2 属回退，将失败
  writeLedger(repoDir, atomicSetup);
  const beforeAtomicText = fs.readFileSync(ledgerPath, 'utf8');

  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'advance',
        tracks: ['hooks', 'rules'],
        dir: 'a2c',
        to: c2,
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeAtomicText, '第 2 槽位失败时第 1 槽位必须零写入');

  // 6. --defer 幂等 upsert（含防个人路径泄漏）、--resolve 唯一前缀匹配成功、歧义/缺失抛 ParityRuntimeError
  const leakedNote = `暂缓于 /${'Users'}/${'alice'}/work`;
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'defer',
        tracks: ['hooks'],
        dir: 'a2c',
        defer: c2,
        note: leakedNote,
      }),
    (err) => err instanceof ParityRuntimeError && !err.message.includes('alice') && !err.message.includes(leakedNote),
  );

  const deferAdd = applyParityMark({
    repoRoot: repoDir,
    action: 'defer',
    tracks: ['hooks'],
    dir: 'a2c',
    defer: c2.slice(0, 7),
    note: '初次暂缓原因',
  });
  assert.equal(deferAdd.ok, true);
  assert.equal(deferAdd.changed, true);

  // 重复同 note 幂等
  const deferSame = applyParityMark({
    repoRoot: repoDir,
    action: 'defer',
    tracks: ['hooks'],
    dir: 'a2c',
    defer: c2,
    note: '初次暂缓原因',
  });
  assert.equal(deferSame.ok, true);
  assert.equal(deferSame.changed, false);

  // 更新 note upsert
  const deferUpdate = applyParityMark({
    repoRoot: repoDir,
    action: 'defer',
    tracks: ['hooks'],
    dir: 'a2c',
    defer: c2,
    note: '更新后的暂缓原因',
  });
  assert.equal(deferUpdate.ok, true);
  assert.equal(deferUpdate.changed, true);
  const afterDefer = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const deferredList = afterDefer.tracks[0].directions.antigravityToCodex.deferred;
  assert.equal(deferredList.find((d) => d.sha === c2)?.note, '更新后的暂缓原因');

  // --resolve 唯一前缀核销成功
  const resolveOk = applyParityMark({
    repoRoot: repoDir,
    action: 'resolve',
    tracks: ['hooks'],
    dir: 'a2c',
    resolve: c2.slice(0, 8),
  });
  assert.equal(resolveOk.ok, true);
  assert.equal(resolveOk.changed, true);

  // --resolve 缺失抛 ParityRuntimeError
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'resolve',
        tracks: ['hooks'],
        dir: 'a2c',
        resolve: 'deadbeef',
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // --resolve 前缀歧义抛 ParityRuntimeError（写入两条同前缀 40 位 SHA 后验证）
  const ambigLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const ambigA = '1234567800000000000000000000000000000001';
  const ambigB = '1234567800000000000000000000000000000002';
  ambigLedger.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: ambigA, note: 'A' },
    { sha: ambigB, note: 'B' },
  ];
  writeLedger(repoDir, ambigLedger);
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'resolve',
        tracks: ['hooks'],
        dir: 'a2c',
        resolve: '12345678',
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 非法参数组合统一抛 ParityUsageError(exitCode=2)
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'resolve',
        tracks: ['hooks'],
        dir: 'a2c',
        resolve: '12345',
      }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'defer',
        tracks: ['hooks'],
        dir: 'a2c',
        defer: c2,
        note: '   ',
      }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'defer',
        tracks: ['hooks'],
        dir: 'a2c',
        defer: c2,
        note: 'ok',
        forceRewind: true,
      }),
    (err) => err instanceof ParityUsageError && err.exitCode === 2,
  );
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'advance',
        tracks: ['hooks'],
        dir: 'a2c',
        to: '--all',
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );

  // 7. 源端新子目录内未追踪文件护栏（git status --porcelain -z -uall）与 .test.mjs 忽略
  // 先重置干净基线
  const cleanSetup = makeMultiTrackLedger(c1);
  writeLedger(repoDir, cleanSetup);
  gitCommitAll(repoDir, 'chore: 重置干净工作区用于脏区测试');

  // 7a. 仅新增未追踪的 .test.mjs：受 globalIgnorePaths 过滤，推进到 HEAD 无告警，requireClean 也通过
  const untrackedTestFile = path.join(repoDir, 'ag', 'hooks', 'new-subdir', 'only.test.mjs');
  writeFileEnsure(untrackedTestFile, 'export const t = 1;\n');
  const cleanWithTestRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks'],
    dir: 'a2c',
    to: 'HEAD',
    requireClean: true,
    dryRun: true,
  });
  assert.equal(cleanWithTestRes.ok, true);
  assert.deepEqual(cleanWithTestRes.warnings, []);
  fs.rmSync(path.join(repoDir, 'ag', 'hooks', 'new-subdir'), { recursive: true, force: true });

  // 7b. 源端新子目录内未追踪普通源码文件：推进到 HEAD 产生 warnings，传 requireClean: true 抛 ParityRuntimeError
  const untrackedSrcFile = path.join(repoDir, 'ag', 'hooks', 'new-subdir', 'fresh.mjs');
  writeFileEnsure(untrackedSrcFile, 'export const fresh = 1;\n');
  const warnDirtyRes = applyParityMark({
    repoRoot: repoDir,
    action: 'advance',
    tracks: ['hooks'],
    dir: 'a2c',
    to: 'HEAD',
    dryRun: true,
  });
  assert.equal(warnDirtyRes.ok, true);
  assert.ok(warnDirtyRes.warnings.length > 0, '推进到 HEAD 且源端有未追踪文件应产生警告');
  assert.ok(warnDirtyRes.warnings.some((w) => w.includes('ag/hooks/new-subdir/fresh.mjs')));

  assert.throws(
    () =>
      applyParityMark({
        repoRoot: repoDir,
        action: 'advance',
        tracks: ['hooks'],
        dir: 'a2c',
        to: 'HEAD',
        requireClean: true,
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1,
  );
  fs.rmSync(path.join(repoDir, 'ag', 'hooks', 'new-subdir'), { recursive: true, force: true });

  // 8. 冲突态 parity-sync.json 拒写抛 ParityRuntimeError（构造真实 Git UU 冲突索引）
  const conflictRepo = makeTempDir('parity-mark-conflict-');
  t.after(() => fs.rmSync(conflictRepo, { recursive: true, force: true }));
  const baseConflictSha = initGitRepo(conflictRepo);
  const conflictLedgerA = makeBaseLedger();
  conflictLedgerA.tracks[0].directions.antigravityToCodex.watermarkCommit = baseConflictSha;
  conflictLedgerA.tracks[0].directions.codexToAntigravity.watermarkCommit = baseConflictSha;
  writeLedger(conflictRepo, conflictLedgerA);
  gitCommitAll(conflictRepo, 'chore: 冲突测试基线');

  runGitChecked(conflictRepo, ['checkout', '-b', 'conflict-side']);
  const conflictSide = structuredClone(conflictLedgerA);
  conflictSide.tracks[0].description = '旁路分支修改的轨道说明';
  writeLedger(conflictRepo, conflictSide);
  gitCommitAll(conflictRepo, 'chore: 旁路改账本');

  runGitChecked(conflictRepo, ['checkout', '-']);
  const conflictMain = structuredClone(conflictLedgerA);
  conflictMain.tracks[0].description = '主分支修改的轨道说明';
  writeLedger(conflictRepo, conflictMain);
  const conflictHead = gitCommitAll(conflictRepo, 'chore: 主分支改账本');

  const mergeRes = defaultRunGit([
    '-C',
    conflictRepo,
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'merge',
    'conflict-side',
  ]);
  assert.notEqual(mergeRes.status, 0, '预期触发真实合并冲突');
  // 即使将工作区文本恢复为合法 JSON 但尚未 git add 解决冲突索引，仍必须按冲突态拒写
  writeLedger(conflictRepo, conflictMain);
  assert.throws(
    () =>
      applyParityMark({
        repoRoot: conflictRepo,
        action: 'advance',
        tracks: ['hooks'],
        dir: 'a2c',
        to: conflictHead,
      }),
    (err) => err instanceof ParityRuntimeError && err.exitCode === 1 && /冲突/.test(err.message),
  );
});

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PARITY_REPO_ROOT = path.resolve(THIS_DIR, '..');
const PARITY_CLI_SCRIPT = path.join(PARITY_REPO_ROOT, 'scripts', 'parity-sync.mjs');
const PARITY_SRC_MODULE = path.join(PARITY_REPO_ROOT, 'src', 'parity-sync.mjs');

function makeCaptureIo() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: (...args) => logs.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
}

function runParitySubprocess(cwd, args, scriptPath = PARITY_CLI_SCRIPT) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: cleanGitEnv(process.env),
  });
}

test('parseParityCliArgs 覆盖全部子命令、别名、--all 展开边界与非法/互斥参数抛 ParityUsageError', () => {
  // 1. 帮助命令与子命令帮助
  assert.deepEqual(parseParityCliArgs(['--help']), { command: 'help', topic: null });
  assert.deepEqual(parseParityCliArgs(['-h']), { command: 'help', topic: null });
  assert.deepEqual(parseParityCliArgs(['help']), { command: 'help', topic: null });
  assert.deepEqual(parseParityCliArgs(['help', 'diff']), { command: 'help', topic: 'diff' });
  assert.deepEqual(parseParityCliArgs(['diff', '--help']), { command: 'help', topic: 'diff' });
  assert.deepEqual(parseParityCliArgs(['mark', '-h']), { command: 'help', topic: 'mark' });
  assert.deepEqual(parseParityCliArgs(['check', '--help']), { command: 'help', topic: 'check' });

  // 2. diff 默认值、别名与 --all 展开边界
  assert.deepEqual(parseParityCliArgs(['diff']), {
    command: 'diff',
    tracks: ['all'],
    dir: 'all',
    patch: false,
    showBoth: false,
    showEcho: false,
    showPlatformOnly: false,
    includeTests: false,
    json: false,
  });

  const diffAll = parseParityCliArgs(['diff', '--all']);
  assert.deepEqual(diffAll, {
    command: 'diff',
    tracks: ['all'],
    dir: 'all',
    patch: false,
    showBoth: true,
    showEcho: true,
    showPlatformOnly: true,
    includeTests: false,
    json: false,
  });

  const diffShortPatch = parseParityCliArgs([
    'diff',
    '--track',
    'rules,hooks',
    '--dir',
    'a2c',
    '-p',
    '--show-both',
    '--include-tests',
    '--json',
  ]);
  assert.deepEqual(diffShortPatch, {
    command: 'diff',
    tracks: ['rules', 'hooks'],
    dir: 'antigravityToCodex',
    patch: true,
    showBoth: true,
    showEcho: false,
    showPlatformOnly: false,
    includeTests: true,
    json: true,
  });

  const diffEqStyle = parseParityCliArgs([
    'diff',
    '--track=hooks',
    '--dir=codexToAntigravity',
    '--patch',
    '--show-echo',
    '--show-platform-only',
  ]);
  assert.deepEqual(diffEqStyle, {
    command: 'diff',
    tracks: ['hooks'],
    dir: 'codexToAntigravity',
    patch: true,
    showBoth: false,
    showEcho: true,
    showPlatformOnly: true,
    includeTests: false,
    json: false,
  });

  // 3. mark 全部合法动作
  assert.deepEqual(parseParityCliArgs(['mark', '--track', 'all', '--dir', 'both']), {
    command: 'mark',
    action: 'advance',
    tracks: ['all'],
    dir: 'both',
    to: 'HEAD',
    forceRewind: false,
    requireClean: false,
    dryRun: false,
    json: false,
  });

  assert.deepEqual(
    parseParityCliArgs([
      'mark',
      '--track=rules,hooks',
      '--dir=shared',
      '--to=HEAD~1',
      '--force-rewind',
      '--require-clean',
      '--dry-run',
      '--json',
    ]),
    {
      command: 'mark',
      action: 'advance',
      tracks: ['rules', 'hooks'],
      dir: 'sharedWatch',
      to: 'HEAD~1',
      forceRewind: true,
      requireClean: true,
      dryRun: true,
      json: true,
    },
  );

  assert.deepEqual(
    parseParityCliArgs([
      'mark',
      '--track',
      'hooks',
      '--dir',
      'c2a',
      '--defer',
      'HEAD',
      '--note',
      '  等待能力对齐后再合入  ',
      '--dry-run',
    ]),
    {
      command: 'mark',
      action: 'defer',
      tracks: ['hooks'],
      dir: 'codexToAntigravity',
      defer: 'HEAD',
      note: '等待能力对齐后再合入',
      forceRewind: false,
      requireClean: false,
      dryRun: true,
      json: false,
    },
  );

  assert.deepEqual(
    parseParityCliArgs([
      'mark',
      '--track',
      'hooks',
      '--dir',
      'a2c',
      '--defer',
      'HEAD',
      '--note',
      '- 合法短横线备注',
    ]),
    {
      command: 'mark',
      action: 'defer',
      tracks: ['hooks'],
      dir: 'antigravityToCodex',
      defer: 'HEAD',
      note: '- 合法短横线备注',
      forceRewind: false,
      requireClean: false,
      dryRun: false,
      json: false,
    },
  );

  assert.deepEqual(
    parseParityCliArgs([
      'mark',
      '--track',
      'hooks',
      '--dir',
      'a2c',
      '--defer',
      'HEAD',
      '--note=-h',
    ]),
    {
      command: 'mark',
      action: 'defer',
      tracks: ['hooks'],
      dir: 'antigravityToCodex',
      defer: 'HEAD',
      note: '-h',
      forceRewind: false,
      requireClean: false,
      dryRun: false,
      json: false,
    },
  );

  assert.deepEqual(
    parseParityCliArgs([
      'mark',
      '--track',
      'hooks',
      '--dir',
      'a2c',
      '--resolve',
      'ABCDEF1',
      '--json',
    ]),
    {
      command: 'mark',
      action: 'resolve',
      tracks: ['hooks'],
      dir: 'antigravityToCodex',
      resolve: 'abcdef1',
      forceRewind: false,
      requireClean: false,
      dryRun: false,
      json: true,
    },
  );

  // 4. check 子命令
  assert.deepEqual(parseParityCliArgs(['check']), { command: 'check', json: false });
  assert.deepEqual(parseParityCliArgs(['check', '--json']), { command: 'check', json: true });

  // 5. 全部非法与互斥组合必须抛 ParityUsageError (exitCode === 2)
  const invalidArgvCases = [
    [],
    ['unknown-cmd'],
    ['--help', '--json'],
    ['help', 'unknown'],
    ['diff', '--help', '--json'],
    ['diff', '--help=1'],
    ['mark', '--help', '--track', 'hooks'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--help'],
    ['check', '--help', '--json'],
    // diff 非法与重复
    ['diff', '--unknown'],
    ['diff', 'extra-pos'],
    ['diff', '-p', '--patch'],
    ['diff', '--json', '--json'],
    ['diff', '--track', 'hooks', '--track', 'rules'],
    ['diff', '--track'],
    ['diff', '--track', '--dir=a2c'],
    ['diff', '--track', ''],
    ['diff', '--track', 'hooks,,rules'],
    ['diff', '--track', 'all,hooks'],
    ['diff', '--dir', 'invalid-dir'],
    ['diff', '--json=true'],
    // mark 缺必填
    ['mark'],
    ['mark', '--track', 'hooks'],
    ['mark', '--dir', 'a2c'],
    // mark 动作互斥
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', 'HEAD', '--defer', 'HEAD', '--note', 'x'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', 'HEAD', '--resolve', 'abcdef1'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', 'x', '--resolve', 'abcdef1'],
    // mark --note 约束
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--note', '无 defer 的备注'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', 'HEAD', '--note', '无 defer 的备注'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', 'abcdef1', '--note', '无 defer 的备注'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '   '],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note='],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '--dir=c2a'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '-h'],
    // mark --force-rewind / --require-clean 与 defer / resolve 互斥
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '原因', '--force-rewind'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '原因', '--require-clean'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', 'abcdef1', '--force-rewind'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', 'abcdef1', '--require-clean'],
    // mark defer / resolve 禁止多轨、all、both
    ['mark', '--track', 'all', '--dir', 'a2c', '--defer', 'HEAD', '--note', '原因'],
    ['mark', '--track', 'rules,hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '原因'],
    ['mark', '--track', 'hooks,hooks', '--dir', 'a2c', '--defer', 'HEAD', '--note', '原因'],
    ['mark', '--track', 'hooks', '--dir', 'both', '--defer', 'HEAD', '--note', '原因'],
    ['mark', '--track', 'hooks', '--dir', 'all', '--defer', 'HEAD', '--note', '原因'],
    ['mark', '--track', 'all', '--dir', 'a2c', '--resolve', 'abcdef1'],
    ['mark', '--track', 'rules,hooks', '--dir', 'a2c', '--resolve', 'abcdef1'],
    ['mark', '--track', 'hooks', '--dir', 'both', '--resolve', 'abcdef1'],
    ['mark', '--track', 'hooks', '--dir', 'all', '--resolve', 'abcdef1'],
    // mark --resolve 非法 SHA 前缀
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', 'abcdef'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', '123456g'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', 'a'.repeat(41)],
    // mark 重复与未知 flag 及非自由文本以 - 开头
    ['mark', '--track', 'hooks', '--track=rules', '--dir', 'a2c'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--dry-run', '--dry-run'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--unknown'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', ''],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', '--dryrun'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--to=--dryrun'],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', ''],
    ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', '--bad-rev', '--note', '原因'],
    // check 非法与重复
    ['check', '--strict'],
    ['check', '--json', '--json'],
    ['check', 'extra'],
  ];

  for (const argv of invalidArgvCases) {
    assert.throws(
      () => parseParityCliArgs(argv),
      (err) => err instanceof ParityUsageError && err.exitCode === 2,
      `预期抛 ParityUsageError: ${JSON.stringify(argv)}`,
    );
  }
});

test('runParityCli 完整覆盖 diff / mark / check 的文本输出、--json 输出与 0/1/2 退出码及子进程冒烟', (t) => {
  const repoDir = makeTempDir('parity-cli-e2e-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const baseSha = initMultiTrackGitRepo(repoDir);
  const baseLedger = makeMultiTrackLedger(baseSha);
  writeLedger(repoDir, baseLedger);
  const ledgerInitSha = gitCommitAll(repoDir, 'chore: 写入多轨同步基线账本');

  // 将所有水位线推到 ledgerInitSha 作为干净起点
  const startLedger = makeMultiTrackLedger(ledgerInitSha);
  writeLedger(repoDir, startLedger);
  gitCommitAll(repoDir, 'chore: 对齐初始水位线');

  // 1. 构造丰富的提交历史以覆盖 diff 所有分类
  // 1a. hooks a2c 待同步提交（混合普通文件 + platform-only 文件）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'ag-only.mjs'), 'export const agOnly = 2;\n');
  const pendingHookSha = gitCommitAll(repoDir, 'feat(ag): 更新主钩子与单端辅助');

  // 1b. hooks a2c 纯单端特化提交
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'ag-only.mjs'), 'export const agOnly = 3;\n');
  const platformOnlySha = gitCommitAll(repoDir, 'chore(ag): 仅调整单端特化逻辑');

  // 1c. hooks 同轨双端同改提交
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 3;\n');
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 2;\n');
  const bothSidesSha = gitCommitAll(repoDir, 'feat: 双端同步更新主钩子');

  // 1d. hooks c2a 回声提交（回应 pendingHookSha）
  writeFileEnsure(path.join(repoDir, 'codex', 'hooks', 'main.mjs'), 'export const b = 3;\n');
  const echoCodexSha = gitCommitAll(
    repoDir,
    `feat(codex): 对齐主钩子改动\n\nSync-From: antigravity@${pendingHookSha.slice(0, 7)} (hooks)`,
  );

  // 1e. hooks 仅测试文件提交（默认过滤，--include-tests 可见）
  writeFileEnsure(path.join(repoDir, 'ag', 'hooks', 'extra.test.mjs'), 'export const t = 1;\n');
  const testOnlySha = gitCommitAll(repoDir, 'test(ag): 补充钩子单测');

  // 2. printParityUsage 与 --help
  const helpIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['--help'], repoRoot: repoDir, io: helpIo }), 0);
  const helpText = helpIo.logs.join('\n');
  assert.match(helpText, /parity-sync\.mjs/);
  assert.match(helpText, /\bdiff\b/);
  assert.match(helpText, /\bmark\b/);
  assert.match(helpText, /\bcheck\b/);

  const usageIo = makeCaptureIo();
  printParityUsage(usageIo);
  assert.match(usageIo.logs.join('\n'), /--show-both/);

  // 3. diff：默认折叠展示、建议 Sync-From、混合 [platform-only] 标注，且退出码仍为 0
  const diffIo = makeCaptureIo();
  assert.equal(
    runParityCli({ argv: ['diff', '--track', 'hooks', '--dir', 'both'], repoRoot: repoDir, io: diffIo }),
    0,
  );
  const diffText = diffIo.logs.join('\n');
  assert.match(
    diffText,
    new RegExp(`Sync-From: antigravity@${pendingHookSha.slice(0, 7)} \\(hooks\\)`),
    '默认 diff 应输出建议的 Sync-From 行',
  );
  assert.match(diffText, /\[platform-only\]/, '混合提交的单端特化文件应标注 [platform-only]');
  assert.match(diffText, /--show-both/, '默认折叠 bothSides 应提示 --show-both');
  assert.match(diffText, /--show-echo/, '默认折叠 echoSuppressed 应提示 --show-echo');
  assert.match(diffText, /--show-platform-only/, '默认折叠 platformOnly 应提示 --show-platform-only');
  assert.match(diffText, /--all/, '折叠提示应提及 --all');
  // c2a 方向 pending === 0 且存在 bothSides + echoSuppressed，应输出顺推水位线提示
  assert.match(
    diffText,
    /npm run parity:mark -- --track hooks --dir c2a --to HEAD/,
    'pending === 0 且存在折叠项时应提示顺推水位线命令',
  );
  // 未传 --include-tests 时不应出现纯测试提交（注意 testOnlySha 恰为 HEAD，故断言提交标题与文件名）
  assert.ok(!diffText.includes('补充钩子单测'), '默认 diff 应过滤纯测试文件提交');
  assert.ok(!diffText.includes('extra.test.mjs'), '默认 diff 不应展示被过滤的测试文件路径');
  // 未展开折叠项时不应展开单端特化提交标题
  assert.ok(!diffText.includes('仅调整单端特化逻辑'), '默认应折叠 platformOnly 提交详情');

  // 4. diff --all 展开 3 类折叠提交，但仍不包含测试文件与 patch
  const diffAllIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['diff', '--track', 'hooks', '--dir', 'both', '--all'],
      repoRoot: repoDir,
      io: diffAllIo,
    }),
    0,
  );
  const diffAllText = diffAllIo.logs.join('\n');
  assert.ok(diffAllText.includes(bothSidesSha.slice(0, 7)), '--all 应展开 bothSides');
  assert.ok(diffAllText.includes(echoCodexSha.slice(0, 7)), '--all 应展开 echoSuppressed');
  assert.ok(diffAllText.includes(platformOnlySha.slice(0, 7)), '--all 应展开 platformOnly');
  assert.ok(!diffAllText.includes('补充钩子单测'), '--all 不应隐式开启 --include-tests');
  assert.ok(!diffAllText.includes('extra.test.mjs'), '--all 不应包含被过滤的测试文件');
  assert.ok(!diffAllText.includes('diff --git'), '--all 不应隐式开启 --patch');

  // 5. diff -p 与 --include-tests
  const diffPatchIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['diff', '--track', 'hooks', '--dir', 'a2c', '-p', '--include-tests'],
      repoRoot: repoDir,
      io: diffPatchIo,
    }),
    0,
  );
  const diffPatchText = diffPatchIo.logs.join('\n');
  assert.ok(diffPatchText.includes('补充钩子单测'), '--include-tests 应包含测试提交');
  assert.ok(diffPatchText.includes('extra.test.mjs'), '--include-tests 应包含测试文件路径');
  assert.match(diffPatchText, /diff --git/, '-p 应输出补丁内容');

  // 6. diff --json 可无损解析
  const diffJsonIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['diff', '--track', 'hooks', '--dir', 'a2c', '--json'],
      repoRoot: repoDir,
      io: diffJsonIo,
    }),
    0,
  );
  const parsedDiffJson = JSON.parse(diffJsonIo.logs.join('\n'));
  assert.equal(parsedDiffJson.ok, true);
  assert.equal(parsedDiffJson.entries.length, 1);
  assert.equal(parsedDiffJson.entries[0].pending[0].sha, pendingHookSha);

  // formatParityDiffReport 直接调用也应正常工作
  const directFormatted = formatParityDiffReport(parsedDiffJson, { showPlatformOnly: true });
  assert.ok(directFormatted.includes(platformOnlySha.slice(0, 7)));

  // 7. 非对称轨道筛选：--track all --dir a2c 自动跳过无 a2c 轨；显式指定无 a2c 轨退出 2
  const asymOkIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['diff', '--dir', 'a2c', '--json'], repoRoot: repoDir, io: asymOkIo }), 0);
  const asymParsed = JSON.parse(asymOkIo.logs.join('\n'));
  assert.deepEqual(
    asymParsed.entries.map((e) => e.trackId),
    ['hooks', 'rules'],
  );

  const asymErrIo = makeCaptureIo();
  assert.equal(
    runParityCli({ argv: ['diff', '--track', 'templates-skills', '--dir', 'a2c'], repoRoot: repoDir, io: asymErrIo }),
    2,
  );
  assert.match(asymErrIo.errors.join('\n'), /可用方向/);

  // 8. mark --dry-run 退出 0 且不改盘
  const ledgerPath = path.join(repoDir, PARITY_LEDGER_FILENAME);
  const beforeDryRun = fs.readFileSync(ledgerPath, 'utf8');
  const dryRunIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--dry-run'],
      repoRoot: repoDir,
      io: dryRunIo,
    }),
    0,
  );
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), beforeDryRun, '--dry-run 不应写入磁盘');
  assert.match(dryRunIo.logs.join('\n'), /dry-run|预演/);

  // 9. mark --defer 与 diff 暂缓项展示、再 mark --resolve 核销
  const deferIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: [
        'mark',
        '--track',
        'hooks',
        '--dir',
        'a2c',
        '--defer',
        pendingHookSha.slice(0, 7),
        '--note',
        '待双端统一改造后再跟进',
      ],
      repoRoot: repoDir,
      io: deferIo,
    }),
    0,
  );
  assert.match(deferIo.logs.join('\n'), /暂缓/);

  const diffWithDeferIo = makeCaptureIo();
  assert.equal(
    runParityCli({ argv: ['diff', '--track', 'hooks', '--dir', 'a2c'], repoRoot: repoDir, io: diffWithDeferIo }),
    0,
  );
  const diffWithDeferText = diffWithDeferIo.logs.join('\n');
  assert.match(diffWithDeferText, /\[deferred\]/, 'pending 中的已暂缓提交应标注 [deferred]');
  assert.match(diffWithDeferText, /after-watermark/, '暂缓区块应展示相对位置');
  assert.match(diffWithDeferText, /待双端统一改造后再跟进/);

  const resolveIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', pendingHookSha.slice(0, 7), '--json'],
      repoRoot: repoDir,
      io: resolveIo,
    }),
    0,
  );
  const resolveRawJson = resolveIo.logs.join('\n');
  const resolveJson = JSON.parse(resolveRawJson);
  assert.equal(resolveJson.ok, true);
  assert.equal(resolveJson.action, 'resolve');
  assert.equal(resolveJson.changed, true);
  assert.equal(resolveJson.ledgerPath, PARITY_LEDGER_FILENAME);
  assert.ok(!resolveRawJson.includes(repoDir), 'mark --json 不得回显本机 repoRoot 绝对路径');
  assert.match(formatParityMarkReport(resolveJson), /核销/);

  // 10. mark 正常推进到 HEAD 退出 0，再次推进幂等无变更退出 0（含 --json 脱敏验证）
  const advDryJsonIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--dry-run', '--json'],
      repoRoot: repoDir,
      io: advDryJsonIo,
    }),
    0,
  );
  const advDryRawJson = advDryJsonIo.logs.join('\n');
  const advDryJson = JSON.parse(advDryRawJson);
  assert.equal(advDryJson.ledgerPath, PARITY_LEDGER_FILENAME);
  assert.ok(!advDryRawJson.includes(repoDir), 'mark --dry-run --json 不得回显本机 repoRoot 绝对路径');

  const advIo = makeCaptureIo();
  assert.equal(
    runParityCli({ argv: ['mark', '--track', 'all', '--dir', 'all'], repoRoot: repoDir, io: advIo }),
    0,
  );
  assert.match(advIo.logs.join('\n'), /水位线/);

  const advIdemIo = makeCaptureIo();
  assert.equal(
    runParityCli({ argv: ['mark', '--track', 'hooks', '--dir', 'a2c'], repoRoot: repoDir, io: advIdemIo }),
    0,
  );
  assert.match(advIdemIo.logs.join('\n'), /无变化|无实际变更/);

  // 10b. formatParityDiffReport 浅克隆 [shallow-unavailable] 与 sharedWatch 展示验证
  const syntheticShallowReport = formatParityDiffReport({
    ok: true,
    repoId: 'synthetic-repo',
    trailerKey: DEFAULT_TRAILER_KEY,
    headSha: VALID_SHA_B,
    isShallow: true,
    entries: [
      {
        trackId: 'templates-skills',
        description: '共享观察轨道',
        direction: 'sharedWatch',
        sourceSide: 'shared',
        targetSide: 'both',
        watermarkCommit: VALID_SHA_A,
        watermarkShortSha: VALID_SHA_A.slice(0, 7),
        pending: [
          {
            sha: VALID_SHA_B,
            shortSha: VALID_SHA_B.slice(0, 7),
            parents: [VALID_SHA_A],
            isMerge: false,
            authorDate: '2026-12-15T10:00:00+08:00',
            subject: 'feat: 调整共享技能文档',
            files: [{ path: 'payload/skills/alpha/SKILL.md', added: 3, deleted: 1, binary: false, platformOnly: false }],
            deferred: false,
          },
        ],
        bothSides: [],
        echoSuppressed: [],
        platformOnly: [],
        deferred: [
          {
            sha: VALID_SHA_A,
            shortSha: VALID_SHA_A.slice(0, 7),
            note: '更早的历史提交',
            subject: null,
            relativePosition: 'unknown (shallow)',
            shallowUnavailable: true,
          },
        ],
        warnings: ['浅克隆缺少历史对象'],
      },
    ],
  });
  assert.match(syntheticShallowReport, /\[shallow-unavailable\]/);
  assert.match(syntheticShallowReport, /unknown \(shallow\)/);
  assert.match(syntheticShallowReport, /待核查共享改动/);

  // 11. mark 非法参数退出 2（含未知短横线选项 --dryrun）；运行期错误（坏 SHA、未命中 resolve、冲突态账本）退出 1
  const badArgIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--defer', 'HEAD'],
      repoRoot: repoDir,
      io: badArgIo,
    }),
    2,
  );
  assert.match(badArgIo.errors.join('\n'), /参数错误/);

  const badDashToIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', '--dryrun'],
      repoRoot: repoDir,
      io: badDashToIo,
    }),
    2,
  );
  assert.match(badDashToIo.errors.join('\n'), /参数错误/);

  const badShaIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'],
      repoRoot: repoDir,
      io: badShaIo,
    }),
    1,
  );
  assert.match(badShaIo.errors.join('\n'), /执行失败/);

  const missingResolveIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c', '--resolve', '1234567'],
      repoRoot: repoDir,
      io: missingResolveIo,
    }),
    1,
  );

  // 冲突态账本经 runParityCli 执行 mark 必须退出 1
  const cliConflictRepo = makeTempDir('parity-cli-conflict-');
  t.after(() => fs.rmSync(cliConflictRepo, { recursive: true, force: true }));
  const cliConflictBase = initGitRepo(cliConflictRepo);
  const cliConflictLedger = makeBaseLedger();
  cliConflictLedger.tracks[0].directions.antigravityToCodex.watermarkCommit = cliConflictBase;
  cliConflictLedger.tracks[0].directions.codexToAntigravity.watermarkCommit = cliConflictBase;
  writeLedger(cliConflictRepo, cliConflictLedger);
  gitCommitAll(cliConflictRepo, 'chore: CLI 冲突基线');

  runGitChecked(cliConflictRepo, ['checkout', '-b', 'cli-conflict-side']);
  const cliSideLedger = structuredClone(cliConflictLedger);
  cliSideLedger.tracks[0].description = '分支 A 修改';
  writeLedger(cliConflictRepo, cliSideLedger);
  gitCommitAll(cliConflictRepo, 'chore: 分支 A 改账本');

  runGitChecked(cliConflictRepo, ['checkout', '-']);
  const cliMainLedger = structuredClone(cliConflictLedger);
  cliMainLedger.tracks[0].description = '主分支修改';
  writeLedger(cliConflictRepo, cliMainLedger);
  gitCommitAll(cliConflictRepo, 'chore: 主分支改账本');

  const cliMergeRes = defaultRunGit([
    '-C',
    cliConflictRepo,
    '-c',
    'user.name=Parity Test',
    '-c',
    'user.email=parity-test@example.com',
    '-c',
    'commit.gpgsign=false',
    'merge',
    'cli-conflict-side',
  ]);
  assert.notEqual(cliMergeRes.status, 0);
  const conflictCliIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['mark', '--track', 'hooks', '--dir', 'a2c'],
      repoRoot: cliConflictRepo,
      io: conflictCliIo,
    }),
    1,
  );
  assert.match(conflictCliIo.errors.join('\n'), /冲突/);

  // 12. check：健康账本退出 0，损坏账本退出 1
  const checkOkIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['check'], repoRoot: repoDir, io: checkOkIo }), 0);
  assert.match(checkOkIo.logs.join('\n'), /PASS/);

  const checkOkJsonIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['check', '--json'], repoRoot: repoDir, io: checkOkJsonIo }), 0);
  const checkOkJson = JSON.parse(checkOkJsonIo.logs.join('\n'));
  assert.equal(checkOkJson.ok, true);
  assert.match(formatParityCheckReport(checkOkJson), /PASS/);

  // 13. 子进程冒烟测试：通过 spawnSync(process.execPath, ...) 验证真实 CLI 进程行为与退出码
  const subHelp = runParitySubprocess(repoDir, ['--help']);
  assert.equal(subHelp.status, 0, `子进程 --help 失败: ${subHelp.stderr}`);
  assert.match(subHelp.stdout, /Usage:/);

  const subCheckOk = runParitySubprocess(repoDir, ['check', '--json']);
  assert.equal(subCheckOk.status, 0, `子进程 check 失败: ${subCheckOk.stderr}`);
  assert.equal(JSON.parse(subCheckOk.stdout).ok, true);

  const subDiffJson = runParitySubprocess(repoDir, ['diff', '--json']);
  assert.equal(subDiffJson.status, 0, `子进程 diff --json 失败: ${subDiffJson.stderr}`);
  assert.equal(JSON.parse(subDiffJson.stdout).ok, true);

  const subUsageErr = runParitySubprocess(repoDir, ['mark', '--track', 'all', '--dir', 'a2c', '--defer', 'HEAD', '--note', 'x']);
  assert.equal(subUsageErr.status, 2);
  assert.match(subUsageErr.stderr, /参数错误/);

  const subRuntimeErr = runParitySubprocess(repoDir, ['mark', '--track', 'hooks', '--dir', 'a2c', '--to', 'nonexistent-ref']);
  assert.equal(subRuntimeErr.status, 1);
  assert.match(subRuntimeErr.stderr, /执行失败/);

  // 14. 相对路径 scripts/parity-sync.mjs 子进程调用 + 损坏账本退出 1 验证
  const relRepo = makeTempDir('parity-cli-rel-');
  t.after(() => fs.rmSync(relRepo, { recursive: true, force: true }));
  const relBaseSha = initMultiTrackGitRepo(relRepo);
  writeLedger(relRepo, makeMultiTrackLedger(relBaseSha));
  writeFileEnsure(path.join(relRepo, 'src', 'parity-sync.mjs'), fs.readFileSync(PARITY_SRC_MODULE, 'utf8'));
  writeFileEnsure(path.join(relRepo, 'scripts', 'parity-sync.mjs'), fs.readFileSync(PARITY_CLI_SCRIPT, 'utf8'));

  const relCheckOk = runParitySubprocess(relRepo, ['check'], 'scripts/parity-sync.mjs');
  assert.equal(relCheckOk.status, 0, `相对路径调用 scripts/parity-sync.mjs 失败: ${relCheckOk.stderr}`);
  assert.match(relCheckOk.stdout, /PASS/);

  // 破坏账本后 check 退出 1（文本与 --json 均验证）
  fs.writeFileSync(path.join(relRepo, PARITY_LEDGER_FILENAME), '{ broken json', 'utf8');
  const brokenCheckIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['check'], repoRoot: relRepo, io: brokenCheckIo }), 1);
  assert.match(brokenCheckIo.logs.join('\n'), /FAIL/);

  const relCheckBroken = runParitySubprocess(relRepo, ['check', '--json'], 'scripts/parity-sync.mjs');
  assert.equal(relCheckBroken.status, 1);
  assert.equal(JSON.parse(relCheckBroken.stdout).ok, false);

  // 非 Git 目录执行 diff 返回退出码 1
  const noGitDir = makeTempDir('parity-cli-nogit-');
  t.after(() => fs.rmSync(noGitDir, { recursive: true, force: true }));
  populateBaseFiles(noGitDir);
  writeLedger(noGitDir, makeBaseLedger());
  const noGitIo = makeCaptureIo();
  assert.equal(runParityCli({ argv: ['diff'], repoRoot: noGitDir, io: noGitIo }), 1);
  assert.match(noGitIo.errors.join('\n'), /执行失败/);

  // 15. 符号链接直接运行 scripts/parity-sync.mjs（验证 isDirectEntry 兼容 symlink）
  const symlinkDir = makeTempDir('parity-cli-symlink-');
  t.after(() => fs.rmSync(symlinkDir, { recursive: true, force: true }));
  const symlinkScript = path.join(symlinkDir, 'parity-sync-link.mjs');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(PARITY_CLI_SCRIPT, symlinkScript);
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') {
      throw err;
    }
  }
  if (symlinkCreated) {
    const subSymlinkHelp = runParitySubprocess(repoDir, ['--help'], symlinkScript);
    assert.equal(subSymlinkHelp.status, 0, `符号链接调用 --help 失败: ${subSymlinkHelp.stderr}`);
    assert.match(subSymlinkHelp.stdout, /Usage:/);
  }
});

test('runParityCli 在真实浅克隆仓库中覆盖水位线不可达退出 1 与更早 deferred 不可达退出 0 降级输出', (t) => {
  const originDir = makeTempDir('parity-cli-shallow-origin-');
  const shallowDir = makeTempDir('parity-cli-shallow-clone-');
  t.after(() => fs.rmSync(originDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(shallowDir, { recursive: true, force: true }));
  // 删除空目标目录，由 git clone 创建
  fs.rmSync(shallowDir, { recursive: true, force: true });

  const c1 = initMultiTrackGitRepo(originDir);
  writeFileEnsure(path.join(originDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 2;\n');
  const c2 = gitCommitAll(originDir, 'feat(ag): 历史提交 c2');

  // c3 将水位线指向 c2，并把更早的 c1 记入 deferred
  const originLedger = makeMultiTrackLedger(c2);
  originLedger.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: c1, note: '更早的历史暂缓项' },
  ];
  writeLedger(originDir, originLedger);
  const c3 = gitCommitAll(originDir, 'chore: 写入浅克隆测试账本 c3');

  // 使用 git clone --no-local --depth=1 构造真实浅克隆仓库（仅含 c3）
  runGitChecked(path.dirname(shallowDir), ['clone', '--no-local', '--depth=1', originDir, shallowDir]);

  // 场景 A：watermarkCommit (c2) 在浅克隆对象库中不可达 -> 退出码 1 且提示 git fetch --unshallow
  const unreachableWmIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['diff', '--track', 'hooks', '--dir', 'a2c'],
      repoRoot: shallowDir,
      io: unreachableWmIo,
    }),
    1,
  );
  assert.match(unreachableWmIo.errors.join('\n'), /git fetch --unshallow/);

  // 场景 B：将水位线推进到浅克隆可达的 c3，并新增本地提交 c4，而更早 deferred (c1) 仍不可达 -> 退出码 0 且标注 [shallow-unavailable] 与 unknown (shallow)
  const shallowLedger = makeMultiTrackLedger(c3);
  shallowLedger.tracks[0].directions.antigravityToCodex.deferred = [
    { sha: c1, note: '更早的历史暂缓项' },
  ];
  writeLedger(shallowDir, shallowLedger);
  writeFileEnsure(path.join(shallowDir, 'ag', 'hooks', 'main.mjs'), 'export const a = 3;\n');
  const c4 = gitCommitAll(shallowDir, 'feat(ag): 浅克隆上的新增量 c4');

  const shallowDeferIo = makeCaptureIo();
  assert.equal(
    runParityCli({
      argv: ['diff', '--track', 'hooks', '--dir', 'a2c'],
      repoRoot: shallowDir,
      io: shallowDeferIo,
    }),
    0,
  );
  const shallowDeferText = shallowDeferIo.logs.join('\n');
  assert.match(shallowDeferText, /\[shallow-unavailable\]/);
  assert.match(shallowDeferText, /unknown \(shallow\)/);
  assert.ok(shallowDeferText.includes(c4.slice(0, 7)), '应同时列出浅克隆上的新待同步增量');
});

test('真实 global-claude-settings 仓库通过 auditParityLedger 且 collectParityDiff 覆盖全部 3 轨 6 个方向槽', () => {
  const auditRes = auditParityLedger({ repoRoot: PARITY_REPO_ROOT });
  assert.equal(auditRes.ok, true, JSON.stringify(auditRes.errors, null, 2));
  assert.deepEqual(auditRes.errors, []);
  assert.deepEqual(auditRes.warnings, []);
  assert.equal(auditRes.summary.tracks, 3);
  assert.equal(auditRes.summary.directions, 6);

  const diffRes = collectParityDiff({ repoRoot: PARITY_REPO_ROOT });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.repoId, 'global-claude-settings');
  assert.deepEqual(
    diffRes.entries.map((entry) => `${entry.trackId}:${entry.direction}`),
    [
      'rules-agents:antigravityToCodex',
      'rules-agents:codexToAntigravity',
      'hooks:antigravityToCodex',
      'hooks:codexToAntigravity',
      'config-mcp:antigravityToCodex',
      'config-mcp:codexToAntigravity',
    ],
  );
});
