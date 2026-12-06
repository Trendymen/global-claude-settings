import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ConfigMergeError as ErrorsConfigMergeError,
  LegacyMigrationError as ErrorsLegacyMigrationError,
} from '../src/errors.mjs';
import {
  ConfigMergeError as JsonMergeConfigMergeError,
  LegacyMigrationError as JsonMergeLegacyMigrationError,
} from '../src/json-merge.mjs';
import {
  HOME_TEXT_EXTENSIONS,
  desanitizeAntigravityHooksEntry,
  desanitizeAntigravityMcpEntry,
  desanitizeHomeText,
  desanitizeSidecarConfig,
  desanitizeSidecarPrompt,
  isHomeTextFile,
  normalizePlatformPath,
  renderAntigravityHooksEntry,
  renderAntigravityMcpEntry,
  renderCodexConfig,
  renderHomeText,
  renderSidecarConfig,
  renderSidecarPrompt,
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

test('toPosixPath 与 normalizePlatformPath 正确处理 darwin、win32 与三斜杠前缀路径', () => {
  assert.equal(toPosixPath('C:\\Users\\Alice Smith\\.agents\\skills'), 'C:/Users/Alice Smith/.agents/skills');
  assert.equal(toPosixPath('///Users/a//b'), '/Users/a/b');
  assert.equal(toPosixPath('\\\\server\\share\\dir'), '//server/share/dir');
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

test('desanitizeHomeText 处理同引号多路径、中文标点、反引号含空格路径与混合斜杠不越界不损毁参数', () => {
  const winCtx = { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' };
  assert.equal(
    desanitizeHomeText('"C:\\Users\\Alice Smith\\a.md and C:\\Users\\Alice Smith\\b.md"', winCtx),
    '"{{HOME}}/a.md and {{HOME}}/b.md"',
  );
  assert.equal(
    desanitizeHomeText("cmd = 'C:\\Users\\Alice Smith\\a\\b.mjs C:\\Users\\Alice Smith\\c\\d.mjs'", winCtx),
    "cmd = '{{HOME}}/a/b.mjs {{HOME}}/c/d.mjs'",
  );
  assert.equal(
    desanitizeHomeText("cmd = 'C:\\Users\\Alice Smith\\a.mjs --re \\d+ --nl \\n'", winCtx),
    "cmd = '{{HOME}}/a.mjs --re \\d+ --nl \\n'",
  );
  assert.equal(
    desanitizeHomeText('`C:\\Users\\Alice Smith\\My Docs\\note.md`', winCtx),
    '`{{HOME}}/My Docs/note.md`',
  );
  assert.equal(
    desanitizeHomeText('C:/Users/Alice Smith/.agents\\skills\\a.md', winCtx),
    '{{HOME}}/.agents/skills/a.md',
  );

  const zhCtx = { homeDir: 'C:\\Users\\Alice', platform: 'win32' };
  assert.equal(
    desanitizeHomeText(
      '遵循（C:\\Users\\Alice\\.agents\\skills\\shuorenhua\\SKILL.md），读取C:\\Users\\Alice\\.agents\\skills\\requesting-code-review\\SKILL.md。',
      zhCtx,
    ),
    '遵循（{{HOME}}/.agents/skills/shuorenhua/SKILL.md），读取{{HOME}}/.agents/skills/requesting-code-review/SKILL.md。',
  );

  const macCtx = { homeDir: '/Users/liuzhuo', platform: 'darwin' };
  assert.equal(
    desanitizeHomeText('目录在 /Users/liuzhuo。（/Users/liuzhuo）[/Users/liuzhuo]', macCtx),
    '目录在 {{HOME}}。（{{HOME}}）[{{HOME}}]',
  );
});

test('render 系列对包含 $& / $$ / $\' 的路径不触发模式注入', () => {
  assert.equal(
    renderHomeText('path={{HOME}}/a.md TAIL', { homeDir: "C:\\Users\\a$&b\\$'c\\$$d", platform: 'win32' }),
    "path=C:/Users/a$&b/$'c/$$d/a.md TAIL",
  );
  assert.equal(
    renderCodexConfig('{{CODEX_HOME}}/a', 'C:\\Users\\a$&b\\.codex'),
    'C:/Users/a$&b/.codex/a',
  );
  const renderedMcp = renderAntigravityMcpEntry(
    { command: '{{NODE_BIN}}', args: ['{{HOME}}/.claude/mcp.cjs'] },
    { homeDir: 'C:\\Users\\a$&b', nodeBin: 'C:\\Users\\a$&b\\node.exe', platform: 'win32' },
  );
  assert.equal(renderedMcp.command, 'C:\\Users\\a$&b\\node.exe');
  assert.equal(renderedMcp.args[0], 'C:\\Users\\a$&b\\.claude\\mcp.cjs');
});

test('desanitizeAntigravityMcpEntry 保留 URL 等非路径参数且规范化含空格子目录', () => {
  const winCtx = { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' };
  const entry = {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: [
      'C:\\Users\\Alice Smith\\My Tools\\mcp-server.cjs',
      '--url',
      'http://127.0.0.1:37777/api',
      '--pattern=\\d+',
    ],
  };
  assert.deepEqual(desanitizeAntigravityMcpEntry(entry, winCtx), {
    command: '{{NODE_BIN}}',
    args: [
      '{{HOME}}/My Tools/mcp-server.cjs',
      '--url',
      'http://127.0.0.1:37777/api',
      '--pattern=\\d+',
    ],
  });
});

test('hooks 渲染与脱敏覆盖 PreInvocation/PostInvocation、含空格 bunBin、JSON 序列化及尾部参数脱敏', () => {
  const templateEntry = {
    PreInvocation: [
      {
        type: 'command',
        command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" hook antigravity-cli session-init --dir "{{HOME}}/.claude-mem"',
        timeout: 30,
      },
    ],
    PostInvocation: [
      {
        type: 'command',
        command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" hook antigravity-cli observation',
        timeout: 30,
      },
    ],
  };
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    bunBin: 'C:\\Program Files\\bun\\bun.exe',
    platform: 'win32',
  };
  const rendered = renderAntigravityHooksEntry(templateEntry, winCtx);
  assert.deepEqual(JSON.parse(JSON.stringify(rendered)), rendered);
  assert.doesNotMatch(rendered.PreInvocation[0].command, /\//);
  assert.deepEqual(desanitizeAntigravityHooksEntry(rendered, winCtx), templateEntry);
});

test('desanitizeSidecarConfig 不误吞说明行/列表/反引号前缀，不误改裸 node 正文，并覆盖反引号边界与 Windows Volta', () => {
  const templateObj = {
    builtin: 'schedule',
    args: [
      [
        '检查 {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs 是否存在',
        '- {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '1. 运行 {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '执行 `{{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --commit`',
        '使用 `{{NODE_BIN}}` 运行脚本',
        '说明：本任务使用 node 执行增量扫描。',
      ].join('\n'),
    ],
    agent_permissions: {
      access_grants: [
        'command({{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs)',
      ],
    },
  };

  // macOS Volta
  const macCtx = { homeDir: '/Users/liuzhuo', nodeBin: '/Users/liuzhuo/.volta/bin/node', platform: 'darwin' };
  const renderedMac = renderSidecarConfig(templateObj, macCtx);
  assert.deepEqual(
    desanitizeSidecarConfig(renderedMac, { homeDir: '/Users/liuzhuo', platform: 'darwin' }),
    templateObj,
  );

  // Windows Volta（nodeBin 位于含空格 homeDir 内部）
  const winVoltaCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Users\\Alice Smith\\AppData\\Local\\Volta\\bin\\node.exe',
    platform: 'win32',
  };
  const renderedWinVolta = renderSidecarConfig(templateObj, winVoltaCtx);
  assert.deepEqual(
    desanitizeSidecarConfig(renderedWinVolta, { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' }),
    templateObj,
  );

  // 裸 node 命令不误改自然语言正文里的 node
  const bareNodeObj = {
    args: [
      '说明：使用 node 执行脚本\n  node /Users/liuzhuo/.claude-mem/scripts/collect-personal-distill.mjs --stage',
    ],
    agent_permissions: {
      access_grants: ['command(node /Users/liuzhuo/.claude-mem/scripts/collect-personal-distill.mjs)'],
    },
  };
  assert.deepEqual(
    desanitizeSidecarConfig(bareNodeObj, { homeDir: '/Users/liuzhuo', platform: 'darwin' }),
    {
      args: [
        '说明：使用 node 执行脚本\n  {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
      ],
      agent_permissions: {
        access_grants: ['command({{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs)'],
      },
    },
  );

  // 仅靠可选兜底 nodeBin 参数脱敏（无 access_grants）
  const fallbackOnly = {
    args: ['使用 `/Users/liuzhuo/.volta/bin/node` 检查 /Users/liuzhuo/.claude-mem/state/a.json'],
  };
  assert.deepEqual(
    desanitizeSidecarConfig(fallbackOnly, {
      homeDir: '/Users/liuzhuo',
      nodeBin: '/Users/liuzhuo/.volta/bin/node',
      platform: 'darwin',
    }),
    {
      args: ['使用 `{{NODE_BIN}}` 检查 {{HOME}}/.claude-mem/state/a.json'],
    },
  );
});

test('desanitizeHomeText 遇全角空格与不换行空格不死循环，且不改写同引号内无关盘符路径', () => {
  const winCtx = { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' };
  assert.equal(
    desanitizeHomeText('`C:\\Users\\Alice Smith\\dir\u3000sub\\a.md`', winCtx),
    '`{{HOME}}/dir\u3000sub/a.md`',
  );
  assert.equal(
    desanitizeHomeText('"C:\\Users\\Alice Smith\\dir\u00a0sub\\a.md"', winCtx),
    '"{{HOME}}/dir\u00a0sub/a.md"',
  );
  assert.equal(
    desanitizeHomeText('"C:\\Users\\Alice Smith\\a.mjs and D:\\Work\\foo\\bar.txt"', winCtx),
    '"{{HOME}}/a.mjs and D:\\Work\\foo\\bar.txt"',
  );
});

test('desanitizeSidecarConfig 在 macOS 与 Windows 下同行多路径说明、前序路径与可执行前缀均零误伤', () => {
  const winTemplate = {
    args: [
      [
        '检查 {{HOME}}/.claude-mem/state/batch.json 与 {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs 是否一致',
        '参考 C:/Docs/guide.md 后运行 {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '使用 {{NODE_BIN}} 执行 {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '子路径前缀保护：{{NODE_BIN}}/extra',
      ].join('\n'),
    ],
    agent_permissions: {
      access_grants: [
        'command({{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs)',
        'read_file({{HOME}}/.claude-mem/state/batch.json)',
      ],
    },
  };

  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  };
  const renderedWin = renderSidecarConfig(winTemplate, winCtx);
  const desanitizedWin = desanitizeSidecarConfig(renderedWin, { homeDir: winCtx.homeDir, platform: 'win32' });
  assert.deepEqual(desanitizedWin, {
    ...winTemplate,
    args: [
      [
        '检查 {{HOME}}/.claude-mem/state/batch.json 与 {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs 是否一致',
        '参考 C:/Docs/guide.md 后运行 {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '使用 {{NODE_BIN}} 执行 {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
        '子路径前缀保护：C:/Program Files/nodejs/node.exe/extra',
      ].join('\n'),
    ],
  });

  const macDocOnly = {
    args: [
      '涉及文件：{{HOME}}/.claude-mem/state/personal-distill-batch.json {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs',
    ],
    agent_permissions: {
      access_grants: [
        'read_file({{HOME}}/.claude-mem/state/personal-distill-batch.json)',
      ],
    },
  };
  const macCtx = { homeDir: '/Users/liuzhuo', nodeBin: '/Users/liuzhuo/.volta/bin/node', platform: 'darwin' };
  const renderedMacDoc = renderSidecarConfig(macDocOnly, macCtx);
  assert.deepEqual(
    desanitizeSidecarConfig(renderedMacDoc, { homeDir: macCtx.homeDir, platform: 'darwin' }),
    macDocOnly,
  );
});

test('src/errors.mjs 独立导出错误类并与 src/json-merge.mjs 保持同引用', () => {
  assert.equal(ErrorsConfigMergeError, JsonMergeConfigMergeError);
  assert.equal(ErrorsLegacyMigrationError, JsonMergeLegacyMigrationError);

  const mergeErr = new ErrorsConfigMergeError('bad placeholder');
  assert.equal(mergeErr instanceof Error, true);
  assert.equal(mergeErr.name, 'ConfigMergeError');
  assert.equal(mergeErr.exitCode, 3);

  const legacyErr = new ErrorsLegacyMigrationError('legacy conflict');
  assert.equal(legacyErr instanceof Error, true);
  assert.equal(legacyErr.name, 'LegacyMigrationError');
  assert.equal(legacyErr.exitCode, 3);
});

test('hooks.json 新 wrapper 形态跨平台往返、裸 node 升级、缺参 fail-fast 与旧模板兼容', () => {
  const wrapperTemplate = {
    SessionStart: [
      {
        type: 'command',
        command:
          '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" context',
        timeout: 30,
      },
    ],
    PreInvocation: [
      {
        type: 'command',
        command:
          '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" session-init',
        timeout: 30,
      },
    ],
    PostToolUse: [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command:
              '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" observation',
            timeout: 30,
          },
        ],
      },
    ],
    PostInvocation: [
      {
        type: 'command',
        command:
          '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" observation',
        timeout: 30,
      },
    ],
    Stop: [
      {
        type: 'command',
        command:
          '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" summarize',
        timeout: 30,
      },
    ],
  };

  // win32 含空格 nodeBin / bunBin / homeDir：纯反斜杠、四段双引号
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    bunBin: 'C:\\Program Files\\bun\\bun.exe',
    platform: 'win32',
  };
  const renderedWin = renderAntigravityHooksEntry(wrapperTemplate, winCtx);
  assert.equal(
    renderedWin.SessionStart[0].command,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\.claude-mem\\scripts\\antigravity-hook-wrapper.mjs" "C:\\Program Files\\bun\\bun.exe" "C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\worker-service.cjs" context',
  );
  assert.equal(
    renderedWin.PostToolUse[0].hooks[0].command,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\.claude-mem\\scripts\\antigravity-hook-wrapper.mjs" "C:\\Program Files\\bun\\bun.exe" "C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\worker-service.cjs" observation',
  );
  assert.doesNotMatch(renderedWin.SessionStart[0].command, /\//);
  assert.deepEqual(desanitizeAntigravityHooksEntry(renderedWin, winCtx), wrapperTemplate);

  // darwin Volta（nodeBin 位于 homeDir 内部）
  const macCtx = {
    homeDir: '/Users/alice',
    nodeBin: '/Users/alice/.volta/bin/node',
    bunBin: '/Users/alice/.bun/bin/bun',
    platform: 'darwin',
  };
  const renderedMac = renderAntigravityHooksEntry(wrapperTemplate, macCtx);
  assert.equal(
    renderedMac.PreInvocation[0].command,
    '"/Users/alice/.volta/bin/node" "/Users/alice/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "/Users/alice/.bun/bin/bun" "/Users/alice/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" session-init',
  );
  assert.deepEqual(desanitizeAntigravityHooksEntry(renderedMac, macCtx), wrapperTemplate);

  // 裸 node / node.exe 命令脱敏升级为标准占位符形态
  const bareWrapperHome = {
    SessionStart: [
      {
        type: 'command',
        command:
          'node /Users/alice/.claude-mem/scripts/antigravity-hook-wrapper.mjs /Users/alice/.bun/bin/bun /Users/alice/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs context',
        timeout: 30,
      },
    ],
    Stop: [
      {
        type: 'command',
        command:
          'node /Users/alice/.claude-mem/scripts/antigravity-hook-wrapper.mjs /Users/alice/.bun/bin/bun /Users/alice/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs summarize --dir /Users/alice/.claude-mem',
        timeout: 30,
      },
    ],
  };
  assert.deepEqual(
    desanitizeAntigravityHooksEntry(bareWrapperHome, { homeDir: '/Users/alice', platform: 'darwin' }),
    {
      SessionStart: wrapperTemplate.SessionStart,
      Stop: [
        {
          type: 'command',
          command:
            '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" summarize --dir {{HOME}}/.claude-mem',
          timeout: 30,
        },
      ],
    },
  );

  const bareWinWrapperHome = {
    SessionStart: [
      {
        type: 'command',
        command:
          'NODE.EXE c:\\users\\alice smith\\.claude-mem\\scripts\\antigravity-hook-wrapper.mjs C:/Users/Alice Smith/.bun/bin/bun.exe C:\\Users\\Alice Smith\\.claude\\plugins\\marketplaces\\thedotmack\\plugin\\scripts\\worker-service.cjs context --dir c:\\users\\alice smith\\.claude-mem',
        timeout: 30,
      },
    ],
  };
  assert.deepEqual(
    desanitizeAntigravityHooksEntry(bareWinWrapperHome, { homeDir: winCtx.homeDir, platform: 'win32' }),
    {
      SessionStart: [
        {
          type: 'command',
          command:
            '"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" context --dir {{HOME}}/.claude-mem',
          timeout: 30,
        },
      ],
    },
  );

  // 无引号裸占位符模板经 renderAntigravityHooksEntry 渲染后同样生成双引号规范化路径
  const unquotedWrapperTemplate = {
    SessionStart: [
      {
        type: 'command',
        command:
          '{{NODE_BIN}} {{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs {{BUN_BIN}} {{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs context',
        timeout: 30,
      },
    ],
  };
  assert.equal(
    renderAntigravityHooksEntry(unquotedWrapperTemplate, winCtx).SessionStart[0].command,
    renderedWin.SessionStart[0].command,
  );
  assert.equal(
    renderAntigravityHooksEntry(unquotedWrapperTemplate, macCtx).SessionStart[0].command,
    '"/Users/alice/.volta/bin/node" "/Users/alice/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "/Users/alice/.bun/bin/bun" "/Users/alice/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" context',
  );

  // 缺/空白入参 fail-fast 校验
  for (const badNode of [undefined, null, '', '   ', 123]) {
    assert.throws(
      () =>
        renderAntigravityHooksEntry(wrapperTemplate, {
          homeDir: '/Users/alice',
          nodeBin: badNode,
          bunBin: '/Users/alice/.bun/bin/bun',
          platform: 'darwin',
        }),
      (err) => err instanceof ErrorsConfigMergeError && err.exitCode === 3,
    );
  }
  for (const badBun of [undefined, null, '', '   ']) {
    assert.throws(
      () =>
        renderAntigravityHooksEntry(wrapperTemplate, {
          homeDir: '/Users/alice',
          nodeBin: '/Users/alice/.volta/bin/node',
          bunBin: badBun,
          platform: 'darwin',
        }),
      (err) => err instanceof ErrorsConfigMergeError && err.exitCode === 3,
    );
  }
  for (const badHome of [undefined, null, '', '   ']) {
    assert.throws(
      () =>
        renderAntigravityHooksEntry(wrapperTemplate, {
          homeDir: badHome,
          nodeBin: '/Users/alice/.volta/bin/node',
          bunBin: '/Users/alice/.bun/bin/bun',
          platform: 'darwin',
        }),
      (err) => err instanceof ErrorsConfigMergeError && err.exitCode === 3,
    );
  }

  // 向后兼容：旧模板不含 {{NODE_BIN}} 且不传 nodeBin 时正常工作
  const legacyDirect = {
    SessionStart: [
      {
        type: 'command',
        command: '"{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" context',
        timeout: 30,
      },
    ],
  };
  const renderedLegacy = renderAntigravityHooksEntry(legacyDirect, {
    homeDir: '/Users/alice',
    bunBin: '/Users/alice/.bun/bin/bun',
    platform: 'darwin',
  });
  assert.equal(
    renderedLegacy.SessionStart[0].command,
    '"/Users/alice/.bun/bin/bun" "/Users/alice/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" context',
  );
});

test('sidecar.json command 双向渲染/脱敏及非 node 命令保护', () => {
  const sidecarTemplate = {
    display_name: 'claude-mem personal 提炼',
    command: '{{NODE_BIN}}',
    args: ['scheduler.mjs'],
    env: {
      DISTILL_MODEL: 'gemini-4-neon-xhigh',
    },
    restart_policy: 'always',
    agent_permissions: {
      access_grants: [
        'command({{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs)',
        'read_file({{HOME}}/.claude-mem/state/personal-distill-batch.json)',
      ],
    },
  };

  // win32 正向渲染纯反斜杠且往返零 diff
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  };
  const renderedWin = renderSidecarConfig(sidecarTemplate, winCtx);
  assert.equal(renderedWin.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.doesNotMatch(renderedWin.command, /\//);
  assert.deepEqual(renderedWin.args, ['scheduler.mjs']);
  assert.equal(
    renderedWin.agent_permissions.access_grants[0],
    'command(C:/Program Files/nodejs/node.exe C:/Users/Alice Smith/.claude-mem/scripts/collect-personal-distill.mjs)',
  );
  assert.deepEqual(
    desanitizeSidecarConfig(renderedWin, { homeDir: winCtx.homeDir, platform: 'win32' }),
    sidecarTemplate,
  );

  // darwin Volta 正向渲染纯正斜杠且往返零 diff
  const macCtx = {
    homeDir: '/Users/alice',
    nodeBin: '/Users/alice/.volta/bin/node',
    platform: 'darwin',
  };
  const renderedMac = renderSidecarConfig(sidecarTemplate, macCtx);
  assert.equal(renderedMac.command, '/Users/alice/.volta/bin/node');
  assert.deepEqual(
    desanitizeSidecarConfig(renderedMac, { homeDir: macCtx.homeDir, platform: 'darwin' }),
    sidecarTemplate,
  );

  // 裸 node / node.exe、任意绝对路径与 nodeBin 规范化等价均可脱敏为 {{NODE_BIN}}
  for (const variant of [
    { command: 'node', ctx: { homeDir: '/Users/alice', platform: 'darwin' } },
    { command: 'node.exe', ctx: { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32' } },
    { command: '/opt/node-22/bin/node', ctx: { homeDir: '/Users/alice', platform: 'darwin' } },
    {
      command: '"C:/Custom/Wrapper/"',
      ctx: { homeDir: 'C:\\Users\\Alice Smith', nodeBin: 'C:\\custom\\wrapper', platform: 'win32' },
    },
  ]) {
    const out = desanitizeSidecarConfig({ command: variant.command, args: ['scheduler.mjs'] }, variant.ctx);
    assert.equal(out.command, '{{NODE_BIN}}', `应当还原为 {{NODE_BIN}}: ${variant.command}`);
  }

  // 非 node 命令保护：不替换为 {{NODE_BIN}}，且不污染 args / access_grants 中的同路径文本
  const nonNodeHome = {
    command: '/Users/alice/bin/custom-runner',
    args: [
      'scheduler.mjs',
      '执行 /Users/alice/bin/custom-runner 处理任务',
    ],
    agent_permissions: {
      access_grants: [
        'read_file(/Users/alice/bin/custom-runner)',
        'command(/Users/alice/bin/custom-runner --check)',
      ],
    },
  };
  assert.deepEqual(
    desanitizeSidecarConfig(nonNodeHome, {
      homeDir: '/Users/alice',
      nodeBin: '/Users/alice/.volta/bin/node',
      platform: 'darwin',
    }),
    {
      command: '{{HOME}}/bin/custom-runner',
      args: [
        'scheduler.mjs',
        '执行 {{HOME}}/bin/custom-runner 处理任务',
      ],
      agent_permissions: {
        access_grants: [
          'read_file({{HOME}}/bin/custom-runner)',
          'command({{HOME}}/bin/custom-runner --check)',
        ],
      },
    },
  );

  // Windows 含空格子目录中的非 node command 双向往返零 diff，不残留反斜杠
  const winNonNodeTemplate = {
    command: '{{HOME}}/My Tools/custom-runner.exe',
    args: ['scheduler.mjs'],
  };
  const renderedWinNonNode = renderSidecarConfig(winNonNodeTemplate, winCtx);
  assert.equal(renderedWinNonNode.command, 'C:\\Users\\Alice Smith\\My Tools\\custom-runner.exe');
  assert.deepEqual(
    desanitizeSidecarConfig(renderedWinNonNode, { homeDir: winCtx.homeDir, platform: 'win32' }),
    winNonNodeTemplate,
  );
  assert.deepEqual(
    desanitizeSidecarConfig(
      { command: 'c:/users/alice smith/My Tools\\custom-runner.exe', args: ['scheduler.mjs'] },
      { homeDir: winCtx.homeDir, platform: 'win32' },
    ),
    winNonNodeTemplate,
  );
});

test('renderSidecarPrompt 与 desanitizeSidecarPrompt 在 darwin Volta 与 win32 含空格路径往返零 diff', () => {
  const promptTemplate = [
    '# 个人经验每日提炼任务',
    '',
    '1. 执行前置收集：',
    '   {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage',
    '2. 读取待处理批次：{{HOME}}/.claude-mem/state/personal-distill-batch.json',
    '3. 提交写入：',
    '   {{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --commit',
  ].join('\n');

  // darwin Volta（nodeBin 位于 homeDir 内）
  const macCtx = {
    homeDir: '/Users/alice',
    nodeBin: '/Users/alice/.volta/bin/node',
    platform: 'darwin',
  };
  const renderedMac = renderSidecarPrompt(promptTemplate, macCtx);
  assert.equal(
    renderedMac,
    [
      '# 个人经验每日提炼任务',
      '',
      '1. 执行前置收集：',
      '   /Users/alice/.volta/bin/node /Users/alice/.claude-mem/scripts/collect-personal-distill.mjs --stage',
      '2. 读取待处理批次：/Users/alice/.claude-mem/state/personal-distill-batch.json',
      '3. 提交写入：',
      '   /Users/alice/.volta/bin/node /Users/alice/.claude-mem/scripts/collect-personal-distill.mjs --commit',
    ].join('\n'),
  );
  assert.equal(
    desanitizeSidecarPrompt(renderedMac, { homeDir: macCtx.homeDir, platform: 'darwin' }),
    promptTemplate,
  );

  // win32 含空格 node.exe + 含空格 homeDir
  const winCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
  };
  const renderedWin = renderSidecarPrompt(promptTemplate, winCtx);
  assert.equal(
    renderedWin,
    [
      '# 个人经验每日提炼任务',
      '',
      '1. 执行前置收集：',
      '   "C:/Program Files/nodejs/node.exe" "C:/Users/Alice Smith/.claude-mem/scripts/collect-personal-distill.mjs" --stage',
      '2. 读取待处理批次：C:/Users/Alice Smith/.claude-mem/state/personal-distill-batch.json',
      '3. 提交写入：',
      '   "C:/Program Files/nodejs/node.exe" "C:/Users/Alice Smith/.claude-mem/scripts/collect-personal-distill.mjs" --commit',
    ].join('\n'),
  );
  assert.equal(
    desanitizeSidecarPrompt(renderedWin, { homeDir: winCtx.homeDir, platform: 'win32' }),
    promptTemplate,
  );

  // win32 Volta（nodeBin 位于含空格 homeDir 内）
  const winVoltaCtx = {
    homeDir: 'C:\\Users\\Alice Smith',
    nodeBin: 'C:\\Users\\Alice Smith\\AppData\\Local\\Volta\\bin\\node.exe',
    platform: 'win32',
  };
  const renderedWinVolta = renderSidecarPrompt(promptTemplate, winVoltaCtx);
  assert.equal(
    desanitizeSidecarPrompt(renderedWinVolta, { homeDir: winVoltaCtx.homeDir, platform: 'win32' }),
    promptTemplate,
  );
});
