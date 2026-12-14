import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractPatchAddedCodeFiles,
  handleEnforcePlainComments,
} from './enforce-plain-comments.mjs';

const HOOK_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'enforce-plain-comments.mjs',
);

function runHookCli(payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return res.stdout;
}

function makePatchPayload(patchText, extra = {}) {
  return {
    tool_name: 'apply_patch',
    tool_input: { command: patchText },
    ...extra,
  };
}

test('extractPatchAddedCodeFiles: 正确拆分多文件与 hunk，并跳过非代码与排除路径', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: docs/guide.md',
    '+// 在途状态',
    '*** Update File: codex/hooks/enforce-plain-comments.mjs',
    '@@',
    '+// 在途状态',
    '*** Update File: antigravity/plugins/codex-migrated/hooks/sample.mjs',
    '@@',
    '+// 在途状态',
    '*** Update File: agent-tools/hooks/cf-codex-hook.mjs',
    '@@',
    '+// 在途状态',
    '*** Update File: src/foo.test.ts',
    '@@',
    '+// 在途状态',
    '*** Delete File: src/legacy.ts',
    '*** Update File: src/old.ts',
    '*** Move to: src/new.ts',
    '@@ function demo()',
    ' // 旧上下文行',
    '-const a = 1;',
    '+// 新白话注释',
    '+const a = 2;',
    '*** End Patch',
  ].join('\n');

  const files = extractPatchAddedCodeFiles(patch);
  assert.equal(files.length, 1);
  assert.equal(files[0].filePath, 'src/new.ts');
  assert.equal(files[0].hunks.length, 1);
  assert.match(files[0].addedContent, /新白话注释/);
});

test('apply_patch: 拦截 + 新增行里的黑话、无意义 @returns 与新增完整 JSDoc 超长首句', () => {
  for (const [line, label] of [
    ['// 记录在途动画', '在途'],
    ['// 统一收口状态', '收口'],
    ['// 回写原始缩放', '回写'],
    ['// 透传参数给子节点', '透传'],
    ['// 结束后回调逻辑层', '回调逻辑层'],
    ['// 启动缩收动画', '缩收'],
    ['// 等待节点落位', '落位'],
    ['// 提供核心抓手', '抓手/赋能'],
  ]) {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/Popup.ts',
      '@@',
      ' const a = 1;',
      `+${line}`,
      '*** End Patch',
    ].join('\n');
    const res = handleEnforcePlainComments(makePatchPayload(patch));
    assert.equal(res?.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `应拦截: ${line}`);
    assert.ok(
      res?.hookSpecificOutput?.permissionDecisionReason?.includes(label),
      `应说明命中规则 ${label}`,
    );
  }

  // @returns 无返回值拦截
  const returnsPatch = [
    '*** Begin Patch',
    '*** Add File: src/Dialog.ts',
    '+/**',
    '+ * 关闭弹窗。',
    '+ * @returns 无返回值',
    '+ */',
    '+export function close() {}',
    '*** End Patch',
  ].join('\n');
  const returnsRes = handleEnforcePlainComments(makePatchPayload(returnsPatch));
  assert.equal(returnsRes?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(returnsRes?.hookSpecificOutput?.permissionDecisionReason ?? '', /无意义 @returns/);

  // 分句和整句分别限制长度。
  for (const [summaryLine, expectedRule] of [
    [' * 启动弹窗关闭缩小动画结束后恢复关闭前缩放与最新分辨率适配。', /JSDoc 首句过长/],
    [
      ' * 先停止当前缩放动画，再恢复打开前的原始缩放值，然后刷新分辨率适配结果，最后把关闭状态通知给上层页面。',
      /JSDoc 首句偏长/,
    ],
  ]) {
    const jsdocPatch = [
      '*** Begin Patch',
      '*** Add File: src/Panel.ts',
      '+/**',
      `+${summaryLine}`,
      '+ */',
      '+export function run() {}',
      '*** End Patch',
    ].join('\n');
    const res = handleEnforcePlainComments(makePatchPayload(jsdocPatch));
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(res?.hookSpecificOutput?.permissionDecisionReason ?? '', expectedRule);
  }
});

test('长度合规的首句不会因为连接词数量被拒绝', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/Panel.ts',
    '+/** 对比本地与远端的目录及文件并列出修改项。 */',
    '+export function changes() {}',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(patch)), null);
});

test('apply_patch: 放行 - 删除行与空格上下文行里的旧黑话，以及局部修改的多行注释续行', () => {
  // 1. 删除行与上下文行里的旧黑话不拦截
  const contextAndDeletePatch = [
    '*** Begin Patch',
    '*** Update File: src/Popup.ts',
    '@@ function close()',
    ' // 上下文里的历史在途注释和收口逻辑',
    '-// 删除旧的回写注释',
    '+// 改为直白注释并更新时长',
    ' const duration = 80;',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(contextAndDeletePatch)), null);

  // 2. 局部修改多行注释续行（不含新增 /**）不误判为超长首句
  const continuationPatch = [
    '*** Begin Patch',
    '*** Update File: src/Popup.ts',
    '@@ class Popup',
    '  * 旧的补充说明。',
    '- * 待删除说明。',
    '+ * 当用户连续点击关闭按钮时，先停止正在播的缩小动画，再恢复关闭前的原始缩放值，避免窗口尺寸算错。',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(continuationPatch)), null);

  // 3. 上下文带历史 /** 首句，仅修改第二段白话细节行不误判为超长首句
  const contextJsdocPatch = [
    '*** Begin Patch',
    '*** Update File: src/Popup.ts',
    '@@ class Popup',
    ' /**',
    '  * 启动弹窗关闭缩小动画结束后恢复关闭前缩放与最新分辨率适配。',
    '- * 旧细节。',
    '+ * 当用户连续点击关闭按钮时，先停止正在播的缩小动画，再恢复关闭前的原始缩放值，避免窗口尺寸算错。',
    '  */',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(contextJsdocPatch)), null);

  // 4. 局部修改多行注释续行若包含黑话或无意义 @returns，仍精准拦截
  const badContinuationPatch = [
    '*** Begin Patch',
    '*** Update File: src/Popup.ts',
    '@@ class Popup',
    '  * 正常首句。',
    '+ * 记录在途动画并回写状态',
    '*** End Patch',
  ].join('\n');
  const badContRes = handleEnforcePlainComments(makePatchPayload(badContinuationPatch));
  assert.equal(badContRes?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(badContRes?.hookSpecificOutput?.permissionDecisionReason ?? '', /在途/);
});

test('放行合法“点击透传”、白话注释及跳过指定路径和文件类型', () => {
  const legalPatch = [
    '*** Begin Patch',
    '*** Add File: src/TouchLayer.ts',
    '+/**',
    '+ * 开启节点点击透传，允许下层按钮继续接收输入。',
    '+ * 也支持触摸透传、事件透传和输入透传。',
    '+ */',
    '+export function enablePassThrough() {}',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(legalPatch)), null);

  for (const skippedPath of [
    'codex/hooks/enforce-plain-comments.mjs',
    '/repo/codex/hooks/helper.mjs',
    'antigravity/plugins/codex-migrated/hooks/sample.mjs',
    'C:\\repo\\codex-migrated\\hooks\\sample.mjs',
    'agent-tools/hooks/cf-codex-hook.mjs',
    'src/foo.test.ts',
    'src/foo.spec.tsx',
    'docs/README.md',
  ]) {
    const patch = [
      '*** Begin Patch',
      `*** Add File: ${skippedPath}`,
      '+// 记录在途状态并收口回写',
      '*** End Patch',
    ].join('\n');
    assert.equal(
      handleEnforcePlainComments(makePatchPayload(patch)),
      null,
      `路径 ${skippedPath} 应跳过放行`,
    );
  }
});

test('兼容 Write / Edit 载荷（file_path + content / new_string / Replacement）', () => {
  // Write 拦截与放行
  const writeDeny = handleEnforcePlainComments({
    tool_name: 'Write',
    tool_input: {
      file_path: 'src/Popup.ts',
      content: '// 记录在途动画\nexport const x = 1;\n',
    },
  });
  assert.equal(writeDeny?.hookSpecificOutput?.permissionDecision, 'deny');

  const writeAllow = handleEnforcePlainComments({
    tool_name: 'Write',
    tool_input: {
      file_path: 'src/Popup.ts',
      content: '// 记录正在播的动画，允许点击透传\nexport const x = 1;\n',
    },
  });
  assert.equal(writeAllow, null);

  // Edit (old_string / new_string) 拦截与放行
  const editNewStringDeny = handleEnforcePlainComments({
    tool_name: 'Edit',
    tool_input: {
      file_path: 'src/Popup.ts',
      old_string: 'const a = 1;',
      new_string: 'const a = 2; // 统一收口状态',
    },
  });
  assert.equal(editNewStringDeny?.hookSpecificOutput?.permissionDecision, 'deny');

  const editNewStringAllowOld = handleEnforcePlainComments({
    tool_name: 'Edit',
    tool_input: {
      file_path: 'src/Popup.ts',
      old_string: '// 记录在途动画\nconst a = 1;',
      new_string: '// 记录在途动画\nconst a = 2;',
    },
  });
  assert.equal(editNewStringAllowOld, null);

  // Edit (Target / Replacement) 拦截与放行
  const editReplacementDeny = handleEnforcePlainComments({
    tool_name: 'Edit',
    tool_input: {
      file_path: 'C:\\repo\\src\\Popup.ts',
      Target: 'const b = 1;',
      Replacement: 'const b = 2; // 回写原始缩放',
    },
  });
  assert.equal(editReplacementDeny?.hookSpecificOutput?.permissionDecision, 'deny');

  // 非编辑类工具放行
  assert.equal(
    handleEnforcePlainComments({
      tool_name: 'Bash',
      tool_input: { command: 'echo "// 在途"' },
    }),
    null,
  );

  // 字符串、模板字符串和正则字面量内的 // 黑话不误报；超过 4 处违规汇总剩余数量；review_only 照常拦截
  const nonCommentPatch = [
    '*** Begin Patch',
    '*** Add File: src/Literals.ts',
    "+const url = 'https://example.com/在途';",
    '+const re = /https:\\/\\/example\\.com\\/回写/;',
    '+const tpl = `ok // 收口 ${value}`;',
    '*** End Patch',
  ].join('\n');
  assert.equal(handleEnforcePlainComments(makePatchPayload(nonCommentPatch)), null);

  const manyIssuesPatch = [
    '*** Begin Patch',
    '*** Update File: src/Many.ts',
    '@@',
    '+// 在途状态',
    '+// 缩收动画',
    '+// 节点落位',
    '+// 统一收口',
    '+// 回写基线',
    '*** End Patch',
  ].join('\n');
  const capped = handleEnforcePlainComments(
    makePatchPayload(manyIssuesPatch, { review_only: true }),
  );
  assert.equal(capped?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(capped?.hookSpecificOutput?.permissionDecisionReason ?? '', /其余 1 处/);

  // Update File 中新增完整 /** 超长首句同样拦截
  const updateJsdocPatch = [
    '*** Begin Patch',
    '*** Update File: src/Panel.ts',
    '@@',
    ' export class Panel {',
    '+  /**',
    '+   * 启动弹窗关闭缩小动画结束后恢复关闭前缩放与最新分辨率适配。',
    '+   */',
    '+  close() {}',
    ' }',
    '*** End Patch',
  ].join('\n');
  assert.equal(
    handleEnforcePlainComments(makePatchPayload(updateJsdocPatch))?.hookSpecificOutput
      ?.permissionDecision,
    'deny',
  );
});

test('CLI 进程级：违规输出 deny JSON，放行与异常 stdin 静默空 stdout', () => {
  const denyOut = runHookCli(
    makePatchPayload(
      '*** Begin Patch\n*** Add File: src/Popup.ts\n+// 记录在途动画\n*** End Patch',
    ),
  );
  const parsed = JSON.parse(denyOut);
  assert.equal(parsed?.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(parsed?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '', /在途/);

  const allowOut = runHookCli(
    makePatchPayload(
      '*** Begin Patch\n*** Add File: src/Popup.ts\n+// 记录正在播的动画\n*** End Patch',
    ),
  );
  assert.equal(allowOut, '', '放行时 stdout 必须为空');

  for (const raw of ['', '{invalid', 'null']) {
    assert.equal(runHookCli(raw), '');
  }
});
