import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CliUsageError, parseCliArgs } from '../src/install-core.mjs';
import { runCliAsync, runInstall } from '../src/install.mjs';
import { runDoctor, splitCommandTokens } from '../src/doctor.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = process.platform === 'win32' ? 'win32' : 'darwin';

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

function startLoopbackServer() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.end());
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function createFakeBin(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, '#!/usr/bin/env node\n', { mode: 0o755 });
  return filePath;
}

test('parseCliArgs 支持 --doctor 与 --json，并拦截全部互斥参数组合', () => {
  assert.deepEqual(parseCliArgs(['--doctor']), {
    mode: 'doctor',
    target: 'all',
    dryRun: false,
    noOverwrite: false,
  });
  assert.deepEqual(parseCliArgs(['--doctor', '--target', 'codex', '--json']), {
    mode: 'doctor',
    target: 'codex',
    dryRun: false,
    noOverwrite: false,
    json: true,
  });

  for (const invalid of [
    ['--doctor', '--dry-run'],
    ['--doctor', '--no-overwrite'],
    ['--doctor', '--skip', 'codex:config.toml'],
    ['--doctor', '--status'],
    ['--doctor', '--pull-from-home'],
    ['--doctor', '--node-bin', '/opt/node'],
    ['--doctor', '--bun-bin', '/opt/bun'],
    ['--doctor', '--creatorframework-path', '/opt/cf'],
    ['--status', '--json'],
    ['--json'],
  ]) {
    assert.throws(() => parseCliArgs(invalid), CliUsageError, `应拒绝参数组合: ${invalid.join(' ')}`);
  }
});

test('splitCommandTokens 正确解析含空格的 POSIX 与 Windows 引号路径且保留反斜杠', () => {
  assert.deepEqual(
    splitCommandTokens('"/opt/my volta/node" "/Users/a b/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "/opt/bun/bun" context'),
    ['/opt/my volta/node', '/Users/a b/.claude-mem/scripts/antigravity-hook-wrapper.mjs', '/opt/bun/bun', 'context'],
  );
  assert.deepEqual(
    splitCommandTokens('"C:\\Program Files\\Volta\\node.exe" "C:\\Users\\Alice Doe\\.claude-mem\\scripts\\antigravity-hook-wrapper.mjs" "C:\\Users\\Alice Doe\\.bun\\bin\\bun.exe"'),
    [
      'C:\\Program Files\\Volta\\node.exe',
      'C:\\Users\\Alice Doe\\.claude-mem\\scripts\\antigravity-hook-wrapper.mjs',
      'C:\\Users\\Alice Doe\\.bun\\bin\\bun.exe',
    ],
  );
});

test('runCliAsync --doctor 在健康环境下全绿通过，实测回环 TCP 探测且绝不回显 API Key', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-healthy-'));
  const server = await startLoopbackServer();
  const secretValue = 'sk-super-secret-never-echo-987654';
  const fallbackSecret = 'gemini-super-secret-never-echo-123456';
  try {
    const homeDir = path.join(tmp, 'home');
    const cfRoot = path.join(tmp, 'CreatorFramework');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cfRoot, { recursive: true });

    const nodeBin = createFakeBin(path.join(tmp, 'bins'), HOST === 'win32' ? 'node.exe' : 'node');
    const bunBin = createFakeBin(path.join(tmp, 'bins'), HOST === 'win32' ? 'bun.exe' : 'bun');

    // 先完整恢复到临时 home
    runInstall({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      argv: ['--creatorframework-path', cfRoot, '--node-bin', nodeBin, '--bun-bin', bunBin],
      io: makeIo(),
    });

    // 补齐 11 个外部 skills 目录、thedotmack 脚本、主/回退 API Key 与实际监听端口、健康 sidecar 状态
    const extManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'shared', 'external-skills.json'), 'utf8'));
    for (const group of extManifest.sources) {
      for (const skill of group.skills) {
        fs.mkdirSync(path.join(homeDir, '.agents', 'skills', skill.name), { recursive: true });
      }
    }
    const thedotmackDir = path.join(homeDir, '.claude', 'plugins', 'marketplaces', 'thedotmack', 'plugin', 'scripts');
    fs.mkdirSync(thedotmackDir, { recursive: true });
    fs.writeFileSync(path.join(thedotmackDir, 'worker-service.cjs'), '// stub\n');
    fs.writeFileSync(path.join(thedotmackDir, 'mcp-server.cjs'), '// stub\n');

    const settingsPath = path.join(homeDir, '.claude-mem', 'settings.json');
    const settingsObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settingsObj.CLAUDE_MEM_OPENAI_COMPAT_API_KEY = secretValue;
    settingsObj.CLAUDE_MEM_GEMINI_API_KEY = fallbackSecret;
    settingsObj.CLAUDE_MEM_WORKER_HOST = '127.0.0.1';
    settingsObj.CLAUDE_MEM_WORKER_PORT = String(server.port);
    fs.writeFileSync(settingsPath, JSON.stringify(settingsObj, null, 2));

    const sidecarDataDir = path.join(homeDir, '.gemini', 'antigravity', 'sidecar_data', 'claude-mem-personal-distill', 'data');
    fs.mkdirSync(sidecarDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(sidecarDataDir, 'scheduler-state.json'),
      JSON.stringify({ lastDispatchedSlot: '2026-12-09', lastAttemptStatus: 'ok', consecutiveFailures: 0 }),
    );

    const textIo = makeIo();
    const exitCode = await runCliAsync({
      argv: ['--doctor'],
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      io: textIo,
    });
    assert.equal(exitCode, 0, textIo.lines.join('\n'));
    const fullText = [...textIo.lines, ...textIo.errors].join('\n');
    assert.doesNotMatch(fullText, new RegExp(secretValue));
    assert.doesNotMatch(fullText, new RegExp(fallbackSecret));
    assert.match(fullText, /汇总: ok=\d+, warn=0, error=0/);

    const jsonIo = makeIo();
    const jsonCode = await runCliAsync({
      argv: ['--doctor', '--json'],
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      io: jsonIo,
    });
    assert.equal(jsonCode, 0);
    const jsonOut = jsonIo.lines.join('\n');
    assert.doesNotMatch(jsonOut, new RegExp(secretValue));
    assert.doesNotMatch(jsonOut, new RegExp(fallbackSecret));
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.error, 0);
    assert.equal(parsed.summary.warn, 0);
    const jsonIntegrity = parsed.checks.find((c) => c.id === 'antigravity:json-integrity');
    assert.equal(jsonIntegrity?.status, 'ok');
    assert.match(jsonIntegrity?.message ?? '', /6\/6 份/);
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor 精准识别 NODE_BIN 断链、BUN_BIN 缺失、损坏 JSON、sidecar 失败、非回环地址与悬空软链', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-broken-'));
  try {
    const homeDir = path.join(tmp, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const nodeBin = createFakeBin(path.join(tmp, 'bins'), HOST === 'win32' ? 'node.exe' : 'node');
    const bunBin = createFakeBin(path.join(tmp, 'bins'), HOST === 'win32' ? 'bun.exe' : 'bun');

    runInstall({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      argv: ['--node-bin', nodeBin, '--bun-bin', bunBin],
      io: makeIo(),
    });

    // 1. 删除 nodeBin 与 bunBin 模拟 Volta/nvm 升级断链
    fs.unlinkSync(nodeBin);
    fs.unlinkSync(bunBin);

    // 2. 损坏 config.json
    fs.writeFileSync(path.join(homeDir, '.gemini', 'config', 'config.json'), '{bad json');

    // 3. 把 worker host 改为非回环地址，验证跳过网络探测防 SSRF
    const settingsPath = path.join(homeDir, '.claude-mem', 'settings.json');
    const settingsObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settingsObj.CLAUDE_MEM_WORKER_HOST = '10.0.0.5';
    fs.writeFileSync(settingsPath, JSON.stringify(settingsObj, null, 2));

    // 4. 构造 sidecar 失败状态与陈旧锁文件
    const sidecarDataDir = path.join(homeDir, '.gemini', 'antigravity', 'sidecar_data', 'claude-mem-personal-distill', 'data');
    fs.mkdirSync(sidecarDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(sidecarDataDir, 'scheduler-state.json'),
      JSON.stringify({ lastAttemptSlot: '2026-12-09', lastAttemptStatus: 'failed', consecutiveFailures: 3 }),
    );

    // 5. 删掉一个 Codex hook 脚本触发 codex:hooks error
    fs.unlinkSync(path.join(homeDir, '.codex', 'hooks', 'user-prompt.mjs'));

    // 6. 在 ~/.agents/skills 下创建悬空软链（仅 POSIX 无管理员权限即可稳定创建）
    if (HOST !== 'win32') {
      fs.symlinkSync(path.join(tmp, 'nonexistent-skill-target'), path.join(homeDir, '.agents', 'skills', 'broken-link'));
    }

    let probeCalled = false;
    const report = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'all',
      probeWorker: async () => {
        probeCalled = true;
        return { reachable: true, reason: 'ok' };
      },
    });

    assert.equal(probeCalled, false, '非回环 CLAUDE_MEM_WORKER_HOST 严禁发起网络探测');
    assert.equal(report.ok, false);

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId['antigravity:node-bin'].status, 'error');
    assert.equal(byId['antigravity:bun-bin'].status, 'warn');
    assert.equal(byId['antigravity:json-integrity'].status, 'error');
    assert.equal(byId['antigravity:claude-mem-worker'].status, 'warn');
    assert.equal(byId['antigravity:sidecar-distill'].status, 'warn');
    assert.equal(byId['codex:hooks'].status, 'error');
    if (HOST !== 'win32') {
      assert.equal(byId['shared:skills-symlinks'].status, 'error');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor 严格只读且 --target codex 不触发 Antigravity 检查与端口探测', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-readonly-'));
  try {
    const emptyHome = path.join(tmp, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    let probeCalled = false;
    const report = await runDoctor({
      platform: HOST,
      homeDir: emptyHome,
      repoRoot: REPO_ROOT,
      target: 'codex',
      probeWorker: async () => {
        probeCalled = true;
        return { reachable: false, reason: 'ECONNREFUSED' };
      },
    });

    assert.equal(probeCalled, false);
    assert.deepEqual(fs.readdirSync(emptyHome), [], 'doctor 模式必须严格只读，不得写入 homeDir');
    assert.equal(
      report.checks.some((c) => c.scope === 'antigravity'),
      false,
      '--target codex 不得包含 antigravity 检查项',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor 校验 CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER 配额回退密钥就绪态且支持关闭回退', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-fallback-key-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const settingsDir = path.join(homeDir, '.claude-mem');
    fs.mkdirSync(settingsDir, { recursive: true });
    const settingsPath = path.join(settingsDir, 'settings.json');

    // 1. 主通道已配，但配额回退通道 gemini 缺密钥 -> warn
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: 'openai-compatible',
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-primary-key',
        CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: 'gemini',
      }),
    );
    const missingFallback = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'antigravity',
      probeWorker: async () => ({ reachable: true, reason: 'ok' }),
    });
    const missingItem = missingFallback.checks.find((c) => c.id === 'antigravity:claude-mem-apikey');
    assert.equal(missingItem?.status, 'warn');
    assert.match(missingItem?.message ?? '', /CLAUDE_MEM_GEMINI_API_KEY/);

    // 2. 明确关闭回退通道（空串或 none）且主通道已配 -> ok
    for (const disabledVal of ['', 'none']) {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          CLAUDE_MEM_PROVIDER: 'openai-compatible',
          CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fake-primary-key',
          CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: disabledVal,
        }),
      );
      const disabledRes = await runDoctor({
        platform: HOST,
        homeDir,
        repoRoot: REPO_ROOT,
        target: 'antigravity',
        probeWorker: async () => ({ reachable: true, reason: 'ok' }),
      });
      const okItem = disabledRes.checks.find((c) => c.id === 'antigravity:claude-mem-apikey');
      assert.equal(okItem?.status, 'ok', `关闭回退 (${disabledVal}) 时不应误告警`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor 从 .gemini/config/sidecars 校验 sidecar.json 并精准报告 6 份 JSON 状态', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-sidecar-path-'));
  try {
    const homeDir = path.join(tmp, 'home');
    const agConfigDir = path.join(homeDir, '.gemini', 'config');
    const sidecarDir = path.join(agConfigDir, 'sidecars', 'claude-mem-personal-distill');
    const claudeMemDir = path.join(homeDir, '.claude-mem');
    fs.mkdirSync(sidecarDir, { recursive: true });
    fs.mkdirSync(claudeMemDir, { recursive: true });

    fs.writeFileSync(path.join(agConfigDir, 'config.json'), JSON.stringify({ plugins: {} }));
    fs.writeFileSync(path.join(agConfigDir, 'hooks.json'), JSON.stringify({ 'claude-mem': {} }));
    fs.writeFileSync(path.join(agConfigDir, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(path.join(agConfigDir, 'skills.json'), JSON.stringify({ entries: [] }));
    fs.writeFileSync(path.join(claudeMemDir, 'settings.json'), JSON.stringify({ CLAUDE_MEM_MODE: 'code' }));
    const sidecarJsonPath = path.join(sidecarDir, 'sidecar.json');
    fs.writeFileSync(sidecarJsonPath, JSON.stringify({ command: process.execPath, args: ['scheduler.mjs'] }));

    // 确认旧错误路径 .gemini/antigravity/sidecars/ 不存在
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'antigravity', 'sidecars')), false);

    const healthyReport = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'antigravity',
      probeWorker: async () => ({ reachable: true, reason: 'ok' }),
    });
    const healthyCheck = healthyReport.checks.find((c) => c.id === 'antigravity:json-integrity');
    assert.equal(healthyCheck?.status, 'ok');
    assert.match(healthyCheck?.message ?? '', /6\/6 份/);

    // 损坏 .gemini/config/sidecars/.../sidecar.json 时精准报 error
    fs.writeFileSync(sidecarJsonPath, '{broken sidecar json');
    const brokenReport = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'antigravity',
      probeWorker: async () => ({ reachable: true, reason: 'ok' }),
    });
    const brokenCheck = brokenReport.checks.find((c) => c.id === 'antigravity:json-integrity');
    assert.equal(brokenCheck?.status, 'error');
    assert.match(brokenCheck?.message ?? '', /sidecar\.json/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runDoctor 校验 Codex config.toml 语法损坏（零密钥回显）、目录占位、无效 timeoutSec 与钩子命令解析', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-codex-toml-'));
  const secretToken = 'sk-codex-doctor-secret-998877';
  try {
    const homeDir = path.join(tmp, 'home');
    const codexDir = path.join(homeDir, '.codex');
    const hooksDir = path.join(codexDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');
    const validHook = path.join(hooksDir, 'ok.mjs');
    fs.writeFileSync(validHook, '// ok\n');

    // 1. config.toml 语法损坏时返回 error 且绝不回显文件中的令牌值
    fs.writeFileSync(
      configPath,
      [
        '[model_providers.custom]',
        `experimental_bearer_token = "${secretToken}"`,
        '[features',
        'hooks = true',
      ].join('\n'),
    );
    const brokenToml = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'codex',
    });
    assert.equal(brokenToml.ok, false);
    const brokenCfg = brokenToml.checks.find((c) => c.id === 'codex:config');
    assert.equal(brokenCfg?.status, 'error');
    assert.match(brokenCfg?.message ?? '', /TOML 语法错误/);
    assert.doesNotMatch(JSON.stringify(brokenToml), new RegExp(secretToken));

    // 2. hooks 段使用废弃键名 timeoutSec 与双引号转义丢失脚本均精准报错；注释与非 hooks 段不误报
    const missingHook = path.join(hooksDir, 'missing.mjs');
    const doubleQuotedMissing = JSON.stringify(`node "${missingHook}"`);
    fs.writeFileSync(
      configPath,
      [
        '# timeoutSec = 5',
        '[model_providers.custom]',
        'timeoutSec = 30',
        '[[hooks.PreToolUse]]',
        'matcher = "^Bash$"',
        '[[hooks.PreToolUse.hooks]]',
        'type = "command"',
        `command = ${doubleQuotedMissing}`,
        'timeoutSec = 10',
        '# command = \'node "/nonexistent/commented.mjs"\'',
        'statusMessage = "提示不要写 timeoutSec = 5"',
      ].join('\n'),
    );
    const deprecatedReport = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'codex',
    });
    const byId = Object.fromEntries(deprecatedReport.checks.map((c) => [c.id, c]));
    assert.equal(byId['codex:hooks-timeout']?.status, 'error');
    assert.match(byId['codex:hooks-timeout']?.message ?? '', /共 1 处/);
    assert.equal(byId['codex:hooks']?.status, 'error');
    assert.match(byId['codex:hooks']?.message ?? '', /missing\.mjs/);
    assert.doesNotMatch(byId['codex:hooks']?.message ?? '', /commented\.mjs/);

    // 3. 合法配置（非 hooks 表保留自定义 timeoutSec + 注释里的 timeoutSec + 真实存在的双引号脚本）通过
    const doubleQuotedValid = JSON.stringify(`node "${validHook}"`);
    fs.writeFileSync(
      configPath,
      [
        '# timeoutSec = 5',
        '[model_providers.custom]',
        'timeoutSec = 30',
        '[mcp_servers.custom]',
        'command = "node /unrelated/mcp.js"',
        '[[hooks.PreToolUse]]',
        'matcher = "^Bash$"',
        '[[hooks.PreToolUse.hooks]]',
        'type = "command"',
        `command = ${doubleQuotedValid}`,
        'timeout = 10',
      ].join('\n'),
    );
    const healthyCodex = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'codex',
    });
    assert.equal(healthyCodex.checks.some((c) => c.id === 'codex:hooks-timeout'), false);
    const okHooks = healthyCodex.checks.find((c) => c.id === 'codex:hooks');
    assert.equal(okHooks?.status, 'ok');
    assert.match(okHooks?.message ?? '', /1 个已注册 hook/);

    // 4. config.toml 被目录占位（以及 POSIX 悬空软链）时不抛出 EISDIR，清晰报 codex:config error
    fs.unlinkSync(configPath);
    fs.mkdirSync(configPath);
    const dirReport = await runDoctor({
      platform: HOST,
      homeDir,
      repoRoot: REPO_ROOT,
      target: 'codex',
    });
    const dirCheck = dirReport.checks.find((c) => c.id === 'codex:config');
    assert.equal(dirCheck?.status, 'error');
    assert.match(dirCheck?.message ?? '', /目录而非文件/);

    if (HOST !== 'win32') {
      fs.rmdirSync(configPath);
      fs.symlinkSync(path.join(tmp, 'no-such-config.toml'), configPath);
      const linkReport = await runDoctor({
        platform: HOST,
        homeDir,
        repoRoot: REPO_ROOT,
        target: 'codex',
      });
      const linkCheck = linkReport.checks.find((c) => c.id === 'codex:config');
      assert.equal(linkCheck?.status, 'error');
      assert.match(linkCheck?.message ?? '', /悬空符号链接/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
