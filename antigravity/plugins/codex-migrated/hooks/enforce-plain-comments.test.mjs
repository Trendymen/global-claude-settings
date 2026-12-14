import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractComments,
  handleEnforcePlainComments,
} from './enforce-plain-comments.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.join(__dirname, 'enforce-plain-comments.mjs');

function runHookCli(payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function makeWritePayload(filePath, content, toolName = 'write_file') {
  return {
    toolCall: {
      name: toolName,
      args: { Path: filePath, Content: content },
    },
  };
}

function makeEditPayload(filePath, target, replacement) {
  return {
    toolCall: {
      name: 'edit_file',
      args: { Path: filePath, Target: target, Replacement: replacement },
    },
  };
}

test('write_file: 拦截黑话、无意义 @returns 与过长 JSDoc 首句，放行白话与豁免项', () => {
  // 1. 各类黑话均拦截，且透传提示包含点击/触摸/事件/输入
  for (const [text, expectedLabel] of [
    ['// 记录在途动画', '在途'],
    ['// 启动缩收动画', '缩收'],
    ['// 等待节点落位', '落位'],
    ['// 统一收口状态', '收口'],
    ['// 回写原始缩放', '回写'],
    ['// 结束后回调逻辑层', '回调逻辑层'],
    ['// 透传配置给子节点', '透传'],
    ['// 提供核心抓手', '抓手/赋能'],
    ['// 为业务赋能', '抓手/赋能'],
  ]) {
    const res = handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', `${text}\nconst a = 1;\n`));
    assert.equal(res.decision, 'deny', `应拦截: ${text}`);
    assert.ok(res.reason.includes(expectedLabel), `应包含规则名 ${expectedLabel}: ${res.reason}`);
    if (expectedLabel === '透传') {
      assert.match(res.reason, /点击\/触摸\/事件\/输入透传除外/);
    }
  }

  // 2. Cocos 豁免透传、反引号内代码词与文件头元信息放行
  const allowedClean = [
    '/**',
    ' * @FileName 在途状态管理.ts',
    ' * @Author 落位测试',
    ' * @FilePath /repo/src/回写目录/Popup.ts',
    ' * 允许点击透传、触摸透传、事件透传和输入透传。',
    ' * 字段 `在途` 与 `回写` 用反引号包裹不误报。',
    ' */',
    'export class Popup {',
    '  /**',
    '   * 播放关闭缩小动画，结束后恢复缩放并通知上层。',
    '   * 记录正在播的关闭动画和关闭前缩放，避免中途打断后丢掉原始大小。',
    '   */',
    '  public close(): void {}',
    '  /**',
    '   * 合并并行任务并及时清理涉及的缓存。',
    '   * @returns 当前剩余任务数量',
    '   */',
    '  public count(): number { return 0; }',
    '}',
  ].join('\n');
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', allowedClean)),
    { decision: 'allow' },
  );

  // 3. 无意义 @returns 拦截
  for (const tag of [
    '@returns 无返回值',
    '@returns 无返回值。',
    '@returns void',
    '@returns {void}',
    '@return {void} 没有返回值。',
  ]) {
    const res = handleEnforcePlainComments(
      makeWritePayload('/repo/src/Popup.ts', `/**\n * 关闭弹窗。\n * ${tag}\n */\nfunction close() {}\n`),
    );
    assert.equal(res.decision, 'deny', `应拦截无意义标签: ${tag}`);
    assert.match(res.reason, /无意义 @returns/);
  }

  // 4. JSDoc 首句无停顿长句与总字数超限拦截；长度合规的首句不因连接词数量误拦
  const longClause = '/**\n * 启动弹窗关闭缩小动画结束后恢复关闭前缩放与最新分辨率适配。\n */\nfunction a() {}\n';
  assert.match(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', longClause)).reason ?? '',
    /JSDoc 首句过长/,
  );

  const stackedAllowed = '/**\n * 对比本地与远端的目录及文件并列出修改项。\n */\nfunction b() {}\n';
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', stackedAllowed)),
    { decision: 'allow' },
  );

  const longTotal =
    '/**\n * 先停止当前缩放动画，再恢复打开前的原始缩放值，然后刷新分辨率适配结果，最后把关闭状态通知给上层页面。\n */\nfunction c() {}\n';
  assert.match(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', longTotal)).reason ?? '',
    /JSDoc 首句偏长/,
  );

  // 5. 超过 4 处问题时仅展示前 4 条并汇总剩余数量
  const manyIssues = [
    '// 在途状态',
    '// 缩收动画',
    '// 节点落位',
    '// 统一收口',
    '// 回写基线',
  ].join('\n');
  const capped = handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', manyIssues));
  assert.equal(capped.decision, 'deny');
  assert.match(capped.reason, /其余 1 处请一并按同样标准精简/);
});

test('edit_file: 放行旧注释与局部细节续行，精准拦截新增黑话、片段末尾 @returns 与 Edits 数组', () => {
  // 1. 原文已有旧注释未改时放行
  const untouchedLegacy = makeEditPayload(
    '/repo/src/Popup.ts',
    '// 记录在途关闭动画\nconst duration = 50;',
    '// 记录在途关闭动画\nconst duration = 80;',
  );
  assert.deepEqual(handleEnforcePlainComments(untouchedLegacy), { decision: 'allow' });

  // 2. 局部修改 JSDoc 第二段细节行（无 /**）不误判为 JSDoc 首句
  const detailLineEdit = makeEditPayload(
    '/repo/src/Popup.ts',
    ' * 旧的补充说明。',
    ' * 当用户连续点击关闭按钮时，先停止正在播的缩小动画，再恢复关闭前的原始缩放值，避免窗口尺寸算错。',
  );
  assert.deepEqual(handleEnforcePlainComments(detailLineEdit), { decision: 'allow' });

  // 3. 局部修改普通 /* ... */ 块注释中间行放行
  const plainBlockEdit = makeEditPayload(
    '/repo/src/Popup.ts',
    ' * 旧说明',
    ' * 这里先检查节点是否已经销毁，再决定要不要继续把布局重新算一遍并更新显示位置。',
  );
  assert.deepEqual(handleEnforcePlainComments(plainBlockEdit), { decision: 'allow' });

  // 4. 局部片段含反引号、URL 或英文撇号时仍正常拦截黑话，不因 JS 词法吞行漏检
  for (const badFragment of [
    ' * 把 `foo` 的在途状态回写到缓存',
    ' * 记录在途动画，见 https://example.com/docs',
    " * Don't keep 在途 state here",
    ' * @returns 无返回值 */',
  ]) {
    const res = handleEnforcePlainComments(
      makeEditPayload('/repo/src/Popup.ts', ' * 旧注释', badFragment),
    );
    assert.equal(res.decision, 'deny', `片段应拦截: ${badFragment}`);
  }

  // 5. 片段以单独 */ 闭合后紧跟新代码注释也能抓到
  const closingThenCode = makeEditPayload(
    '/repo/src/Popup.ts',
    ' */\nconst a = 1;',
    ' */\nconst a = 2; // 记录在途状态',
  );
  assert.equal(handleEnforcePlainComments(closingThenCode).decision, 'deny');

  // 6. 代码区跨行乘法表达不误当成注释片段
  const multilineMul = makeEditPayload(
    '/repo/src/Calc.ts',
    'const total = base\n  * count;',
    'const total = base\n  * 在途数量;',
  );
  assert.deepEqual(handleEnforcePlainComments(multilineMul), { decision: 'allow' });

  const standaloneMul = makeEditPayload(
    '/repo/src/Calc.ts',
    '  * count;',
    '  * 在途数量;',
  );
  assert.deepEqual(handleEnforcePlainComments(standaloneMul), { decision: 'allow' });

  // 7. Edits 数组多段编辑检测
  const batchEdit = {
    toolCall: {
      name: 'edit_file',
      args: {
        Path: '/repo/src/Popup.ts',
        Edits: [
          { Target: 'const a = 1;', Replacement: 'const a = 2; // 正常白话注释' },
          { Target: 'const b = 1;', Replacement: 'const b = 2; // 结束后回调逻辑层' },
        ],
      },
    },
  };
  assert.equal(handleEnforcePlainComments(batchEdit).decision, 'deny');
});

test('extractComments & 词法边界: 正确处理 JSX 撇号、JSX 闭合标签、++ 除法、正则与模板字符串', () => {
  // 1. TSX 文本含英文撇号 + 下文字符串含 // 和黑话，不得跨行反转字符串状态误拦截
  const tsxApostrophe = [
    'export function Tip() {',
    "  return <p>Don't close</p>;",
    '}',
    "const api = 'https://example.com/在途查询';",
  ].join('\n');
  assert.equal(extractComments(tsxApostrophe).length, 0);
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Tip.tsx', tsxApostrophe)),
    { decision: 'allow' },
  );

  // 2. 转义续行字符串保持字符串状态不误判
  const escapedMultilineString = "const s = 'line1 \\\n // 在途状态';\n";
  assert.equal(extractComments(escapedMultilineString).length, 0);

  // 3. JSX 闭合标签与 Fragment 闭合标签后的同行注释正常拦截
  for (const jsxLine of [
    'const el = <div>hello</div>; // 记录在途关闭动画\n',
    'const frag = <>hello</>; // 记录在途关闭动画\n',
  ]) {
    const res = handleEnforcePlainComments(makeWritePayload('/repo/src/View.tsx', jsxLine));
    assert.equal(res.decision, 'deny', `JSX 同行注释应拦截: ${jsxLine}`);
  }

  // 4. 后缀 ++ / -- 后跟除法与同行注释不误当正则字面量
  for (const incDiv of [
    'const x = count++ / 2; // 记录在途状态\n',
    'const y = count-- / 2; // 回写基线\n',
  ]) {
    const res = handleEnforcePlainComments(makeWritePayload('/repo/src/Math.ts', incDiv));
    assert.equal(res.decision, 'deny', `自增/自减除法同行注释应拦截: ${incDiv}`);
  }

  // 5. 真实正则字面量内的 // 与黑话不误报
  const regexCode = [
    'const re = /https:\\/\\/example\\.com\\/在途/;',
    'function check() { return /回写|缩收/g; }',
  ].join('\n');
  assert.equal(extractComments(regexCode).length, 0);
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Regex.ts', regexCode)),
    { decision: 'allow' },
  );

  // 6. 模板字符串字面量部分跳过，插值与后续真实注释正常检测
  const tplClean = 'const msg = `https://example.com/在途 ${value}`;\n';
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Tpl.ts', tplClean)),
    { decision: 'allow' },
  );
  const tplBadInside = 'const msg = `ok ${/* 记录在途状态 */ value}`;\n';
  assert.equal(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Tpl.ts', tplBadInside)).decision,
    'deny',
  );
});

test('路径跳过、Windows 反斜杠路径与入参口径一致性', () => {
  // 非代码文件跳过
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/docs/guide.md', '// 记录在途动画')),
    { decision: 'allow' },
  );
  // 插件 hooks、Codex hooks、agent-tools hooks 与测试文件跳过（含 Windows 反斜杠）
  for (const skippedPath of [
    'C:\\repo\\codex-migrated\\hooks\\sample.mjs',
    '/repo/codex/hooks/enforce-plain-comments.mjs',
    'C:\\repo\\codex\\hooks\\sample.mjs',
    '/repo/agent-tools/hooks/sample.mjs',
    'C:\\repo\\src\\Popup.test.ts',
    '/repo/src/Popup.spec.tsx',
  ]) {
    assert.deepEqual(
      handleEnforcePlainComments(makeWritePayload(skippedPath, '// 记录在途动画')),
      { decision: 'allow' },
      `预期跳过路径: ${skippedPath}`,
    );
  }
  // Windows 普通代码文件正常拦截
  assert.equal(
    handleEnforcePlainComments(makeWritePayload('C:\\repo\\src\\Popup.ts', '// 记录在途动画')).decision,
    'deny',
  );
  // 非 edit_file / write_file 工具放行
  assert.deepEqual(
    handleEnforcePlainComments(makeWritePayload('/repo/src/Popup.ts', '// 记录在途动画', 'read_file')),
    { decision: 'allow' },
  );
  // 与 extractToolPaths 一致：顶层非规范 input.args 不走旁路
  assert.deepEqual(
    handleEnforcePlainComments({
      toolName: 'write_file',
      args: { Path: '/repo/src/Popup.ts', Content: '// 记录在途动画' },
    }),
    { decision: 'allow' },
  );
});

test('CLI 进程级端到端：空与非法 stdin fail-open 放行，合规与违规 payload 按预期响应', () => {
  for (const raw of ['', '{not valid json', 'null', '[]']) {
    assert.deepEqual(runHookCli(raw), { decision: 'allow' });
  }

  const denied = runHookCli(makeWritePayload('/repo/src/Popup.ts', '// 记录在途关闭动画\n'));
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /在途/);

  const allowed = runHookCli(makeWritePayload('/repo/src/Popup.ts', '// 记录正在播的关闭动画\n'));
  assert.deepEqual(allowed, { decision: 'allow' });
});
