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

test('mergeWhitelistedPaths 直接拦截损坏 JSON、顶层数组、非数组路径与不安全键名', () => {
  const templateObj = { userSettings: { themeMode: 'THEME_MODE_INHERIT' } };
  const managedPaths = [['userSettings', 'themeMode']];

  for (const badRaw of ['{bad', '[]']) {
    assert.throws(
      () => mergeWhitelistedPaths(badRaw, templateObj, managedPaths, { filePath: '/tmp/config.json' }),
      (err) => err instanceof ConfigMergeError && err.exitCode === 3,
    );
  }
  assert.throws(
    () => mergeWhitelistedPaths('{}', templateObj, 'not-array', { filePath: '/tmp/config.json' }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
  for (const unsafe of ['__proto__', 'prototype', 'constructor']) {
    assert.throws(
      () => mergeFlatWhitelistedKeys('{}', { [unsafe]: 1 }, [unsafe], { filePath: '/tmp/settings.json' }),
      (err) => err instanceof ConfigMergeError && err.exitCode === 3,
    );
  }
});

test('mergeNestedKey 覆盖新机、缺容器键自动创建与顶层无变更', () => {
  const mcpVal = { command: '/usr/bin/node', args: ['/Users/u/mcp.cjs'] };
  const freshNested = mergeNestedKey(undefined, 'mcpServers', 'claude-mem', mcpVal, { filePath: '/tmp/mcp.json' });
  assert.equal(freshNested.changed, true);
  assert.deepEqual(JSON.parse(freshNested.content), { mcpServers: { 'claude-mem': mcpVal } });

  const missingContainer = mergeNestedKey('{}', 'mcpServers', 'claude-mem', mcpVal, { filePath: '/tmp/mcp.json' });
  assert.equal(missingContainer.changed, true);
  assert.deepEqual(JSON.parse(missingContainer.content), { mcpServers: { 'claude-mem': mcpVal } });

  const hooksVal = { Stop: [{ type: 'command', command: 'bun run' }] };
  const freshTop = mergeNestedKey(undefined, null, 'claude-mem', hooksVal, { filePath: '/tmp/hooks.json' });
  assert.equal(freshTop.changed, true);
  assert.deepEqual(JSON.parse(freshTop.content), { 'claude-mem': hooksVal });

  const unchangedTop = mergeNestedKey(freshTop.content, null, 'claude-mem', hooksVal, { filePath: '/tmp/hooks.json' });
  assert.equal(unchangedTop.changed, false);
  assert.deepEqual(unchangedTop.changedKeys, []);
});

test('mergeSkillsJson 覆盖 darwin 大小写敏感、缺 entries、0 命中追加、include_only、反向冲突与 UNC/根目录/__proto__ 边界', () => {
  const macOpts = { homeDir: '/Users/Alice', platform: 'darwin', filePath: '/tmp/skills.json' };
  const macDesired = '/Users/Alice/.agents/skills';

  // darwin 大小写敏感：/users/alice/.agents/skills 与 /Users/Alice/.agents/skills 视为不同路径，追加而不覆盖
  const caseDiff = { entries: [{ path: '/users/alice/.agents/skills' }] };
  const appendedMac = mergeSkillsJson(JSON.stringify(caseDiff), macOpts);
  assert.equal(appendedMac.changed, true);
  assert.deepEqual(JSON.parse(appendedMac.content), {
    entries: [{ path: '/users/alice/.agents/skills' }, { path: macDesired }],
  });

  // 缺 entries 键（仅有 inherits）时初始化 entries 数组并保留 inherits
  const missingEntries = { inherits: [{ path: '/shared/skills.json' }] };
  const initEntries = mergeSkillsJson(JSON.stringify(missingEntries), macOpts);
  assert.equal(initEntries.changed, true);
  assert.deepEqual(JSON.parse(initEntries.content), {
    inherits: [{ path: '/shared/skills.json' }],
    entries: [{ path: macDesired }],
  });

  // 保留 include_only 属性
  const includeOnly = { entries: [{ path: '~/.agents/skills', include_only: ['shuorenhua'] }] };
  const upgradedIncludeOnly = mergeSkillsJson(JSON.stringify(includeOnly), macOpts);
  assert.equal(upgradedIncludeOnly.changed, true);
  assert.deepEqual(JSON.parse(upgradedIncludeOnly.content), {
    entries: [{ path: macDesired, include_only: ['shuorenhua'] }],
  });

  // 反向顺序冲突：首条无过滤属性、次条有 include_only，不得静默丢弃规则
  const reverseConflict = {
    entries: [{ path: '~/.agents/skills' }, { path: macDesired, include_only: ['shuorenhua'] }],
  };
  assert.throws(
    () => mergeSkillsJson(JSON.stringify(reverseConflict), macOpts),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );

  // UNC homeDir 不把单斜杠 /server/share/... 误判为等价项
  const uncOpts = { homeDir: '\\\\server\\share\\Alice', platform: 'win32', filePath: '/tmp/skills.json' };
  const nonUncEntry = { entries: [{ path: '/server/share/Alice/.agents/skills' }] };
  const uncResult = mergeSkillsJson(JSON.stringify(nonUncEntry), uncOpts);
  assert.deepEqual(JSON.parse(uncResult.content), {
    entries: [
      { path: '/server/share/Alice/.agents/skills' },
      { path: '//server/share/Alice/.agents/skills' },
    ],
  });

  // 根目录 homeDir 不产生双斜杠
  assert.deepEqual(
    JSON.parse(mergeSkillsJson(undefined, { homeDir: '/', platform: 'darwin', filePath: '/tmp/skills.json' }).content),
    { entries: [{ path: '/.agents/skills' }] },
  );
  assert.deepEqual(
    JSON.parse(mergeSkillsJson(undefined, { homeDir: 'C:\\', platform: 'win32', filePath: '/tmp/skills.json' }).content),
    { entries: [{ path: 'C:/.agents/skills' }] },
  );

  // 重复条目包含自有 "__proto__" 属性不能绕过冲突检测
  const protoDupRaw = '{"entries":[{"path":"~/.agents/skills"},{"path":"/Users/Alice/.agents/skills","__proto__":{"x":1}}]}';
  assert.throws(
    () => mergeSkillsJson(protoDupRaw, macOpts),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );
});

test('diagnoseWhitelistedDrift 覆盖无漂移、缺父节点、结构冲突、顶层未知键、flat 差异及非法入参校验', () => {
  const pathSpec = {
    mode: 'paths',
    managedPaths: [
      ['plugins', 'codex-migrated', 'enabled'],
      ['userSettings', 'agentSoundVolume'],
    ],
    ignoredTopKeys: ['sidecars'],
    ignoredNested: { plugins: ['gdrive'], userSettings: ['remoteControlHostname'] },
  };
  const pathTemplate = {
    plugins: { 'codex-migrated': { enabled: true } },
    userSettings: { agentSoundVolume: 75 },
  };

  // paths 无漂移
  const cleanPaths = diagnoseWhitelistedDrift(
    JSON.stringify({
      plugins: { 'codex-migrated': { enabled: true }, gdrive: { installedFrom: {} } },
      sidecars: {},
      userSettings: { agentSoundVolume: 75, remoteControlHostname: 'host' },
    }),
    pathTemplate,
    pathSpec,
    { filePath: '/tmp/config.json' },
  );
  assert.deepEqual(cleanPaths, { differs: false, changedKeys: [], unknownKeys: [] });

  // paths 缺中间父节点 + 顶层未知键
  const missingParent = diagnoseWhitelistedDrift(
    JSON.stringify({ extraTop: { secret: 'hide' } }),
    pathTemplate,
    pathSpec,
    { filePath: '/tmp/config.json' },
  );
  assert.deepEqual(missingParent, {
    differs: true,
    changedKeys: ['plugins.codex-migrated.enabled', 'userSettings.agentSoundVolume'],
    unknownKeys: ['extraTop'],
  });

  // paths 中间父节点类型冲突抛 ConfigMergeError
  assert.throws(
    () => diagnoseWhitelistedDrift('{"userSettings":[]}', pathTemplate, pathSpec, { filePath: '/tmp/config.json' }),
    (err) => err instanceof ConfigMergeError && err.exitCode === 3,
  );

  // flat 无漂移与受管键差异
  const flatSpec = {
    mode: 'flat',
    managedKeys: ['CLAUDE_MEM_PROVIDER', 'CLAUDE_MEM_MODE'],
    excludedKeys: ['CLAUDE_MEM_GEMINI_API_KEY'],
  };
  const flatTemplate = { CLAUDE_MEM_PROVIDER: 'gemini', CLAUDE_MEM_MODE: 'code--zh' };
  assert.deepEqual(
    diagnoseWhitelistedDrift(
      JSON.stringify({ CLAUDE_MEM_PROVIDER: 'gemini', CLAUDE_MEM_MODE: 'code--zh', CLAUDE_MEM_GEMINI_API_KEY: 'k' }),
      flatTemplate,
      flatSpec,
      { filePath: '/tmp/settings.json' },
    ),
    { differs: false, changedKeys: [], unknownKeys: [] },
  );
  assert.deepEqual(
    diagnoseWhitelistedDrift(
      JSON.stringify({ CLAUDE_MEM_PROVIDER: 'openai', CLAUDE_MEM_MODE: 'code--zh' }),
      flatTemplate,
      flatSpec,
      { filePath: '/tmp/settings.json' },
    ),
    { differs: true, changedKeys: ['CLAUDE_MEM_PROVIDER'], unknownKeys: [] },
  );

  // 非法 spec / templateObj / 空 segments 统一抛 ConfigMergeError（不抛原始 TypeError）
  for (const fn of [
    () => diagnoseWhitelistedDrift('{}', pathTemplate, null, { filePath: '/tmp/config.json' }),
    () => diagnoseWhitelistedDrift('{}', null, flatSpec, { filePath: '/tmp/settings.json' }),
    () => diagnoseWhitelistedDrift('{}', pathTemplate, { mode: 'paths', managedPaths: [[]] }, { filePath: '/tmp/config.json' }),
    () => diagnoseWhitelistedDrift('{}', flatTemplate, { mode: 'flat', managedKeys: 'bad' }, { filePath: '/tmp/settings.json' }),
  ]) {
    assert.throws(fn, (err) => err instanceof ConfigMergeError && err.exitCode === 3);
  }
});
