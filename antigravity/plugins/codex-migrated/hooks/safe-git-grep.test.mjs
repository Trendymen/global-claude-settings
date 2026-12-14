import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleSafeGitGrep } from './safe-git-grep.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.join(__dirname, 'safe-git-grep.mjs');

function runHook(commandLine, toolName = 'run_command') {
  const payload = {
    toolCall: {
      name: toolName,
      args: { CommandLine: commandLine },
    },
  };
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('拦截全仓或目录范围内未加 -I/-P/-F 的 git grep', () => {
  const cases = [
    'git grep -n -i "blindbox.*recharge\\|recharge.*blindbox\\|BlindBoxRecharge"',
    'git grep -n -E "e9b21bab-7fe0|8d01db92-f5a7" -- assets tests',
    'git grep -n "Foo" assets/GameMain/',
    'git -C /tmp/repo grep -n -E "foo|bar" -- assets/GameMain/ assets/Framework/ | head -n 50',
    'ls -la && git grep -n "Enum(UIViewNames)"',
    'git grep -n -e "foo" -e "bar"',
    'git grep -n "foo" -- ":!*.png"',
    'echo $(git grep -n -E "foo|bar" assets/)',
  ];

  for (const cmd of cases) {
    const res = runHook(cmd);
    assert.equal(res.decision, 'deny', `预期拦截但被放行: ${cmd}`);
    assert.match(res.reason, /内存保护拦截/);
  }
});

test('正确处理选项覆盖陷阱：git -P、grep.patternType=perl + -E、-I + -a、-P + -E 均拦截', () => {
  const cases = [
    'git -P grep -n -E "foo|bar" assets/',
    'git -c grep.patternType=perl grep -n -E "foo|bar" assets/',
    'git grep -n -I -a "foo" assets/',
    'git grep -n -P -E "foo|bar" assets/',
  ];

  for (const cmd of cases) {
    const res = runHook(cmd);
    assert.equal(res.decision, 'deny', `预期拦截选项覆盖陷阱但被放行: ${cmd}`);
  }
});

test('放行带 -I、-P、-F、LC_ALL=C 或限定纯文本文件/扩展名的安全 git grep', () => {
  const cases = [
    'git grep -I -n -E "foo|bar" -- assets tests',
    'git grep -nIE "foo|bar" assets/',
    'git grep -n -P "foo|bar"',
    'git grep --perl-regexp -n "foo|bar"',
    'git grep -n -F "Enum(UIViewNames)"',
    'git -c grep.patternType=perl grep -n -i "blindbox.*recharge"',
    'LC_ALL=C git grep -n -E "foo|bar" assets/',
    'env LC_CTYPE=POSIX git grep -n -E "foo|bar"',
    'git grep -n "UIViewNames\\." assets/GameMain/UI/UIViewIds.ts | head -n 5',
    'git grep -n "UIViewNames\\." 2>&1 assets/GameMain/UI/UIViewIds.ts',
    'git grep -n "UIViewNames\\." assets/GameMain/UI/UIViewIds.ts 2>/dev/null',
    'git grep -n "foo" -- "*.ts" "*.json"',
    'git grep -n "foo" -- ":(glob)assets/**/*.ts" ":!*.png"',
    'git grep -n -e "foo" -- tests/a.test.ts src/b.ts',
    'git grep --help',
  ];

  for (const cmd of cases) {
    const res = runHook(cmd);
    assert.deepEqual(res, { decision: 'allow' }, `预期放行但被误杀: ${cmd}`);
  }
});

test('不误伤普通命令、引号文本、git 非 grep 子命令与其他工具', () => {
  const cases = [
    'rg -n -i "blindbox.*recharge" assets/',
    'git log --grep="fix" --oneline -n 10',
    'echo "不要直接执行 git grep -E"',
    "rg -n 'git grep -E' docs/",
    'git status --short && git diff --stat',
  ];

  for (const cmd of cases) {
    const res = runHook(cmd);
    assert.deepEqual(res, { decision: 'allow' }, `预期不误伤但被拦截: ${cmd}`);
  }

  assert.deepEqual(
    handleSafeGitGrep({
      toolCall: {
        name: 'write_file',
        args: { Content: 'git grep -E "foo"' },
      },
    }),
    { decision: 'allow' },
  );
});

test('拦截 bash/zsh -c 子 Shell 包装与 Windows 反斜杠 git.exe 调用，同时放行其安全参数形态', () => {
  const blocked = [
    "bash -c 'git grep -n -E \"foo|bar\" assets/'",
    'bash -ce "git grep -n -E \'foo|bar\' assets/"',
    'bash -cl "git grep foo"',
    "sh -cu 'git grep foo'",
    'bash -c -- "git grep -n -E \'foo|bar\' assets/"',
    'bash -c -e "git grep -n -E \'foo|bar\' assets/"',
    'bash +e -c "git grep -n -E \'foo|bar\' assets/"',
    'bash +o pipefail -c "git grep foo"',
    "zsh -lc 'cd /tmp && git grep -n \"foo\"'",
    "sh -c 'git grep -n \"foo\" -- assets/'",
    'C:\\Git\\bin\\git.exe grep -n "foo" assets/',
  ];
  for (const cmd of blocked) {
    const res = runHook(cmd);
    assert.equal(res.decision, 'deny', `预期拦截但被放行: ${cmd}`);
  }

  const allowed = [
    "bash -c 'git grep -I -n -E \"foo|bar\" assets/'",
    "bash -ce 'git grep -I foo'",
    "bash +e -c 'git grep -I foo'",
    "bash +o pipefail -c 'git grep -I foo'",
    "zsh -lc 'LC_ALL=C git grep -n -E \"foo|bar\" assets/'",
    "bash -c 'echo \"不要直接执行 git grep -E\"'",
    'C:\\Git\\bin\\git.exe grep -n "foo" -- src\\app.ts',
  ];
  for (const cmd of allowed) {
    const res = runHook(cmd);
    assert.deepEqual(res, { decision: 'allow' }, `预期放行但被误杀: ${cmd}`);
  }
});
