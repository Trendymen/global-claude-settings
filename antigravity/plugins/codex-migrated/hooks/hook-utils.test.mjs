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
} from './lib/hook-utils.mjs';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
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
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), realpathSync(codexRoot));

    // 3. ~/.agents/creatorframework.json 优先于 ~/.codex/creatorframework.json
    const agentsCfg = path.join(homeDir, '.agents', 'creatorframework.json');
    mkdirSync(path.dirname(agentsCfg), { recursive: true });
    writeFileSync(agentsCfg, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), realpathSync(agentsRoot));

    // 4. ~/.agents/creatorframework.json 损坏时安全回退 ~/.codex/creatorframework.json
    writeFileSync(agentsCfg, '{broken json', 'utf8');
    assert.equal(getCreatorFrameworkRoot({ homeDir, env: {} }), realpathSync(codexRoot));

    // 5. 环境变量 CREATOR_FRAMEWORK_ROOT 最高优先级
    writeFileSync(agentsCfg, JSON.stringify({ root: agentsRoot }), 'utf8');
    assert.equal(
      getCreatorFrameworkRoot({ homeDir, env: { CREATOR_FRAMEWORK_ROOT: envRoot } }),
      realpathSync(envRoot),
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
    execFileSync('git', ['init', '-q'], { cwd: repo, env: cleanGitEnv() });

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
  assert.equal(isDirectExecution('file:///opt/work/hook.mjs', undefined), false);

  if (process.platform !== 'win32') {
    const tmp = mkdtempSync(path.join(tmpdir(), 'hook-utils-direct-'));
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
