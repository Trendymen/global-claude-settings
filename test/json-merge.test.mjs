import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ConfigMergeError,
  LegacyMigrationError,
  diagnoseWhitelistedDrift,
  mergeFlatWhitelistedKeys,
  mergeNestedKey,
  mergeSkillsJson,
  mergeWhitelistedPaths,
  parseJsonObject,
  serializeJson,
} from '../src/json-merge.mjs';

test('错误类型携带退出码 3 与精确错误名', () => {
  const mergeErr = new ConfigMergeError('bad json');
  assert.equal(mergeErr.name, 'ConfigMergeError');
  assert.equal(mergeErr.exitCode, 3);

  const legacyErr = new LegacyMigrationError('real file found');
  assert.equal(legacyErr.name, 'LegacyMigrationError');
  assert.equal(legacyErr.exitCode, 3);
});

test('parseJsonObject 拒绝非法 JSON 与非 plain object 顶层且不泄露敏感原文', () => {
  for (const raw of ['', '{broken "API_KEY":"super-secret-value"', '[]', 'null', '"str"', '123']) {
    assert.throws(
      () => parseJsonObject(raw, '/tmp/config.json'),
      (err) => {
        assert.equal(err instanceof ConfigMergeError, true);
        assert.equal(err.exitCode, 3);
        assert.match(err.message, /\/tmp\/config\.json/);
        assert.doesNotMatch(err.message, /super-secret-value/);
        return true;
      },
    );
  }
  assert.deepEqual(parseJsonObject('{"a":1}', '/tmp/ok.json'), { a: 1 });
  assert.equal(serializeJson({ a: 1 }), '{\n  "a": 1\n}\n');
});

test('mergeWhitelistedPaths 在新机写模板、老机保留本机态并跳过无变化与拦截结构冲突', () => {
  const templateObj = {
    plugins: {
      'codex-migrated': { enabled: true },
      swarm: { enabled: true },
    },
    userSettings: {
      agentSoundVolume: 75,
      themeMode: 'THEME_MODE_INHERIT',
    },
  };
  const managedPaths = [
    ['plugins', 'codex-migrated', 'enabled'],
    ['plugins', 'swarm', 'enabled'],
    ['userSettings', 'agentSoundVolume'],
    ['userSettings', 'themeMode'],
  ];

  // 新机
  const fresh = mergeWhitelistedPaths(undefined, templateObj, managedPaths, { filePath: '/tmp/config.json' });
  assert.equal(fresh.changed, true);
  assert.deepEqual(fresh.changedKeys, [
    'plugins.codex-migrated.enabled',
    'plugins.swarm.enabled',
    'userSettings.agentSoundVolume',
    'userSettings.themeMode',
  ]);
  assert.deepEqual(JSON.parse(fresh.content), templateObj);

  // 老机保留 gdrive/superpowers/sidecars/remoteControlHostname/未知键，仅改差异白名单键
  const existing = {
    plugins: {
      'codex-migrated': { enabled: false },
      gdrive: { installedFrom: { version: '0.0.12' } },
      superpowers: { installedFrom: { version: '7.0.2' } },
      swarm: { enabled: true },
    },
    sidecars: {
      'claude-mem-personal-distill': { projectId: 'uuid-123', enabled: true },
    },
    userSettings: {
      agentSoundVolume: 50,
      themeMode: 'THEME_MODE_INHERIT',
      remoteControlHostname: 'ben-macbook-pro-local-super-ray',
      permissionGrantsV2Migrated: true,
      customUnknownFlag: 'keep-me',
    },
  };
  const merged = mergeWhitelistedPaths(JSON.stringify(existing), templateObj, managedPaths, {
    filePath: '/tmp/config.json',
  });
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.changedKeys, ['plugins.codex-migrated.enabled', 'userSettings.agentSoundVolume']);
  const parsed = JSON.parse(merged.content);
  assert.equal(parsed.plugins['codex-migrated'].enabled, true);
  assert.equal(parsed.userSettings.agentSoundVolume, 75);
  assert.deepEqual(parsed.plugins.gdrive, existing.plugins.gdrive);
  assert.deepEqual(parsed.plugins.superpowers, existing.plugins.superpowers);
  assert.deepEqual(parsed.sidecars, existing.sidecars);
  assert.equal(parsed.userSettings.remoteControlHostname, 'ben-macbook-pro-local-super-ray');
  assert.equal(parsed.userSettings.permissionGrantsV2Migrated, true);
  assert.equal(parsed.userSettings.customUnknownFlag, 'keep-me');

  // 再次合并无差异
  const unchanged = mergeWhitelistedPaths(merged.content, templateObj, managedPaths, {
    filePath: '/tmp/config.json',
  });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.changedKeys, []);

  // 父节点类型冲突抛 ConfigMergeError
  assert.throws(
    () => mergeWhitelistedPaths('{"userSettings":[]}', templateObj, managedPaths, { filePath: '/tmp/config.json' }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
  assert.throws(
    () => mergeWhitelistedPaths('{"plugins":{"codex-migrated":"broken"}}', templateObj, managedPaths, {
      filePath: '/tmp/config.json',
    }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
});

test('mergeFlatWhitelistedKeys 仅覆盖受管键并完整保留本机密钥、设备 UUID 与项目映射', () => {
  const templateObj = {
    CLAUDE_MEM_PROVIDER: 'gemini',
    CLAUDE_MEM_MODE: 'code--zh',
  };
  const managedKeys = ['CLAUDE_MEM_PROVIDER', 'CLAUDE_MEM_MODE'];

  const fresh = mergeFlatWhitelistedKeys(undefined, templateObj, managedKeys, { filePath: '/tmp/settings.json' });
  assert.equal(fresh.changed, true);
  assert.deepEqual(JSON.parse(fresh.content), templateObj);

  const existing = {
    CLAUDE_MEM_PROVIDER: 'openai',
    CLAUDE_MEM_MODE: 'code--zh',
    CLAUDE_MEM_GEMINI_API_KEY: 'secret-key-do-not-touch',
    CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID: 'device-uuid-999',
    CLAUDE_MEM_PROJECT_ENVIRONMENTS: '[{"name":"repo"}]',
    EXTRA_LOCAL: 'keep',
  };
  const merged = mergeFlatWhitelistedKeys(JSON.stringify(existing), templateObj, managedKeys, {
    filePath: '/tmp/settings.json',
  });
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.changedKeys, ['CLAUDE_MEM_PROVIDER']);
  const parsed = JSON.parse(merged.content);
  assert.equal(parsed.CLAUDE_MEM_PROVIDER, 'gemini');
  assert.equal(parsed.CLAUDE_MEM_GEMINI_API_KEY, 'secret-key-do-not-touch');
  assert.equal(parsed.CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID, 'device-uuid-999');
  assert.equal(parsed.CLAUDE_MEM_PROJECT_ENVIRONMENTS, '[{"name":"repo"}]');
  assert.equal(parsed.EXTRA_LOCAL, 'keep');

  const unchanged = mergeFlatWhitelistedKeys(merged.content, templateObj, managedKeys, {
    filePath: '/tmp/settings.json',
  });
  assert.equal(unchanged.changed, false);

  assert.throws(
    () => mergeFlatWhitelistedKeys('{bad', templateObj, managedKeys, { filePath: '/tmp/settings.json' }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
});

test('mergeNestedKey 支持嵌套子键（mcp_config）与顶层命名键（hooks）合并及冲突校验', () => {
  const mcpVal = { command: '/usr/bin/node', args: ['/Users/u/mcp.cjs'] };
  const existingMcp = {
    mcpServers: {
      peekaboo: { command: '/opt/homebrew/bin/peekaboo', args: ['mcp', 'serve'] },
    },
  };
  const mergedMcp = mergeNestedKey(JSON.stringify(existingMcp), 'mcpServers', 'claude-mem', mcpVal, {
    filePath: '/tmp/mcp_config.json',
  });
  assert.equal(mergedMcp.changed, true);
  assert.deepEqual(mergedMcp.changedKeys, ['mcpServers.claude-mem']);
  assert.deepEqual(JSON.parse(mergedMcp.content), {
    mcpServers: {
      peekaboo: existingMcp.mcpServers.peekaboo,
      'claude-mem': mcpVal,
    },
  });
  assert.equal(
    mergeNestedKey(mergedMcp.content, 'mcpServers', 'claude-mem', { args: ['/Users/u/mcp.cjs'], command: '/usr/bin/node' }, {
      filePath: '/tmp/mcp_config.json',
    }).changed,
    false,
  );

  // 容器非 plain object 抛 ConfigMergeError
  assert.throws(
    () => mergeNestedKey('{"mcpServers":[]}', 'mcpServers', 'claude-mem', mcpVal, { filePath: '/tmp/mcp.json' }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );

  // 顶层 hooks 合并保留其他 hook 组
  const hooksVal = { SessionStart: [{ type: 'command', command: 'bun run' }] };
  const existingHooks = { 'other-hook': { Stop: [{ type: 'command', command: 'echo ok' }] } };
  const mergedHooks = mergeNestedKey(JSON.stringify(existingHooks), null, 'claude-mem', hooksVal, {
    filePath: '/tmp/hooks.json',
  });
  assert.equal(mergedHooks.changed, true);
  assert.deepEqual(mergedHooks.changedKeys, ['claude-mem']);
  assert.deepEqual(JSON.parse(mergedHooks.content), {
    ...existingHooks,
    'claude-mem': hooksVal,
  });
});

test('mergeSkillsJson 处理新机、精确命中、等价规范化、安全去重与冲突拦截', () => {
  const winOpts = { homeDir: 'C:\\Users\\Alice Smith', platform: 'win32', filePath: '/tmp/skills.json' };
  const expectedPath = 'C:/Users/Alice Smith/.agents/skills';

  // 新机
  const fresh = mergeSkillsJson(undefined, winOpts);
  assert.equal(fresh.changed, true);
  assert.deepEqual(JSON.parse(fresh.content), { entries: [{ path: expectedPath }] });

  // 精确命中 -> unchanged
  assert.equal(mergeSkillsJson(fresh.content, winOpts).changed, false);

  // 等价项（~、尾斜杠、Windows 反斜杠/大小写）原地升级，保留 exclude 与其他项及 inherits
  const tildeExisting = {
    inherits: [{ path: '/shared/skills.json' }],
    entries: [
      { path: '~/.agents/skills/', exclude: ['experimental-.*'] },
      { path: 'D:/team-skills' },
    ],
  };
  const upgraded = mergeSkillsJson(JSON.stringify(tildeExisting), winOpts);
  assert.equal(upgraded.changed, true);
  assert.deepEqual(JSON.parse(upgraded.content), {
    inherits: [{ path: '/shared/skills.json' }],
    entries: [
      { path: expectedPath, exclude: ['experimental-.*'] },
      { path: 'D:/team-skills' },
    ],
  });

  // 多条等价项：无互异过滤规则时去重保留首条
  const dupSafe = {
    entries: [
      { path: 'c:\\users\\alice smith\\.agents\\skills\\', exclude: ['foo'] },
      { path: '~/.agents/skills' },
      { path: expectedPath, exclude: ['foo'] },
    ],
  };
  const deduped = mergeSkillsJson(JSON.stringify(dupSafe), winOpts);
  assert.equal(deduped.changed, true);
  assert.deepEqual(JSON.parse(deduped.content), {
    entries: [{ path: expectedPath, exclude: ['foo'] }],
  });

  // 多条等价项含互异过滤规则 -> 抛 ConfigMergeError
  const dupConflict = {
    entries: [
      { path: '~/.agents/skills', exclude: ['a'] },
      { path: expectedPath, exclude: ['b'] },
    ],
  };
  assert.throws(
    () => mergeSkillsJson(JSON.stringify(dupConflict), winOpts),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );

  // 非法 entries 结构 -> 抛 ConfigMergeError
  for (const invalid of ['{"entries":"not-array"}', '{"entries":[null]}', '{"entries":[{}]}', '{"entries":[{"path":"  "}]}']) {
    assert.throws(
      () => mergeSkillsJson(invalid, winOpts),
      (err) => err instanceof ConfigMergeError && err.exitCode === 3,
    );
  }
});

test('diagnoseWhitelistedDrift 仅返回差异与未归类键名且绝不泄露敏感值', () => {
  const pathDrift = diagnoseWhitelistedDrift(
    JSON.stringify({
      plugins: {
        'codex-migrated': { enabled: false },
        gdrive: { installedFrom: { version: '0.0.12' } },
        newCustomPlugin: { enabled: true },
      },
      sidecars: { x: { projectId: 'secret-uuid' } },
      userSettings: {
        agentSoundVolume: 75,
        remoteControlHostname: 'my-host',
        brandNewSetting: 'secret-val',
      },
    }),
    {
      plugins: { 'codex-migrated': { enabled: true } },
      userSettings: { agentSoundVolume: 75 },
    },
    {
      mode: 'paths',
      managedPaths: [
        ['plugins', 'codex-migrated', 'enabled'],
        ['userSettings', 'agentSoundVolume'],
      ],
      ignoredTopKeys: ['sidecars'],
      ignoredNested: {
        plugins: ['gdrive', 'superpowers', 'engram-memory'],
        userSettings: ['remoteControlHostname', 'remoteControlEnabled', 'permissionGrantsV2Migrated', 'sandboxEnabledAtV2Migration'],
      },
    },
    { filePath: '/tmp/config.json' },
  );
  assert.equal(pathDrift.differs, true);
  assert.deepEqual(pathDrift.changedKeys, ['plugins.codex-migrated.enabled']);
  assert.deepEqual(pathDrift.unknownKeys, ['plugins.newCustomPlugin', 'userSettings.brandNewSetting']);
  assert.doesNotMatch(JSON.stringify(pathDrift), /secret-uuid|my-host|secret-val/);

  const flatDrift = diagnoseWhitelistedDrift(
    JSON.stringify({
      CLAUDE_MEM_PROVIDER: 'gemini',
      CLAUDE_MEM_GEMINI_API_KEY: 'top-secret-key',
      CLAUDE_MEM_NEW_FLAG: 'val',
    }),
    { CLAUDE_MEM_PROVIDER: 'gemini' },
    {
      mode: 'flat',
      managedKeys: ['CLAUDE_MEM_PROVIDER'],
      excludedKeys: ['CLAUDE_MEM_GEMINI_API_KEY', 'CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID', 'CLAUDE_MEM_PROJECT_ENVIRONMENTS'],
    },
    { filePath: '/tmp/settings.json' },
  );
  assert.equal(flatDrift.differs, true);
  assert.deepEqual(flatDrift.changedKeys, []);
  assert.deepEqual(flatDrift.unknownKeys, ['CLAUDE_MEM_NEW_FLAG']);
  assert.doesNotMatch(JSON.stringify(flatDrift), /top-secret-key/);

  assert.throws(
    () =>
      diagnoseWhitelistedDrift('{bad', {}, { mode: 'flat', managedKeys: [], excludedKeys: [] }, {
        filePath: '/tmp/settings.json',
      }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
});
