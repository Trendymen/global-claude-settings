import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HOME_TEXT_EXTENSIONS,
  desanitizeAntigravityHooksEntry,
  desanitizeAntigravityMcpEntry,
  desanitizeHomeText,
  desanitizeSidecarConfig,
  isHomeTextFile,
  normalizePlatformPath,
  renderAntigravityHooksEntry,
  renderAntigravityMcpEntry,
  renderCodexConfig,
  renderHomeText,
  renderSidecarConfig,
  toPosixPath,
} from '../src/placeholders.mjs';

test('isHomeTextFile 仅匹配声明的文本扩展名且忽略大小写', () => {
  assert.equal(HOME_TEXT_EXTENSIONS instanceof Set, true);
  for (const name of ['AGENTS.md', 'docs/SPEC.MD', 'agents/reviewer.toml', 'a.yaml', 'b.yml', 'c.json', 'note.txt']) {
    assert.equal(isHomeTextFile(name), true, `应识别为文本文件: ${name}`);
  }
  for (const name of ['hooks/hook.mjs', 'scripts/run.js', 'shot.png', 'LICENSE']) {
    assert.equal(isHomeTextFile(name), false, `不应识别为文本文件: ${name}`);
  }
});

test('toPosixPath 与 normalizePlatformPath 正确处理 darwin 与 win32 路径', () => {
  assert.equal(toPosixPath('C:\\Users\\Alice Smith\\.agents\\skills'), 'C:/Users/Alice Smith/.agents/skills');
  assert.equal(
    normalizePlatformPath('win32', 'C:/Users/Alice Smith/.claude/plugins/mcp-server.cjs'),
    'C:\\Users\\Alice Smith\\.claude\\plugins\\mcp-server.cjs',
  );
  assert.equal(
    normalizePlatformPath('darwin', '/Users/liuzhuo///.claude/plugins/mcp-server.cjs'),
    '/Users/liuzhuo/.claude/plugins/mcp-server.cjs',
  );
});

test('renderCodexConfig 保持既有 CODEX_HOME 正斜杠替换行为', () => {
  const rendered = renderCodexConfig(
    "command = 'node \"{{CODEX_HOME}}/hooks/a.mjs\"'\nsecond = '{{CODEX_HOME}}'",
    'C:\\Users\\Alice Smith\\.codex',
  );
  assert.equal(
    rendered,
    "command = 'node \"C:/Users/Alice Smith/.codex/hooks/a.mjs\"'\nsecond = 'C:/Users/Alice Smith/.codex'",
  );
});

test('renderHomeText 与 desanitizeHomeText 在 darwin 下避免前缀误伤并保留字面 ~', () => {
  const ctx = { homeDir: '/Users/li', platform: 'darwin' };
  const template = [
    '契约：{{HOME}}/.agents/skills/requesting-code-review/references/reviewer-contract.md',
    '指针：~/.gemini/GEMINI.md',
    '其他用户目录：/Users/liuzhuo/.agents/skills/shuorenhua/SKILL.md',
    '括号形式：read_file({{HOME}}/.claude-mem/state/batch.json)',
    '裸家目录：{{HOME}}',
  ].join('\n');

  const rendered = renderHomeText(template, ctx);
  assert.equal(
    rendered,
    [
      '契约：/Users/li/.agents/skills/requesting-code-review/references/reviewer-contract.md',
      '指针：~/.gemini/GEMINI.md',
      '其他用户目录：/Users/liuzhuo/.agents/skills/shuorenhua/SKILL.md',
      '括号形式：read_file(/Users/li/.claude-mem/state/batch.json)',
      '裸家目录：/Users/li',
    ].join('\n'),
  );

  assert.equal(desanitizeHomeText(rendered, ctx), template);
});

test('renderHomeText 与 desanitizeHomeText 在 win32 含空格路径与混合大小写/反斜杠下往返零 diff', () => {
  const ctx = { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' };
  const template = [
    'skill: {{HOME}}/.agents/skills/shuorenhua/SKILL.md',
    'repo: "{{HOME}}/webstorm_project/opencodex-relay"',
    'literal: ~/.gemini/GEMINI.md',
  ].join('\n');

  const rendered = renderHomeText(template, ctx);
  assert.equal(
    rendered,
    [
      'skill: C:/Users/Alice Smith/.agents/skills/shuorenhua/SKILL.md',
      'repo: "C:/Users/Alice Smith/webstorm_project/opencodex-relay"',
      'literal: ~/.gemini/GEMINI.md',
    ].join('\n'),
  );
  assert.equal(desanitizeHomeText(rendered, ctx), template);

  const mixedVariant = [
    'skill: c:/users/alice smith/.agents/skills/shuorenhua/SKILL.md',
    'repo: "C:\\Users\\Alice Smith\\webstorm_project\\opencodex-relay"',
    'literal: ~/.gemini/GEMINI.md',
  ].join('\n');
  assert.equal(desanitizeHomeText(mixedVariant, ctx), template);
});

test('renderAntigravityMcpEntry 与 desanitizeAntigravityMcpEntry 在 win32 生成纯反斜杠且往返零 diff', () => {
  const templateEntry = {
    command: '{{NODE_BIN}}',
    args: ['{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/mcp-server.cjs'],
  };
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  };

  const rendered = renderAntigravityMcpEntry(templateEntry, winCtx);
  assert.equal(rendered.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(
    rendered.args[0],
    'C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\mcp-server.cjs',
  );
  assert.doesNotMatch(rendered.command, /\//);
  assert.doesNotMatch(rendered.args[0], /\//);
  assert.deepEqual(JSON.parse(JSON.stringify(rendered)), rendered);
  assert.deepEqual(desanitizeAntigravityMcpEntry(rendered, winCtx), templateEntry);
  assert.equal(templateEntry.command, '{{NODE_BIN}}');

  const darwinCtx = {
    homeDir: '/Users/liuzhuo',
    nodeBin: '/Users/liuzhuo/.volta/bin/node',
    platform: 'darwin',
  };
  const renderedMac = renderAntigravityMcpEntry(templateEntry, darwinCtx);
  assert.equal(renderedMac.command, '/Users/liuzhuo/.volta/bin/node');
  assert.equal(
    renderedMac.args[0],
    '/Users/liuzhuo/.claude/plugins/marketplaces/thedotmack/plugin/scripts/mcp-server.cjs',
  );
  assert.deepEqual(desanitizeAntigravityMcpEntry(renderedMac, darwinCtx), templateEntry);
});

test('renderAntigravityHooksEntry 与 desanitizeAntigravityHooksEntry 同时覆盖扁平与嵌套结构及旧无引号升级', () => {
  const templateEntry = {
    SessionStart: [
      {
        type: 'command',
        command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" hook antigravity-cli context',
        timeout: 30,
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" hook antigravity-cli observation',
            timeout: 30,
          },
        ],
      },
    ],
    Stop: [
      {
        type: 'command',
        command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" hook antigravity-cli summarize',
        timeout: 30,
      },
    ],
  };

  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    bunBin: 'C:\\Users\\Alice Smith\\.bun\\bin\\bun.exe',
    platform: 'win32',
  };
  const renderedWin = renderAntigravityHooksEntry(templateEntry, winCtx);
  assert.equal(
    renderedWin.SessionStart[0].command,
    '"C:\\Users\\Alice Smith\\.bun\\bin\\bun.exe" "C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\worker-service.cjs" hook antigravity-cli context',
  );
  assert.equal(
    renderedWin.PostToolUse[0].hooks[0].command,
    '"C:\\Users\\Alice Smith\\.bun\\bin\\bun.exe" "C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\worker-service.cjs" hook antigravity-cli observation',
  );
  assert.doesNotMatch(renderedWin.SessionStart[0].command, /\//);
  assert.equal(renderedWin.SessionStart[0].command.endsWith('"'), false);
  assert.deepEqual(desanitizeAntigravityHooksEntry(renderedWin, winCtx), templateEntry);

  const legacyUnquotedMac = {
    SessionStart: [
      {
        type: 'command',
        command: '/Users/liuzhuo/.bun/bin/bun /Users/liuzhuo/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs hook antigravity-cli context',
        timeout: 30,
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: '/Users/liuzhuo/.bun/bin/bun /Users/liuzhuo/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs hook antigravity-cli observation',
            timeout: 30,
          },
        ],
      },
    ],
    Stop: [
      {
        type: 'command',
        command: '/Users/liuzhuo/.bun/bin/bun /Users/liuzhuo/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs hook antigravity-cli summarize',
        timeout: 30,
      },
    ],
  };
  assert.deepEqual(
    desanitizeAntigravityHooksEntry(legacyUnquotedMac, { homeDir: '/Users/liuzhuo', platform: 'darwin' }),
    templateEntry,
  );

  const fallbackEntry = {
    Stop: [
      {
        type: 'command',
        command: '"/Users/liuzhuo/.bun/bin/bun" "/Users/liuzhuo/custom/script.js" --flag',
        timeout: 10,
      },
    ],
  };
  assert.deepEqual(
    desanitizeAntigravityHooksEntry(fallbackEntry, { homeDir: '/Users/liuzhuo', platform: 'darwin' }),
    {
      Stop: [
        {
          type: 'command',
          command: '"{{BUN_BIN}}" "{{HOME}}/custom/script.js" --flag',
          timeout: 10,
        },
      ],
    },
  );
});

test('renderSidecarConfig 与 desanitizeSidecarConfig 严格先脱敏 NODE_BIN 后 HOME 并兼容含空格路径', () => {
  const templateObj = {
    builtin: 'schedule',
    args: [
      'CRON_TZ=Asia/Shanghai 30 22 * * *',
      'agentapi',
      'new-conversation',
      '--',
      [
        '## 步骤 1',
        '  {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '读取 {{HOME}}/.claude-mem/state/personal-distill-batch.json',
        '## 步骤 4',
        '  {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --commit',
      ].join('\n'),
    ],
    agent_permissions: {
      access_grants: [
        'command({{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs)',
        'read_file({{HOME}}/.claude-mem/state/personal-distill-batch.json)',
        'read_file({{HOME}}/.gemini/antigravity/mcp/claude-mem)',
      ],
    },
  };

  // 场景 1: macOS，nodeBin 位于 homeDir 内部（Volta shim），验证不被 {{HOME}} 抢先吞噬
  const macCtx = {
    homeDir: '/Users/liuzhuo',
    nodeBin: '/Users/liuzhuo/.volta/bin/node',
    platform: 'darwin',
  };
  const renderedMac = renderSidecarConfig(templateObj, macCtx);
  assert.match(
    renderedMac.args[4],
    /  \/Users\/liuzhuo\/\.volta\/bin\/node \/Users\/liuzhuo\/\.claude-mem\/scripts\/collect-personal-distill\.mjs --stage/,
  );
  assert.equal(
    renderedMac.agent_permissions.access_grants[0],
    'command(/Users/liuzhuo/.volta/bin/node /Users/liuzhuo/.claude-mem/scripts/collect-personal-distill.mjs)',
  );
  assert.deepEqual(
    desanitizeSidecarConfig(renderedMac, { homeDir: '/Users/liuzhuo', platform: 'darwin' }),
    templateObj,
  );

  // 场景 2: Windows，nodeBin 与 homeDir 均含空格，args[] 自动双引号保护，access_grants 无引号，往返零 diff
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  };
  const renderedWin = renderSidecarConfig(templateObj, winCtx);
  assert.match(
    renderedWin.args[4],
    /  "C:\/Program Files\/nodejs\/node\.exe" "C:\/Users\/Alice Smith\/\.claude-mem\/scripts\/collect-personal-distill\.mjs" --stage/,
  );
  assert.match(
    renderedWin.args[4],
    /  "C:\/Program Files\/nodejs\/node\.exe" "C:\/Users\/Alice Smith\/\.claude-mem\/scripts\/collect-personal-distill\.mjs" --commit/,
  );
  assert.equal(
    renderedWin.agent_permissions.access_grants[0],
    'command(C:/Program Files/nodejs/node.exe C:/Users/Alice Smith/.claude-mem/scripts/collect-personal-distill.mjs)',
  );
  assert.equal(
    renderedWin.agent_permissions.access_grants[1],
    'read_file(C:/Users/Alice Smith/.claude-mem/state/personal-distill-batch.json)',
  );
  assert.deepEqual(
    desanitizeSidecarConfig(renderedWin, { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' }),
    templateObj,
  );
});
