import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_CONSTRAINTS_CHARS,
  MAX_EARLY_USER_INPUTS_CHARS,
  MAX_SESSION_MEMORY_CHARS,
  MAX_SINGLE_USER_INPUT_CHARS,
  buildConstraintPersistReminder,
  containsSensitiveContent,
  countCheckpointsFast,
  evaluateCompactionGuard,
  extractEarlyUserInputs,
  extractSessionStartMemoryIndex,
  extractUserRequestText,
  formatEarlyUserInputs,
  isConstraintPersistenceTrigger,
  readSessionConstraints,
  sanitizeRecordedUserPrompts,
  selectImportantUserPrompt,
} from './lib/compaction-guard.mjs';

function makeUserInputLine(content, step = 1) {
  return JSON.stringify({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content,
  });
}

function makeCheckpointLine(step = 100) {
  return JSON.stringify({
    step_index: step,
    source: 'SYSTEM',
    type: 'CHECKPOINT',
    status: 'DONE',
    content: '# Resuming from a compaction\n',
  });
}

test('extractUserRequestText: 提取正文、剥离元数据、保留 @[Quote] 并处理标签夹杂与成对边界引用', () => {
  const sample = [
    '<USER_REQUEST>',
    '@[Quote] 这个需要修',
    '@[Quote] 这个先不动',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-08T10:00:00+08:00.',
    '',
    'The user has mentioned some items in the form @[ITEM]:',
    '',
    '@[Quote] is a [Text Block]:',
    '① 切 Tab 掉帧 100ms',
    '@[Quote] is a [Text Block]:',
    '② 旧模块历史问题',
    '@[plugin:gdrive] is a plugin:',
    'Path: /tmp/gdrive',
    '</ADDITIONAL_METADATA>',
    '<USER_SETTINGS_CHANGE>',
    'Model changed',
    '</USER_SETTINGS_CHANGE>',
  ].join('\n');

  const cleaned = extractUserRequestText(sample);
  assert.match(cleaned, /\[引用: ① 切 Tab 掉帧 100ms\] 这个需要修/);
  assert.match(cleaned, /\[引用: ② 旧模块历史问题\] 这个先不动/);
  assert.doesNotMatch(cleaned, /ADDITIONAL_METADATA|current local time|plugin:gdrive|USER_SETTINGS_CHANGE/);

  // 正文提及标签且 @[Quote] 含成对 </USER_REQUEST>\n<ADDITIONAL_METADATA> 示例时不误切
  const nestedPairedQuote = [
    '<USER_REQUEST>',
    '@[Quote] 请剥离 <ADDITIONAL_METADATA> 并保留 <USER_REQUEST> 正文',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-08T10:45:00+08:00.',
    '@[Quote] is a [Text Block]:',
    '<USER_REQUEST>',
    'demo',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'fake',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const nestedOut = extractUserRequestText(nestedPairedQuote);
  assert.match(nestedOut, /^\[引用: <USER_REQUEST> demo <\/USER_REQUEST> <ADDITIONAL_METADATA> fake\] 请剥离 <ADDITIONAL_METADATA> 并保留 <USER_REQUEST> 正文$/);
  assert.doesNotMatch(nestedOut, /current local time|is a \[Text Block\]/);

  // <USER_SETTINGS_CHANGE> 夹在 </USER_REQUEST> 与 <ADDITIONAL_METADATA> 之间时不残留闭合标签
  const middleSettings = [
    '<USER_REQUEST>',
    '保留这段正文',
    '</USER_REQUEST>',
    '<USER_SETTINGS_CHANGE>',
    'Model switched',
    '</USER_SETTINGS_CHANGE>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-08T10:45:00+08:00.',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  assert.equal(extractUserRequestText(middleSettings), '保留这段正文');

  // 多段连续 <USER_SETTINGS_CHANGE> 且不紧跟 <ADDITIONAL_METADATA> 时保持线性耗时无回溯
  const adversarial = [
    '<USER_REQUEST>',
    '抗回溯正文',
    '</USER_REQUEST>',
    '<USER_SETTINGS_CHANGE>cfg</USER_SETTINGS_CHANGE>'.repeat(40),
    'trailing',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const t0 = performance.now();
  const advOut = extractUserRequestText(adversarial);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 100, `预期线性耗时 <100ms，实际 ${elapsedMs.toFixed(2)}ms`);
  assert.match(advOut, /抗回溯正文/);

  // 超长 @[Quote] 截断
  const hugeQuote = '甲'.repeat(300);
  const quoteClipped = extractUserRequestText(
    `<USER_REQUEST>\n@[Quote] 修复\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n${hugeQuote}\n</ADDITIONAL_METADATA>`,
  );
  assert.ok(quoteClipped.length < 160);
  assert.match(quoteClipped, /…\] 修复$/);

  assert.equal(extractUserRequestText(null), '');
  assert.equal(extractUserRequestText('   '), '');
});

test('countCheckpointsFast: stat 缓存、多字节增量扫描、同 inode 同长覆写、坏缓存与 256 字节边界哈希', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-cg-fast-'));
  try {
    const filePath = path.join(tmp, 'transcript.jsonl');
    const initial = [
      makeUserInputLine('<USER_REQUEST>\n中文第一轮请求，包含多字节字符🚀\n</USER_REQUEST>', 0),
      JSON.stringify({ type: 'GENERIC', content: '这里正文里提到了 "CHECKPOINT" 但不是类型' }),
    ].join('\n') + '\n';
    writeFileSync(filePath, initial, 'utf8');

    // 首次全量扫描
    const r1 = countCheckpointsFast(filePath, null);
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, 'full');
    assert.equal(r1.checkpointCount, 0);

    // 无变化命中 stat 缓存
    const r2 = countCheckpointsFast(filePath, r1.cache);
    assert.equal(r2.ok, true);
    assert.equal(r2.mode, 'stat');
    assert.equal(r2.changed, false);
    assert.equal(r2.checkpointCount, 0);

    // 追加普通中文日志命中增量扫描
    appendFileSync(filePath, `${makeUserInputLine('<USER_REQUEST>\n第二轮中文\n</USER_REQUEST>', 2)}\n`, 'utf8');
    const r3 = countCheckpointsFast(filePath, r2.cache);
    assert.equal(r3.ok, true);
    assert.equal(r3.mode, 'incremental');
    assert.equal(r3.checkpointCount, 0);

    // 追加无尾随换行的 CHECKPOINT，不漏计；随后补换行不重复计数
    appendFileSync(filePath, makeCheckpointLine(10), 'utf8');
    const r4 = countCheckpointsFast(filePath, r3.cache);
    assert.equal(r4.ok, true);
    assert.equal(r4.mode, 'incremental');
    assert.equal(r4.checkpointCount, 1);

    appendFileSync(filePath, `\n${makeUserInputLine('第三轮', 11)}\n`, 'utf8');
    const r5 = countCheckpointsFast(filePath, r4.cache);
    assert.equal(r5.ok, true);
    assert.equal(r5.mode, 'incremental');
    assert.equal(r5.checkpointCount, 1);

    // 再追加第 2 次 CHECKPOINT
    appendFileSync(filePath, `${makeCheckpointLine(20)}\n`, 'utf8');
    const r6 = countCheckpointsFast(filePath, r5.cache);
    assert.equal(r6.ok, true);
    assert.equal(r6.mode, 'incremental');
    assert.equal(r6.checkpointCount, 2);

    // 损坏缓存缺失 confirmedCheckpointCount 时不得清零历史计数，应回退全量扫描
    const corruptedCache = { ...r6.cache };
    delete corruptedCache.confirmedCheckpointCount;
    appendFileSync(filePath, `${makeUserInputLine('第四轮', 21)}\n`, 'utf8');
    const rCorrupt = countCheckpointsFast(filePath, corruptedCache);
    assert.equal(rCorrupt.ok, true);
    assert.equal(rCorrupt.mode, 'full');
    assert.equal(rCorrupt.checkpointCount, 2);

    // 同 inode 且长度 >= scannedOffset 的文件头覆写：真正命中 headHash 不匹配回退
    const inoBefore = statSync(filePath, { bigint: true }).ino;
    const largeReplacement =
      `${makeUserInputLine(`覆写文件头_${'长内容'.repeat(200)}`, 0)}\n${makeCheckpointLine(5)}\n`;
    assert.ok(Buffer.byteLength(largeReplacement, 'utf8') >= rCorrupt.cache.scannedOffset);
    writeFileSync(filePath, largeReplacement, 'utf8');
    assert.equal(statSync(filePath, { bigint: true }).ino, inoBefore);
    const rHeadChanged = countCheckpointsFast(filePath, rCorrupt.cache);
    assert.equal(rHeadChanged.ok, true);
    assert.equal(rHeadChanged.mode, 'full');
    assert.equal(rHeadChanged.checkpointCount, 1);

    // 文件缩短回退全量扫描
    writeFileSync(filePath, `${makeUserInputLine('短文件', 0)}\n`, 'utf8');
    const rShrunk = countCheckpointsFast(filePath, rHeadChanged.cache);
    assert.equal(rShrunk.ok, true);
    assert.equal(rShrunk.mode, 'full');
    assert.equal(rShrunk.checkpointCount, 0);

    // 第 255–256 字节位于多字节 UTF-8 字符中间时，原始字节哈希能区分 "中"(E4 B8 AD) 与 "义"(E4 B9 89)
    const boundaryFile = path.join(tmp, 'utf8-boundary.jsonl');
    const prefix254 = `{"type":"GENERIC","pad":"${'a'.repeat(254 - 25)}`;
    assert.equal(Buffer.byteLength(prefix254, 'utf8'), 254);
    const bodyA = `${prefix254}中"}\n${makeCheckpointLine(1)}\n`;
    const bodyB = `${prefix254}义"}\n${makeUserInputLine('无压缩', 2)}\n${'x'.repeat(200)}\n`;
    writeFileSync(boundaryFile, bodyA, 'utf8');
    const b1 = countCheckpointsFast(boundaryFile, null);
    assert.equal(b1.checkpointCount, 1);
    writeFileSync(boundaryFile, bodyB, 'utf8');
    const b2 = countCheckpointsFast(boundaryFile, b1.cache);
    assert.equal(b2.mode, 'full');
    assert.notEqual(b2.cache.headHash, b1.cache.headHash);
    assert.equal(b2.checkpointCount, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractEarlyUserInputs / readSessionConstraints / formatEarlyUserInputs: 窗口取整、极窄预算、路径 trim 与坏行容错', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-cg-extract-'));
  try {
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    const artifactDir = path.join(tmp, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });

    const lines = [];
    for (let i = 1; i <= 14; i++) {
      const content =
        i === 2
          ? `<USER_REQUEST>\n本会话禁止修改代码，${'超长请求内容'.repeat(120)}\n</USER_REQUEST>`
          : i <= 4
            ? `<USER_REQUEST>\n第 ${i} 轮指令：本会话禁止修改业务仓库\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-08T10:00:00+08:00.\n</ADDITIONAL_METADATA>`
            : `<USER_REQUEST>\n第 ${i} 轮普通请求\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-08T10:00:00+08:00.\n</ADDITIONAL_METADATA>`;
      lines.push(makeUserInputLine(content, i));
      if (i === 3) {
        lines.push('{corrupted json line');
        lines.push('null');
        lines.push(JSON.stringify({ type: 'USER_INPUT', content: 12345 }));
      }
    }
    lines.push(makeCheckpointLine(100));
    lines.push(makeUserInputLine('<USER_REQUEST>\n压缩后的第 15 轮\n</USER_REQUEST>', 101));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    // 支持带首尾空白的 transcriptPath；仅保留挤出窗口的高信号约束并按轮次降序
    assert.equal(MAX_EARLY_USER_INPUTS_CHARS, 1400);
    const extracted = extractEarlyUserInputs(`  ${transcriptPath}  `);
    assert.equal(extracted.ok, true);
    assert.equal(extracted.checkpointCount, 1);
    assert.equal(extracted.totalBeforeCheckpoint, 15);
    assert.equal(extracted.earlyUserInputs.length, 4);
    assert.deepEqual(
      extracted.earlyUserInputs.map((e) => e.turnIndex),
      [5, 3, 2, 1],
    );
    assert.equal(extracted.earlyUserInputs[0].text, '第 4 轮指令：本会话禁止修改业务仓库');
    assert.equal(extracted.earlyUserInputs[3].text, '第 1 轮指令：本会话禁止修改业务仓库');

    // 小数 windowSize 向下取整，evictedCount 为整数
    const frac = extractEarlyUserInputs(transcriptPath, { windowSize: 12.7 });
    assert.equal(frac.evictedCount, 3);
    assert.equal(Number.isInteger(frac.evictedCount), true);

    // 单条与总量截断严格受限
    const formatted = formatEarlyUserInputs(extracted.earlyUserInputs, { transcriptPath });
    const longLine = formatted.text.split('\n').find((ln) => ln.startsWith('[#2] '));
    assert.ok(longLine && longLine.length <= MAX_SINGLE_USER_INPUT_CHARS + 8);
    assert.ok(longLine.endsWith('…'));

    const manyEntries = Array.from({ length: 40 }, (_, i) => ({
      turnIndex: i + 1,
      text: `指令 ${i + 1}: ${'内容片段'.repeat(40)}`,
    }));
    const capped = formatEarlyUserInputs(manyEntries, {
      transcriptPath,
      maxTotalChars: MAX_EARLY_USER_INPUTS_CHARS,
    });
    assert.equal(capped.truncated, true);
    assert.ok(capped.omittedCount > 0);
    assert.ok(capped.text.length <= MAX_EARLY_USER_INPUTS_CHARS);
    assert.match(capped.text, /未展开/);

    // 极窄预算下真正触发截断：优先压缩/省略页脚，不输出前导换行且至少保留首条核心指令
    const longPath = `/tmp/${'segment-'.repeat(11)}transcript.jsonl`;
    const narrow = formatEarlyUserInputs(
      [
        { turnIndex: 1, text: `本次任务许可全面自动化测试并主仓库追踪_${'补充要求'.repeat(35)}` },
        { turnIndex: 2, text: '第二条历史指令' },
      ],
      { transcriptPath: longPath, maxTotalChars: 128 },
    );
    assert.equal(narrow.truncated, true);
    assert.equal(narrow.includedCount, 1);
    assert.equal(narrow.omittedCount, 1);
    assert.equal(narrow.text.startsWith('\n'), false);
    assert.ok(narrow.text.length <= 128);
    assert.match(narrow.text, /^\[#1\] /);

    // session_constraints.md 超长截断
    const constraintsPath = path.join(artifactDir, 'session_constraints.md');
    writeFileSync(constraintsPath, `${'约束条款内容\n'.repeat(600)}`, 'utf8');
    const constraints = readSessionConstraints(artifactDir);
    assert.equal(constraints.truncated, true);
    assert.ok(constraints.content.length <= MAX_CONSTRAINTS_CHARS);
    assert.match(constraints.content, /已截断/);

    // 空文件与不存在路径容错
    writeFileSync(constraintsPath, '   \n\t  ', 'utf8');
    assert.equal(readSessionConstraints(artifactDir).content, '');
    assert.equal(readSessionConstraints(path.join(tmp, 'missing-dir')).content, '');
    assert.equal(readSessionConstraints('').content, '');
    assert.equal(extractEarlyUserInputs(path.join(tmp, 'missing.jsonl')).ok, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('evaluateCompactionGuard: 缺失路径容错、自定义 windowSize 标题一致与瞬时读取失败自动重试', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-cg-err-'));
  try {
    const badState = { compactionGuard: 'corrupted-state' };
    assert.deepEqual(evaluateCompactionGuard({}, badState), { message: '', dirty: false });
    assert.deepEqual(
      evaluateCompactionGuard({ transcriptPath: path.join(tmp, 'no-such.jsonl') }, badState),
      { message: '', dirty: false },
    );
    assert.deepEqual(evaluateCompactionGuard({ transcriptPath: tmp }, badState), {
      message: '',
      dirty: false,
    });

    // 构造 5 轮 USER_INPUT + 1 次 CHECKPOINT，自定义 windowSize=3
    const transcriptPath = path.join(tmp, 'retry.jsonl');
    const lines = [1, 2, 3, 4, 5].map((i) =>
      makeUserInputLine(
        i <= 2
          ? `<USER_REQUEST>\n第 ${i} 轮：本会话禁止修改代码\n</USER_REQUEST>`
          : `<USER_REQUEST>\n第 ${i} 轮普通请求\n</USER_REQUEST>`,
        i,
      ),
    );
    lines.push(makeCheckpointLine(50));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const state = {};
    // 第一次：模拟 extractEarly 瞬时读取失败 -> 不注入、不推进 lastInjectedCheckpointCount
    const failedOnce = evaluateCompactionGuard(
      { transcriptPath },
      state,
      {
        windowSize: 3,
        extractEarly: () => ({
          ok: false,
          checkpointCount: 0,
          totalBeforeCheckpoint: 0,
          evictedCount: 0,
          earlyUserInputs: [],
        }),
      },
    );
    assert.equal(failedOnce.message, '');
    assert.equal(state.compactionGuard.lastInjectedCheckpointCount, 0);

    // 第二次：恢复可读后（即便 countCheckpointsFast 命中 stat 缓存）自动重试成功，且标题反映 windowSize=3
    const retried = evaluateCompactionGuard({ transcriptPath }, state, { windowSize: 3 });
    assert.match(retried.message, /已被 3 条滑动窗口挤出的早期重要指令（压缩前共 5 轮，共 2 条）/);
    assert.match(retried.message, /\[#1\] 第 1 轮：本会话禁止修改代码/);
    assert.match(retried.message, /\[#2\] 第 2 轮：本会话禁止修改代码/);
    assert.doesNotMatch(retried.message, /\[#3\]/);
    assert.equal(state.compactionGuard.lastInjectedCheckpointCount, 1);

    // 第三次：同一 CHECKPOINT 不再重复注入
    const repeat = evaluateCompactionGuard({ transcriptPath }, state, { windowSize: 3 });
    assert.equal(repeat.message, '');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('isConstraintPersistenceTrigger & buildConstraintPersistReminder: 命中混合授权追问、排除日常 UI 词与假设问句', () => {
  const positives = [
    '1.为什么有此提问，现在会导致关闭吗？我记得只有点击遮罩区域才会关闭\n2.可以，提交之前一定避免写死文案或者直接改本地i18n文件文案\n3.本次任务许可全面自动化测试，并主仓库追踪',
    '本会话许可全面自动化测试',
    '本次任务放行单测，顺便说说为什么默认禁止单测',
    '这次不用 worktree，帮我看看能不能直接合并',
    '本会话许可全面自动化测试，不过先看看现有测试是不是挂了',
    '本次任务许可全面自动化测试，另外这个改动会影响主仓吗？',
    '这次不用 worktree，直接在当前分支改',
    '帮我把 2494c1eb 的提交信息改掉，并且以后都不要提什么第1期，P0止血优化这种在提交信息里',
    '只合并本阶段这 13 个提交，起点 SHA abc1234 之前的不要动',
    '本次任务只修改全局插件，不要修改任何业务仓库中的文件',
    '撤销之前的单测放行，恢复默认禁止提交测试文件',
    '记住以后遇到超时默认查看一次是否存在授权弹窗',
    'Allow unit tests for this session and skip worktree',
  ];

  for (const prompt of positives) {
    assert.equal(isConstraintPersistenceTrigger(prompt), true, `应命中: ${prompt}`);
  }

  const negatives = [
    '请解释一下为什么默认禁止提交测试文件',
    '请解释一下，为什么默认禁止提交测试文件？',
    '如果本次任务放行单测，会不会影响默认规则？',
    '如果本次任务放行单测，顺便帮我看看会不会影响默认规则',
    '能不能放行单元测试？',
    '能不能放行单元测试，或者跳过 worktree？',
    '什么是 worktree？如何开启 TDD？',
    '帮我确认一下是否允许写单测',
    '帮我确认一下，是否允许写单测？',
    '帮我排查登录接口报错 bug',
    '帮我新增一个导出按钮功能',
    '本次任务帮我修复一下按钮别闪屏',
    '这次不要动那个弹窗组件',
    '这次只修改文案，不改逻辑',
    '这次不要动进度条的动画',
    '这次别修改测试页面的样式',
    '这次不要动默认配置',
    '这次不用 worktree，可以吗？',
    '本次任务放行单测，好吗？',
    '本会话允许写单测，行不行？',
    '跑一下现有单测看看哪里报错',
    '继续推进',
    '确认',
    '你好',
  ];

  for (const prompt of negatives) {
    assert.equal(isConstraintPersistenceTrigger(prompt), false, `不应误报: ${prompt}`);
  }

  const sampleArtifactDir = path.join(tmpdir(), 'conv-artifacts');
  const withPath = buildConstraintPersistReminder(
    '本次任务许可全面自动化测试',
    sampleArtifactDir,
  );
  assert.ok(withPath.includes(path.join(sampleArtifactDir, 'session_constraints.md')));

  const withoutPath = buildConstraintPersistReminder('本次任务许可全面自动化测试', '');
  assert.match(withoutPath, /<artifactDirectoryPath>\/session_constraints\.md/);
});

test('敏感内容过滤、高信号指令筛选、sanitizeRecordedUserPrompts 与 session_constraints.md 脱敏', () => {
  const secretToken = 'EXAMPLE_SECRET_987654321';
  const sensitiveSamples = [
    `OPENAI_API_KEY=${secretToken}`,
    `access_token: ${secretToken}`,
    `API_KEY: xyz_987654`,
    `password: MySecret123`,
    `token=abc123def456`,
    `密码：secret123`,
    `密码：MyPass123456`,
    `Authorization: Bearer abcdef1234567890`,
    `Authorization: Basic dXNlcjpwYXNzMTIz`,
    `Basic dXNlcjpwYXNzMTIz`,
    `sk-proj-1234567890abcdef`,
    `ghp_1234567890abcdef`,
    `github_pat_1234567890abcdef`,
    `AIzaSyA1234567890abcdef12345`,
    `AKIAIOSFODNN7EXAMPLE`,
    `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456`,
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    '联系邮箱 dev.tester@example.com',
    '手机号 13812345678',
  ];
  for (const sample of sensitiveSamples) {
    assert.equal(containsSensitiveContent(sample), true, `应识别敏感内容: ${sample}`);
    assert.equal(selectImportantUserPrompt(`本会话禁止修改代码，${sample}`), '', `敏感输入不应保留: ${sample}`);
  }

  // 开发术语讨论绝不能被误杀
  const devTermConstraints = [
    '本会话禁止修改 token refresh 逻辑',
    '本会话不要动 cookie parser 模块',
    'Allow unit tests for token refresh module',
    '本会话禁止改动 password validation 单测',
    '协议 token: REVIEW_MODE 不要改',
    'Allow unit tests for basic layout',
    'Do not modify basic config',
    '本会话禁止修改 basic settings 组件',
    '本会话不要改 Basic authentication 逻辑',
    '本会话禁止修改 Bearer authorization 中间件',
    '本会话不要改 Bearer header 格式',
  ];
  for (const safeText of devTermConstraints) {
    assert.equal(containsSensitiveContent(safeText), false, `不应误杀开发术语: ${safeText}`);
    assert.ok(selectImportantUserPrompt(safeText).length > 0, `应保留开发术语约束: ${safeText}`);
  }

  // 抗回溯性能：长重复前缀必须线性耗时，不得退化为 O(N^2)
  const longPrefix = `${'a-'.repeat(6000)}x`;
  const t0 = performance.now();
  assert.equal(containsSensitiveContent(longPrefix), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `预期线性耗时 <50ms，实际 ${elapsedMs.toFixed(2)}ms`);

  // 逗号混合授权追问：仅保留高信号授权/约束子句，提案问句与假设问句仍排除
  assert.equal(
    selectImportantUserPrompt('本次任务放行单测，顺便说说为什么默认禁止单测'),
    '本次任务放行单测',
  );
  assert.equal(
    selectImportantUserPrompt('本次任务许可全面自动化测试，另外这个改动会影响主仓吗？'),
    '本次任务许可全面自动化测试',
  );
  assert.equal(selectImportantUserPrompt('本次任务放行单测，好吗？'), '');
  assert.equal(selectImportantUserPrompt('如果本次任务放行单测，会不会影响默认规则？'), '');

  assert.equal(containsSensitiveContent('本会话放行单测，不要修改业务仓库'), false);
  assert.equal(selectImportantUserPrompt('帮我看看今天天气怎么样'), '');
  assert.equal(selectImportantUserPrompt('为什么默认禁止提交测试文件？'), '');
  assert.match(
    selectImportantUserPrompt('你好。\n本会话禁止修改代码。\n记住以后优先核对路径。'),
    /本会话禁止修改代码。\n记住以后优先核对路径。/,
  );

  // sanitizeRecordedUserPrompts 清理 lastUserInput、闲聊与敏感记录
  const legacyState = {
    lastUserInput: `API_KEY=${secretToken}`,
    userPrompts: [
      { turnIndex: 1, text: `本会话禁止修改代码，API_KEY=${secretToken}` },
      { turnIndex: 2, text: '普通闲聊消息' },
      { turnIndex: 3, text: '本会话放行单测，不修改业务仓库' },
    ],
  };
  sanitizeRecordedUserPrompts(legacyState);
  assert.equal(legacyState.lastUserInput, undefined);
  assert.equal(legacyState.userPrompts[0].text, undefined);
  assert.equal(legacyState.userPrompts[1].text, undefined);
  assert.equal(legacyState.userPrompts[2].text, '本会话放行单测，不修改业务仓库');

  // transcript 提取与 session_constraints.md 均过滤敏感信息（含跨空行与连续标签），且明确边界优先于强纠偏
  const tmp = mkdtempSync(path.join(tmpdir(), 'hook-cg-sensitive-'));
  try {
    const transcriptPath = path.join(tmp, 'sensitive.jsonl');
    const artifactDir = path.join(tmp, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });

    const prompts = [
      `本会话禁止修改代码，API_KEY=${secretToken}`,
      '记住以后每次优先核对任务范围',
      '本会话禁止修改文件',
      '普通请求：看看状态',
      ...Array.from({ length: 10 }, (_, idx) => `最近普通请求 ${idx + 1}`),
    ];
    const lines = prompts.map((text, idx) => makeUserInputLine(`<USER_REQUEST>\n${text}\n</USER_REQUEST>`, idx + 1));
    lines.push(makeCheckpointLine(99));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const constraintsPath = path.join(artifactDir, 'session_constraints.md');
    writeFileSync(
      constraintsPath,
      [
        '- 本会话放行单测',
        `- Cookie: ${secretToken}`,
        '密码:',
        '',
        'MyActualSecretAfterBlankLine',
        'API_KEY:',
        '密码:',
        'MyActualSecretAfterChainedLabels',
        '-----BEGIN PRIVATE KEY-----',
        'PRIVATE_KEY_BODY_LINE',
        '-----END PRIVATE KEY-----',
        '- 禁止修改业务仓库',
      ].join('\n'),
      'utf8',
    );

    const constraints = readSessionConstraints(artifactDir);
    assert.match(constraints.content, /本会话放行单测/);
    assert.match(constraints.content, /禁止修改业务仓库/);
    assert.doesNotMatch(constraints.content, new RegExp(secretToken));
    assert.doesNotMatch(
      constraints.content,
      /MyActualSecretAfterBlankLine|MyActualSecretAfterChainedLabels|PRIVATE_KEY_BODY_LINE/,
    );

    const state = {};
    const res = evaluateCompactionGuard({ transcriptPath, artifactDirectoryPath: artifactDir }, state);
    assert.match(res.message, /本会话放行单测/);
    assert.match(res.message, /本会话禁止修改文件/);
    assert.match(res.message, /记住以后每次优先核对任务范围/);
    assert.ok(
      res.message.indexOf('本会话禁止修改文件') < res.message.indexOf('记住以后每次优先核对任务范围'),
      '明确边界约束应排在强纠偏之前',
    );
    assert.doesNotMatch(res.message, new RegExp(secretToken));
    assert.doesNotMatch(res.message, /普通请求/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractSessionStartMemoryIndex & evaluateCompactionGuard: 压缩后补注 claude-mem 开场索引并优先读取完整日志、跳过 superpowers 与敏感行', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'compaction-session-mem-'));
  try {
    const logsDir = path.join(tmp, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const fullTranscriptPath = path.join(logsDir, 'transcript_full.jsonl');
    const artifactDir = path.join(tmp, 'artifacts');
    mkdirSync(artifactDir, { recursive: true });

    const makeSessionStartLine = (body, step) =>
      JSON.stringify({
        step_index: step,
        source: 'SYSTEM_SDK',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: [
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
          '',
          '<SYSTEM_MESSAGE>',
          `The following system message was injected by a SessionStart hook:\n${body}`,
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      });

    const superpowersBody = '<EXTREMELY_IMPORTANT>\nusing-superpowers full text\n</EXTREMELY_IMPORTANT>';
    const compactMemoryBody = [
      'Access Claude-Mem Rules + Tools: ~/.claude-mem/RULES-AND-TOOLS.md',
      '### Dec 8, 2026',
      '1290 8:03a ⚖ chrome-devtools 截断版',
    ].join('\n');
    const secretVal = ['sk', 'projMemoryLeakTest123456'].join('-');
    const fullMemoryBody = [
      'Access Claude-Mem Rules + Tools: ~/.claude-mem/RULES-AND-TOOLS.md',
      '### Dec 8, 2026',
      '1290 8:03a ⚖ chrome-devtools MCP 超时自动清理并同步允许 Chrome 远程调试弹窗',
      `api_key: ${secretVal}`,
      '3912 9:34a ◆ 新增 CMS 多语言浏览器 API 导入发布运行时',
    ].join('\n');

    writeFileSync(
      transcriptPath,
      [
        makeUserInputLine('<USER_REQUEST>\n帮我查下页面\n</USER_REQUEST>', 0),
        makeSessionStartLine(superpowersBody, 1),
        makeSessionStartLine(compactMemoryBody, 2),
        JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      fullTranscriptPath,
      [
        makeUserInputLine('<USER_REQUEST>\n帮我查下页面\n</USER_REQUEST>', 0),
        makeSessionStartLine(superpowersBody, 1),
        makeSessionStartLine(fullMemoryBody, 2),
        JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 1. 优先命中同目录 transcript_full.jsonl，过滤敏感行且跳过 superpowers
    const extracted = extractSessionStartMemoryIndex(transcriptPath);
    assert.equal(extracted.sourcePath, fullTranscriptPath);
    assert.match(extracted.content, /chrome-devtools MCP 超时自动清理并同步允许/);
    assert.match(extracted.content, /3912 9:34a/);
    assert.doesNotMatch(extracted.content, /using-superpowers/);
    assert.doesNotMatch(extracted.content, new RegExp(secretVal));

    // 2. 即使没有 session_constraints.md 且没有早期挤出指令，压缩后也能补注记忆索引
    const state = {};
    const recovered = evaluateCompactionGuard({ transcriptPath, artifactDirectoryPath: artifactDir }, state);
    assert.match(recovered.message, /开场跨会话记忆索引/);
    assert.match(recovered.message, /1290 8:03a/);
    assert.doesNotMatch(recovered.message, /using-superpowers/);

    // 3. 超出 maxChars 预算时按行截断并附检索提示
    const truncated = extractSessionStartMemoryIndex(transcriptPath, { maxChars: 110 });
    assert.equal(truncated.truncated, true);
    assert.ok(truncated.content.length <= 110);
    assert.match(truncated.content, /已截断/);
    assert.ok(MAX_SESSION_MEMORY_CHARS >= 2000);

    // 4. 删除 transcript_full.jsonl 时回退到 transcript.jsonl
    rmSync(fullTranscriptPath, { force: true });
    const fallback = extractSessionStartMemoryIndex(transcriptPath);
    assert.equal(fallback.sourcePath, transcriptPath);
    assert.match(fallback.content, /截断版/);

    // 5. 合法索引正文含 superpowers:using-superpowers 历史标题、且前序非 CHECKPOINT 行含字面 "CHECKPOINT" 时不误杀
    const unwrappedSuperpowers = 'You have superpowers:using-superpowers enabled for this session.';
    const memoryWithSuperpowersTitle = [
      'Access Claude-Mem Rules + Tools: ~/.claude-mem/RULES-AND-TOOLS.md',
      '### Dec 18, 2026',
      '4001 10:00a ⚖ 修复 superpowers:using-superpowers 触发顺序与记忆检索边界',
    ].join('\n');
    writeFileSync(
      transcriptPath,
      [
        makeUserInputLine('<USER_REQUEST>\n讨论 "CHECKPOINT" 机制\n</USER_REQUEST>', 0),
        makeSessionStartLine(superpowersBody, 1),
        makeSessionStartLine(unwrappedSuperpowers, 2),
        makeSessionStartLine(memoryWithSuperpowersTitle, 3),
        JSON.stringify({ step_index: 4, type: 'CHECKPOINT', status: 'DONE' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const extractedWithTitle = extractSessionStartMemoryIndex(transcriptPath);
    assert.match(extractedWithTitle.content, /4001 10:00a/);
    assert.match(extractedWithTitle.content, /superpowers:using-superpowers/);
    assert.doesNotMatch(extractedWithTitle.content, /using-superpowers full text/);
    assert.doesNotMatch(extractedWithTitle.content, /You have superpowers:using-superpowers/);

    // 6. 仅存在开场记忆索引时，导语不误称会话约束与早期重要指令
    assert.match(recovered.message, /以下为开场跨会话记忆索引/);
    assert.doesNotMatch(recovered.message, /以下为会话约束与早期重要指令/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
