import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AuditRulesUsageError,
  DEFAULT_RULE_SIZE_WARNINGS,
  auditRepositoryRules,
  parseAuditRulesCliArgs,
  runAuditRulesCli,
} from '../scripts/audit-rules.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'audit-rules.mjs');

function makeIo() {
  const lines = [];
  const errors = [];
  return {
    lines,
    errors,
    log: (line) => lines.push(String(line)),
    error: (line) => errors.push(String(line)),
  };
}

function makeRepoFixture() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-rules-test-'));
  for (const dir of ['shared', 'codex', 'antigravity']) {
    fs.cpSync(path.join(REPO_ROOT, dir), path.join(tmpRoot, dir), { recursive: true });
  }
  fs.cpSync(path.join(REPO_ROOT, 'parity-sync.json'), path.join(tmpRoot, 'parity-sync.json'));
  return tmpRoot;
}

test('parseAuditRulesCliArgs 校验合法参数、--help 独立性与非法参数退出码 2', () => {
  assert.deepEqual(parseAuditRulesCliArgs([]), { help: false, json: false, strict: false });
  assert.deepEqual(parseAuditRulesCliArgs(['--json', '--strict']), { help: false, json: true, strict: true });
  assert.deepEqual(parseAuditRulesCliArgs(['--help']), { help: true, json: false, strict: false });

  assert.throws(() => parseAuditRulesCliArgs(['--help', '--json']), AuditRulesUsageError);
  assert.throws(() => parseAuditRulesCliArgs(['--json', '--json']), AuditRulesUsageError);
  assert.throws(() => parseAuditRulesCliArgs(['--unknown']), AuditRulesUsageError);
});

test('Codex 规则按 375 行、38000 字节预警', () => {
  assert.deepEqual(DEFAULT_RULE_SIZE_WARNINGS.files['codex/AGENTS.md'], { warnLines: 375, warnBytes: 38000 });
});

test('auditRepositoryRules 在真实仓库上 0 error 通过并输出结构化指标', () => {
  const report = auditRepositoryRules({ repoRoot: REPO_ROOT });
  assert.equal(report.ok, true, JSON.stringify(report.findings, null, 2));
  assert.equal(report.summary.error, 0);
  assert.ok(report.metrics.ruleFiles.length >= 5);
  assert.equal(report.metrics.skills.selfManaged, 3);
  assert.equal(report.metrics.skills.external, 11);
  assert.equal(report.metrics.hooks.codexRegistered, 7);
  assert.equal(report.summary.warn, 0);
  assert.equal(report.metrics.hooks.antigravityRegistered, 7);

  const parityInfo = report.findings.find((f) => f.severity === 'info' && f.ruleId === 'hook-parity-info');
  assert.ok(parityInfo, '应输出单端独占 Hook 信息');
  assert.match(parityInfo.message, /仅 Antigravity: \[enforce-chinese-ui\.mjs\]/);
  assert.match(parityInfo.message, /仅 Codex: \[subagent-review-tracker\.mjs\]/);

  const ledgerInfo = report.findings.find((f) => f.severity === 'info' && f.ruleId === 'parity-ledger-info');
  assert.ok(ledgerInfo, '应输出双端同步账本通过信息');

  // 确认 Antigravity 常驻合计纳入 GEMINI.md、agents-rules 与两个插件 always_on 规则，不含 codex/AGENTS.md
  const agAlwaysOnFiles = report.metrics.ruleFiles.filter((item) => item.alwaysOn).map((item) => item.file);
  assert.deepEqual(agAlwaysOnFiles, [
    'antigravity/plugins/codex-migrated/rules/codex-core.md',
    'antigravity/plugins/codex-migrated/rules/codex-superpowers.md',
    'antigravity/GEMINI.md',
    'antigravity/agents-rules/claude-mem-context.md',
  ]);
  const expectedLines = report.metrics.ruleFiles
    .filter((item) => item.alwaysOn)
    .reduce((sum, item) => sum + item.lines, 0);
  const expectedBytes = report.metrics.ruleFiles
    .filter((item) => item.alwaysOn)
    .reduce((sum, item) => sum + item.bytes, 0);
  assert.equal(report.metrics.alwaysOnTotals.lines, expectedLines);
  assert.equal(report.metrics.alwaysOnTotals.bytes, expectedBytes);

  // CLI 进程级校验（含 --json 输出）
  const res = spawnSync(process.execPath, [AUDIT_SCRIPT, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.error, 0);
});

test('auditRepositoryRules 拦截禁用编辑工具名、孤儿 Hook 脚本与缺失 Skill 引用', () => {
  const tmpRepo = makeRepoFixture();
  try {
    // 1. 注入已否决的 IDE 编辑工具名
    const hooksPath = path.join(tmpRepo, 'antigravity', 'plugins', 'codex-migrated', 'hooks.json');
    const hooksObj = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    hooksObj['codex-migrated-post-tool-tracker'].PostToolUse[0].matcher =
      'edit_file|write_file|replace_file_content|invoke_subagent|send_message';
    fs.writeFileSync(hooksPath, JSON.stringify(hooksObj, null, 2));

    // 2. 写入未注册的孤儿 Codex hook 脚本
    fs.writeFileSync(path.join(tmpRepo, 'codex', 'hooks', 'orphan-hook.mjs'), '#!/usr/bin/env node\n');

    // 3. 在规则中写入未注册 skill 引用与自维护 skill 死链子路径
    const corePath = path.join(tmpRepo, 'antigravity', 'plugins', 'codex-migrated', 'rules', 'codex-core.md');
    fs.appendFileSync(
      corePath,
      '\n参考 `{{HOME}}/.agents/skills/nonexistent-skill/SKILL.md` 与 `{{HOME}}/.agents/skills/requesting-code-review/references/missing.md`。\n',
    );

    const report = auditRepositoryRules({ repoRoot: tmpRepo });
    assert.equal(report.ok, false);
    const ids = new Set(report.findings.filter((f) => f.severity === 'error').map((f) => f.ruleId));
    assert.ok(ids.has('forbidden-edit-tool-matcher'), `缺少 forbidden-edit-tool-matcher: ${[...ids]}`);
    assert.ok(ids.has('post-tool-matcher-mismatch'), `缺少 post-tool-matcher-mismatch: ${[...ids]}`);
    assert.ok(ids.has('codex-hook-orphan'), `缺少 codex-hook-orphan: ${[...ids]}`);
    assert.ok(ids.has('skill-ref-missing'), `缺少 skill-ref-missing: ${[...ids]}`);
    assert.ok(ids.has('skill-subpath-missing'), `缺少 skill-subpath-missing: ${[...ids]}`);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('auditRepositoryRules 拦截白名单漂移、敏感键入库、双端角色失衡与规则文件缺失，体量增长仅 WARN 不报 error', () => {
  const tmpRepo = makeRepoFixture();
  try {
    // 0a. 给 codex/AGENTS.md 大幅追加行数只触发 warn（rule-size-warning），不报 error，默认退出码仍为 0
    const longRepo = makeRepoFixture();
    try {
      fs.appendFileSync(path.join(longRepo, 'codex', 'AGENTS.md'), '\n# extra line'.repeat(500));
      const longReport = auditRepositoryRules({ repoRoot: longRepo });
      assert.equal(longReport.ok, true);
      assert.equal(longReport.summary.error, 0);
      assert.ok(longReport.summary.warn >= 1);
      assert.ok(longReport.findings.some((f) => f.severity === 'warn' && f.ruleId === 'rule-size-warning'));
      assert.equal(runAuditRulesCli({ argv: [], repoRoot: longRepo, io: makeIo() }), 0);
      assert.equal(runAuditRulesCli({ argv: ['--strict'], repoRoot: longRepo, io: makeIo() }), 1);
    } finally {
      fs.rmSync(longRepo, { recursive: true, force: true });
    }

    // 0b. 给 GEMINI.md 追加内容推动 Antigravity 常驻合计超线，只报 rule-size-warning + always-on-size-warning
    const geminiRepo = makeRepoFixture();
    try {
      const alwaysOnWarnLines = DEFAULT_RULE_SIZE_WARNINGS.antigravityAlwaysOnTotal.warnLines;
      fs.appendFileSync(path.join(geminiRepo, 'antigravity', 'GEMINI.md'), '\n- extra'.repeat(alwaysOnWarnLines + 1));
      const geminiReport = auditRepositoryRules({ repoRoot: geminiRepo });
      assert.equal(geminiReport.ok, true);
      assert.equal(geminiReport.summary.error, 0);
      assert.ok(
        geminiReport.findings.some(
          (f) => f.severity === 'warn' && f.ruleId === 'rule-size-warning' && f.file === 'antigravity/GEMINI.md',
        ),
      );
      assert.ok(geminiReport.findings.some((f) => f.severity === 'warn' && f.ruleId === 'always-on-size-warning'));
    } finally {
      fs.rmSync(geminiRepo, { recursive: true, force: true });
    }

    // 0c. codex-core.md 字节数超过 22,000 B（低于 Antigravity 24,000 B 截断上限且行数未超 240）提前触发 WARN
    const coreBytesRepo = makeRepoFixture();
    try {
      const corePath = path.join(coreBytesRepo, 'antigravity', 'plugins', 'codex-migrated', 'rules', 'codex-core.md');
      const coreWarnBytes =
        DEFAULT_RULE_SIZE_WARNINGS.files['antigravity/plugins/codex-migrated/rules/codex-core.md'].warnBytes;
      const corePadBytes = Math.max(64, coreWarnBytes - fs.statSync(corePath).size + 64);
      fs.appendFileSync(corePath, `\n<!-- ${'x'.repeat(corePadBytes)} -->\n`);
      const coreReport = auditRepositoryRules({ repoRoot: coreBytesRepo });
      assert.equal(coreReport.ok, true);
      assert.equal(coreReport.summary.error, 0);
      assert.ok(
        coreReport.findings.some(
          (f) =>
            f.severity === 'warn' &&
            f.ruleId === 'rule-size-warning' &&
            f.file === 'antigravity/plugins/codex-migrated/rules/codex-core.md',
        ),
      );
    } finally {
      fs.rmSync(coreBytesRepo, { recursive: true, force: true });
    }

    // 1. config.template.json 多出未入白名单的键
    const cfgPath = path.join(tmpRepo, 'antigravity', 'config.template.json');
    const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgObj.userSettings.unlistedFlag = true;
    fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2));

    // 2. settings.template.json 误入敏感键
    const memPath = path.join(tmpRepo, 'antigravity', 'claude-mem', 'settings.template.json');
    const memObj = JSON.parse(fs.readFileSync(memPath, 'utf8'));
    memObj.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = 'dummy';
    fs.writeFileSync(memPath, JSON.stringify(memObj, null, 2));

    // 3. 移除 Antigravity 侧 reviewer 角色制造双端失衡
    fs.unlinkSync(path.join(tmpRepo, 'antigravity', 'plugins', 'codex-migrated', 'agents', 'reviewer.md'));

    // 4. 删除受管规则文件触发缺失错误
    fs.unlinkSync(path.join(tmpRepo, 'antigravity', 'GEMINI.md'));

    // 5. 移除 codex/AGENTS.md 中的会话级授权与边界持久化主题触发双端主题缺失
    const codexAgentsPath = path.join(tmpRepo, 'codex', 'AGENTS.md');
    fs.writeFileSync(
      codexAgentsPath,
      fs.readFileSync(codexAgentsPath, 'utf8').replaceAll('会话级授权与边界持久化', '已移除主题'),
    );

    // 6. 移除 codex/config.toml 的受控键与受控 MCP 触发单向白名单缺失错误
    const codexCfgPath = path.join(tmpRepo, 'codex', 'config.toml');
    const brokenWhitelistToml = fs
      .readFileSync(codexCfgPath, 'utf8')
      .replace(/^hide_rate_limit_model_nudge\s*=.*$/m, '')
      .replace(/\[mcp_servers\.ben-cocos-mcp\][\s\S]*?(?=\n\[|$)/, '');
    fs.writeFileSync(codexCfgPath, brokenWhitelistToml);

    const report = auditRepositoryRules({ repoRoot: tmpRepo });
    assert.equal(report.ok, false);
    const ids = new Set(report.findings.filter((f) => f.severity === 'error').map((f) => f.ruleId));
    assert.ok(ids.has('config-whitelist-drift'));
    assert.ok(ids.has('claude-mem-secret-key'));
    assert.ok(ids.has('claude-mem-whitelist-drift'));
    assert.ok(ids.has('agent-role-parity-mismatch'));
    assert.ok(ids.has('rule-file-missing'));
    assert.ok(ids.has('rule-topic-parity-mismatch'));
    assert.ok(
      report.findings.some(
        (f) => f.ruleId === 'rule-topic-parity-mismatch' && f.message.includes('会话级授权与边界持久化'),
      ),
      '缺少 session-constraints 双端主题缺失报错',
    );
    assert.ok(ids.has('codex-config-whitelist-missing'), `缺少 codex-config-whitelist-missing: ${[...ids]}`);

    // 7. codex/config.toml 单向存在性检查允许非受控默认段，语法损坏或误用 timeoutSec 时报错
    const extraTableRepo = makeRepoFixture();
    try {
      const extraCfgPath = path.join(extraTableRepo, 'codex', 'config.toml');
      const originalToml = fs.readFileSync(extraCfgPath, 'utf8');
      fs.appendFileSync(extraCfgPath, '\n# timeoutSec = 5\n[custom_unmanaged_defaults]\nfoo = "bar"\n');
      const extraReport = auditRepositoryRules({ repoRoot: extraTableRepo });
      assert.equal(extraReport.ok, true, JSON.stringify(extraReport.findings, null, 2));

      // 非注释行使用旧键名 timeoutSec 必须拦截
      const withDeprecatedTimeout = originalToml.replace(/^timeout\s*=\s*(\d+)/m, 'timeoutSec = $1');
      assert.notEqual(withDeprecatedTimeout, originalToml, '模板应使用 timeout 键名');
      fs.writeFileSync(extraCfgPath, withDeprecatedTimeout);
      const deprecatedTimeoutReport = auditRepositoryRules({ repoRoot: extraTableRepo });
      assert.equal(deprecatedTimeoutReport.ok, false);
      assert.ok(
        deprecatedTimeoutReport.findings.some(
          (f) => f.severity === 'error' && f.ruleId === 'codex-hook-deprecated-timeout-key',
        ),
        `缺少 codex-hook-deprecated-timeout-key: ${JSON.stringify(deprecatedTimeoutReport.findings)}`,
      );

      fs.writeFileSync(extraCfgPath, `${originalToml}\n[unclosed\n`);
      const invalidReport = auditRepositoryRules({ repoRoot: extraTableRepo });
      assert.equal(invalidReport.ok, false);
      assert.ok(
        invalidReport.findings.some((f) => f.severity === 'error' && f.ruleId === 'codex-config-invalid-toml'),
      );
    } finally {
      fs.rmSync(extraTableRepo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('runAuditRulesCli 在真实仓库上 --strict 返回 0，--help 返回 0，非法参数返回退出码 2', () => {
  const strictIo = makeIo();
  const strictCode = runAuditRulesCli({
    argv: ['--strict'],
    repoRoot: REPO_ROOT,
    io: strictIo,
  });
  assert.equal(strictCode, 0);
  assert.match(strictIo.lines.join('\n'), /error=0, warn=0/);

  const helpIo = makeIo();
  assert.equal(runAuditRulesCli({ argv: ['--help'], repoRoot: REPO_ROOT, io: helpIo }), 0);
  assert.match(helpIo.lines.join('\n'), /Usage:/);

  const badIo = makeIo();
  assert.equal(runAuditRulesCli({ argv: ['--bad'], repoRoot: REPO_ROOT, io: badIo }), 2);
  assert.match(badIo.errors.join('\n'), /未知参数/);
});

test('auditRepositoryRules 拦截损坏的 parity-sync.json 账本，且非空 deferred 与真实仓未同步增量均不报 warn/error', () => {
  const tmpRepo = makeRepoFixture();
  try {
    const ledgerPath = path.join(tmpRepo, 'parity-sync.json');
    const originalLedger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));

    // 1. 写入非空 deferred，静态体检（无 .git）与传入健康 runGit 时均不报 error 或 warn
    const withDeferred = structuredClone(originalLedger);
    const hooksTrack = withDeferred.tracks.find((track) => track.id === 'hooks');
    assert.ok(hooksTrack, '账本应包含 hooks 轨道');
    hooksTrack.directions.antigravityToCodex.deferred = [
      { sha: hooksTrack.directions.antigravityToCodex.watermarkCommit, note: '等待后续版本评估' },
    ];
    fs.writeFileSync(ledgerPath, `${JSON.stringify(withDeferred, null, 2)}\n`, 'utf8');

    const noGitReport = auditRepositoryRules({ repoRoot: tmpRepo });
    assert.equal(noGitReport.ok, true, JSON.stringify(noGitReport.findings, null, 2));
    assert.equal(noGitReport.summary.error, 0);
    assert.equal(noGitReport.summary.warn, 0);
    assert.ok(
      noGitReport.findings.some((f) => f.severity === 'info' && f.ruleId === 'parity-git-skipped-no-repo'),
    );

    const healthyRunGit = (args) => {
      if (args.includes('--is-shallow-repository')) return { status: 0, stdout: 'false\n', stderr: '' };
      if (args.includes('cat-file')) return { status: 0, stdout: '', stderr: '' };
      if (args.includes('--is-ancestor')) return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const mockedGitReport = auditRepositoryRules({ repoRoot: tmpRepo, runGit: healthyRunGit });
    assert.equal(mockedGitReport.ok, true, JSON.stringify(mockedGitReport.findings, null, 2));
    assert.equal(mockedGitReport.summary.error, 0);
    assert.equal(mockedGitReport.summary.warn, 0);
    assert.ok(
      mockedGitReport.findings.some((f) => f.severity === 'info' && f.ruleId === 'parity-ledger-info'),
    );
    assert.equal(
      runAuditRulesCli({ argv: ['--strict'], repoRoot: tmpRepo, io: makeIo(), runGit: healthyRunGit }),
      0,
    );

    // 注入非祖先提交的 runGit，验证 runAuditRulesCli 正确透传 runGit 并返回失败
    const badAncestorRunGit = (args) => {
      if (args.includes('--is-shallow-repository')) return { status: 0, stdout: 'false\n', stderr: '' };
      if (args.includes('cat-file')) return { status: 0, stdout: '', stderr: '' };
      if (args.includes('--is-ancestor')) return { status: 1, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    const badAncestorReport = auditRepositoryRules({ repoRoot: tmpRepo, runGit: badAncestorRunGit });
    assert.equal(badAncestorReport.ok, false);
    assert.ok(
      badAncestorReport.findings.some((f) => f.severity === 'error' && f.ruleId === 'parity-git-not-ancestor'),
    );
    assert.equal(
      runAuditRulesCli({ argv: ['--strict'], repoRoot: tmpRepo, io: makeIo(), runGit: badAncestorRunGit }),
      1,
    );

    // 2. 篡改账本加入未知键，必须报 parity-* 错误
    const unknownKeyLedger = structuredClone(originalLedger);
    unknownKeyLedger.unexpectedKey = true;
    fs.writeFileSync(ledgerPath, `${JSON.stringify(unknownKeyLedger, null, 2)}\n`, 'utf8');
    const unknownKeyReport = auditRepositoryRules({ repoRoot: tmpRepo });
    assert.equal(unknownKeyReport.ok, false);
    assert.ok(
      unknownKeyReport.findings.some((f) => f.severity === 'error' && f.ruleId.startsWith('parity-')),
      `应包含 parity-* 错误: ${JSON.stringify(unknownKeyReport.findings)}`,
    );

    // 3. 篡改账本写入非法路径，必须报 parity-* 错误
    const badPathLedger = structuredClone(originalLedger);
    badPathLedger.tracks[0].codexPaths.push('../outside-repo.mjs');
    fs.writeFileSync(ledgerPath, `${JSON.stringify(badPathLedger, null, 2)}\n`, 'utf8');
    const badPathReport = auditRepositoryRules({ repoRoot: tmpRepo });
    assert.equal(badPathReport.ok, false);
    assert.ok(
      badPathReport.findings.some((f) => f.severity === 'error' && f.ruleId.startsWith('parity-')),
      `应包含 parity-* 错误: ${JSON.stringify(badPathReport.findings)}`,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
