import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findUnsafeGitGrep, handleSafeGitGrep } from './safe-git-grep.mjs';

const HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'safe-git-grep.mjs');

function runHookCli(payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return res.stdout;
}

test('拦截裸 git grep、管道、命令替换、子 Shell 与选项覆盖陷阱', () => {
  const blockedCommands = [
    'git grep foo',
    'git grep -n -E "foo|bar" -- assets tests',
    'git -C /tmp/repo grep -n "Foo" assets/ | head -n 20',
    'ls -la && git grep -n "Enum(UIViewNames)"',
    'echo $(git grep -n -E "foo|bar" assets/)',
    'bash -c "git grep foo"',
    'bash -ce "git grep foo"',
    'bash -cl "git grep foo"',
    "sh -cu 'git grep foo'",
    'bash -c -- "git grep foo"',
    'bash -c -e "git grep foo"',
    'bash +o pipefail -c "git grep foo"',
    "zsh -lc 'cd /tmp && git grep -n \"foo\"'",
    "sh -c 'git grep -n \"foo\" -- assets/'",
    'git -P grep -n -E "foo|bar" assets/',
    'git -c grep.patternType=perl grep -n -E "foo|bar" assets/',
    'git grep -n -I -a "foo" assets/',
    'git grep -n -P -E "foo|bar" assets/',
    'C:\\Git\\bin\\git.exe grep -n "foo" assets/',
  ];

  for (const command of blockedCommands) {
    const res = handleSafeGitGrep({
      tool_name: 'Bash',
      tool_input: { command },
    });
    assert.equal(res?.hookSpecificOutput?.hookEventName, 'PreToolUse', `应拦截: ${command}`);
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `应返回 deny: ${command}`);
    assert.match(res?.hookSpecificOutput?.permissionDecisionReason ?? '', /内存保护拦截/);
  }
});

test('放行安全 git grep 与非 git grep 命令，且返回 null 绝不单独返回 allow', () => {
  const allowedCommands = [
    'git grep -I foo',
    'git grep -nIE "foo|bar" assets/',
    'git grep -P foo',
    'git grep --perl-regexp -n "foo|bar"',
    'git grep -F "Enum(UIViewNames)"',
    'git -c grep.patternType=perl grep -n -i "blindbox.*recharge"',
    'LC_ALL=C git grep foo',
    'env LC_CTYPE=POSIX git grep -n -E "foo|bar"',
    "git grep foo -- '*.ts'",
    'git grep -n "foo" -- "*.ts" "*.json"',
    'git grep -n "foo" -- ":(glob)assets/**/*.ts" ":!*.png"',
    'git grep --help',
    'rg foo',
    'git log --grep="fix" --oneline -n 10',
    'echo "不要直接执行 git grep foo"',
    "bash -c 'git grep -I foo'",
    "bash -ce 'git grep -I foo'",
    "bash +o pipefail -c 'git grep -I foo'",
    "zsh -lc 'LC_ALL=C git grep -n -E \"foo|bar\" assets/'",
    'C:\\Git\\bin\\git.exe grep -n "foo" -- src\\app.ts',
  ];

  for (const command of allowedCommands) {
    const res = handleSafeGitGrep({
      tool_name: 'Bash',
      tool_input: { command },
    });
    assert.equal(res, null, `预期放行返回 null 但被误拦: ${command}`);
  }
});

test('兼容多种 Shell 工具名、review_only 正常评估，且不误拦 apply_patch 等非 Shell 工具', () => {
  for (const toolName of ['Bash', 'exec_command', 'shell', 'shell_command', 'functions.exec_command']) {
    const res = handleSafeGitGrep({
      tool_name: toolName,
      tool_input: { command: 'git grep foo' },
      review_only: true,
    });
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny', `工具 ${toolName} 应拦截`);
  }

  assert.equal(
    handleSafeGitGrep({
      tool_name: 'apply_patch',
      tool_input: {
        command: '*** Begin Patch\n*** Update File: README.md\n+git grep foo\n*** End Patch',
      },
    }),
    null,
  );

  assert.equal(
    handleSafeGitGrep({
      tool_name: 'Write',
      tool_input: { file_path: 'README.md', content: 'git grep foo' },
    }),
    null,
  );

  assert.equal(findUnsafeGitGrep('rg foo'), null);
  assert.ok(findUnsafeGitGrep('git grep foo'));
});

test('CLI 进程级：违规输出 deny JSON，放行与非法 stdin 静默空 stdout', () => {
  const denyOut = runHookCli({
    tool_name: 'Bash',
    tool_input: { command: 'git grep foo' },
  });
  const parsed = JSON.parse(denyOut);
  assert.equal(parsed?.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(parsed?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(parsed?.hookSpecificOutput?.permissionDecisionReason ?? '', /内存保护拦截/);

  const allowOut = runHookCli({
    tool_name: 'Bash',
    tool_input: { command: 'git grep -I foo' },
  });
  assert.equal(allowOut, '', '放行时 stdout 必须为空，绝不输出 allow');

  for (const raw of ['', '{invalid', 'null', '[]']) {
    assert.equal(runHookCli(raw), '');
  }
});
