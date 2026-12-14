import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as hookUtilsModule from './lib/hook-utils.mjs';
import {
  getConversationId,
  getCreatorFrameworkRoot,
  getGitInfo,
  getStateFilePath,
  isDirectExecution,
  isPathInside,
  isSamePath,
  readConversationState,
  sanitizeConversationId,
  updateConversationState,
  writeConversationState,
} from './lib/hook-utils.mjs';

const HOOK_UTILS_URL = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'hook-utils.mjs'),
).href;

const nativeRealpath = realpathSync.native ?? realpathSync;

function cleanGitEnv(globalConfigPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (globalConfigPath) {
    env.GIT_CONFIG_GLOBAL = globalConfigPath;
  }
  return env;
}

test('getCreatorFrameworkRoot 按 env > ~/.agents/creatorframework.json > ~/.codex/creatorframework.json > 空串 优先级解析', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-utils-cf-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const codexRoot = path.join(tmp, 'cf-from-codex');
    const agentsRoot = path.join(tmp, 'cf-from-agents');
    const envRoot = path.join(tmp, 'cf-from-env');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(codexRoot, { recursive: true });
    mkdirSync(agentsRoot, { recursive: true });
    mkdirSync(envRoot, { recursive: true });

    // 1. 均未配置 -> 返回空串（不再使用硬编码默认路径）
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), '');

    // 2. 仅 ~/.codex/creatorframework.json 存在
    const codexCfg = path.join(homeDir, '.codex', 'creatorframework.json');
    mkdirSync(path.dirname(codexCfg), { recursive: true });
    writeFileSync(codexCfg, JSON.stringify({ root: codexRoot }), 'utf8');
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), nativeRealpath(codexRoot));

    // 3. ~/.agents/creatorframework.json 优先于 ~/.codex/creatorframework.json
    const agentsCfg = path.join(homeDir, '.agents', 'creatorframework.json');
    mkdirSync(path.dirname(agentsCfg), { recursive: true });
    writeFileSync(agentsCfg, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), nativeRealpath(agentsRoot));

    // 4. ~/.agents/creatorframework.json 损坏时安全回退 ~/.codex/creatorframework.json
    writeFileSync(agentsCfg, '{broken json', 'utf8');
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), nativeRealpath(codexRoot));

    // 5. 环境变量 CREATOR_FRAMEWORK_ROOT 最高优先级
    writeFileSync(agentsCfg, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(
      getCreatorFrameworkRoot({ homeDir, env: { CREATOR_FRAMEWORK_ROOT: envRoot } }),
      nativeRealpath(envRoot),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('未配置 CreatorFramework 根时 getGitInfo 不误判当前 git 仓库', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-utils-empty-cf-'));
  try {
    const emptyHome = path.join(tmp, 'empty-home');
    const repo = path.join(tmp, 'other-repo');
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const gitCfg = path.join(tmp, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: repo, env: cleanGitEnv(gitCfg) });

    const info = getGitInfo(repo, { homeDir: emptyHome, env: {} });
    assert.equal(info.isCreatorFramework, false);
    assert.ok(info.worktreeRoot.length > 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('isPathInside 在 win32 下支持大小写不敏感、盘符根与前缀防误判', () => {
  assert.equal(
    isPathInside('d:\\creatorframework\\assets\\a.ts', 'D:\\CreatorFramework', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathInside('D:\\CreatorFramework', 'd:\\creatorframework', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathInside('D:\\sub\\a.ts', 'D:\\', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathInside('D:\\CreatorFramework-2\\a.ts', 'D:\\CreatorFramework', { platform: 'win32' }),
    false,
  );
  assert.equal(
    isPathInside('C:\\CreatorFramework\\a.ts', 'D:\\CreatorFramework', { platform: 'win32' }),
    false,
  );
  assert.equal(isPathInside('D:\\CreatorFramework', '', { platform: 'win32' }), false);
});

test('isDirectExecution 兼容 win32 盘符大小写与符号链接路径', () => {
  assert.equal(
    isDirectExecution('file:///C:/Work/Alice/hooks/test.mjs', 'c:\\work\\alice\\hooks\\test.mjs', {
      platform: 'win32',
      realpath: (p) => p,
    }),
    true,
  );
  assert.equal(
    isDirectExecution('file:///C:/Work/Alice/hooks/test.mjs', 'C:\\Work\\Alice\\hooks\\other.mjs', {
      platform: 'win32',
      realpath: (p) => p,
    }),
    false,
  );
  assert.equal(isDirectExecution('file:///opt/work/hook.mjs', ''), false);
  assert.equal(isDirectExecution('file:///opt/work/hook.mjs', null), false);
  assert.equal(isDirectExecution('file:///opt/work/hook.mjs', undefined, { platform: 'darwin' }), false);
  assert.equal(isDirectExecution('file:///C:/Work/Alice/hooks/other.mjs', undefined, { platform: 'win32' }), false);

  if (process.platform !== 'win32') {
    const tmp = mkdtempSync(path.join(tmpdir(), 'hook-utils-direct-'));
    try {
      const realDir = path.join(tmp, 'real-dir');
      const linkDir = path.join(tmp, 'link-dir');
      mkdirSync(realDir, { recursive: true });
      const realScript = path.join(realDir, 'real.mjs');
      const linkScript = path.join(tmp, 'link.mjs');
      writeFileSync(realScript, '// hook\n', 'utf8');
      symlinkSync(realScript, linkScript);
      symlinkSync(realDir, linkDir);
      assert.equal(isDirectExecution(pathToFileURL(realScript).href, linkScript), true);
      assert.equal(isDirectExecution(pathToFileURL(realScript).href, path.join(linkDir, 'real.mjs')), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('isSamePath、isPathInside（..cache 与 junction 归一）与 isDirectExecution（URL 编码空格）跨平台行为正确', () => {
  assert.equal(typeof isSamePath, 'function');
  assert.equal(
    isSamePath('d:\\CreatorFramework\\.git', 'D:\\creatorframework\\.git', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isSamePath('d:\\CreatorFramework\\.git', 'C:\\CreatorFramework\\.git', { platform: 'win32' }),
    false,
  );
  assert.equal(
    isPathInside('D:\\CreatorFramework\\..cache\\a.ts', 'D:\\CreatorFramework', { platform: 'win32' }),
    true,
  );
  // 模拟 Windows 8.3 短路径与长路径经 realpath 归一
  const mapShort = (p) => p.replace(/RUNNER~1/i, 'runneradmin');
  assert.equal(
    isPathInside('C:\\Work\\RUNNER~1\\CreatorFramework\\assets\\a.ts', 'C:\\Work\\runneradmin\\CreatorFramework', {
      platform: 'win32',
      realpath: mapShort,
    }),
    true,
  );
  assert.equal(
    isDirectExecution('file:///C:/Program%20Files/hooks/test.mjs', 'c:\\program files\\hooks\\test.mjs', {
      platform: 'win32',
      realpath: (p) => p,
    }),
    true,
  );
});

test('getGitInfo 隔离宿主 GIT_DIR/GIT_WORK_TREE 污染且兼容 linked worktree 作为 CreatorFramework root', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-utils-git-env-'));
  const prevGitDir = process.env.GIT_DIR;
  const prevGitCommon = process.env.GIT_COMMON_DIR;
  const prevGitWorkTree = process.env.GIT_WORK_TREE;
  try {
    const emptyHome = path.join(tmp, 'home');
    const cfMain = path.join(tmp, 'cf-main');
    const cfWtA = path.join(tmp, 'cf-wt-a');
    const cfWtB = path.join(tmp, 'cf-wt-b');
    const unrelatedRepo = path.join(tmp, 'unrelated');
    const gitCfg = path.join(tmp, 'empty.gitconfig');
    writeFileSync(gitCfg, '', 'utf8');
    const gitEnv = cleanGitEnv(gitCfg);

    for (const d of [emptyHome, cfMain, unrelatedRepo]) mkdirSync(d, { recursive: true });
    for (const repo of [cfMain, unrelatedRepo]) {
      execFileSync('git', ['init', '-q'], { cwd: repo, env: gitEnv });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, env: gitEnv });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, env: gitEnv });
      writeFileSync(path.join(repo, 'README.md'), '# test\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: repo, env: gitEnv });
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: repo, env: gitEnv });
    }
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-a', cfWtA], { cwd: cfMain, env: gitEnv });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-b', cfWtB], { cwd: cfMain, env: gitEnv });

    // 刻意污染宿主 GIT_* 指向 cfMain
    process.env.GIT_DIR = path.join(cfMain, '.git');
    process.env.GIT_COMMON_DIR = path.join(cfMain, '.git');
    process.env.GIT_WORK_TREE = cfMain;

    const unrelatedInfo = getGitInfo(unrelatedRepo, {
      homeDir: emptyHome,
      env: { CREATOR_FRAMEWORK_ROOT: cfMain },
    });
    assert.equal(unrelatedInfo.isCreatorFramework, false);
    assert.equal(unrelatedInfo.worktreeRoot, nativeRealpath(unrelatedRepo));

    // 当 CREATOR_FRAMEWORK_ROOT 配置为 linked worktree (cfWtA) 时，同仓另一 worktree (cfWtB) 也应识别为 CreatorFramework
    const wtInfo = getGitInfo(cfWtB, {
      homeDir: emptyHome,
      env: { CREATOR_FRAMEWORK_ROOT: cfWtA },
    });
    assert.equal(wtInfo.isCreatorFramework, true);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevGitCommon === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = prevGitCommon;
    if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = prevGitWorkTree;
    rmSync(tmp, { recursive: true, force: true });
  }
});

async function withTempPluginData(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'ag-hook-state-'));
  const dataDir = path.join(root, 'plugin-data');
  const prev = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = dataDir;
  try {
    return await fn({ root, dataDir, stateDir: path.join(dataDir, 'state') });
  } finally {
    if (prev === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

test('conversationId 提取清洗、空 ID 绝不读写 default 状态文件，保留名安全转义', async () => {
  await withTempPluginData(({ stateDir }) => {
    assert.equal(getConversationId({ conversationId: 'conv-1', conversation_id: 'conv-2' }), 'conv-1');
    assert.equal(getConversationId({ conversation_id: 'conv-2' }), 'conv-2');
    assert.equal(getConversationId({ conversationId: 42 }), '42');
    assert.equal(getConversationId({}), '');
    assert.equal(getConversationId({ conversationId: '   ' }), '');

    assert.equal(sanitizeConversationId(''), '');
    assert.equal(sanitizeConversationId('   '), '');
    assert.equal(sanitizeConversationId(null), '');
    assert.equal(sanitizeConversationId(undefined), '');
    const safe = sanitizeConversationId('../evil/../../conv:id');
    assert.equal(safe.includes('/'), false);
    assert.equal(safe.includes('..'), false);
    assert.equal(sanitizeConversationId('CON'), '_CON');
    assert.equal(sanitizeConversationId('nul'), '_nul');
    assert.equal(sanitizeConversationId('com1.json'), '_com1.json');
    assert.equal(sanitizeConversationId('LPT9'), '_LPT9');

    assert.equal(getStateFilePath(''), '');
    assert.equal(getStateFilePath('   '), '');

    writeConversationState('default', { sentinel: true });
    assert.deepEqual(readConversationState(''), {});
    assert.deepEqual(readConversationState('   '), {});
    assert.equal(writeConversationState('', { leaked: true }), false);
    assert.equal(
      updateConversationState('', (state) => {
        state.leaked = true;
        return 'ephemeral';
      }),
      'ephemeral',
    );
    assert.deepEqual(readConversationState('default'), { sentinel: true });
    assert.equal(existsSync(path.join(stateDir, '.json')), false);
    assert.equal('isPythonProjectDir' in hookUtilsModule, false, '死导出 isPythonProjectDir 应已移除');
  });
});

test('状态写盘支持原子替换、0700/0600 权限、过期清理、软链保护、瞬态重试与 lockToken 校验', async () => {
  await withTempPluginData(async ({ root, dataDir, stateDir }) => {
    const tryCreateSymlink = (target, linkPath) => {
      try {
        symlinkSync(target, linkPath);
        return true;
      } catch (err) {
        if (process.platform === 'win32' && err?.code === 'EPERM') {
          return false;
        }
        throw err;
      }
    };

    // 1. 原子写盘、权限与 7 天过期清理（含 .cleanup-ts 软链防穿透和 10 分钟节流）
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const staleFile = path.join(stateDir, 'stale-conv.json');
    writeFileSync(staleFile, JSON.stringify({ old: true }), { mode: 0o600 });
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(staleFile, eightDaysAgo, eightDaysAgo);

    const recentFile = path.join(stateDir, 'recent-conv.json');
    writeFileSync(recentFile, JSON.stringify({ recent: true }), { mode: 0o600 });

    const externalFile = path.join(root, 'external.json');
    writeFileSync(externalFile, '{"keep":true}', 'utf8');
    utimesSync(externalFile, eightDaysAgo, eightDaysAgo);
    const symlinkJson = path.join(stateDir, 'old-link.json');
    const createdStateLink = tryCreateSymlink(externalFile, symlinkJson);

    const externalStampTarget = path.join(root, 'stamp-target.txt');
    writeFileSync(externalStampTarget, 'original-untouched', 'utf8');
    const stampPath = path.join(stateDir, '.cleanup-ts');
    const createdStampLink = tryCreateSymlink(externalStampTarget, stampPath);

    assert.equal(writeConversationState('conv-perm', { ok: true }), true);
    const stateFile = path.join(stateDir, 'conv-perm.json');
    const files = readdirSync(stateDir);
    assert.equal(files.some((name) => name.startsWith('.tmp-')), false);
    assert.equal(files.includes('stale-conv.json'), false);
    assert.equal(files.includes('recent-conv.json'), true);
    if (createdStateLink) {
      assert.equal(existsSync(symlinkJson), true);
      assert.equal(existsSync(externalFile), true);
    }
    if (createdStampLink) {
      assert.equal(
        readFileSync(externalStampTarget, 'utf8'),
        'original-untouched',
        '.cleanup-ts 原子替换不得穿透软链覆写外部文件',
      );
    }
    if (process.platform !== 'win32') {
      assert.equal(statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    }

    // 10 分钟节流窗口内再次写盘，不重复扫目录删除新增过期文件
    const throttledStale = path.join(stateDir, 'added-during-throttle.json');
    writeFileSync(throttledStale, JSON.stringify({ throttled: true }), { mode: 0o600 });
    utimesSync(throttledStale, eightDaysAgo, eightDaysAgo);
    assert.equal(writeConversationState('conv-throttled', { v: 2 }), true);
    assert.equal(existsSync(throttledStale), true, '10 分钟节流窗口内不应重复扫目录清理');

    // 2. chmod 遇 EPERM 容错，rename 遇 EBUSY 重试后成功
    let renameCalls = 0;
    const resilientOk = writeConversationState(
      'conv-resilient',
      { v: 1 },
      {
        chmod: () => {
          const err = new Error('Operation not permitted');
          err.code = 'EPERM';
          throw err;
        },
        rename: (src, dst) => {
          renameCalls += 1;
          if (renameCalls <= 2) {
            const err = new Error('Resource busy');
            err.code = 'EBUSY';
            throw err;
          }
          renameSync(src, dst);
        },
      },
    );
    assert.equal(resilientOk, true);
    assert.equal(renameCalls, 3);
    assert.deepEqual(readConversationState('conv-resilient'), { v: 1 });

    // 3. 锁被占用时不执行 updater；过期锁可回收；释放锁时校验 lockToken 不误删他人新锁
    writeConversationState('conv-locked', { value: 1 });
    const heldLockPath = path.join(stateDir, 'conv-locked.lock');
    writeFileSync(heldLockPath, 'other-owner-token\n', 'utf8');
    let called = false;
    assert.equal(
      updateConversationState(
        'conv-locked',
        (state) => {
          called = true;
          state.value = 2;
        },
        { maxAttempts: 1, staleMs: 60_000 },
      ),
      undefined,
    );
    assert.equal(called, false);
    assert.deepEqual(readConversationState('conv-locked'), { value: 1 });

    // 过期锁自动回收
    const staleLockPath = path.join(stateDir, 'conv-stale-lock.lock');
    writeFileSync(staleLockPath, '999999:0:deadbeef\n', 'utf8');
    const staleTime = new Date(Date.now() - 30 * 1000);
    utimesSync(staleLockPath, staleTime, staleTime);
    const recovered = updateConversationState('conv-stale-lock', (state) => {
      state.recovered = true;
      return 'ok';
    });
    assert.equal(recovered, 'ok');
    assert.equal(existsSync(staleLockPath), false);

    // 持锁回调期间锁文件被其他进程接管（token 已变更）时，释放锁绝不能误删新锁
    const tokenLockPath = path.join(stateDir, 'conv-token-check.lock');
    updateConversationState('conv-token-check', (state) => {
      state.step = 1;
      writeFileSync(tokenLockPath, 'replaced-by-another-process\n', 'utf8');
    });
    assert.equal(existsSync(tokenLockPath), true, 'lockToken 不匹配时不得误删已被接管的锁文件');
    rmSync(tokenLockPath, { force: true });

    // 4. 4 个并发子进程写入同一 conversationId 不丢字段
    const workerScript = `
      import { updateConversationState } from ${JSON.stringify(HOOK_UTILS_URL)};
      const idx = process.argv[1];
      updateConversationState('conv-concurrent', (state) => {
        state['worker_' + idx] = true;
        state.counter = (state.counter ?? 0) + 1;
      });
    `;
    const workers = [0, 1, 2, 3].map(
      (idx) =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, String(idx)], {
            env: { ...process.env, PLUGIN_DATA: dataDir },
            stdio: 'inherit',
          });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`worker ${idx} exited with code ${code}`));
          });
        }),
    );
    await Promise.all(workers);

    const merged = readConversationState('conv-concurrent');
    assert.equal(merged.counter, 4);
    assert.equal(merged.worker_0, true);
    assert.equal(merged.worker_1, true);
    assert.equal(merged.worker_2, true);
    assert.equal(merged.worker_3, true);
  });
});
