import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_READ_FILE_RESULT_MAX_CHARS,
  ensureAnchorDirectory,
  isCommandFailure,
  isNoiseReadFilePath,
  isPathWithinDirectory,
  isReadFileFailure,
  isReadOnlyProbeCommand,
  isSelfNoiseUserContent,
  isSubagentTranscript,
  normalizeHookPayload,
  processRawHookInput,
  resolveChildInvocation,
  resolveChildTimeoutMs,
  resolveFallbackHookOutput,
  resolveReadFileResultMaxChars,
  sanitizeHookStdout,
  shouldSkipNoiseObservation,
  shouldSkipSelfNoise,
  shouldSkipSubagent,
  truncateReadFilePayloadResult,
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

function buildCleanWrapperEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.hasOwn(extra, 'CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS')) {
    delete env.CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS;
  }
  if (!Object.hasOwn(extra, 'CLAUDE_MEM_WRAPPER_SKIP_NOISE_TOOLS')) {
    delete env.CLAUDE_MEM_WRAPPER_SKIP_NOISE_TOOLS;
  }
  return env;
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

    // 6. transcriptPath 为空串时自动回退到 transcript_path
    assert.equal(
      shouldSkipSelfNoise({
        transcriptPath: '',
        transcript_path: longHeaderDistill,
      }),
      true,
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

      // 含换行符的非法参数必须被拦截并按事件 fail-open 返回安全空响应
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

      const badSummarizeRes = spawnSync(
        process.execPath,
        [WRAPPER_PATH, cmdWrapper, workerScript, 'summarize', 'bad\ninjection'],
        {
          input: JSON.stringify({ conversationId: 'conv-bad-sum', cwd: '' }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(badSummarizeRes.status, 0);
      assert.equal(badSummarizeRes.stdout, '{"decision":""}');
      assert.match(badSummarizeRes.stderr, /invalid child invocation/i);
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

test('isSubagentTranscript 解析头部窗口识别子代理派发与无用户输入推理，严格 fail-open', () => {
  const tmp = makeTempDir('cmem-subagent-tx-');
  try {
    // 1. 不存在、空文件、目录或全无效 JSON -> fail-open 返回 false
    assert.equal(isSubagentTranscript(''), false);
    assert.equal(isSubagentTranscript(path.join(tmp, 'missing.jsonl')), false);
    assert.equal(isSubagentTranscript(tmp), false);

    const emptyFile = path.join(tmp, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '', 'utf8');
    assert.equal(isSubagentTranscript(emptyFile), false);

    const brokenFile = path.join(tmp, 'broken.jsonl');
    fs.writeFileSync(brokenFile, '{not-json\n[1,2]\n', 'utf8');
    assert.equal(isSubagentTranscript(brokenFile), false);

    // 2. 仅含 SessionStart 系统提示、无 USER_INPUT / 派发信头 / PLANNER_RESPONSE -> false
    const sdkOnly = path.join(tmp, 'sdk-only.jsonl');
    fs.writeFileSync(
      sdkOnly,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: 'SessionStart: claude-mem context injected',
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(sdkOnly), false);

    // 3. SYSTEM_MESSAGE 命中子代理派发信头（含真实 Antigravity 包装头与数组形态）且无 USER_INPUT -> true
    const dispatchStr = path.join(tmp, 'dispatch-str.jsonl');
    fs.writeFileSync(
      dispatchStr,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content:
          '[Message] timestamp=2026-12-07T11:40:11Z sender=00000000-0000-0000-0000-000000000001 content=请实现功能',
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(dispatchStr), true);

    const dispatchWrapped = path.join(tmp, 'dispatch-wrapped.jsonl');
    fs.writeFileSync(
      dispatchWrapped,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T11:40:11Z sender=00000000-0000-0000-0000-000000000001 priority=MESSAGE_PRIORITY_HIGH content=请实现功能',
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(dispatchWrapped), true);

    const dispatchArr = path.join(tmp, 'dispatch-arr.jsonl');
    fs.writeFileSync(
      dispatchArr,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: [{ type: 'text', text: '[Message] timestamp=2026-12-07T12:00:00Z sender=parent-1' }],
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(dispatchArr), true);

    // 3b. 主会话 SessionStart 注入正文提及 [Message] 信头 -> 绝不误判为子代理
    const sessionStartMention = path.join(tmp, 'session-start-mention.jsonl');
    fs.writeFileSync(
      sessionStartMention,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n历史摘要曾提及 [Message] timestamp=2026-12-07T00:00:00Z sender=parent-1',
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(sessionStartMention), false);

    // 4. 无派发信头但出现无 USER_INPUT 的 PLANNER_RESPONSE -> true
    const plannerOnly = path.join(tmp, 'planner-only.jsonl');
    fs.writeFileSync(
      plannerOnly,
      [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'bootstrap instructions' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '开始分析' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(plannerOnly), true);

    // 5. 同窗口存在 USER_INPUT 时（即使后文出现派发信头或 PLANNER_RESPONSE）-> 确认非子代理返回 false
    const mainWithQuote = path.join(tmp, 'main-with-quote.jsonl');
    fs.writeFileSync(
      mainWithQuote,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: '[Message] timestamp=2026-12-07T11:40:11Z sender=abc',
        }),
        JSON.stringify({ type: 'USER_INPUT', content: '请帮我看这个日志' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '好的' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(mainWithQuote), false);

    // 6. 大于 windowBytes 时丢弃末尾可能截断的最后一行：
    //    a) 首行完整派发信头 + 末尾截断长行 -> 仍命中 true
    const truncatedTailSubagent = path.join(tmp, 'truncated-subagent.jsonl');
    fs.writeFileSync(
      truncatedTailSubagent,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          content: '[Message] timestamp=2026-12-07T11:40:11Z sender=parent-9',
        }),
        JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(800) }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(truncatedTailSubagent, { windowBytes: 512 }), true);

    //    b) 首行超长被截断导致解析出 0 条有效记录 -> fail-open 返回 false
    const giantFirstLine = path.join(tmp, 'giant-first-line.jsonl');
    fs.writeFileSync(
      giantFirstLine,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] timestamp=2026-12-07T11:40:11Z sender=parent-9 ' + 'z'.repeat(1024),
      }) + '\n',
      'utf8',
    );
    assert.equal(isSubagentTranscript(giantFirstLine, { windowBytes: 512 }), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shouldSkipSubagent 覆盖 hookEvent、开关、显式字段、用户输入短路与 transcript 降级', () => {
  const tmp = makeTempDir('cmem-skip-subagent-');
  try {
    const subagentTx = path.join(tmp, 'subagent.jsonl');
    fs.writeFileSync(
      subagentTx,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        content: '[Message] timestamp=2026-12-07T11:40:11Z sender=root-1',
      }) + '\n',
      'utf8',
    );

    // 1. 仅在 observation / summarize / session-init 触发，context 与未传不拦截
    for (const evt of ['observation', 'summarize', 'session-init']) {
      assert.equal(shouldSkipSubagent({ isSubagent: true }, { hookEvent: evt, env: {} }), true);
    }
    assert.equal(shouldSkipSubagent({ isSubagent: true }, { hookEvent: 'context', env: {} }), false);
    assert.equal(shouldSkipSubagent({ isSubagent: true }, { env: {} }), false);

    // 2. 环境变量开关关闭（false / 0 / off，含空格与大写）
    for (const offVal of ['false', '0', 'off', ' FALSE ', ' Off ']) {
      assert.equal(
        shouldSkipSubagent(
          { isSubagent: true },
          { hookEvent: 'observation', env: { CLAUDE_MEM_WRAPPER_SKIP_SUBAGENT: offVal } },
        ),
        false,
      );
    }
    assert.equal(
      shouldSkipSubagent(
        { isSubagent: true },
        { hookEvent: 'observation', env: { CLAUDE_MEM_WRAPPER_SKIP_SUBAGENT: 'true' } },
      ),
      true,
    );

    // 3. 显式字段组合命中
    assert.equal(shouldSkipSubagent({ is_subagent: true }, { hookEvent: 'observation', env: {} }), true);
    assert.equal(
      shouldSkipSubagent({ parentConversationId: 'p1' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ parent_conversation_id: 'p2' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ parentSessionId: 'p3' }, { hookEvent: 'summarize', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ parent_session_id: 'p4' }, { hookEvent: 'session-init', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ agentId: 'a1', agentType: 'general' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ agent_id: 'a2', agent_type: 'explorer' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ agentId: 'a3', subagentType: 'reviewer' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ agent_id: 'a3b', subagent_type: 'reviewer' }, { hookEvent: 'observation', env: {} }),
      true,
    );
    // 仅有 agentId 没有 agentType/subagentType 不触发显式命中
    assert.equal(shouldSkipSubagent({ agentId: 'a4' }, { hookEvent: 'observation', env: {} }), false);

    // 4. 显式 lastUserInput / prompt 短路（不跳过，也不依赖 transcript）
    assert.equal(
      shouldSkipSubagent(
        { lastUserInput: '主会话继续处理', transcriptPath: subagentTx },
        { hookEvent: 'observation', env: {} },
      ),
      false,
    );
    assert.equal(
      shouldSkipSubagent(
        { prompt: [{ text: '用户输入' }], transcript_path: subagentTx },
        { hookEvent: 'observation', env: {} },
      ),
      false,
    );

    // 5. 无显式字段与用户输入时回退 transcriptPath / transcript_path 判定（含空串回退）
    assert.equal(
      shouldSkipSubagent({ transcriptPath: subagentTx }, { hookEvent: 'observation', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ transcript_path: subagentTx }, { hookEvent: 'summarize', env: {} }),
      true,
    );
    assert.equal(
      shouldSkipSubagent({ transcriptPath: '', transcript_path: subagentTx }, { hookEvent: 'observation', env: {} }),
      true,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isNoiseReadFilePath 精准匹配内部元文件并放行业务与设计文档（含 Windows 反斜杠）', () => {
  // 应跳过（内部元文件/规则/日志）
  const noisePaths = [
    '/home/alice/.agents/skills/requesting-code-review/SKILL.md',
    'C:\\Users\\alice\\.gemini\\config\\plugins\\superpowers\\skills\\brainstorming\\SKILL.md',
    '/opt/repo/.agents/skills/helper.md',
    '/home/alice/.gemini/config/plugins/superpowers/skills/brainstorming/references/antigravity-tools.md',
    'C:\\Users\\alice\\.codex\\skills\\bar\\guide.md',
    '/opt/repo/AGENTS.md',
    '/opt/repo/AGENTS.local.md',
    '/opt/repo/AGENTS.override.md',
    'C:\\repo\\GEMINI.md',
    '/opt/repo/GEMINI.local.md',
    '/opt/repo/CLAUDE.md',
    '/opt/repo/CLAUDE.local.md',
    '/home/alice/.gemini/config/plugins/codex-migrated/rules/codex-core.md',
    '/opt/repo/.agents/rules/project.md',
    '/opt/repo/.claude/rules/style.md',
    '/home/alice/.gemini/antigravity/mcp/claude-mem/search.json',
    'C:\\Users\\alice\\.gemini\\antigravity\\brain\\conv-1\\.system_generated\\summary.md',
    '/home/alice/.claude-mem/logs/worker.log',
    '.claude-mem\\logs\\observer.log',
  ];
  for (const p of noisePaths) {
    assert.equal(isNoiseReadFilePath(p), true, `expected noise path: ${p}`);
  }

  // 必须放行（业务代码、配置、项目设计文档与业务 skills 目录等）
  const keepPaths = [
    '',
    '   ',
    '/opt/repo/src/index.ts',
    'C:\\opt\\repo\\src\\app.mjs',
    '/opt/repo/src/skills/CombatSkill.ts',
    '/opt/repo/docs/skills/combat-spec.md',
    'C:\\repo\\assets\\Skills\\Buff.ts',
    '/opt/repo/README.md',
    '/opt/repo/docs/superpowers/specs/2026-12-07-design.md',
    '/opt/repo/docs/superpowers/plans/plan.md',
    '/opt/repo/package.json',
    '/home/alice/.claude-mem/scripts/antigravity-hook-wrapper.mjs',
    '/home/alice/.gemini/antigravity/brain/conv-1/task.md',
  ];
  for (const p of keepPaths) {
    assert.equal(isNoiseReadFilePath(p), false, `expected kept path: ${p}`);
  }
});

test('isCommandFailure 准确识别 error、tool_response 对象字段、signal 与非零退出文本', () => {
  assert.equal(isCommandFailure(null), false);
  assert.equal(isCommandFailure({}), false);
  assert.equal(isCommandFailure({ error: 'Command failed' }), true);
  assert.equal(isCommandFailure({ error: true }), true);
  assert.equal(isCommandFailure({ error: { message: 'boom' } }), true);
  assert.equal(isCommandFailure({ error: {} }), false);
  assert.equal(isCommandFailure({ error: '   ' }), false);

  assert.equal(isCommandFailure({ tool_response: { is_error: true } }), true);
  assert.equal(isCommandFailure({ toolResponse: { isError: true } }), true);
  assert.equal(isCommandFailure({ result: { success: false } }), true);
  assert.equal(isCommandFailure({ tool_response: { error: 'boom' } }), true);
  assert.equal(isCommandFailure({ tool_response: { error: true } }), true);
  assert.equal(isCommandFailure({ tool_response: { error: { code: 'EACCES' } } }), true);
  assert.equal(isCommandFailure({ tool_response: { signal: 'SIGTERM' } }), true);
  assert.equal(isCommandFailure({ tool_response: { exitCode: 2 } }), true);
  assert.equal(isCommandFailure({ toolResponse: { exit_code: 127 } }), true);
  assert.equal(isCommandFailure({ tool_response: { exitCode: 0, success: true, is_error: false } }), false);

  assert.equal(
    isCommandFailure({ tool_response: 'Command exited with code 1.\nerror detail' }),
    true,
  );
  assert.equal(
    isCommandFailure({ tool_response: 'Command exited with code -1' }),
    true,
  );
  assert.equal(
    isCommandFailure({ result: { stderr: 'exited with code 137' } }),
    true,
  );
  assert.equal(
    isCommandFailure({ toolResponse: { content: [{ text: 'Command exited with code 2' }] } }),
    true,
  );
  assert.equal(
    isCommandFailure({ tool_response: 'Command exited with code 0.\nok\n' }),
    false,
  );
});

test('isReadOnlyProbeCommand 严格区分纯只读短探测与写/测试/复合危险命令', () => {
  // 应判定为纯只读探测（跳过）
  const readOnlyCmds = [
    'ls -la /tmp',
    'pwd',
    'which node',
    'wc -l src/index.ts',
    'rg -n "foo" src/',
    'rg "=>" src/',
    'rg "a | b && c" src/',
    'fd -e mjs . /home/alice/.claude-mem/scripts',
    'fd -e tsx . src',
    'LANG=C LC_ALL=C rg -n "bar" src | head -n 20',
    'cd /opt/repo',
    'cd /opt/repo && git -C /opt/repo status -s',
    'git rev-parse --show-toplevel',
    'git ls-files src/',
    'git branch',
    'git branch -a -vv --show-current',
    'git branch --list "feat/*"',
    'git branch --merged main',
    'git remote',
    'git remote -v',
    'git remote show origin',
    'git remote get-url origin',
    'git tag',
    'git tag -l "v1.*"',
    'git tag -l -n 3',
    'git tag --merged main',
    'git worktree list',
    'git diff --stat',
    'git diff --stat -- src/foo.ts',
    'git diff --numstat HEAD~1',
    'git diff --shortstat',
    'git diff --name-only main..feat',
    'git diff --name-status',
    'find . -maxdepth 2 -name "*.mjs"',
    'sed -n "1,40p" package.json',
    'sed --quiet "5,$p" package.json',
    'sed -n -e "1,20p" package.json',
    'sed -ne "1,20p" package.json',
    'ps aux | grep node',
    'env',
    'env -0',
    'env --null',
    'printenv PATH',
    'lsof -i :37777',
    'sort -u logs.txt | uniq -c',
    'uniq -f 1 -s 2 -w 4 logs.txt',
    'uniq --skip-fields=1 logs.txt',
    'ls # list files',
  ];
  for (const cmd of readOnlyCmds) {
    assert.equal(isReadOnlyProbeCommand(cmd), true, `expected read-only probe: ${cmd}`);
  }

  // 必须放行（返回 false）
  const keptCmds = [
    '',
    '   ',
    'ls\npwd',
    'ls\rpwd',
    'ls > /tmp/out.txt',
    'echo hi >> /tmp/out.txt',
    'echo $(whoami)',
    'echo "$(pwd)"',
    'echo `pwd`',
    "echo $'a\\'' && npm test # '",
    'diff <(ls a) <(ls b)',
    'tee >(cat)',
    'ls "unclosed',
    "ls 'unclosed",
    'ls & echo bg',
    '(cd /tmp && ls)',
    'LANG=C',
    'awk "{print $1}" logs.txt',
    'awk "BEGIN{system(\\"id\\")}" logs.txt',
    'find . -name "*.tmp" -delete',
    'find . -type f -exec rm {} +',
    'find . -execdir cat {} ;',
    'find . -ok rm {} ;',
    'find . -fprint out.txt',
    'sed -i "" "s/a/b/" file.txt',
    'sed --in-place -n "1p" file.txt',
    'sed -en "1p" file.txt',
    'sed "s/a/b/" file.txt',
    'sed -n "1,10w out.txt" file.txt',
    'sed -n "s/a/b/w out.txt" file.txt',
    'sed -n "1e npm test" file.txt',
    'sed -n -f evil.sed file.txt',
    'sed -n --file=evil.sed file.txt',
    'sed -n -nf evil.sed file.txt',
    'cat <<EOF; ls',
    'git branch feat/new',
    'git branch feat/new # --list',
    'git branch --contains --unset-upstream',
    'git branch --points-at --edit-description',
    'git branch -d old',
    'git branch -D old',
    'git branch -m a b',
    'git branch -M a b',
    'git branch -c a b',
    'git branch -C a b',
    'git branch --delete old',
    'git branch --move a b',
    'git branch --copy a b',
    'git remote add origin https://example.com/a.git',
    'git tag v1.0.0',
    'git tag v1.0.0 # -l',
    'git tag --message=hi',
    'git tag -dv1.0',
    'git tag --contains --delete',
    'git worktree add ../wt',
    'git diff',
    'git diff src/app.ts',
    'git diff # --stat',
    'git diff -- --stat',
    'git diff --stat -p',
    'git diff --stat --patch',
    'git diff --stat -u',
    'git diff --stat -pu',
    'git diff --stat -U3',
    'git diff --stat --unified=3',
    'git diff --stat --raw',
    'git diff --stat --ext-diff',
    'git diff --stat --patch-with-stat',
    'git diff --stat --patch-with-raw',
    'git diff --stat --word-diff',
    'git diff --stat --color-words',
    'git -c diff.external=evil status',
    'git -c core.fsmonitor=evil status',
    'git log -n 5',
    'git show HEAD',
    'git commit -m "msg"',
    'git push origin main',
    'git pull',
    'node --test antigravity-hook-wrapper.test.mjs',
    'bun test',
    'npm test',
    'pnpm build',
    'yarn lint',
    'pytest',
    'tsc --noEmit',
    'sqlite3 db.sqlite "select 1"',
    'curl https://example.com',
    'rm -f tmp.txt',
    'mv a b',
    'cp a b',
    'mkdir -p tmp',
    'rg foo src | tee out.txt',
    'fd -e tmp | xargs rm',
    'fd -e tmp -x rm',
    'fd -X rm',
    'fd -Hx rm',
    'fd -Xrm',
    'fd --exec=rm',
    'fd --exec-batch=rm',
    'env rm -rf /tmp/x',
    'env -S "rm -rf /"',
    'env -Srm',
    'env --split-string="node a.js"',
    'sort -o out.txt in.txt',
    'sort -oout.txt in.txt',
    'sort -uo out.txt in.txt',
    'sort --output=out.txt in.txt',
    'uniq in.txt out.txt',
    'uniq -c in.txt out.txt',
    'uniq - out.txt',
  ];
  for (const cmd of keptCmds) {
    assert.equal(isReadOnlyProbeCommand(cmd), false, `expected kept command: ${cmd}`);
  }
});

test('shouldSkipNoiseObservation 覆盖开关、hookEvent、PostInvocation、元工具、MCP、文件与命令', () => {
  // 1. 非 observation 或开关关闭不跳过
  assert.equal(
    shouldSkipNoiseObservation({ toolCall: { name: 'update_steps' } }, { hookEvent: 'context', env: {} }),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation({ toolCall: { name: 'update_steps' } }, { env: {} }),
    false,
  );
  for (const offVal of ['false', '0', 'off']) {
    assert.equal(
      shouldSkipNoiseObservation(
        { toolCall: { name: 'update_steps' } },
        { hookEvent: 'observation', env: { CLAUDE_MEM_WRAPPER_SKIP_NOISE_TOOLS: offVal } },
      ),
      false,
    );
  }

  // 2. PostInvocation (AntigravityProvider)
  assert.equal(
    shouldSkipNoiseObservation({ invocationNum: 0 }, { hookEvent: 'observation', env: {} }),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { invocationNum: 1, toolCall: { name: 'edit_file', args: {} } },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );

  // 3. 19 个元工具大小写不敏感跳过
  const metaTools = [
    'AntigravityProvider',
    'antigravityprovider',
    'update_focus',
    'UPDATE_STEPS',
    'ask_question',
    'manage_task',
    'schedule',
    'invoke_subagent',
    'define_subagent',
    'manage_subagents',
    'send_message',
    'list_resources',
    'read_resource',
    'list_plugin_accounts',
    'search_marketplace',
    'ListMcpResourcesTool',
    'SlashCommand',
    'Skill',
    'TodoWrite',
    'AskUserQuestion',
  ];
  for (const name of metaTools) {
    assert.equal(
      shouldSkipNoiseObservation({ toolCall: { name } }, { hookEvent: 'observation', env: {} }),
      true,
      `expected meta tool skip: ${name}`,
    );
  }

  // 4. claude-mem 只读 MCP 工具跳过，写工具放行
  for (const roTool of [
    'search',
    'dumb_search',
    'timeline',
    'get_observations',
    'get_tool_uses',
    'session_start_context',
    'work_state_read',
    'list_corpora',
    'get_review_stack',
  ]) {
    assert.equal(
      shouldSkipNoiseObservation(
        {
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: 'claude-mem', ToolName: roTool },
          },
        },
        { hookEvent: 'observation', env: {} },
      ),
      true,
    );
    assert.equal(
      shouldSkipNoiseObservation(
        { tool_name: `mcp__claude-mem__${roTool}` },
        { hookEvent: 'observation', env: {} },
      ),
      true,
    );
  }
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: JSON.stringify({ ServerName: 'claude-mem', ToolName: 'save_memory' }),
        },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { tool_name: 'mcp__claude-mem__work_state_write' },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'other-mcp', ToolName: 'search' },
        },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: { serverName: 'Claude-Mem', toolName: 'search' },
        },
      },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: {
          name: 'call_mcp_tool',
          args: { serverName: 'claude-mem', toolName: 'save_memory' },
        },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );

  // 5. read_file / view_file 支持字符串入参解析与多字段名（含 AbsolutePath）
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'read_file', args: '{"Path":"/repo/AGENTS.md"}' } },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { tool_name: 'view_file', tool_input: { file_path: 'C:\\repo\\skills\\a\\SKILL.md' } },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'view_file', args: { AbsolutePath: '/opt/home/.agents/skills/demo/SKILL.md' } } },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'view_file', args: { AbsolutePath: '/opt/repo/src/app.ts' } } },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'read_file', args: { path: '/repo/src/main.ts' } } },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'read_file', args: '{broken' } },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      { toolCall: { name: 'read_file', args: { Path: '', file_path: '', path: '/repo/AGENTS.md' } } },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );

  // 6. run_command 失败必须放行，成功只读探测跳过，业务/git log 放行
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: { name: 'run_command', args: { CommandLine: 'ls -la /missing' } },
        tool_response: { exitCode: 2 },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: { name: 'run_command', args: { CommandLine: 'git status -s' } },
        tool_response: 'Command exited with code 0.\nM src/app.ts',
      },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: { name: 'run_command', args: { CommandLine: '', command: 'git status -s' } },
        tool_response: { exitCode: 0 },
      },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        tool_name: 'run_command',
        tool_input: { command: 'git log -n 5' },
        toolResponse: { exit_code: 0 },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
});

test('processRawHookInput 保持跳过优先级顺序并返回 skipReason', () => {
  const fallbackCwd = '/opt/workspaces/general';

  // 1. 无项目且同时命中 self_noise 与 subagent -> self_noise 优先
  const rSelf = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-self',
      cwd: '',
      isSubagent: true,
      lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n采集',
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(rSelf.skip, true);
  assert.equal(rSelf.skipReason, 'self_noise');
  assert.equal(rSelf.forwardedStdin, '');

  // 2. 有项目子代理且调用噪声工具 -> subagent 优先于 noise_tool
  const rSub = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-sub',
      workspacePaths: ['/opt/repo'],
      parentConversationId: 'root-1',
      toolCall: { name: 'update_steps', args: {} },
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(rSub.skip, true);
  assert.equal(rSub.usedFallback, false);
  assert.equal(rSub.skipReason, 'subagent');
  assert.equal(rSub.forwardedStdin, '');

  // 3. 主会话噪声工具 -> noise_tool
  const rNoise = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-noise',
      workspacePaths: ['/opt/repo'],
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/CLAUDE.local.md' } },
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(rNoise.skip, true);
  assert.equal(rNoise.skipReason, 'noise_tool');

  // 4. 正常观察放行 -> skipReason 为 null
  const rPass = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-pass',
      workspacePaths: ['/opt/repo'],
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/server.ts' } },
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(rPass.skip, false);
  assert.equal(rPass.skipReason, null);
  assert.equal(JSON.parse(rPass.forwardedStdin).conversationId, 'c-pass');

  // 5. 空 stdin / 非法 JSON -> skipReason 为 null
  assert.equal(processRawHookInput('', { hookEvent: 'observation' }).skipReason, null);
  assert.equal(processRawHookInput('{bad', { hookEvent: 'observation' }).skipReason, null);
});

test('CLI 端到端：子代理与高噪声工具不拉起子进程，业务观测与开关关闭正常转发', () => {
  const tmp = makeTempDir('cmem-e2e-filter-');
  const sentinelFile = path.join(tmp, 'worker-invoked.txt');
  const fallbackDir = path.join(tmp, 'workspaces', 'general');
  const subagentTx = path.join(tmp, 'subagent.jsonl');
  fs.writeFileSync(
    subagentTx,
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      content: '[Message] timestamp=2026-12-07T11:40:11Z sender=parent-cli',
    }) + '\n',
    'utf8',
  );

  const mockWorker = path.join(tmp, 'mock-worker.cjs');
  fs.writeFileSync(
    mockWorker,
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(sentinelFile)}, 'called\\n');
const stdin = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: JSON.parse(stdin) }));
`,
    'utf8',
  );

  try {
    // 1. 子代理在 observation / summarize / session-init 下跳过：不创建锚点目录且不拉起子进程
    for (const evt of ['observation', 'summarize', 'session-init']) {
      const subRes = spawnSync(
        process.execPath,
        [WRAPPER_PATH, process.execPath, mockWorker, evt],
        {
          input: JSON.stringify({
            conversationId: `sub-${evt}`,
            cwd: '',
            transcriptPath: subagentTx,
            toolCall: { name: 'edit_file', args: { TargetFile: '/opt/repo/src/a.ts' } },
          }),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(subRes.status, 0);
      assert.equal(subRes.stdout, evt === 'summarize' ? '{"decision":""}' : '{}');
    }
    assert.equal(fs.existsSync(sentinelFile), false);
    assert.equal(fs.existsSync(fallbackDir), false);

    // 2. 子代理在 context 下仍正常转发
    const ctxRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, mockWorker, 'context'],
      {
        input: JSON.stringify({
          conversationId: 'sub-ctx',
          workspacePaths: ['/opt/repo'],
          transcriptPath: subagentTx,
        }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(ctxRes.status, 0);
    assert.equal(JSON.parse(ctxRes.stdout).argv[2], 'context');
    assert.equal(fs.existsSync(sentinelFile), true);

    fs.rmSync(sentinelFile, { force: true });

    // 3. 主会话噪声工具跳过（read_file 元文件、成功只读 run_command）-> 不拉起子进程
    for (const noisePayload of [
      {
        conversationId: 'main-skill',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'read_file', args: { Path: '/opt/repo/.agents/skills/foo/SKILL.md' } },
      },
      {
        conversationId: 'main-git-status',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'run_command', args: { CommandLine: 'git status --short' } },
        tool_response: { exitCode: 0 },
      },
    ]) {
      const res = spawnSync(
        process.execPath,
        [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
        {
          input: JSON.stringify(noisePayload),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res.status, 0);
      assert.equal(res.stdout, '{}');
    }
    assert.equal(fs.existsSync(sentinelFile), false);

    // 4. 主会话业务 read_file、失败 run_command、git log、node --test 正常转发
    for (const keptPayload of [
      {
        conversationId: 'main-biz-read',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/core.ts' } },
      },
      {
        conversationId: 'main-failed-probe',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'run_command', args: { CommandLine: 'ls /missing' } },
        tool_response: 'Command exited with code 2',
      },
      {
        conversationId: 'main-git-log',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'run_command', args: { CommandLine: 'git log -n 5' } },
        tool_response: { exitCode: 0 },
      },
      {
        conversationId: 'main-test-cmd',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'run_command', args: { CommandLine: 'node --test src/a.test.mjs' } },
        tool_response: { exitCode: 0 },
      },
    ]) {
      const res = spawnSync(
        process.execPath,
        [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
        {
          input: JSON.stringify(keptPayload),
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
          windowsHide: true,
        },
      );
      assert.equal(res.status, 0);
      assert.equal(JSON.parse(res.stdout).stdin.conversationId, keptPayload.conversationId);
    }

    // 5. 环境变量关闭开关生效
    const bypassRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
      {
        input: JSON.stringify({
          conversationId: 'bypass-1',
          workspacePaths: ['/opt/repo'],
          isSubagent: true,
          toolCall: { name: 'update_steps', args: {} },
        }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_MEM_FALLBACK_CWD: fallbackDir,
          CLAUDE_MEM_WRAPPER_SKIP_SUBAGENT: '0',
          CLAUDE_MEM_WRAPPER_SKIP_NOISE_TOOLS: 'off',
        },
        windowsHide: true,
      },
    );
    assert.equal(bypassRes.status, 0);
    assert.equal(JSON.parse(bypassRes.stdout).stdin.conversationId, 'bypass-1');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isPathWithinDirectory 跨平台精准判定目录归属并拒绝前缀欺骗与越界路径', () => {
  // POSIX 合法包含
  assert.equal(isPathWithinDirectory('/opt/projects/app', '/opt/projects/app'), true);
  assert.equal(isPathWithinDirectory('/opt/projects/app/', '/opt/projects/app'), true);
  assert.equal(isPathWithinDirectory('/opt/projects/app', '/opt/projects/app/'), true);
  assert.equal(isPathWithinDirectory('/opt/projects/app/packages/web', '/opt/projects/app'), true);
  assert.equal(isPathWithinDirectory('/opt/projects/app/..hidden', '/opt/projects/app'), true);

  // POSIX 越界、父目录、前缀碰撞与非法路径
  assert.equal(isPathWithinDirectory('/home/alice', '/home/alice/projects/app'), false);
  assert.equal(isPathWithinDirectory('/home/alice/', '/home/alice/projects/app'), false);
  assert.equal(isPathWithinDirectory('/', '/home/alice/projects/app'), false);
  assert.equal(isPathWithinDirectory('/opt/projects/app-v2', '/opt/projects/app'), false);
  assert.equal(isPathWithinDirectory('/opt/projects/app/sub/../../other', '/opt/projects/app'), false);
  assert.equal(isPathWithinDirectory('packages/web', '/opt/projects/app'), false);
  assert.equal(isPathWithinDirectory('/opt/projects/app/sub\0x', '/opt/projects/app'), false);

  // Windows 大小写不敏感、混合分隔符、扩展前缀与 UNC 路径
  assert.equal(isPathWithinDirectory('c:/users/alice/repo/src', 'C:\\Users\\Alice\\repo'), true);
  assert.equal(isPathWithinDirectory('C:\\Users\\Alice\\repo\\', 'C:\\Users\\Alice\\repo'), true);
  assert.equal(isPathWithinDirectory('\\\\?\\C:\\Users\\Alice\\repo\\sub', 'C:\\Users\\Alice\\repo'), true);
  assert.equal(
    isPathWithinDirectory('\\\\?\\unc\\server\\share\\repo\\sub', '\\\\SERVER\\Share\\repo'),
    true,
  );
  assert.equal(isPathWithinDirectory('C:\\Users\\Alice', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinDirectory('C:\\Users\\Alice\\', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinDirectory('C:\\Users\\Alice\\repo-2', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinDirectory('D:\\Users\\Alice\\repo', 'C:\\Users\\Alice\\repo'), false);
  assert.equal(isPathWithinDirectory('\\\\server\\other\\repo', '\\\\server\\share\\repo'), false);
  assert.equal(isPathWithinDirectory('/home/alice/repo', 'C:\\Users\\Alice\\repo'), false);
});

test('normalizeHookPayload 防护 v17.13.0 cwd 优先级反转：工作区外 cwd 纠偏、工作区内子目录保留、无工作区回退不变', () => {
  const fallbackCwd = '/opt/workspaces/general';
  const currentHome = os.homedir();
  const homeProject = path.join(currentHome, 'projects', 'demo-app');

  // 1. workspacePaths 有效且 cwd 为 $HOME（含尾斜杠）或其他外部目录 -> 纠偏为 workspacePaths[0]
  for (const outsideCwd of [
    '/home/alice',
    '/home/alice/',
    '/',
    '/tmp',
    '/opt/projects/demo-app-other',
    '/opt/projects/demo-app/sub/../../other',
    'relative/subdir',
  ]) {
    const res = normalizeHookPayload(
      {
        conversationId: 'c-out',
        workspacePaths: ['/opt/projects/demo-app'],
        cwd: outsideCwd,
      },
      { fallbackCwd, env: {} },
    );
    assert.equal(res.usedFallback, false);
    assert.deepEqual(res.payload.workspacePaths, ['/opt/projects/demo-app']);
    assert.equal(res.payload.cwd, '/opt/projects/demo-app', `expected rewrite for cwd=${outsideCwd}`);
  }

  // 1b. 真实本机 os.homedir()（含尾分隔符）搭配家目录下项目工作区 -> 纠偏为项目目录
  for (const homeVariant of [currentHome, `${currentHome}${path.sep}`]) {
    const res = normalizeHookPayload(
      {
        conversationId: 'c-real-home',
        workspacePaths: [homeProject],
        cwd: homeVariant,
      },
      { fallbackCwd, env: {} },
    );
    assert.equal(res.usedFallback, false);
    assert.equal(res.payload.cwd, homeProject);
  }

  // 1c. Windows 家目录与工作区内子目录
  const winHomeRes = normalizeHookPayload(
    {
      conversationId: 'c-win-home',
      workspacePaths: ['C:\\Users\\alice\\projects\\demo'],
      cwd: 'C:\\Users\\alice\\',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(winHomeRes.usedFallback, false);
  assert.equal(winHomeRes.payload.cwd, 'C:\\Users\\alice\\projects\\demo');

  const winSubRes = normalizeHookPayload(
    {
      conversationId: 'c-win-sub',
      workspacePaths: ['C:\\Users\\alice\\projects\\demo'],
      cwd: 'c:/users/alice/projects/demo/packages/app',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(winSubRes.usedFallback, false);
  assert.equal(winSubRes.payload.cwd, 'c:/users/alice/projects/demo/packages/app');

  // 2. 工作区内的合法子目录与多根工作区第二项子目录 -> 保留并 trim
  const subRes = normalizeHookPayload(
    {
      conversationId: 'c-sub',
      workspacePaths: ['/opt/projects/monorepo'],
      cwd: '  /opt/projects/monorepo/packages/web  ',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(subRes.usedFallback, false);
  assert.equal(subRes.payload.cwd, '/opt/projects/monorepo/packages/web');

  const multiRootSub = normalizeHookPayload(
    {
      conversationId: 'c-multi-sub',
      workspacePaths: ['/opt/repo-a', '/opt/repo-b'],
      cwd: '/opt/repo-b/src',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(multiRootSub.usedFallback, false);
  assert.equal(multiRootSub.payload.cwd, '/opt/repo-b/src');

  const multiRootOutside = normalizeHookPayload(
    {
      conversationId: 'c-multi-out',
      workspacePaths: ['/opt/repo-a', '/opt/repo-b'],
      cwd: '/home/alice',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(multiRootOutside.usedFallback, false);
  assert.equal(multiRootOutside.payload.cwd, '/opt/repo-a');

  // 3. 空白 cwd 且有 workspacePaths -> 规范化为空串，交由下游回退 workspacePaths[0]
  const wsBlankCwd = normalizeHookPayload(
    {
      conversationId: 'c-blank-cwd',
      workspacePaths: ['/opt/projects/demo-app'],
      cwd: '   ',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(wsBlankCwd.usedFallback, false);
  assert.equal(wsBlankCwd.payload.cwd, '');

  // 4. 无 workspacePaths 时，原 cwd -> env -> fallbackCwd 回退逻辑保持不变
  const noWsHomeCwd = normalizeHookPayload(
    {
      conversationId: 'c-nows-home',
      workspacePaths: [],
      cwd: '/home/alice',
    },
    { fallbackCwd, env: {} },
  );
  assert.equal(noWsHomeCwd.usedFallback, false);
  assert.equal(noWsHomeCwd.payload.cwd, '/home/alice');

  // 5. 符号链接工作区与其真实路径子目录 -> 识别为同一工作区并保留子目录 cwd
  const tmp = makeTempDir('cmem-symlink-ws-');
  try {
    const realRepo = path.join(tmp, 'real-repo');
    const realSub = path.join(realRepo, 'packages', 'core');
    const linkRepo = path.join(tmp, 'link-repo');
    fs.mkdirSync(realSub, { recursive: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realRepo, linkRepo, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      // 无符号链接权限的环境跳过此子断言
    }
    if (symlinkCreated) {
      const linkRes = normalizeHookPayload(
        {
          conversationId: 'c-symlink',
          workspacePaths: [linkRepo],
          cwd: realSub,
        },
        { fallbackCwd, env: {} },
      );
      assert.equal(linkRes.usedFallback, false);
      assert.equal(linkRes.payload.cwd, realSub);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stop/summarize 输出协议对齐：默认回退与 sanitizeHookStdout 按事件区分，正常 JSON 原样透传', () => {
  assert.equal(resolveFallbackHookOutput('summarize'), '{"decision":""}');
  assert.equal(resolveFallbackHookOutput('  summarize  '), '{"decision":""}');
  for (const evt of ['context', 'session-init', 'observation', '', undefined, null]) {
    assert.equal(resolveFallbackHookOutput(evt), '{}');
  }

  // summarize 异常/空白/数组输出回退为 {"decision":""}
  assert.deepEqual(sanitizeHookStdout('', { hookEvent: 'summarize' }), {
    valid: false,
    output: '{"decision":""}',
  });
  assert.deepEqual(sanitizeHookStdout('   \n', { hookEvent: 'summarize' }), {
    valid: false,
    output: '{"decision":""}',
  });
  assert.deepEqual(sanitizeHookStdout('not json', { hookEvent: 'summarize' }), {
    valid: false,
    output: '{"decision":""}',
  });
  assert.deepEqual(sanitizeHookStdout('[]', { hookEvent: 'summarize' }), {
    valid: false,
    output: '{"decision":""}',
  });
  assert.deepEqual(sanitizeHookStdout(null, { hookEvent: 'summarize' }), {
    valid: false,
    output: '{"decision":""}',
  });

  // 合法 JSON 原样透传（含 v17.13.0 summarize 与 SessionStart 协议）
  const v13Stop = '{"decision":""}\n';
  assert.deepEqual(sanitizeHookStdout(v13Stop, { hookEvent: 'summarize' }), {
    valid: true,
    output: v13Stop,
  });
  const v13Context = '{"injectSteps":[{"systemMessage":{"systemMessage":"memory context"}}]}\n';
  assert.deepEqual(sanitizeHookStdout(v13Context, { hookEvent: 'context' }), {
    valid: true,
    output: v13Context,
  });
});

test('CLI 端到端：summarize 全早退与 fail-open 分支输出 {"decision":""}，工作区外 cwd 纠偏透传', () => {
  const tmp = makeTempDir('cmem-e2e-v13-');
  const fallbackDir = path.join(tmp, 'workspaces', 'general');
  const sentinelFile = path.join(tmp, 'worker-called.txt');

  const echoWorker = path.join(tmp, 'echo-worker.cjs');
  fs.writeFileSync(
    echoWorker,
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(sentinelFile)}, 'called\\n');
const stdin = fs.readFileSync(0, 'utf8');
const evt = process.argv[4];
if (evt === 'summarize') {
  process.stdout.write(JSON.stringify({ decision: '', echoedCwd: JSON.parse(stdin).cwd }) + '\\n');
} else if (evt === 'context') {
  process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'ok:' + JSON.parse(stdin).cwd } }] }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: JSON.parse(stdin) }));
}
`,
    'utf8',
  );

  const failWorker = path.join(tmp, 'fail-worker.cjs');
  fs.writeFileSync(failWorker, 'process.stderr.write("err"); process.exit(2);\n', 'utf8');

  const badStdoutWorker = path.join(tmp, 'bad-stdout.cjs');
  fs.writeFileSync(badStdoutWorker, 'process.stdout.write("plain text");\n', 'utf8');

  const slowWorker = path.join(tmp, 'slow-worker.cjs');
  fs.writeFileSync(slowWorker, 'setTimeout(() => process.stdout.write("{\\"decision\\":\\"\\"}"), 5000);\n', 'utf8');

  try {
    // 1. summarize 缺少必填参数（runtimePath/workerScriptPath 缺失但 hookEvent 为 summarize）-> {"decision":""}
    const missingArgRes = spawnSync(process.execPath, [WRAPPER_PATH, '', '', 'summarize'], {
      input: '{}',
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(missingArgRes.status, 0);
    assert.equal(missingArgRes.stdout, '{"decision":""}');

    // 2. summarize 命中 self_noise 跳过 -> 不拉起子进程且输出 {"decision":""}
    const selfNoiseRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, echoWorker, 'summarize'],
      {
        input: JSON.stringify({
          conversationId: 'distill-stop',
          cwd: '',
          lastUserInput: '[CLAUDE_MEM_PERSONAL_DISTILL]\n定时提炼',
        }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(selfNoiseRes.status, 0);
    assert.equal(selfNoiseRes.stdout, '{"decision":""}');
    assert.equal(fs.existsSync(sentinelFile), false);

    // 3. summarize 子进程非零退出 -> fail-open 输出 {"decision":""}
    const nonZeroRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, failWorker, 'summarize'],
      {
        input: JSON.stringify({ conversationId: 'stop-exit', workspacePaths: ['/opt/repo'] }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(nonZeroRes.status, 0);
    assert.equal(nonZeroRes.stdout, '{"decision":""}');

    // 4. summarize 子进程返回非 JSON stdout -> fail-open 输出 {"decision":""}
    const badOutRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, badStdoutWorker, 'summarize'],
      {
        input: JSON.stringify({ conversationId: 'stop-bad-out', workspacePaths: ['/opt/repo'] }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(badOutRes.status, 0);
    assert.equal(badOutRes.stdout, '{"decision":""}');

    // 5. summarize spawn 失败（运行时不存在）-> fail-open 输出 {"decision":""}
    const spawnErrRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, path.join(tmp, 'missing-runtime'), echoWorker, 'summarize'],
      {
        input: JSON.stringify({ conversationId: 'stop-spawn-err', workspacePaths: ['/opt/repo'] }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(spawnErrRes.status, 0);
    assert.equal(spawnErrRes.stdout, '{"decision":""}');

    // 6. summarize 子进程超时 -> fail-open 输出 {"decision":""}
    const timeoutRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, slowWorker, 'summarize'],
      {
        input: JSON.stringify({ conversationId: 'stop-timeout', workspacePaths: ['/opt/repo'] }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_MEM_FALLBACK_CWD: fallbackDir,
          CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '150',
        },
        windowsHide: true,
      },
    );
    assert.equal(timeoutRes.status, 0);
    assert.equal(timeoutRes.stdout, '{"decision":""}');

    // 7. summarize 正常返回合法 JSON 原样透传，且工作区外 cwd（$HOME）已纠偏为 workspacePaths[0]
    const okStopRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, echoWorker, 'summarize'],
      {
        input: JSON.stringify({
          conversationId: 'stop-ok',
          workspacePaths: ['/opt/work/project-a'],
          cwd: '/home/alice/',
        }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(okStopRes.status, 0);
    assert.deepEqual(JSON.parse(okStopRes.stdout), {
      decision: '',
      echoedCwd: '/opt/work/project-a',
    });

    // 8. SessionStart (context) 返回 v17.13.0 injectSteps.systemMessage 原样透传，且工作区内子目录 cwd 保留
    const okCtxRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, echoWorker, 'context'],
      {
        input: JSON.stringify({
          conversationId: 'ctx-ok',
          workspacePaths: ['/opt/work/project-a'],
          cwd: '/opt/work/project-a/packages/api',
        }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_MEM_FALLBACK_CWD: fallbackDir },
        windowsHide: true,
      },
    );
    assert.equal(okCtxRes.status, 0);
    assert.deepEqual(JSON.parse(okCtxRes.stdout), {
      injectSteps: [{ systemMessage: { systemMessage: 'ok:/opt/work/project-a/packages/api' } }],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shouldSkipNoiseObservation 与 CLI 端到端跳过 Swarm 编排元工具', () => {
  const swarmTools = ['swarm', 'read_board', 'post_message', 'swarm_wait', 'SWARM', 'Read_Board'];
  for (const name of swarmTools) {
    assert.equal(
      shouldSkipNoiseObservation({ toolCall: { name } }, { hookEvent: 'observation', env: {} }),
      true,
      `expected swarm meta tool skip via toolCall.name: ${name}`,
    );
    assert.equal(
      shouldSkipNoiseObservation({ tool_name: name }, { hookEvent: 'observation', env: {} }),
      true,
      `expected swarm meta tool skip via tool_name: ${name}`,
    );
    assert.equal(
      shouldSkipNoiseObservation({ toolCall: { name } }, { hookEvent: 'context', env: {} }),
      false,
    );
  }

  const tmp = makeTempDir('cmem-e2e-swarm-');
  const sentinelFile = path.join(tmp, 'worker-called.txt');
  const fallbackDir = path.join(tmp, 'workspaces', 'general');
  const mockWorker = path.join(tmp, 'mock-worker.cjs');
  fs.writeFileSync(
    mockWorker,
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(sentinelFile)}, 'called\\n');
process.stdout.write('{}');
`,
    'utf8',
  );

  try {
    for (const toolName of ['swarm', 'read_board', 'post_message', 'swarm_wait']) {
      const res = spawnSync(
        process.execPath,
        [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
        {
          input: JSON.stringify({
            conversationId: `swarm-${toolName}`,
            workspacePaths: ['/opt/repo'],
            toolCall: { name: toolName, args: {} },
          }),
          encoding: 'utf8',
          env: buildCleanWrapperEnv({ CLAUDE_MEM_FALLBACK_CWD: fallbackDir }),
          windowsHide: true,
        },
      );
      assert.equal(res.status, 0);
      assert.equal(res.stdout, '{}');
    }
    assert.equal(fs.existsSync(sentinelFile), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isNoiseReadFilePath 过滤新增 3 类噪声路径且不误杀业务源码和普通文档', () => {
  const cocosAppRoot = ['', 'Applications', 'Cocos'].join('/');
  const newNoisePaths = [
    '/opt/repo/docs/ai/rules/project.md',
    'docs/ai/rules/coding.md',
    'C:\\opt\\repo\\docs\\ai\\rules\\resource-paths.md',
    '/home/alice/.opencodex/provider-debug/req-001.json',
    '/home/alice/.opencodex/provider-debug-artifacts/capture.json',
    'C:\\Users\\alice\\.opencodex\\provider-debug\\trace.log',
    'C:\\Users\\alice\\.opencodex\\provider-debug-artifacts\\dump.json',
    `${cocosAppRoot}/Creator/3.8.5/CocosCreator.app/Contents/Resources/engine/cocos/core/node.ts`,
    'C:\\Applications\\Cocos\\Creator\\engine\\index.ts',
  ];
  for (const filePath of newNoisePaths) {
    assert.equal(isNoiseReadFilePath(filePath), true, `expected noise path: ${filePath}`);
    assert.equal(
      shouldSkipNoiseObservation(
        { toolCall: { name: 'read_file', args: { Path: filePath } } },
        { hookEvent: 'observation', env: {} },
      ),
      true,
      `expected read_file skip: ${filePath}`,
    );
  }

  const businessPaths = [
    '/opt/repo/src/CocosHelper.ts',
    'C:\\opt\\repo\\src\\CocosHelper.ts',
    '/opt/repo/docs/guide.md',
    '/opt/repo/docs/ai/design.md',
    '/opt/repo/docs/ai/rules.md',
    '/home/alice/.opencodex/config.json',
    '/home/alice/.opencodex/provider-debug-other/file.json',
    ['/opt/repo/src', 'Applications', 'MyApp.ts'].join('/'),
    ['/opt/repo/src', 'Applications', 'Cocos', 'Bridge.ts'].join('/'),
    'C:\\opt\\repo\\src\\Applications\\Cocos\\Bridge.ts',
    'Applications/Cocos/engine/node.ts',
  ];
  for (const filePath of businessPaths) {
    assert.equal(isNoiseReadFilePath(filePath), false, `expected kept path: ${filePath}`);
    assert.equal(
      shouldSkipNoiseObservation(
        { toolCall: { name: 'read_file', args: { Path: filePath } } },
        { hookEvent: 'observation', env: {} },
      ),
      false,
      `expected read_file kept: ${filePath}`,
    );
  }
});

test('processRawHookInput 截断业务 read_file 与 view_file 超长正文并保留入参与其他工具结果', () => {
  const fallbackCwd = '/opt/workspaces/general';
  const longText = 'line-body-'.repeat(500);

  // 1. 业务 read_file 默认按 3000 字符截断，保留前段、截断提示和完整入参
  const readRes = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-read-trunc',
      workspacePaths: ['/opt/repo'],
      toolCall: {
        name: 'read_file',
        args: { Path: '/opt/repo/src/core.ts', StartLine: 1, EndLine: 400 },
      },
      result: longText,
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(readRes.skip, false);
  const readForwarded = JSON.parse(readRes.forwardedStdin);
  assert.equal(readForwarded.result.length <= 3000, true);
  assert.equal(readForwarded.result.startsWith('line-body-'), true);
  assert.match(readForwarded.result, /truncated by antigravity-hook-wrapper: \d+ chars omitted/);
  assert.deepEqual(readForwarded.toolCall.args, {
    Path: '/opt/repo/src/core.ts',
    StartLine: 1,
    EndLine: 400,
  });

  // 2. 环境变量自定义上限、关闭与非法值回退默认
  const customRes = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-read-custom',
      workspacePaths: ['/opt/repo'],
      toolCall: { name: 'view_file', args: { AbsolutePath: '/opt/repo/src/view.ts' } },
      tool_response: longText,
    }),
    {
      fallbackCwd,
      env: { CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: '500' },
      hookEvent: 'observation',
    },
  );
  const customForwarded = JSON.parse(customRes.forwardedStdin);
  assert.equal(customForwarded.tool_response.length <= 500, true);
  assert.match(customForwarded.tool_response, /truncated by antigravity-hook-wrapper: \d+ chars omitted/);

  for (const offVal of ['0', 'false', 'off', ' OFF ']) {
    const offRes = processRawHookInput(
      JSON.stringify({
        conversationId: 'c-read-off',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/core.ts' } },
        result: longText,
      }),
      {
        fallbackCwd,
        env: { CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: offVal },
        hookEvent: 'observation',
      },
    );
    assert.equal(JSON.parse(offRes.forwardedStdin).result, longText);
  }

  for (const badVal of ['-10', 'NaN', 'abc', '12.5']) {
    const badRes = processRawHookInput(
      JSON.stringify({
        conversationId: 'c-read-bad-env',
        workspacePaths: ['/opt/repo'],
        toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/core.ts' } },
        result: longText,
      }),
      {
        fallbackCwd,
        env: { CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: badVal },
        hookEvent: 'observation',
      },
    );
    assert.equal(JSON.parse(badRes.forwardedStdin).result.length <= 3000, true);
    assert.match(JSON.parse(badRes.forwardedStdin).result, /truncated by antigravity-hook-wrapper/);
  }

  // 3. 失败的 read_file、其他工具及非 observation 事件均不截断
  const failedRead = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-read-fail',
      workspacePaths: ['/opt/repo'],
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/core.ts' } },
      tool_response: { is_error: true, output: longText },
    }),
    { fallbackCwd, env: {}, hookEvent: 'observation' },
  );
  assert.equal(JSON.parse(failedRead.forwardedStdin).tool_response.output, longText);

  const nonTruncatedTools = [
    { name: 'run_command', args: { CommandLine: 'npm test' } },
    { name: 'edit_file', args: { Path: '/opt/repo/src/core.ts' } },
    { name: 'write_file', args: { Path: '/opt/repo/src/new.ts' } },
    { name: 'evaluate_script', args: { function: '() => document.title' } },
    { name: 'call_mcp_tool', args: { ServerName: 'other-mcp', ToolName: 'query' } },
    { name: 'mcp__foo__bar', args: { id: 1 } },
  ];
  for (const toolCall of nonTruncatedTools) {
    const otherRes = processRawHookInput(
      JSON.stringify({
        conversationId: `c-${toolCall.name}`,
        workspacePaths: ['/opt/repo'],
        toolCall,
        result: longText,
      }),
      { fallbackCwd, env: {}, hookEvent: 'observation' },
    );
    assert.equal(otherRes.skip, false, `expected kept tool: ${toolCall.name}`);
    assert.equal(
      JSON.parse(otherRes.forwardedStdin).result,
      longText,
      `expected unmodified result for: ${toolCall.name}`,
    );
  }

  const nonObsRes = processRawHookInput(
    JSON.stringify({
      conversationId: 'c-ctx',
      workspacePaths: ['/opt/repo'],
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/core.ts' } },
      result: longText,
    }),
    { fallbackCwd, env: {}, hookEvent: 'context' },
  );
  assert.equal(JSON.parse(nonObsRes.forwardedStdin).result, longText);
});

test('CLI 端到端：转发业务 read_file 时截断子进程收到的超长 result 且保留入参', () => {
  const tmp = makeTempDir('cmem-e2e-read-trunc-');
  const fallbackDir = path.join(tmp, 'workspaces', 'general');
  const mockWorker = path.join(tmp, 'mock-worker.cjs');
  fs.writeFileSync(
    mockWorker,
    `const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin: JSON.parse(stdin) }));
`,
    'utf8',
  );

  const longResult = 'const line = 42;\n'.repeat(300);

  try {
    // 1. 默认截断 read_file 超长 result，入参完整保留
    const truncRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
      {
        input: JSON.stringify({
          conversationId: 'e2e-read-trunc',
          workspacePaths: ['/opt/repo'],
          toolCall: {
            name: 'read_file',
            args: { Path: '/opt/repo/src/game.ts', StartLine: 10, EndLine: 300 },
          },
          result: longResult,
        }),
        encoding: 'utf8',
        env: buildCleanWrapperEnv({ CLAUDE_MEM_FALLBACK_CWD: fallbackDir }),
        windowsHide: true,
      },
    );
    assert.equal(truncRes.status, 0, truncRes.stderr);
    const parsedTrunc = JSON.parse(truncRes.stdout);
    assert.equal(parsedTrunc.stdin.result.length <= 3000, true);
    assert.equal(parsedTrunc.stdin.result.startsWith('const line = 42;\n'), true);
    assert.match(
      parsedTrunc.stdin.result,
      /truncated by antigravity-hook-wrapper: \d+ chars omitted/,
    );
    assert.deepEqual(parsedTrunc.stdin.toolCall.args, {
      Path: '/opt/repo/src/game.ts',
      StartLine: 10,
      EndLine: 300,
    });

    // 2. 通过环境变量关闭截断后，子进程收到完整正文
    const offRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
      {
        input: JSON.stringify({
          conversationId: 'e2e-read-off',
          workspacePaths: ['/opt/repo'],
          toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/game.ts' } },
          result: longResult,
        }),
        encoding: 'utf8',
        env: buildCleanWrapperEnv({
          CLAUDE_MEM_FALLBACK_CWD: fallbackDir,
          CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: '0',
        }),
        windowsHide: true,
      },
    );
    assert.equal(offRes.status, 0, offRes.stderr);
    assert.equal(JSON.parse(offRes.stdout).stdin.result, longResult);

    // 3. 非 read_file 工具（如 edit_file）超长正文不被截断
    const editRes = spawnSync(
      process.execPath,
      [WRAPPER_PATH, process.execPath, mockWorker, 'observation'],
      {
        input: JSON.stringify({
          conversationId: 'e2e-edit-keep',
          workspacePaths: ['/opt/repo'],
          toolCall: { name: 'edit_file', args: { Path: '/opt/repo/src/game.ts' } },
          result: longResult,
        }),
        encoding: 'utf8',
        env: buildCleanWrapperEnv({ CLAUDE_MEM_FALLBACK_CWD: fallbackDir }),
        windowsHide: true,
      },
    );
    assert.equal(editRes.status, 0, editRes.stderr);
    assert.equal(JSON.parse(editRes.stdout).stdin.result, longResult);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveReadFileResultMaxChars 解析默认上限、自定义正整数、关闭值与非法值', () => {
  assert.equal(DEFAULT_READ_FILE_RESULT_MAX_CHARS, 3000);
  assert.equal(resolveReadFileResultMaxChars({}), 3000);
  assert.equal(resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: '' }), 3000);
  assert.equal(
    resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: '   ' }),
    3000,
  );

  for (const offVal of ['0', 'false', 'off', ' FALSE ', ' Off ']) {
    assert.equal(
      resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: offVal }),
      null,
      `expected null for disabled value: ${offVal}`,
    );
  }

  assert.equal(
    resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: '1' }),
    1,
  );
  assert.equal(
    resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: ' 4096 ' }),
    4096,
  );

  for (const badVal of ['-1', '-100', '0.5', '100.5', 'NaN', 'Infinity', 'abc', '100px', '1e3', '00', '9007199254740993']) {
    assert.equal(
      resolveReadFileResultMaxChars({ CLAUDE_MEM_WRAPPER_READ_FILE_RESULT_MAX_CHARS: badVal }),
      3000,
      `expected fallback 3000 for invalid value: ${badVal}`,
    );
  }
});

test('truncateReadFilePayloadResult 兼容多种响应结构、保护 UTF-16 代理对且不原地修改入参', () => {
  const hasLoneSurrogate = (text) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

  // 1. 非对象或未超上限（含正好等于上限）原样返回
  assert.deepEqual(truncateReadFilePayloadResult(null, { hookEvent: 'observation', env: {} }), {
    payload: null,
    truncated: false,
  });
  const exactPayload = {
    toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/a.ts' } },
    result: 'x'.repeat(3000),
  };
  const exactRes = truncateReadFilePayloadResult(exactPayload, { hookEvent: 'observation', env: {} });
  assert.equal(exactRes.truncated, false);
  assert.equal(exactRes.payload.result, exactPayload.result);

  // 2. 兼容 result / tool_response / toolResponse 字符串截断且忽略工具名大小写
  for (const [fieldName, toolName] of [
    ['result', 'READ_FILE'],
    ['tool_response', 'read_file'],
    ['toolResponse', 'View_File'],
  ]) {
    const rawText = 'a'.repeat(3500);
    const original = {
      toolCall: { name: toolName, args: { Path: '/opt/repo/src/app.ts' } },
      [fieldName]: rawText,
    };
    const res = truncateReadFilePayloadResult(original, { hookEvent: 'observation', env: {} });
    assert.equal(res.truncated, true);
    assert.notEqual(res.payload, original);
    assert.equal(original[fieldName], rawText);
    assert.equal(res.payload[fieldName].length <= 3000, true);
    const match = res.payload[fieldName].match(
      /\n\.\.\.\[truncated by antigravity-hook-wrapper: (\d+) chars omitted\]$/,
    );
    assert.ok(match, `expected notice in ${fieldName}`);
    const omitted = Number(match[1]);
    const prefixLen = res.payload[fieldName].length - match[0].length;
    assert.equal(prefixLen + omitted, rawText.length);
  }

  // 3. 普通对象中的 output / content / text 截断并保留其他字段，不原地修改原对象
  const objResp = {
    output: 'o'.repeat(4000),
    content: [{ type: 'text', text: 'c'.repeat(2000) }, { type: 'text', text: 'd'.repeat(2000) }],
    text: 't'.repeat(3200),
    totalLines: 400,
    isError: false,
  };
  const objOriginal = {
    tool_name: 'read_file',
    tool_input: { Path: '/opt/repo/src/big.ts' },
    tool_response: objResp,
  };
  const objRes = truncateReadFilePayloadResult(objOriginal, { hookEvent: 'observation', env: {} });
  assert.equal(objRes.truncated, true);
  assert.equal(objResp.output.length, 4000);
  assert.equal(objResp.content[1].text.length, 2000);
  assert.equal(objResp.text.length, 3200);
  assert.equal(objRes.payload.tool_response.totalLines, 400);
  assert.equal(objRes.payload.tool_response.isError, false);
  assert.equal(objRes.payload.tool_response.output.length <= 3000, true);
  assert.equal(objRes.payload.tool_response.text.length <= 3000, true);
  const contentTotalLen = objRes.payload.tool_response.content.reduce(
    (sum, block) => sum + block.text.length,
    0,
  );
  assert.equal(contentTotalLen <= 3000, true);
  assert.match(objRes.payload.tool_response.content[1].text, /truncated by antigravity-hook-wrapper/);

  // 4. 顶层数组响应：字符串数组与含非文本元素的 { text } 块数组按总上限截断
  const strArrOriginal = {
    toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/arr.ts' } },
    result: ['a'.repeat(2000), 'b'.repeat(2000)],
  };
  const strArrRes = truncateReadFilePayloadResult(strArrOriginal, { hookEvent: 'observation', env: {} });
  assert.equal(strArrRes.truncated, true);
  assert.equal(strArrOriginal.result[1].length, 2000);
  const strArrTotal = strArrRes.payload.result.reduce((sum, item) => sum + item.length, 0);
  assert.equal(strArrTotal <= 3000, true);
  assert.match(strArrRes.payload.result[1], /truncated by antigravity-hook-wrapper: \d+ chars omitted/);

  const block0 = { type: 'text', text: 'p'.repeat(238) };
  const block1 = { type: 'image', data: 'keep-image' };
  const block2 = { type: 'text', text: 'q'.repeat(500) };
  const mixedArrOriginal = {
    toolCall: { name: 'view_file', args: { AbsolutePath: '/opt/repo/src/mixed.ts' } },
    toolResponse: [block0, block1, block2],
  };
  const mixedRes = truncateReadFilePayloadResult(mixedArrOriginal, {
    hookEvent: 'observation',
    maxChars: 300,
  });
  assert.equal(mixedRes.truncated, true);
  assert.equal(block0.text.length, 238);
  assert.equal(mixedRes.payload.toolResponse.length, 2);
  assert.deepEqual(mixedRes.payload.toolResponse[1], block1);
  assert.equal(mixedRes.payload.toolResponse[0].text.length <= 300, true);
  assert.match(mixedRes.payload.toolResponse[0].text, /500 chars omitted/);

  // 5. 极小 maxChars 安全退化与 UTF-16 代理对不切破
  const emojiShort = truncateReadFilePayloadResult(
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/emoji.ts' } },
      result: 'a🚀bcdef',
    },
    { hookEvent: 'observation', maxChars: 2 },
  );
  assert.equal(emojiShort.truncated, true);
  assert.equal(emojiShort.payload.result, 'a');
  assert.equal(hasLoneSurrogate(emojiShort.payload.result), false);

  // 正常带提示截断且刚好落在代理对边界
  const emojiAtBoundary = 'a'.repeat(137) + '🚀' + 'b'.repeat(200);
  const emojiBoundRes = truncateReadFilePayloadResult(
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/emoji2.ts' } },
      result: emojiAtBoundary,
    },
    { hookEvent: 'observation', maxChars: 200 },
  );
  assert.equal(emojiBoundRes.truncated, true);
  assert.equal(emojiBoundRes.payload.result.length <= 200, true);
  assert.equal(hasLoneSurrogate(emojiBoundRes.payload.result), false);
  assert.match(emojiBoundRes.payload.result, /truncated by antigravity-hook-wrapper: \d+ chars omitted/);

  // 6. 同时存在多个响应字段时均处理，不新增原本不存在的键
  const multiField = {
    toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/m.ts' } },
    result: 'r'.repeat(400),
    tool_response: 't'.repeat(400),
  };
  const multiRes = truncateReadFilePayloadResult(multiField, {
    hookEvent: 'observation',
    maxChars: 200,
  });
  assert.equal(multiRes.truncated, true);
  assert.equal(multiRes.payload.result.length <= 200, true);
  assert.equal(multiRes.payload.tool_response.length <= 200, true);
  assert.equal('toolResponse' in multiRes.payload, false);

  // 7. 文件内容含非零退出文本（源码或构建日志）不是 read_file 失败，应正常截断
  const buildLogText = 'Step 1: Command exited with code 1\n' + 'log-line\n'.repeat(500);
  const logStrRes = truncateReadFilePayloadResult(
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/build.log' } },
      tool_response: buildLogText,
    },
    { hookEvent: 'observation', env: {} },
  );
  assert.equal(logStrRes.truncated, true);
  assert.equal(logStrRes.payload.tool_response.length <= 3000, true);
  assert.match(
    logStrRes.payload.tool_response,
    /truncated by antigravity-hook-wrapper: \d+ chars omitted/,
  );

  const sourceObjRes = truncateReadFilePayloadResult(
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/runner.test.mjs' } },
      result: { output: 'assert.match(out, /exited with code 2/);\n' + 'a'.repeat(4000) },
    },
    { hookEvent: 'observation', env: {} },
  );
  assert.equal(sourceObjRes.truncated, true);
  assert.equal(sourceObjRes.payload.result.output.length <= 3000, true);

  // 8. 结构化失败响应绝不截断（含多响应键并存且非首键包含结构化错误）
  for (const failedPayload of [
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/e.ts' } },
      error: 'ENOENT',
      result: 'x'.repeat(4000),
    },
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/e.ts' } },
      result: { success: false, output: 'x'.repeat(4000) },
    },
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/e.ts' } },
      toolResponse: { isError: true, text: 'x'.repeat(4000) },
    },
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/e.ts' } },
      tool_response: '',
      result: { is_error: true, output: 'x'.repeat(4000) },
    },
    {
      toolCall: { name: 'read_file', args: { Path: '/opt/repo/src/e.ts' } },
      tool_response: 'x'.repeat(4000),
      toolResponse: { error: 'EACCES' },
    },
    {
      toolCall: { name: 'view_file', args: { AbsolutePath: '/opt/repo/src/e.ts' } },
      tool_response: '',
      result: { success: false, output: 'x'.repeat(4000) },
    },
  ]) {
    const failRes = truncateReadFilePayloadResult(failedPayload, {
      hookEvent: 'observation',
      env: {},
    });
    assert.equal(failRes.truncated, false);
    assert.equal(failRes.payload, failedPayload);
  }
});

test('isReadFileFailure 仅按结构化字段跨全部响应键判错，不对正文匹配退出码文本', () => {
  assert.equal(isReadFileFailure(null), false);
  assert.equal(isReadFileFailure({}), false);
  assert.equal(isReadFileFailure({ error: 'ENOENT' }), true);
  assert.equal(isReadFileFailure({ error: { code: 'EACCES' } }), true);
  assert.equal(isReadFileFailure({ error: {} }), false);

  assert.equal(isReadFileFailure({ result: { is_error: true } }), true);
  assert.equal(isReadFileFailure({ tool_response: { isError: true } }), true);
  assert.equal(isReadFileFailure({ toolResponse: { success: false } }), true);
  assert.equal(isReadFileFailure({ result: { error: 'read failed' } }), true);

  // 多响应键并存且非首键包含结构化错误 -> 命中 true
  assert.equal(
    isReadFileFailure({ tool_response: '', result: { is_error: true, output: 'err' } }),
    true,
  );
  assert.equal(
    isReadFileFailure({ tool_response: 'ok text', toolResponse: { error: true } }),
    true,
  );

  // 正文包含非零退出文本不是 read_file 失败
  assert.equal(
    isReadFileFailure({ tool_response: 'Command exited with code 1\nbuild failed' }),
    false,
  );
  assert.equal(
    isReadFileFailure({ result: { output: 'Command exited with code 2', is_error: false, success: true } }),
    false,
  );
});

test('camelCase toolName/toolInput 载荷在噪声过滤与 read_file 截断中保持一致，isCommandFailure 跨全部响应键判错', () => {
  // 1. camelCase toolName + toolInput 触发噪声路径跳过
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolName: 'read_file',
        toolInput: { Path: '/opt/repo/docs/ai/rules/coding.md' },
      },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolName: 'run_command',
        toolInput: { CommandLine: 'git status --short' },
        toolResponse: { exitCode: 0, output: '' },
      },
      { hookEvent: 'observation', env: {} },
    ),
    true,
  );

  // 2. camelCase toolName + toolResponse 触发 read_file 正文截断
  const truncRes = truncateReadFilePayloadResult(
    {
      toolName: 'read_file',
      toolInput: { Path: '/opt/repo/src/app.ts' },
      toolResponse: { content: 'A'.repeat(4000) },
    },
    { hookEvent: 'observation', env: {} },
  );
  assert.equal(truncRes.truncated, true);
  assert.ok(truncRes.payload.toolResponse.content.length <= 3000);
  assert.match(truncRes.payload.toolResponse.content, /truncated by antigravity-hook-wrapper/);

  // 3. isCommandFailure 在空 tool_response 并存时仍检查 result / toolResponse 中的失败状态
  assert.equal(
    isCommandFailure({
      tool_response: '',
      result: { exitCode: 1, output: 'failed' },
    }),
    true,
  );
  assert.equal(
    isCommandFailure({
      tool_response: '',
      toolResponse: { output: 'Command exited with code 2' },
    }),
    true,
  );
  assert.equal(
    shouldSkipNoiseObservation(
      {
        toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        tool_response: '',
        result: { exitCode: 128, stderr: 'fatal: not a git repository' },
      },
      { hookEvent: 'observation', env: {} },
    ),
    false,
  );
});
