import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  getCreatorFrameworkRoot,
  getGitInfo,
  isDirectExecution,
  isPathInside,
  isSamePath,
} from './lib/hook-utils.mjs';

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
