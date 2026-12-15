import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_TRAILER_KEY,
  DIRECTION_KEYS,
  PARITY_LEDGER_FILENAME,
  PARITY_SCHEMA_VERSION,
  ParityRuntimeError,
  ParityUsageError,
  auditParityLedger,
  cleanGitEnv,
  defaultRunGit,
  matchPathPattern,
  normalizeRelPath,
  readParityLedger,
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
