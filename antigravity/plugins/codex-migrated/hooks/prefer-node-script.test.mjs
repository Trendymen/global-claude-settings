import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PREFER_NODE_SCRIPT = path.join(__dirname, 'prefer-node-script.mjs');
const PRE_INVOCATION_SCRIPT = path.join(__dirname, 'pre-invocation-reminders.mjs');

function runHook(script, payload, env = {}) {
  const res = spawnSync(process.execPath, [script], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('prefer-node-script: 非 Python 项目写入待办且放行，PreInvocation 温和注入并去重', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-prefer-node-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const jsDir = path.join(tmp, 'js-app');
    mkdirSync(jsDir, { recursive: true });
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    // 1. 执行 python3 命令：返回 allow，但写入待办
    const res1 = runHook(
      PREFER_NODE_SCRIPT,
      {
        conversationId: 'conv-py',
        cwd: jsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "print(1)"' } },
      },
      env,
    );
    assert.deepEqual(res1, { decision: 'allow' });

    // 2. 下一次 PreInvocation 注入提醒
    const pre1 = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-py', cwd: jsDir, lastUserInput: '运行一下' },
      env,
    );
    assert.equal(pre1.injectSteps?.length, 1);
    assert.match(pre1.injectSteps[0].systemMessage.systemMessage, /脚本语言优先级/);
    assert.match(pre1.injectSteps[0].systemMessage.systemMessage, /Node ESM JS/);

    // 3. 同一会话再次执行 python3 应去重，不再刷屏
    runHook(
      PREFER_NODE_SCRIPT,
      {
        conversationId: 'conv-py',
        cwd: jsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "print(2)"' } },
      },
      env,
    );
    const pre2 = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-py', cwd: jsDir, lastUserInput: '运行一下' },
      env,
    );
    assert.deepEqual(pre2, {});

    // 4. 写入新的 .py 文件应按路径提醒一次
    const pyFile = path.join(jsDir, 'helper.py');
    const resWrite = runHook(
      PREFER_NODE_SCRIPT,
      {
        conversationId: 'conv-py',
        cwd: jsDir,
        toolCall: { name: 'write_file', args: { Path: pyFile, Content: 'print(1)\n' } },
      },
      env,
    );
    assert.deepEqual(resWrite, { decision: 'allow' });
    const pre3 = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-py', cwd: jsDir, lastUserInput: '运行一下' },
      env,
    );
    assert.equal(pre3.injectSteps?.length, 1);
    assert.match(pre3.injectSteps[0].systemMessage.systemMessage, /helper\.py/);

    // 5. 引号里提到 python3 不误报
    runHook(
      PREFER_NODE_SCRIPT,
      {
        conversationId: 'conv-py-quote',
        cwd: jsDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'echo "do not use python3"' } },
      },
      env,
    );
    const preQuote = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-py-quote', cwd: jsDir, lastUserInput: '运行一下' },
      env,
    );
    assert.deepEqual(preQuote, {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('prefer-node-script: 成熟 Python 项目内不误报', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-prefer-pyproj-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const pyProj = path.join(tmp, 'py-app');
    mkdirSync(pyProj, { recursive: true });
    writeFileSync(path.join(pyProj, 'pyproject.toml'), '[project]\nname = "demo"\n');
    const env = { PLUGIN_DATA: dataDir, CREATOR_FRAMEWORK_ROOT: path.join(tmp, 'cf-none') };

    const res = runHook(
      PREFER_NODE_SCRIPT,
      {
        conversationId: 'conv-pyproj',
        cwd: pyProj,
        toolCall: { name: 'run_command', args: { CommandLine: 'python3 -m pytest' } },
      },
      env,
    );
    assert.deepEqual(res, { decision: 'allow' });

    const pre = runHook(
      PRE_INVOCATION_SCRIPT,
      { conversationId: 'conv-pyproj', cwd: pyProj, lastUserInput: '跑测试' },
      env,
    );
    assert.deepEqual(pre, {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('prefer-node-script: 空与非法 stdin 兜底输出 {"decision":"allow"}', () => {
  assert.deepEqual(runHook(PREFER_NODE_SCRIPT, ''), { decision: 'allow' });
  assert.deepEqual(runHook(PREFER_NODE_SCRIPT, '{invalid'), { decision: 'allow' });
});
