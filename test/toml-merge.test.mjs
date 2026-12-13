import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigMergeError } from '../src/errors.mjs';
import {
  diagnoseCodexConfigTomlDrift,
  mergeCodexConfigToml,
  parseTomlBlocks,
  validateCodexConfigTomlTemplate,
} from '../src/toml-merge.mjs';

const FULL_TABLE_KEYS = {
  features: [
    'enable_request_compression',
    'goals',
    'multi_agent',
    'memories',
    'hooks',
    'chronicle',
    'js_repl',
    'standalone_web_search',
  ],
  'features.multi_agent_v2': ['enabled'],
  'tools.update_plan': ['enabled'],
  sandbox_workspace_write: ['network_access'],
  shell_environment_policy: ['inherit'],
  memories: ['generate_memories', 'use_memories'],
  agents: ['max_concurrent_threads_per_session'],
  notice: ['hide_rate_limit_model_nudge'],
};

const FULL_MCP_SERVERS = [
  'mcp_servers.chrome-devtools',
  'mcp_servers.playwright',
  'mcp_servers.ben-cocos-mcp',
];

function buildSampleTemplate(codexHome = '/Users/demo/.codex') {
  return [
    'model = "gpt-5.6-terra"',
    'approval_policy = "never"',
    '',
    '[sandbox_workspace_write]',
    'network_access = true',
    '',
    '[shell_environment_policy]',
    'inherit = "core"',
    '',
    '[agents]',
    'max_concurrent_threads_per_session = 63',
    '',
    '[features.multi_agent_v2]',
    'enabled = false',
    '',
    '[features]',
    'enable_request_compression = false',
    'goals = true',
    'multi_agent = true',
    'memories = true',
    'hooks = true',
    'chronicle = true',
    'js_repl = false',
    'standalone_web_search = true',
    '',
    '[tools.update_plan]',
    'enabled = true',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    `command = 'node "${codexHome}/hooks/superpowers-reminder.mjs"'`,
    'async = false',
    'timeoutSec = 5',
    'statusMessage = "检查 Superpowers 提醒"',
    '',
    '[[hooks.Stop]]',
    '[[hooks.Stop.hooks]]',
    'type = "command"',
    `command = 'node "${codexHome}/hooks/stop-guard.mjs"'`,
    'async = false',
    'timeoutSec = 10',
    'statusMessage = "执行 Stop 守卫检查"',
    '',
    '[desktop]',
    'sansFontSize = 13',
    '',
    '[memories]',
    'generate_memories = true',
    'use_memories = true',
    '',
    '[notice]',
    'hide_rate_limit_model_nudge = true',
    '',
    '[mcp_servers.chrome-devtools]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"]',
    '',
    '[mcp_servers.playwright]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["@playwright/mcp@latest"]',
    '',
    '[mcp_servers.ben-cocos-mcp]',
    'type = "http"',
    'url = "http://127.0.0.1:3334/mcp"',
    '',
  ].join('\n');
}

test('新机场景 existingRaw 为 undefined 时直接返回渲染模板', () => {
  const templateRendered = buildSampleTemplate('/Users/demo/.codex');
  const result = mergeCodexConfigToml({
    existingRaw: undefined,
    templateRendered,
    codexHome: '/Users/demo/.codex',
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(result.changed, true);
  assert.equal(result.content, templateRendered);
  assert.ok(result.changedKeys.includes('features.hooks'));
  assert.ok(result.changedKeys.includes('mcp_servers.playwright'));
  assert.ok(result.changedKeys.includes('hooks.Stop'));
});

test('老机无损合并保留穿插表、空父表、子表、多行数组、第三方 Hook 与 hooks.state 且严格幂等', () => {
  const codexHome = '/Users/demo/.codex';
  const templateRendered = buildSampleTemplate(codexHome);
  const existingRaw = [
    '# 本机顶部注释',
    'model = "gpt-6.2-sol"',
    'model_reasoning_effort = "xhigh"',
    '',
    '[model_providers.custom]',
    'name = "LocalCustom"',
    'wire_api = "responses"',
    '',
    '[projects."/Users/demo/work/alpha"]',
    'trust_level = "trusted"',
    '',
    '# 桌面段前置注释',
    '[desktop]',
    'sansFontSize = 15',
    'localeOverride = "zh-CN"',
    '',
    '[projects."/Users/demo/work/beta [v2]"]',
    'trust_level = "trusted"',
    '',
    '[features]',
    'enable_request_compression = true # 需更新',
    'goals = true',
    'multi_agent = true',
    'memories = true',
    'hooks = false',
    'custom_local_flag = true',
    '',
    '[shell_environment_policy]',
    'inherit = "all"',
    '',
    '[shell_environment_policy.set]',
    'CUSTOM_ENV = "keep-me"',
    '',
    '[memories]',
    'generate_memories = false',
    'use_memories = true',
    'extract_model = "gpt-6.2-sol"',
    'consolidation_model = "gpt-6.2-sol"',
    '',
    '[hooks.state]',
    'version = 2',
    '',
    '[hooks.state."sha256:abcdef"]',
    'trusted = true',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = "node /Users/demo/.codex/hooks/superpowers-reminder.mjs"',
    'async = false',
    'timeoutSec = 5',
    '',
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    'command = \'node "/opt/custom/tool.mjs"\'',
    'async = false',
    'timeoutSec = 5',
    '',
    '[mcp_servers]',
    '',
    '[mcp_servers.chrome-devtools]',
    'type = "stdio"',
    'command = "npx"',
    'args = [',
    '  "-y",',
    '  "chrome-devtools-mcp@latest",',
    '  "--autoConnect",',
    '  "--no-usage-statistics",',
    '  "--workspace=/", # macOS 本地定制',
    ']',
    '',
    '[mcp_servers.node_repl]',
    'type = "stdio"',
    'command = "node"',
    'args = ["/opt/node-repl/index.mjs"]',
    '',
    '[mcp_servers.node_repl.env]',
    'NODE_ENV = "development"',
    '',
  ].join('\n');

  const first = mergeCodexConfigToml({
    existingRaw,
    templateRendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(first.changed, true);
  assert.ok(first.changedKeys.includes('features.enable_request_compression'));
  assert.ok(first.changedKeys.includes('features.hooks'));
  assert.ok(first.changedKeys.includes('features.chronicle'));
  assert.ok(first.changedKeys.includes('shell_environment_policy.inherit'));
  assert.ok(first.changedKeys.includes('memories.generate_memories'));
  assert.ok(first.changedKeys.includes('hooks.UserPromptSubmit'));
  assert.ok(first.changedKeys.includes('hooks.Stop'));
  assert.ok(first.changedKeys.includes('mcp_servers.playwright'));
  assert.ok(first.changedKeys.includes('mcp_servers.ben-cocos-mcp'));
  assert.ok(!first.changedKeys.includes('mcp_servers.chrome-devtools'));

  // 合并结果本身必须是合法 TOML
  const parsed = parseTomlBlocks(first.content, '/Users/demo/.codex/config.toml');
  const blockNames = parsed.blocks.map((block) => `${block.kind}:${block.name}`);

  // 顶层个人键与注释保留
  assert.match(first.content, /# 本机顶部注释/);
  assert.match(first.content, /^model = "gpt-6\.2-sol"$/m);
  assert.match(first.content, /^model_reasoning_effort = "xhigh"$/m);
  assert.doesNotMatch(first.content, /^model = "gpt-5\.6-terra"$/m);

  // 穿插在 [desktop] 前后的两个 [projects.*] 顺序完整保留
  const alphaIdx = blockNames.indexOf('table:projects."/Users/demo/work/alpha"');
  const desktopIdx = blockNames.indexOf('table:desktop');
  const betaIdx = blockNames.indexOf('table:projects."/Users/demo/work/beta [v2]"');
  assert.ok(alphaIdx >= 0 && desktopIdx > alphaIdx && betaIdx > desktopIdx);
  assert.match(first.content, /# 桌面段前置注释\n\[desktop\]/);

  // 非受控表与子表、非受控表内键、hooks.state、第三方 Hook 完整保留
  assert.match(first.content, /\[model_providers\.custom\][\s\S]*?name = "LocalCustom"/);
  assert.match(first.content, /custom_local_flag = true/);
  assert.match(first.content, /\[shell_environment_policy\][\s\S]*?inherit = "core"/);
  assert.match(first.content, /\[shell_environment_policy\.set\][\s\S]*?CUSTOM_ENV = "keep-me"/);
  assert.match(first.content, /extract_model = "gpt-6\.2-sol"/);
  assert.match(first.content, /consolidation_model = "gpt-6\.2-sol"/);
  assert.match(first.content, /\[hooks\.state\][\s\S]*?version = 2/);
  assert.match(first.content, /\[hooks\.state\."sha256:abcdef"\][\s\S]*?trusted = true/);
  assert.match(first.content, /command = 'node "\/opt\/custom\/tool\.mjs"'/);

  // 空父表 [mcp_servers]、chrome-devtools 多行数组与 --workspace=/、node_repl 及其 env 完整保留
  assert.ok(blockNames.includes('table:mcp_servers'));
  assert.ok(blockNames.includes('table:mcp_servers.node_repl'));
  assert.ok(blockNames.includes('table:mcp_servers.node_repl.env'));
  assert.match(first.content, /"--workspace=\/", # macOS 本地定制/);
  assert.match(first.content, /NODE_ENV = "development"/);

  // 受管 Hooks 更新为模板版本（包含无 matcher 的 Stop Hook，老格式无引号命令已移除）
  assert.doesNotMatch(first.content, /command = "node \/Users\/demo\/\.codex\/hooks\/superpowers-reminder\.mjs"/);
  assert.match(first.content, /command = 'node "\/Users\/demo\/\.codex\/hooks\/superpowers-reminder\.mjs"'/);
  assert.match(first.content, /\[\[hooks\.Stop\]\]\n\[\[hooks\.Stop\.hooks\]\]/);
  assert.match(first.content, /command = 'node "\/Users\/demo\/\.codex\/hooks\/stop-guard\.mjs"'/);

  // 缺失受控 MCP 按 ensure-present 补齐
  assert.ok(blockNames.includes('table:mcp_servers.playwright'));
  assert.ok(blockNames.includes('table:mcp_servers.ben-cocos-mcp'));
  assert.match(first.content, /url = "http:\/\/127\.0\.0\.1:3334\/mcp"/);

  // 严格幂等
  const second = mergeCodexConfigToml({
    existingRaw: first.content,
    templateRendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });
  assert.equal(second.changed, false);
  assert.deepEqual(second.changedKeys, []);
  assert.equal(second.content, first.content);
});

test('受控表多行数组与单行数组互相替换时无残留旧行碎片', () => {
  const existingRaw = [
    '[custom_section]',
    'multi_to_single = [',
    '  "old-a",',
    '  "old-b", # 行尾注释',
    ']',
    'single_to_multi = ["x"]',
    'keep_me = true',
    '',
  ].join('\n');

  const templateRendered = [
    '[custom_section]',
    'multi_to_single = ["new-a", "new-b"]',
    'single_to_multi = [',
    '  "x",',
    '  "y",',
    ']',
    '',
  ].join('\n');

  const merged = mergeCodexConfigToml({
    existingRaw,
    templateRendered,
    codexHome: '/Users/demo/.codex',
    tableKeys: { custom_section: ['multi_to_single', 'single_to_multi'] },
    mcpServers: [],
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(merged.changed, true);
  assert.deepEqual(merged.changedKeys, [
    'custom_section.multi_to_single',
    'custom_section.single_to_multi',
  ]);
  assert.doesNotMatch(merged.content, /old-a|old-b/);
  assert.match(merged.content, /multi_to_single = \["new-a", "new-b"\]/);
  assert.match(merged.content, /single_to_multi = \[\n  "x",\n  "y",\n\]/);
  assert.match(merged.content, /keep_me = true/);

  const second = mergeCodexConfigToml({
    existingRaw: merged.content,
    templateRendered,
    codexHome: '/Users/demo/.codex',
    tableKeys: { custom_section: ['multi_to_single', 'single_to_multi'] },
    mcpServers: [],
    filePath: '/Users/demo/.codex/config.toml',
  });
  assert.equal(second.changed, false);
  assert.equal(second.content, merged.content);
});

test('极简模板过渡期对缺失白名单表、键、Hooks 与 MCP 静默跳过不抛错', () => {
  const existingRaw = [
    '[features]',
    'hooks = false',
    'goals = true',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "/Users/demo/.codex/hooks/superpowers-reminder.mjs"\'',
    '',
  ].join('\n');

  const minimalTemplate = [
    '[features]',
    'hooks = true',
    '',
  ].join('\n');

  const merged = mergeCodexConfigToml({
    existingRaw,
    templateRendered: minimalTemplate,
    codexHome: '/Users/demo/.codex',
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(merged.changed, true);
  assert.deepEqual(merged.changedKeys, ['features.hooks']);
  assert.match(merged.content, /hooks = true/);
  assert.match(merged.content, /goals = true/);
  // 极简模板无受管 hooks，不得删空本机已有受管 hooks
  assert.match(merged.content, /superpowers-reminder\.mjs/);

  const drift = diagnoseCodexConfigTomlDrift({
    existingRaw: merged.content,
    templateRendered: minimalTemplate,
    codexHome: '/Users/demo/.codex',
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });
  assert.equal(drift.differs, false);
  assert.deepEqual(drift.changedKeys, []);
  assert.deepEqual(drift.mcpDiffKeys, []);
  assert.deepEqual(drift.unknownKeys, []);
});

test('Windows 反斜杠与大小写路径正确识别受管 Hook 并替换不重复', () => {
  const codexHome = 'C:/Users/Demo/.codex';
  const existingRaw = [
    'model = "gpt-6.2-sol"',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "C:\\\\Users\\\\Demo\\\\.codex\\\\hooks\\\\superpowers-reminder.mjs"\'',
    'async = false',
    'timeoutSec = 5',
    '',
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    'command = "node.exe \\"c:\\\\USERS\\\\demo\\\\.CODEX\\\\hooks\\\\legacy-hook.mjs\\""',
    'async = false',
    'timeoutSec = 5',
    '',
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    'command = \'node "C:\\Users\\Demo\\.codex\\hooks\\..\\outside.mjs"\'',
    'async = false',
    'timeoutSec = 5',
    '',
  ].join('\n');

  const templateRendered = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "C:/Users/Demo/.codex/hooks/superpowers-reminder.mjs"\'',
    'async = false',
    'timeoutSec = 5',
    '',
  ].join('\n');

  const merged = mergeCodexConfigToml({
    existingRaw,
    templateRendered,
    codexHome,
    tableKeys: {},
    mcpServers: [],
    filePath: 'C:/Users/Demo/.codex/config.toml',
  });

  assert.equal(merged.changed, true);
  assert.ok(merged.changedKeys.includes('hooks.UserPromptSubmit'));
  assert.ok(merged.changedKeys.includes('hooks.PreToolUse'));

  const reminderMatches = merged.content.match(/superpowers-reminder\.mjs/g) ?? [];
  assert.equal(reminderMatches.length, 1);
  assert.doesNotMatch(merged.content, /legacy-hook\.mjs/);
  assert.match(merged.content, /command = 'node "C:\/Users\/Demo\/\.codex\/hooks\/superpowers-reminder\.mjs"'/);
  // 路径穿越到 hooks 外的不应被误判为受管组
  assert.match(merged.content, /outside\.mjs/);

  const second = mergeCodexConfigToml({
    existingRaw: merged.content,
    templateRendered,
    codexHome,
    tableKeys: {},
    mcpServers: [],
    filePath: 'C:/Users/Demo/.codex/config.toml',
  });
  assert.equal(second.changed, false);
  assert.equal(second.content, merged.content);
});

test('损坏 TOML 抛出 ConfigMergeError(exitCode=3) 且不泄露敏感值', () => {
  const brokenSamples = [
    'secret = """SECRET_TOKEN_XYZ',
    "secret = '''SECRET_TOKEN_XYZ",
    'secret = "SECRET_TOKEN_XYZ',
    "secret = 'SECRET_TOKEN_XYZ",
    '[mcp_servers.a]\nargs = [\n  "SECRET_TOKEN_XYZ"',
    '[features\nhooks = true\n',
    '[[hooks.Stop]\n',
    '[]\na = 1\n',
    '[features..sub]\na = 1\n',
    '[features] extra = 1\n',
    '[features]\nnot_a_key_value_SECRET_TOKEN_XYZ\n',
  ];

  for (const broken of brokenSamples) {
    assert.throws(
      () => parseTomlBlocks(broken, '/tmp/broken-config.toml'),
      (err) => {
        assert.equal(err instanceof ConfigMergeError, true);
        assert.equal(err.exitCode, 3);
        assert.match(err.message, /\/tmp\/broken-config\.toml/);
        assert.doesNotMatch(err.message, /SECRET_TOKEN_XYZ/);
        return true;
      },
    );
  }
});

test('diagnoseCodexConfigTomlDrift 区分受控键差异与已存在受控 MCP 参数差异', () => {
  const codexHome = '/Users/demo/.codex';
  const templateRendered = buildSampleTemplate(codexHome);
  const existingWithWorkspaceOverride = templateRendered.replace(
    'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"]',
    [
      'args = [',
      '  "-y",',
      '  "chrome-devtools-mcp@latest",',
      '  "--autoConnect",',
      '  "--no-usage-statistics",',
      '  "--workspace=/",',
      ']',
    ].join('\n'),
  );

  const drift = diagnoseCodexConfigTomlDrift({
    existingRaw: existingWithWorkspaceOverride,
    templateRendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(drift.differs, true);
  assert.deepEqual(drift.changedKeys, []);
  assert.deepEqual(drift.mcpDiffKeys, ['mcp_servers.chrome-devtools']);
  assert.deepEqual(drift.unknownKeys, []);

  // 完全一致（仅多行排版和行尾注释不同）时无漂移
  const equivalentMultiline = templateRendered.replace(
    'args = ["-y", "chrome-devtools-mcp@latest", "--autoConnect", "--no-usage-statistics"]',
    [
      'args = [',
      '  "-y", # 自动确认',
      '  "chrome-devtools-mcp@latest",',
      '  "--autoConnect",',
      '  "--no-usage-statistics",',
      ']',
    ].join('\n'),
  );
  const clean = diagnoseCodexConfigTomlDrift({
    existingRaw: equivalentMultiline,
    templateRendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });
  assert.equal(clean.differs, false);
  assert.deepEqual(clean.changedKeys, []);
  assert.deepEqual(clean.mcpDiffKeys, []);
  assert.deepEqual(clean.unknownKeys, []);
});

test('validateCodexConfigTomlTemplate 单向检出缺失表、键与受控 MCP 且不报错额外段', () => {
  const fullTemplate = buildSampleTemplate('{{CODEX_HOME}}');
  const ok = validateCodexConfigTomlTemplate({
    templateRaw: fullTemplate,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: 'codex/config.toml',
  });
  assert.deepEqual(ok, {
    missingTables: [],
    missingKeys: [],
    missingMcpServers: [],
  });

  const incompleteTemplate = [
    'model = "gpt-5.6-terra"',
    '',
    '[desktop]',
    'sansFontSize = 13',
    '',
    '[features]',
    'hooks = true',
    '',
    '[mcp_servers.chrome-devtools]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["-y", "chrome-devtools-mcp@latest"]',
    '',
  ].join('\n');

  const report = validateCodexConfigTomlTemplate({
    templateRaw: incompleteTemplate,
    tableKeys: {
      features: ['hooks', 'chronicle'],
      'tools.update_plan': ['enabled'],
    },
    mcpServers: FULL_MCP_SERVERS,
    filePath: 'codex/config.toml',
  });

  assert.deepEqual(report.missingTables, ['tools.update_plan']);
  assert.deepEqual(report.missingKeys, ['features.chronicle']);
  assert.deepEqual(report.missingMcpServers, [
    'mcp_servers.playwright',
    'mcp_servers.ben-cocos-mcp',
  ]);
});

test('parseTomlBlocks 正确处理多行字符串内假表头、引号表名与 CRLF 换行保留', () => {
  const rawCrlf = [
    'model = "gpt-6.2-sol"',
    'note = """',
    '[not_a_table]',
    'still_inside = true',
    '"""',
    '',
    '[projects."/Users/demo/[demo]"]',
    'trust_level = "trusted"',
    '',
    '[features]',
    'hooks = false',
    '',
  ].join('\r\n');

  const parsed = parseTomlBlocks(rawCrlf, 'C:/Users/Demo/.codex/config.toml');
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.blocks.length, 2);
  assert.equal(parsed.blocks[0].kind, 'table');
  assert.equal(parsed.blocks[0].name, 'projects."/Users/demo/[demo]"');
  assert.equal(parsed.blocks[1].name, 'features');

  const merged = mergeCodexConfigToml({
    existingRaw: rawCrlf,
    templateRendered: '[features]\nhooks = true\n',
    codexHome: 'C:/Users/Demo/.codex',
    tableKeys: { features: ['hooks'] },
    mcpServers: [],
    filePath: 'C:/Users/Demo/.codex/config.toml',
  });
  assert.equal(merged.changed, true);
  assert.ok(merged.content.includes('\r\n'));
  assert.doesNotMatch(merged.content, /(?<!\r)\n/);
  assert.match(merged.content, /\[not_a_table\]/);
  assert.match(merged.content, /hooks = true/);

  const second = mergeCodexConfigToml({
    existingRaw: merged.content,
    templateRendered: '[features]\nhooks = true\n',
    codexHome: 'C:/Users/Demo/.codex',
    tableKeys: { features: ['hooks'] },
    mcpServers: [],
    filePath: 'C:/Users/Demo/.codex/config.toml',
  });
  assert.equal(second.changed, false);
  assert.equal(second.content, merged.content);
});

test('分散的旧受管 Hook 组合并时保留后续非受管块的前置注释与内联表及日期时间', () => {
  const codexHome = '/Users/demo/.codex';
  const existingRaw = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "/Users/demo/.codex/hooks/old-a.mjs"\'',
    '',
    '[desktop]',
    'env = { FOO = "bar", COUNT = 1_000 }',
    'updated_at = 2026-12-13T10:00:00Z',
    '',
    '[[hooks.PostToolUse]]',
    'matcher = ".*"',
    '[[hooks.PostToolUse.hooks]]',
    'type = "command"',
    'command = \'node "/Users/demo/.codex/hooks/old-b.mjs"\'',
    '',
    '# 下方为本地项目配置',
    '[projects."/Users/demo/repo"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');

  const templateRendered = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "/Users/demo/.codex/hooks/new-a.mjs"\'',
    '',
  ].join('\n');

  const merged = mergeCodexConfigToml({
    existingRaw,
    templateRendered,
    codexHome,
    tableKeys: {},
    mcpServers: [],
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(merged.changed, true);
  assert.doesNotMatch(merged.content, /old-a\.mjs|old-b\.mjs/);
  assert.match(merged.content, /new-a\.mjs/);
  assert.match(merged.content, /env = \{ FOO = "bar", COUNT = 1_000 \}/);
  assert.match(merged.content, /updated_at = 2026-12-13T10:00:00Z/);
  assert.match(merged.content, /# 下方为本地项目配置\n\[projects\."\/Users\/demo\/repo"\]/);

  const second = mergeCodexConfigToml({
    existingRaw: merged.content,
    templateRendered,
    codexHome,
    tableKeys: {},
    mcpServers: [],
    filePath: '/Users/demo/.codex/config.toml',
  });
  assert.equal(second.changed, false);
  assert.equal(second.content, merged.content);
});

test('diagnoseCodexConfigTomlDrift 将缺失受控 MCP 记入 changedKeys 而不重复计入 mcpDiffKeys', () => {
  const codexHome = '/Users/demo/.codex';
  const templateRendered = buildSampleTemplate(codexHome);
  const existingWithoutPlaywright = templateRendered.replace(
    /\n\[mcp_servers\.playwright\][\s\S]*?(?=\n\[mcp_servers\.ben-cocos-mcp\])/,
    '',
  );

  const drift = diagnoseCodexConfigTomlDrift({
    existingRaw: existingWithoutPlaywright,
    templateRendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: '/Users/demo/.codex/config.toml',
  });

  assert.equal(drift.differs, true);
  assert.deepEqual(drift.changedKeys, ['mcp_servers.playwright']);
  assert.deepEqual(drift.mcpDiffKeys, []);
  assert.deepEqual(drift.unknownKeys, []);
});

test('仓库现有 codex/config.toml 模板可无损解析且自合并严格幂等', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const templatePath = path.join(repoRoot, 'codex', 'config.toml');
  const rawTemplate = fs.readFileSync(templatePath, 'utf8');
  const codexHome = '/Users/demo/.codex';
  const rendered = rawTemplate.replaceAll('{{CODEX_HOME}}', codexHome);

  const parsed = parseTomlBlocks(rendered, templatePath);
  assert.ok(parsed.blocks.length > 10);

  const selfMerged = mergeCodexConfigToml({
    existingRaw: rendered,
    templateRendered: rendered,
    codexHome,
    tableKeys: FULL_TABLE_KEYS,
    mcpServers: FULL_MCP_SERVERS,
    filePath: templatePath,
  });
  assert.equal(selfMerged.changed, false);
  assert.deepEqual(selfMerged.changedKeys, []);
  assert.equal(selfMerged.content, rendered);
});

test('Finding 1: 拦截重复表头、表与数组表冲突及顶层/同表重复键，并放行不同数组表元素下的同名子表', () => {
  const conflictSamples = [
    // 重复标准表头
    '[features]\nhooks = true\n\n[features]\ngoals = false\n',
    // 标准表与数组表冲突（先表后数组表 / 先数组表后表）
    '[hooks.Stop]\nenabled = true\n\n[[hooks.Stop]]\nmatcher = ".*"\n',
    '[[hooks.Stop]]\nmatcher = ".*"\n\n[hooks.Stop]\nenabled = true\n',
    // 顶层重复键（含秘密值确保不泄露）
    'api_key = "SECRET_DUP_VAL"\napi_key = "OTHER"\n',
    // 同表重复键
    '[features]\nhooks = true\nhooks = false\n',
    // 同数组表元素下重复子表
    '[[products]]\nname = "A"\n[products.meta]\nweight = 1\n[products.meta]\nweight = 2\n',
    // 点分键创建的表被标准表头重开
    '[features]\nmulti_agent_v2.enabled = true\n\n[features.multi_agent_v2]\nenabled = false\n',
  ];

  for (const sample of conflictSamples) {
    assert.throws(
      () => parseTomlBlocks(sample, '/tmp/conflict.toml'),
      (err) => {
        assert.equal(err instanceof ConfigMergeError, true);
        assert.equal(err.exitCode, 3);
        assert.match(err.message, /\/tmp\/conflict\.toml/);
        assert.doesNotMatch(err.message, /SECRET_DUP_VAL/);
        return true;
      },
    );
  }

  // TOML 1.0 合法场景：不同 [[a]] 元素下各定义一次 [a.b]
  const validScopedSubtables = [
    '[[products]]',
    'name = "Hammer"',
    '[products.meta]',
    'weight = 10',
    '',
    '[[products]]',
    'name = "Nail"',
    '[products.meta]',
    'weight = 1',
    '',
  ].join('\n');

  const parsed = parseTomlBlocks(validScopedSubtables, '/tmp/scoped.toml');
  assert.equal(parsed.blocks.length, 4);
  assert.equal(parsed.blocks[1].name, 'products.meta');
  assert.equal(parsed.blocks[3].name, 'products.meta');
});

test('Finding 2: 目标 MCP 或受控表已由点分键或内联表定义时不追加冲突表头', () => {
  const codexHome = '/Users/demo/.codex';
  const templateRendered = [
    '[features]',
    'hooks = true',
    'goals = true',
    '',
    '[features.multi_agent_v2]',
    'enabled = false',
    '',
    '[mcp_servers.playwright]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["@playwright/mcp@latest"]',
    '',
    '[mcp_servers.ben-cocos-mcp]',
    'type = "http"',
    'url = "http://127.0.0.1:3334/mcp"',
    '',
  ].join('\n');

  // 场景 A: MCP 由内联表和点分键定义，ensure-present 视为已存在不追加冲突表头，诊断按等价表对象比对
  const existingInlineAndDottedMcp = [
    '[features]',
    'hooks = true',
    'goals = true',
    'multi_agent_v2.enabled = true',
    '',
    '[mcp_servers]',
    'playwright = { type = "stdio", command = "npx", args = ["@playwright/mcp@latest"] }',
    'ben-cocos-mcp.type = "http"',
    'ben-cocos-mcp.url = "http://127.0.0.1:3335/mcp"',
    '',
  ].join('\n');

  const mergedA = mergeCodexConfigToml({
    existingRaw: existingInlineAndDottedMcp,
    templateRendered,
    codexHome,
    tableKeys: {
      features: ['hooks', 'goals'],
      'features.multi_agent_v2': ['enabled'],
    },
    mcpServers: ['mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp'],
    filePath: '/tmp/dotted.toml',
  });

  assert.equal(mergedA.changed, true);
  assert.deepEqual(mergedA.changedKeys, ['features.multi_agent_v2.enabled']);
  // 产物必须可再次合法解析，且不得追加冲突的 [features.multi_agent_v2] 或 [mcp_servers.*]
  assert.doesNotThrow(() => parseTomlBlocks(mergedA.content, '/tmp/dotted.toml'));
  assert.doesNotMatch(mergedA.content, /^\[features\.multi_agent_v2\]$/m);
  assert.doesNotMatch(mergedA.content, /^\[mcp_servers\.playwright\]$/m);
  assert.doesNotMatch(mergedA.content, /^\[mcp_servers\.ben-cocos-mcp\]$/m);
  assert.match(mergedA.content, /multi_agent_v2\.enabled = false/);

  // 幂等性校验
  const mergedA2 = mergeCodexConfigToml({
    existingRaw: mergedA.content,
    templateRendered,
    codexHome,
    tableKeys: {
      features: ['hooks', 'goals'],
      'features.multi_agent_v2': ['enabled'],
    },
    mcpServers: ['mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp'],
    filePath: '/tmp/dotted.toml',
  });
  assert.equal(mergedA2.changed, false);
  assert.equal(mergedA2.content, mergedA.content);

  // 漂移诊断：playwright 内联表等价无差异，ben-cocos-mcp 点分键端口不同进 mcpDiffKeys
  const driftA = diagnoseCodexConfigTomlDrift({
    existingRaw: mergedA.content,
    templateRendered,
    codexHome,
    tableKeys: {
      features: ['hooks', 'goals'],
      'features.multi_agent_v2': ['enabled'],
    },
    mcpServers: ['mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp'],
    filePath: '/tmp/dotted.toml',
  });
  assert.equal(driftA.differs, true);
  assert.deepEqual(driftA.changedKeys, []);
  assert.deepEqual(driftA.mcpDiffKeys, ['mcp_servers.ben-cocos-mcp']);

  // 场景 B: 顶层点分键占用 features，原位更新并按点分键补齐缺失键，产出合法 TOML
  const existingTopDotted = [
    'model = "gpt-6.2-sol"',
    'features.hooks = false',
    '',
  ].join('\n');
  const mergedB = mergeCodexConfigToml({
    existingRaw: existingTopDotted,
    templateRendered,
    codexHome,
    tableKeys: { features: ['hooks', 'goals'] },
    mcpServers: [],
    filePath: '/tmp/top-dotted.toml',
  });
  assert.equal(mergedB.changed, true);
  assert.deepEqual(mergedB.changedKeys, ['features.hooks', 'features.goals']);
  assert.doesNotThrow(() => parseTomlBlocks(mergedB.content, '/tmp/top-dotted.toml'));
  assert.doesNotMatch(mergedB.content, /^\[features\]$/m);
  assert.match(mergedB.content, /features\.hooks = true/);
  assert.match(mergedB.content, /features\.goals = true/);

  // 场景 C: 受控表已被封闭内联表占用且值与模板不一致时，抛出带路径与行号的 ConfigMergeError，拒绝写出非法 TOML
  const existingInlineConflict = [
    '[features]',
    'hooks = true',
    'multi_agent_v2 = { enabled = true }',
    '',
  ].join('\n');
  assert.throws(
    () =>
      mergeCodexConfigToml({
        existingRaw: existingInlineConflict,
        templateRendered,
        codexHome,
        tableKeys: { 'features.multi_agent_v2': ['enabled'] },
        mcpServers: [],
        filePath: '/tmp/inline-conflict.toml',
      }),
    (err) => {
      assert.equal(err instanceof ConfigMergeError, true);
      assert.equal(err.exitCode, 3);
      assert.match(err.message, /\/tmp\/inline-conflict\.toml/);
      assert.match(err.message, /第 3 行/);
      return true;
    },
  );

  // 若内联表内的受控键已经与模板一致，则无变更直接放行
  const existingInlineMatched = [
    '[features]',
    'multi_agent_v2 = { enabled = false }',
    '',
  ].join('\n');
  const matchedInline = mergeCodexConfigToml({
    existingRaw: existingInlineMatched,
    templateRendered,
    codexHome,
    tableKeys: { 'features.multi_agent_v2': ['enabled'] },
    mcpServers: [],
    filePath: '/tmp/inline-ok.toml',
  });
  assert.equal(matchedInline.changed, false);
  assert.equal(matchedInline.content, existingInlineMatched);

  // 场景 D: 祖先 mcp_servers 为内联表时，无法补齐缺失 MCP，抛出 ConfigMergeError 不写出非法 TOML
  const inlineParentMcp = 'mcp_servers = { playwright = { type = "stdio", command = "npx" } }\n';
  assert.throws(
    () =>
      mergeCodexConfigToml({
        existingRaw: inlineParentMcp,
        templateRendered,
        codexHome,
        tableKeys: {},
        mcpServers: ['mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp'],
        filePath: '/tmp/inline-mcp-parent.toml',
      }),
    (err) => {
      assert.equal(err instanceof ConfigMergeError, true);
      assert.equal(err.exitCode, 3);
      assert.match(err.message, /\/tmp\/inline-mcp-parent\.toml/);
      return true;
    },
  );

  // 场景 E: 受控 MCP 带独立子表 [mcp_servers.playwright.env] 时，漂移诊断仅比较主表自身键不误报
  const mcpWithSubtable = [
    '[mcp_servers.playwright]',
    'type = "stdio"',
    'command = "npx"',
    'args = ["@playwright/mcp@latest"]',
    '',
    '[mcp_servers.playwright.env]',
    'DEBUG = "1"',
    '',
  ].join('\n');
  const subtableDrift = diagnoseCodexConfigTomlDrift({
    existingRaw: mcpWithSubtable,
    templateRendered,
    codexHome,
    tableKeys: {},
    mcpServers: ['mcp_servers.playwright'],
    filePath: '/tmp/mcp-subtable.toml',
  });
  assert.equal(subtableDrift.differs, false);
  assert.deepEqual(subtableDrift.mcpDiffKeys, []);
});

test('Finding 3 & 5: 严格校验值语法、尾随垃圾、多行转义、\\u 代理码点，并放行合法日期时间与多行续行', () => {
  const invalidValues = [
    'arr = [, "a"]\n',
    'tbl = { A = }\n',
    'tbl = { A = 1, }\n',
    'tbl = { A = 1, A = 2 }\n',
    '[features]\nhooks = true garbage\n',
    'note = """\nhi\n""" hooks = false\n',
    'bad_bare = not_a_valid_scalar\n',
    'bad_num = 01\n',
    'bad_esc = """hello \\q world"""\n',
    'bad_surrogate = "\\uD800"\n',
    'bad_surrogate_ml = """\\uDFFF"""\n',
    'bad_date = 2026-13-01\n',
  ];

  for (const broken of invalidValues) {
    assert.throws(
      () => parseTomlBlocks(broken, '/tmp/bad-val.toml'),
      (err) => {
        assert.equal(err instanceof ConfigMergeError, true);
        assert.equal(err.exitCode, 3);
        assert.match(err.message, /\/tmp\/bad-val\.toml/);
        return true;
      },
      `预期拦截损坏 TOML: ${JSON.stringify(broken)}`,
    );
  }

  // 合法 TOML 1.0 日期/时间与多行基本字符串行尾反斜杠续行必须放行
  const validLiterals = [
    'dt_z = 2026-12-13T10:00:00Z',
    'dt_space_z = 2026-12-13 10:00:00Z',
    'dt_offset = 2026-12-13 10:00:00.123+08:00',
    'dt_local = 2026-12-13 10:00:00',
    'd_local = 2026-12-13',
    't_local = 10:00:00.123',
    'num_hex = 0xdead_beef',
    'num_float = -6.626e-34',
    'num_inf = +inf',
    'num_nan = nan',
    'continued = """\\',
    '  hello \\',
    '  world""" # 续行后注释',
    '',
  ].join('\n');

  const parsed = parseTomlBlocks(validLiterals, '/tmp/valid-literals.toml');
  assert.equal(parsed.blocks.length, 0);
  assert.ok(parsed.headerLines.length > 0);
});

test('Finding 4: Windows 单反斜杠、双反斜杠与 UNC 路径均正确识别受管 Hook', () => {
  // 单反斜杠与双反斜杠本地盘符路径
  const winHome = 'C:/Users/Demo/.codex';
  const winExisting = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "C:\\Users\\Demo\\.codex\\hooks\\superpowers-reminder.mjs"\'',
    '',
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    'command = \'node "C:\\\\Users\\\\Demo\\\\.codex\\\\hooks\\\\old-double.mjs"\'',
    '',
  ].join('\n');
  const winTemplate = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "C:/Users/Demo/.codex/hooks/superpowers-reminder.mjs"\'',
    '',
  ].join('\n');

  const winMerged = mergeCodexConfigToml({
    existingRaw: winExisting,
    templateRendered: winTemplate,
    codexHome: winHome,
    tableKeys: {},
    mcpServers: [],
    filePath: 'C:/Users/Demo/.codex/config.toml',
  });
  assert.equal(winMerged.changed, true);
  assert.doesNotMatch(winMerged.content, /old-double\.mjs/);
  assert.equal((winMerged.content.match(/superpowers-reminder\.mjs/g) ?? []).length, 1);

  // UNC 路径（含单双反斜杠与 //server/share 形式）
  const uncHome = '//fileserver/profiles/demo/.codex';
  const uncExisting = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "\\\\fileserver\\profiles\\demo\\.codex\\hooks\\superpowers-reminder.mjs"\'',
    '',
    '[[hooks.PreToolUse]]',
    'matcher = ".*"',
    '[[hooks.PreToolUse.hooks]]',
    'type = "command"',
    'command = \'node "\\\\\\\\FILESERVER\\\\profiles\\\\demo\\\\.codex\\\\hooks\\\\old-unc.mjs"\'',
    '',
  ].join('\n');
  const uncTemplate = [
    '[[hooks.UserPromptSubmit]]',
    'matcher = ".*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = \'node "//fileserver/profiles/demo/.codex/hooks/superpowers-reminder.mjs"\'',
    '',
  ].join('\n');

  const uncMerged = mergeCodexConfigToml({
    existingRaw: uncExisting,
    templateRendered: uncTemplate,
    codexHome: uncHome,
    tableKeys: {},
    mcpServers: [],
    filePath: '//fileserver/profiles/demo/.codex/config.toml',
  });
  assert.equal(uncMerged.changed, true);
  assert.doesNotMatch(uncMerged.content, /old-unc\.mjs/);
  assert.equal((uncMerged.content.match(/superpowers-reminder\.mjs/g) ?? []).length, 1);
  assert.match(uncMerged.content, /\/\/fileserver\/profiles\/demo\/\.codex\/hooks\/superpowers-reminder\.mjs/);

  const uncSecond = mergeCodexConfigToml({
    existingRaw: uncMerged.content,
    templateRendered: uncTemplate,
    codexHome: uncHome,
    tableKeys: {},
    mcpServers: [],
    filePath: '//fileserver/profiles/demo/.codex/config.toml',
  });
  assert.equal(uncSecond.changed, false);
  assert.equal(uncSecond.content, uncMerged.content);
});


