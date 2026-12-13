import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readSessionState } from './lib/hook-utils.mjs';
import {
  buildPreferNodeReminder,
  detectPythonUsage,
  handlePreferNodeScript,
} from './prefer-node-script.mjs';

const HOOK_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'prefer-node-script.mjs',
);

function withTempWorkspace(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-prefer-node-unit-'));
  const stateDir = path.join(root, 'hook-state');
  const jsDir = path.join(root, 'js-app');
  const pyDir = path.join(root, 'py-app');
  mkdirSync(jsDir, { recursive: true });
  mkdirSync(pyDir, { recursive: true });
  writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');

  const prev = process.env.CODEX_HOOK_STATE_DIR;
  process.env.CODEX_HOOK_STATE_DIR = stateDir;
  try {
    return fn({ root, stateDir, jsDir, pyDir });
  } finally {
    if (prev === undefined) delete process.env.CODEX_HOOK_STATE_DIR;
    else process.env.CODEX_HOOK_STATE_DIR = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

test('同会话首次 Python 调用返回 systemMessage，二次调用去重返回 null', () => {
  withTempWorkspace(({ jsDir }) => {
    const first = handlePreferNodeScript({
      session_id: 'sess-py-1',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
    });
    assert.match(first?.systemMessage ?? '', /脚本语言优先级/);

    const second = handlePreferNodeScript({
      session_id: 'sess-py-1',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 scripts/helper.py' },
    });
    assert.equal(second, null);

    // 不同会话独立提醒
    const otherSession = handlePreferNodeScript({
      session_id: 'sess-py-2',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(2)"' },
    });
    assert.match(otherSession?.systemMessage ?? '', /脚本语言优先级/);
  });
});

test('apply_patch 编辑 .md / .ts 正文含 python3/pip3/foo.py 不误报，编辑 .py 才命中', () => {
  withTempWorkspace(({ jsDir }) => {
    const docPatch = [
      '*** Begin Patch',
      '*** Update File: README.md',
      '@@',
      '+运行 python3 -c "print(1)" 或 pip3 install foo 或 foo.py 示例',
      '*** End Patch',
    ].join('\n');

    assert.equal(
      detectPythonUsage({
        cwd: jsDir,
        tool_name: 'apply_patch',
        tool_input: { command: docPatch },
      }),
      null,
    );
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-patch-doc',
        cwd: jsDir,
        tool_name: 'apply_patch',
        tool_input: { command: docPatch },
      }),
      null,
    );

    const tsPatch = [
      '*** Begin Patch',
      '*** Update File: src/check.ts',
      '@@',
      '+const note = "avoid python3 and pip3 and helper.py";',
      '+// python3 helper.py',
      '*** End Patch',
    ].join('\n');

    // 即使省略 tool_name，仅通过 *** Begin Patch 也能识别为补丁而非 Shell 命令
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-patch-ts',
        cwd: jsDir,
        tool_input: { command: tsPatch },
      }),
      null,
    );

    // apply_patch 编辑 .py 文件正常命中
    const pyPatch = [
      '*** Begin Patch',
      '*** Add File: scripts/demo.py',
      '+print("hi")',
      '*** End Patch',
    ].join('\n');

    const pyHit = handlePreferNodeScript({
      session_id: 'sess-patch-py',
      cwd: jsDir,
      tool_name: 'apply_patch',
      tool_input: { command: pyPatch },
    });
    assert.match(pyHit?.systemMessage ?? '', /patch 中写入 Python 源文件/);

    // Write 编辑非 Python 文档，即使正文含 *** Add File: demo.py 示例也不误报
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-write-doc-example',
        cwd: jsDir,
        tool_name: 'Write',
        tool_input: {
          file_path: 'docs/guide.md',
          content: '*** Begin Patch\n*** Add File: scripts/demo.py\n*** End Patch',
        },
      }),
      null,
    );

    // Bash 执行含字面 \n 补丁字符串的 node -e 命令不误报，也不消耗会话去重状态
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-bash-patch-literal',
        cwd: jsDir,
        tool_name: 'Bash',
        tool_input: {
          command: `node -e "const p = '*** Begin Patch\\n*** Add File: demo.py\\n*** End Patch'"`,
        },
      }),
      null,
    );
    assert.equal(readSessionState('sess-bash-patch-literal').preferNodeReminded, undefined);
    const afterLiteralPython = handlePreferNodeScript({
      session_id: 'sess-bash-patch-literal',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
    });
    assert.match(afterLiteralPython?.systemMessage ?? '', /脚本语言优先级/);

    // apply_patch 编辑 .ts 文件且新增行含单行字面 \n 补丁字符串不误报
    const tsWithLiteralPatch = [
      '*** Begin Patch',
      '*** Update File: src/sample.ts',
      '@@',
      `+const demo = '*** Begin Patch\\n*** Add File: scripts/demo.py\\n*** End Patch';`,
      '*** End Patch',
    ].join('\n');
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-patch-ts-literal',
        cwd: jsDir,
        tool_name: 'apply_patch',
        tool_input: { command: tsWithLiteralPatch },
      }),
      null,
    );
  });
});

test('review_only: true 返回提醒但不写入去重状态；tool_target_is_remote: true 跳过本地探测', () => {
  withTempWorkspace(({ jsDir, pyDir }) => {
    // 1. review_only: true 不落盘
    const reviewHit = handlePreferNodeScript({
      session_id: 'sess-review',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
      review_only: true,
    });
    assert.match(reviewHit?.systemMessage ?? '', /脚本语言优先级/);
    assert.equal(readSessionState('sess-review').preferNodeReminded, undefined);

    // 紧接着真实调用仍视为首次，返回提醒并写入去重状态
    const realHit = handlePreferNodeScript({
      session_id: 'sess-review',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
    });
    assert.match(realHit?.systemMessage ?? '', /脚本语言优先级/);
    assert.equal(readSessionState('sess-review').preferNodeReminded, true);

    // 再次真实调用已去重；已提醒后再传 review_only: true 同样返回 null
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-review',
        cwd: jsDir,
        tool_name: 'Bash',
        tool_input: { command: 'python3 -c "print(1)"' },
      }),
      null,
    );
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-review',
        cwd: jsDir,
        tool_name: 'Bash',
        tool_input: { command: 'python3 -c "print(1)"' },
        review_only: true,
      }),
      null,
    );

    // 2. 本地 Python 工程（含仅传 workspace_cwd 无 cwd）放行；tool_target_is_remote: true 跳过本地目录探测
    assert.equal(
      buildPreferNodeReminder({
        cwd: pyDir,
        tool_name: 'Bash',
        tool_input: { command: 'python3 -m pytest' },
      }),
      '',
    );
    assert.equal(
      buildPreferNodeReminder({
        workspace_cwd: pyDir,
        tool_name: 'Bash',
        tool_input: { command: 'python3 -m pytest' },
      }),
      '',
    );
    assert.equal(
      handlePreferNodeScript({
        session_id: 'sess-workspace-py',
        workspace_cwd: pyDir,
        tool_name: 'Bash',
        tool_input: { command: 'python3 -m pytest' },
      }),
      null,
    );
    const remoteRes = handlePreferNodeScript({
      session_id: 'sess-remote',
      workspace_cwd: pyDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
      tool_target_is_remote: true,
    });
    assert.match(remoteRes?.systemMessage ?? '', /脚本语言优先级/);
  });
});

test('CLI 端到端：隔离 CODEX_HOOK_STATE_DIR 下首次提醒、二次静默且不污染宿主机', () => {
  withTempWorkspace(({ stateDir, jsDir }) => {
    const env = { ...process.env, CODEX_HOOK_STATE_DIR: stateDir };
    const payload = JSON.stringify({
      session_id: 'sess-cli-py',
      cwd: jsDir,
      tool_name: 'Bash',
      tool_input: { command: 'python3 -c "print(1)"' },
    });

    const first = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: jsDir,
      input: payload,
      encoding: 'utf8',
      env,
    });
    assert.equal(first.status, 0, first.stderr);
    assert.match(JSON.parse(first.stdout).systemMessage, /脚本语言优先级/);

    const second = spawnSync(process.execPath, [HOOK_SCRIPT], {
      cwd: jsDir,
      input: payload,
      encoding: 'utf8',
      env,
    });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout, '', '同会话二次调用应静默去重');
  });
});
