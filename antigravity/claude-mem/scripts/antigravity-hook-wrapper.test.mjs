import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ensureAnchorDirectory,
  isSelfNoiseUserContent,
  normalizeHookPayload,
  processRawHookInput,
  resolveChildInvocation,
  resolveChildTimeoutMs,
  sanitizeHookStdout,
  shouldSkipSelfNoise,
} from './antigravity-hook-wrapper.mjs';

const WRAPPER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'antigravity-hook-wrapper.mjs',
);

function detectBunBinary() {
  const candidates = [
    path.join(os.homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'),
  ];

  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path');
  const rawPath = pathKey ? process.env[pathKey] : '';
  if (rawPath) {
    const names = process.platform === 'win32' ? ['bun.exe', 'bun.cmd'] : ['bun'];
    for (const dir of rawPath.split(path.delimiter)) {
      const cleaned = dir.trim().replace(/^"(.*)"$/, '$1');
      if (!cleaned) continue;
      for (const name of names) {
        candidates.push(path.join(cleaned, name));
      }
    }
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (process.platform === 'win32' && /(?:^|[\\/])bun\.cmd$/i.test(candidate)) {
      const siblingExe = path.join(path.dirname(candidate), 'node_modules', 'bun', 'bin', 'bun.exe');
      if (fs.existsSync(siblingExe)) return siblingExe;
    }
    return candidate;
  }
  return null;
}

const BUN_PATH = detectBunBinary();

function makeTempDir(prefix = 'cmem-wrapper-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('无项目且 cwd 为空字符串时，回退到默认锚点目录并清空空 workspacePaths 元素', () => {
  const fallbackCwd = '/opt/workspaces/general';
  const { payload, usedFallback } = normalizeHookPayload(
    { conversationId: 'c1', workspacePaths: [''], cwd: '' },
    { fallbackCwd, env: {} },
  );
  assert.equal(usedFallback, true);
  assert.deepEqual(payload.workspacePaths, []);
  assert.equal(payload.cwd, fallbackCwd);
});

test('无项目且字段缺失时，回退到默认锚点目录', () => {
  const fallbackCwd = '/opt/workspaces/general';
  const { payload, usedFallback } = normalizeHookPayload(
    { conversationId: 'c2' },
    { fallbackCwd, env: { GEMINI_CWD: '   ' } },
  );
  assert.equal(usedFallback, true);
  assert.equal(payload.cwd, fallbackCwd);
});

test('有项目 workspacePaths 时保留并 trim 路径，不使用 fallback', () => {
  const input = {
    conversationId: 'c3',
    workspacePaths: ['  /opt/projects/demo-app  '],
    cwd: '',
  };
  const { payload, usedFallback } = normalizeHookPayload(input, {
    fallbackCwd: '/opt/workspaces/general',
    env: {},
  });
  assert.equal(usedFallback, false);
  assert.deepEqual(payload.workspacePaths, ['/opt/projects/demo-app']);
  assert.equal(payload.cwd, '');
});

test('workspacePaths 含空串和有效路径时，过滤空串并 trim 有效路径', () => {
  const { payload, usedFallback } = normalizeHookPayload(
    { conversationId: 'c4', workspacePaths: ['', '  /opt/repo  '] },
    { fallbackCwd: '/tmp/fallback', env: {} },
  );
  assert.equal(usedFallback, false);
  assert.deepEqual(payload.workspacePaths, ['/opt/repo']);
});

test('workspacePaths 为空但 cwd 有效时保留并 trim 原 cwd', () => {
  const { payload, usedFallback } = normalizeHookPayload(
    { conversationId: 'c5', workspacePaths: [''], cwd: '  /opt/repo  ' },
    { fallbackCwd: '/tmp/fallback', env: {} },
  );
  assert.equal(usedFallback, false);
  assert.deepEqual(payload.workspacePaths, []);
  assert.equal(payload.cwd, '/opt/repo');
});

test('环境变量路径按 GEMINI_CWD -> GEMINI_PROJECT_DIR -> CLAUDE_PROJECT_DIR 顺序回退', () => {
  const r1 = normalizeHookPayload(
    { conversationId: 'c6', cwd: '' },
    { fallbackCwd: '/tmp/fallback', env: { GEMINI_CWD: '/opt/env-repo', GEMINI_PROJECT_DIR: '/opt/p2' } },
  );
  assert.equal(r1.usedFallback, false);
  assert.equal(r1.payload.cwd, '/opt/env-repo');

  const r2 = normalizeHookPayload(
    { conversationId: 'c7', cwd: '' },
    {
      fallbackCwd: '/tmp/fallback',
      env: { GEMINI_CWD: '  ', GEMINI_PROJECT_DIR: '/opt/p2', CLAUDE_PROJECT_DIR: '/opt/p3' },
    },
  );
  assert.equal(r2.usedFallback, false);
  assert.equal(r2.payload.cwd, '/opt/p2');

  const r3 = normalizeHookPayload(
    { conversationId: 'c8', cwd: '' },
    {
      fallbackCwd: '/tmp/fallback',
      env: { GEMINI_CWD: '', GEMINI_PROJECT_DIR: '', CLAUDE_PROJECT_DIR: '/opt/p3' },
    },
  );
  assert.equal(r3.usedFallback, false);
  assert.equal(r3.payload.cwd, '/opt/p3');
});

test('自循环首行标记判定：首行命中才跳过，正文提及不误杀', () => {
  assert.equal(isSelfNoiseUserContent('[CLAUDE_MEM_PERSONAL_DISTILL]\n执行采集'), true);
  assert.equal(isSelfNoiseUserContent('<USER_REQUEST>\n[CLAUDE_MEM_PERSONAL_DISTILL]\n执行'), true);
  assert.equal(isSelfNoiseUserContent('  [ENGRAM_AUTO_CONSOLIDATE]'), true);
  assert.equal(isSelfNoiseUserContent('帮我检查 [CLAUDE_MEM_PERSONAL_DISTILL] 为什么被跳过'), false);
  assert.equal(isSelfNoiseUserContent('prefix [ENGRAM_AUTO_CONSOLIDATE]'), false);
});

test('transcript JSONL 解析仅检查 USER_INPUT，忽略 SYSTEM_MESSAGE 且支持长头部与尾部大文件窗口', () => {
  const tmp = makeTempDir();
  try {
    // 1. SYSTEM_MESSAGE 提及标记、USER_INPUT 为普通提问 -> 不误杀
    const reviewLike = path.join(tmp, 'review-like.jsonl');
    fs.writeFileSync(
      reviewLike,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: 'REVIEW_MODE: CODE_QUALITY\n审查包含 [CLAUDE_MEM_PERSONAL_DISTILL] 规则',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          content: '[CLAUDE_MEM_PERSONAL_DISTILL]\n系统注入说明',
        }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '[ENGRAM_AUTO_CONSOLIDATE]' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(shouldSkipSelfNoise({ transcriptPath: reviewLike }), false);

    // 2. 头部超过 8KB 的 SYSTEM_MESSAGE 之后出现提炼 USER_INPUT -> 正确跳过
    const longHeaderDistill = path.join(tmp, 'long-header-distill.jsonl');
    const pad16k = '中'.repeat(6000);
    fs.writeFileSync(
      longHeaderDistill,
      [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: pad16k }),
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n[CLAUDE_MEM_PERSONAL_DISTILL]\n开始增量采集',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(shouldSkipSelfNoise({ transcriptPath: longHeaderDistill }), true);

    // 3. 文件超过窗口大小时，尾部最近一条 USER_INPUT 命中提炼标记 -> 正确跳过
    const reusedTailDistill = path.join(tmp, 'reused-tail-distill.jsonl');
    const padLine = JSON.stringify({ step_index: 1, type: 'GENERIC', content: 'x'.repeat(2000) });
    fs.writeFileSync(
      reusedTailDistill,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '普通开场提问' }),
        padLine,
        padLine,
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n[CLAUDE_MEM_PERSONAL_DISTILL]\n复用会话跑提炼',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(shouldSkipSelfNoise({ transcriptPath: reusedTailDistill }, { windowBytes: 2048 }), true);

    // 4. lastUserInput 明确存在且为普通提问时，即使历史 transcript 含标记也不误杀
    assert.equal(
      shouldSkipSelfNoise({
        lastUserInput: '请帮我核查日志',
        transcriptPath: longHeaderDistill,
      }),
      false,
    );

    // 5. 对象与数组形态的 lastUserInput / prompt 经 extractTextContent 提取后同样准确判定
    assert.equal(
      shouldSkipSelfNoise({
        lastUserInput: [{ type: 'text', text: '[CLAUDE_MEM_PERSONAL_DISTILL]\n开始采集' }],
      }),
      true,
    );
    assert.equal(
      shouldSkipSelfNoise({
        prompt: { text: '<USER_REQUEST>\n[ENGRAM_AUTO_CONSOLIDATE]\n整理记忆' },
      }),
      true,
    );
    assert.equal(
      shouldSkipSelfNoise({
        lastUserInput: [{ text: '普通问题' }],
        transcriptPath: longHeaderDistill,
      }),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('有项目会话即使含提炼标记字面量也严格原样透传、不跳过；无项目会话命中则跳过', () => {
  const fallbackCwd = '/opt/workspaces/general';

  // 有项目 workspacePaths -> 即使 lastUserInput 以标记开头也不跳过
  const projRes = processRawHookInput(
    JSON.stringify({
      conversationId: 'proj-1',
      workspacePaths: ['/opt/my-configs'],
      cwd: '',
      lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n测试配置',
    }),
    { fallbackCwd, env: {} },
  );
  assert.equal(projRes.skip, false);
  assert.equal(projRes.usedFallback, false);
  assert.deepEqual(JSON.parse(projRes.forwardedStdin).workspacePaths, ['/opt/my-configs']);

  // 显式 cwd -> 不跳过
  const cwdRes = processRawHookInput(
    JSON.stringify({
      conversationId: 'proj-2',
      workspacePaths: [],
      cwd: '/opt/repo',
      lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n测试',
    }),
    { fallbackCwd, env: {} },
  );
  assert.equal(cwdRes.skip, false);
  assert.equal(cwdRes.usedFallback, false);

  // 无项目 + 首行命中标记 -> 跳过
  const noProjSkip = processRawHookInput(
    JSON.stringify({
      conversationId: 'distill-1',
      workspacePaths: [],
      cwd: '',
      lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n执行采集',
    }),
    { fallbackCwd, env: {} },
  );
  assert.equal(noProjSkip.skip, true);
  assert.equal(noProjSkip.usedFallback, true);
});

test('带 UTF-8 BOM 的 stdin 正常解析，非法 JSON 或空 stdin 原样透传', () => {
  const bomInput = '\uFEFF' + JSON.stringify({ conversationId: 'bom-1', cwd: '' });
  const bomRes = processRawHookInput(bomInput, { fallbackCwd: '/tmp/fallback', env: {} });
  assert.equal(bomRes.skip, false);
  assert.equal(bomRes.usedFallback, true);
  assert.equal(JSON.parse(bomRes.forwardedStdin).cwd, '/tmp/fallback');

  const empty = processRawHookInput('');
  assert.equal(empty.skip, false);
  assert.equal(empty.forwardedStdin, '');

  const broken = processRawHookInput('{not-json');
  assert.equal(broken.skip, false);
  assert.equal(broken.forwardedStdin, '{not-json');
});

test('sanitizeHookStdout 与 ensureAnchorDirectory 异常容错', () => {
  assert.equal(sanitizeHookStdout('{"injectSteps":[]}').valid, true);
  const bomOut = sanitizeHookStdout('\uFEFF{"injectSteps":[]}\n');
  assert.equal(bomOut.valid, true);
  assert.equal(bomOut.output, '{"injectSteps":[]}\n');
  assert.equal(bomOut.output.startsWith('\uFEFF'), false);
  assert.equal(sanitizeHookStdout('   \n  ').valid, false);
  assert.equal(sanitizeHookStdout('not json').output, '{}');
  assert.equal(sanitizeHookStdout('[]').valid, false);

  const tmp = makeTempDir();
  try {
    const occupiedFile = path.join(tmp, 'occupied');
    fs.writeFileSync(occupiedFile, 'file', 'utf8');
    assert.doesNotThrow(() => ensureAnchorDirectory(path.join(occupiedFile, 'sub')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveChildTimeoutMs 拒绝小于 1ms 的正小数且正常处理合法整数', () => {
  assert.equal(resolveChildTimeoutMs({}), 28000);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '0.5' }), 28000);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '0' }), 28000);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '-5' }), 28000);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: 'invalid' }), 28000);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '1' }), 1);
  assert.equal(resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '150.8' }), 150);
});

test('resolveChildInvocation 在 win32 下解引用 bun.cmd、安全转义 .cmd/.bat 并校验换行与空字节', () => {
  const bunCmd = 'C:\\mock-tools\\bun.cmd';
  const siblingBunExe = 'C:\\mock-tools\\node_modules\\bun\\bin\\bun.exe';

  // 1. win32 下 bun.cmd 存在同级 node_modules\bun\bin\bun.exe 时直接解引用
  assert.deepEqual(
    resolveChildInvocation(bunCmd, ['worker.cjs', 'hook'], {
      platform: 'win32',
      existsSync: (target) => target === siblingBunExe,
      env: {},
    }),
    {
      file: siblingBunExe,
      args: ['worker.cjs', 'hook'],
      options: {},
    },
  );

  // 2. win32 下普通 .cmd/.bat：env 为空时默认使用 cmd.exe，含 ComSpec 时优先使用 env.ComSpec；
  //    参数列表在 " / % / 末尾前的连续反斜杠必须加倍，避免下游 CRT 误解析转义引号
  const batPath = 'C:\\mock tools\\runner.bat';
  const cmdArgs = [
    'script.cjs',
    '%USERNAME%',
    '100%',
    'a"b',
    'C:\\foo\\',
    'C:\\foo\\\\',
    'a\\"b',
    'C:\\foo\\%USERNAME%',
  ];
  const expectedWrapped =
    '""C:\\mock tools\\runner.bat" "script.cjs" ""^%"USERNAME"^%"" "100"^%"" "a""b" "C:\\foo\\\\" "C:\\foo\\\\\\\\" "a\\\\""b" "C:\\foo\\\\"^%"USERNAME"^%"""';

  assert.deepEqual(
    resolveChildInvocation(batPath, cmdArgs, {
      platform: 'win32',
      existsSync: () => false,
      env: {},
    }),
    {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', expectedWrapped],
      options: { windowsVerbatimArguments: true },
    },
  );

  assert.deepEqual(
    resolveChildInvocation(bunCmd, ['worker.cjs'], {
      platform: 'win32',
      existsSync: () => false,
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    }),
    {
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\mock-tools\\bun.cmd" "worker.cjs""'],
      options: { windowsVerbatimArguments: true },
    },
  );

  // 3. 含 \r / \n / \0 时直接抛错阻断命令注入
  for (const badToken of ['a\rb', 'a\nb', 'a\0b']) {
    assert.throws(
      () =>
        resolveChildInvocation(batPath, [badToken], {
          platform: 'win32',
          existsSync: () => false,
          env: {},
        }),
      /[\r\n\0]|control|line/i,
    );
    assert.throws(
      () =>
        resolveChildInvocation(`C:\\mock\\${badToken}.cmd`, ['ok'], {
          platform: 'win32',
          existsSync: () => false,
          env: {},
        }),
      /[\r\n\0]|control|line/i,
    );
  }

  // 4. 非 win32 平台或普通二进制直接原样返回
  assert.deepEqual(
    resolveChildInvocation('/opt/tools/bun', ['worker.cjs'], {
      platform: 'darwin',
      existsSync: () => true,
      env: {},
    }),
    {
      file: '/opt/tools/bun',
      args: ['worker.cjs'],
      options: {},
    },
  );
  assert.deepEqual(
    resolveChildInvocation('/opt/tools/custom.cmd', ['worker.cjs'], {
      platform: 'darwin',
      existsSync: () => true,
      env: {},
    }),
    {
      file: '/opt/tools/custom.cmd',
      args: ['worker.cjs'],
      options: {},
    },
  );
});

test(
  'Windows 含空格目录真实 .cmd 端到端转发：原样传递 %USERNAME% 与 100% 且不触发展开',
  { skip: process.platform !== 'win32' },
  () => {
    const tmp = makeTempDir('cmem spaced cmd ');
    try {
      const spacedDir = path.join(tmp, 'dir with spaces');
      const fallbackDir = path.join(tmp, 'workspaces', 'general');
      const workerScript = path.join(spacedDir, 'dump-args.cjs');
      const cmdWrapper = path.join(spacedDir, 'forward runtime.cmd');
      fs.mkdirSync(spacedDir, { recursive: true });
      fs.writeFileSync(
        workerScript,
        `const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: JSON.parse(stdin) }));
`,
        'utf8',
      );
      fs.writeFileSync(
        cmdWrapper,
        `@echo off\r\n"${process.execPath}" %*\r\n`,
        'utf8',
      );

      const forwardedSamples = [
        '%USERNAME%',
        '100%',
        'arg with space',
        'a"b',
        'C:\\foo\\',
        'C:\\foo\\\\',
        'a\\"b',
        'a\\"b c',
        'a\\"b&echo injected',
        'C:\\foo\\%USERNAME%',
        'after',
      ];
      const res = spawnSync(
        process.execPath,
        [WRAPPER_PATH, cmdWrapper, workerScript, 'context', ...forwardedSamples],
        {
          input: JSON.stringify({ conversationId: 'conv-cmd', cwd: '' }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout);
      assert.deepEqual(parsed.argv, ['hook', 'antigravity-cli', 'context', ...forwardedSamples]);
      assert.equal(parsed.stdin.cwd, fallbackDir);

      // 含换行符的非法参数必须被拦截并 fail-open 返回 {}
      const badRes = spawnSync(
        process.execPath,
        [WRAPPER_PATH, cmdWrapper, workerScript, 'context', 'bad\ninjection'],
        {
          input: JSON.stringify({ conversationId: 'conv-bad', cwd: '' }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(badRes.status, 0);
      assert.equal(badRes.stdout, '{}');
      assert.match(badRes.stderr, /invalid child invocation/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test('CLI 端到端进程级转发测试（含 Node/Bun 转发、非零退出、非法 stdout 与超时 fail-open）', () => {
  const tmp = makeTempDir();
  const mockWorker = path.join(tmp, 'mock-worker.cjs');
  const fallbackDir = path.join(tmp, 'workspaces', 'general');
  fs.writeFileSync(
    mockWorker,
    `const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: JSON.parse(stdin) }));
`,
    'utf8',
  );

  const targetRuntimes = [process.execPath];
  if (BUN_PATH) targetRuntimes.push(BUN_PATH);

  try {
    for (const targetRuntime of targetRuntimes) {
      // 1. 无项目场景 -> 补齐 fallbackCwd 并创建锚点目录
      const res1 = spawnSync(
        process.execPath,
        [WRAPPER_PATH, targetRuntime, mockWorker, 'observation'],
        {
          input: JSON.stringify({ conversationId: 'conv-1', workspacePaths: [''], cwd: '' }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res1.status, 0, `targetRuntime=${targetRuntime} stderr=${res1.stderr}`);
      const out1 = JSON.parse(res1.stdout);
      assert.deepEqual(out1.argv, ['hook', 'antigravity-cli', 'observation']);
      assert.equal(out1.stdin.cwd, fallbackDir);
      assert.deepEqual(out1.stdin.workspacePaths, []);
      assert.equal(fs.existsSync(path.join(fallbackDir, '.claude-mem-project')), true);

      // 2. 无项目自循环任务 -> 直接输出 {}，不执行 worker
      const res2 = spawnSync(
        process.execPath,
        [WRAPPER_PATH, targetRuntime, mockWorker, 'session-init'],
        {
          input: JSON.stringify({
            conversationId: 'conv-distill',
            cwd: '',
            lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n跑一次采集',
          }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res2.status, 0);
      assert.equal(res2.stdout, '{}');

      // 3. 有项目场景 -> 原样透传项目路径
      const res3 = spawnSync(
        process.execPath,
        [WRAPPER_PATH, targetRuntime, mockWorker, 'context'],
        {
          input: JSON.stringify({
            conversationId: 'conv-proj',
            workspacePaths: ['/opt/work/repo'],
            cwd: '',
          }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res3.status, 0);
      const out3 = JSON.parse(res3.stdout);
      assert.deepEqual(out3.argv, ['hook', 'antigravity-cli', 'context']);
      assert.deepEqual(out3.stdin.workspacePaths, ['/opt/work/repo']);
      assert.equal(out3.stdin.cwd, '');
    }

    // 4. 缺少参数时 fail-open 返回 {} 且退出码 0
    const missingArgs = spawnSync(process.execPath, [WRAPPER_PATH, process.execPath], {
      input: '{}',
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(missingArgs.status, 0);
    assert.equal(missingArgs.stdout, '{}');

    // 5. 子进程非零退出码（含 exit 2 且输出垃圾 stdout）-> 必须 fail-open 返回 0 与 {}
    const failExitWorker = path.join(tmp, 'fail-exit.cjs');
    fs.writeFileSync(
      failExitWorker,
      'process.stdout.write("Error stack text"); process.stderr.write("boom"); process.exit(2);\n',
      'utf8',
    );
    const resExit = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, failExitWorker, 'context'],
      {
        input: JSON.stringify({ conversationId: 'conv-exit', cwd: '' }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(resExit.status, 0);
    assert.equal(resExit.stdout, '{}');
    assert.match(resExit.stderr, /boom/);
    assert.match(resExit.stderr, /status=2/);

    // 6. 子进程退出 0 但 stdout 为空白或非 JSON -> fail-open 输出 {}
    const blankStdoutWorker = path.join(tmp, 'blank-stdout.cjs');
    fs.writeFileSync(blankStdoutWorker, 'process.stdout.write("   \\n");\n', 'utf8');
    const resBlank = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, blankStdoutWorker, 'context'],
      {
        input: JSON.stringify({ conversationId: 'conv-blank', cwd: '' }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(resBlank.status, 0);
    assert.equal(resBlank.stdout, '{}');
    assert.match(resBlank.stderr, /empty or non-JSON stdout/i);

    // 7. 目标运行时不存在（spawn error）-> fail-open 返回 {} 且退出码 0
    const resMissingRuntime = spawnSync(
      process.execPath,
      [WRAPPER_PATH, path.join(tmp, 'nonexistent-runtime.exe'), mockWorker, 'observation'],
      {
        input: JSON.stringify({ conversationId: 'conv-err', cwd: '' }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(resMissingRuntime.status, 0);
    assert.equal(resMissingRuntime.stdout, '{}');
    assert.match(resMissingRuntime.stderr, /forward failed/i);

    // 8. 子进程超时 -> fail-open 返回 {} 且退出码 0
    const slowWorker = path.join(tmp, 'slow-worker.cjs');
    fs.writeFileSync(slowWorker, 'setTimeout(() => process.stdout.write("{}"), 5000);\n', 'utf8');
    const resTimeout = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, slowWorker, 'context'],
      {
        input: JSON.stringify({ conversationId: 'conv-timeout', cwd: '' }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_MEM_FALLBACK_CWD: fallbackDir,
          CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '150',
        },
        windowsHide: true,
      },
    );
    assert.equal(resTimeout.status, 0);
    assert.equal(resTimeout.stdout, '{}');
    assert.match(resTimeout.stderr, /forward failed/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
