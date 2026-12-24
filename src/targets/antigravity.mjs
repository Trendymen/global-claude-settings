import path from 'node:path';

import { toPosixPath } from '../placeholders.mjs';

const VALID_MODES = new Set(['restore', 'pull', 'status']);

export const MANAGED_ANTIGRAVITY_CONFIG_PATHS = Object.freeze([
  Object.freeze(['plugins', 'codex-migrated', 'enabled']),
  Object.freeze(['plugins', 'swarm', 'enabled']),
  Object.freeze(['userSettings', 'agentSoundVolume']),
  Object.freeze(['userSettings', 'autoExecutionPolicy']),
  Object.freeze(['userSettings', 'browserJsExecutionPolicy']),
  Object.freeze(['userSettings', 'contextUsageIndicatorEnabled']),
  Object.freeze(['userSettings', 'conversationWidth']),
  Object.freeze(['userSettings', 'enableSoundsForSpecialEvents']),
  Object.freeze(['userSettings', 'enableTerminalSandbox']),
  Object.freeze(['userSettings', 'nonWorkspaceFileAccessPolicy']),
  Object.freeze(['userSettings', 'orchestratorExecutorModel']),
  Object.freeze(['userSettings', 'orchestratorModel']),
  Object.freeze(['userSettings', 'permissionPreset']),
  Object.freeze(['userSettings', 'themeMode']),
  Object.freeze(['userSettings', 'useAiCredits']),
  Object.freeze(['userSettings', 'verboseConversationSteps']),
]);

export const IGNORED_ANTIGRAVITY_CONFIG_TOP_KEYS = Object.freeze(['sidecars']);

export const IGNORED_ANTIGRAVITY_CONFIG_NESTED_KEYS = Object.freeze({
  plugins: Object.freeze(['gdrive', 'superpowers', 'gemini-api', 'engram-memory']),
  userSettings: Object.freeze([
    'remoteControlEnabled',
    'remoteControlHostname',
    'permissionGrantsV2Migrated',
    'sandboxEnabledAtV2Migration',
  ]),
});

export const CLAUDE_MEM_MANAGED_KEYS = Object.freeze([
  'CLAUDE_MEM_PROVIDER',
  'CLAUDE_MEM_OPENAI_COMPAT_PRESET',
  'CLAUDE_MEM_OPENAI_COMPAT_BASE_URL',
  'CLAUDE_MEM_OPENAI_COMPAT_MODEL',
  'CLAUDE_MEM_OPENAI_COMPAT_REASONING_EFFORT',
  'CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE',
  'CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER',
  'CLAUDE_MEM_GEMINI_MODEL',
  'CLAUDE_MEM_GEMINI_RATE_LIMITING_ENABLED',
  'CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED',
  'CLAUDE_MEM_FOLDER_USE_LOCAL_MD',
  'CLAUDE_MEM_REDACT_ENABLED',
  'CLAUDE_MEM_REDACT_GENERIC_ENABLED',
  'CLAUDE_MEM_REDACT_LOG_MATCHES',
  'CLAUDE_MEM_WELCOME_HINT_ENABLED',
  'CLAUDE_MEM_CODEX_TRANSCRIPT_INGESTION',
  'CLAUDE_MEM_CODEX_SUBAGENT_INGESTION',
  'CLAUDE_MEM_CONTEXT_MAIN_AGENT_ONLY',
  'CLAUDE_MEM_RUNTIME',
  'CLAUDE_MEM_WORKER_HOST',
  'CLAUDE_MEM_WORKER_PORT',
  'CLAUDE_MEM_MODE',
  'CLAUDE_MEM_PROJECT_NAME_SOURCE',
  'CLAUDE_MEM_TRANSCRIPTS_ENABLED',
  'CLAUDE_MEM_MEMORY_WATCH_ROOTS',
  'CLAUDE_MEM_AUTO_UPDATE',
  'CLAUDE_MEM_CLOUD_SYNC_WS',
  'CLAUDE_MEM_CLOUD_SYNC_KEEP_PULLING',
  'CLAUDE_MEM_WORK_VIEW_AUTO_REFRESH',
  'CLAUDE_MEM_TELEGRAM_ENABLED',
  'CLAUDE_MEM_TELEGRAM_WRAPUPS_ENABLED',
  'CLAUDE_MEM_GROK_BOT_INJECT_ENABLED',
  'CLAUDE_MEM_NOTION_ENABLED',
  'CLAUDE_MEM_SESSION_START_INCLUDE_ALL_SOURCES',
  'CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS',
  'CLAUDE_MEM_SKIP_TOOLS',
]);

export const CLAUDE_MEM_EXCLUDED_KEYS = Object.freeze([
  'CLAUDE_MEM_OPENAI_COMPAT_API_KEY',
  'CLAUDE_MEM_GEMINI_API_KEY',
  'CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID',
  'CLAUDE_MEM_PROJECT_ENVIRONMENTS',
]);

export const REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS = Object.freeze([
  Object.freeze({
    name: 'general',
    patterns: Object.freeze(['~/.claude-mem/workspaces/general/**']),
    inherit: Object.freeze(['personal']),
  }),
]);

export const CODEX_MIGRATED_SUBENTRIES = Object.freeze([
  Object.freeze({ name: 'plugin.json', kind: 'file', placeholderMode: 'none' }),
  Object.freeze({ name: 'mcp_config.json', kind: 'file', placeholderMode: 'none' }),
  Object.freeze({ name: 'hooks.json', kind: 'file', placeholderMode: 'none' }),
  Object.freeze({ name: 'rules', kind: 'dir', placeholderMode: 'home-text' }),
  Object.freeze({ name: 'agents', kind: 'dir', placeholderMode: 'home-text' }),
  Object.freeze({ name: 'hooks', kind: 'dir', placeholderMode: 'none' }),
]);

const ANTIGRAVITY_CONFIG_MERGE_SPEC = Object.freeze({
  type: 'whitelisted-paths',
  mode: 'paths',
  managedPaths: MANAGED_ANTIGRAVITY_CONFIG_PATHS,
  ignoredTopKeys: IGNORED_ANTIGRAVITY_CONFIG_TOP_KEYS,
  ignoredNested: IGNORED_ANTIGRAVITY_CONFIG_NESTED_KEYS,
});

const CLAUDE_MEM_SETTINGS_MERGE_SPEC = Object.freeze({
  type: 'flat-whitelisted-keys',
  mode: 'flat',
  managedKeys: CLAUDE_MEM_MANAGED_KEYS,
  excludedKeys: CLAUDE_MEM_EXCLUDED_KEYS,
  requiredProjectEnvironments: REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS,
});

function assertPlatform(platform) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new RangeError(`仅支持 darwin 与 win32 平台，收到: ${String(platform)}`);
  }
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  return value.trim();
}

function assertMode(mode) {
  if (!VALID_MODES.has(mode)) {
    throw new RangeError(`仅支持 restore、pull 或 status 模式，收到: ${String(mode)}`);
  }
}

function joinTargetPath(platform, ...segments) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return toPosixPath(pathApi.join(...segments));
}

export function getAntigravityLegacySkillsDir({ platform, homeDir }) {
  assertPlatform(platform);
  const cleanHome = assertNonEmptyString(homeDir, 'homeDir');
  return joinTargetPath(platform, cleanHome, '.gemini', 'config', 'plugins', 'codex-migrated', 'skills');
}

export function buildAntigravityDiagnosticEntries({ platform, homeDir, repoRoot }) {
  assertPlatform(platform);
  const cleanHome = assertNonEmptyString(homeDir, 'homeDir');
  const cleanRepo = assertNonEmptyString(repoRoot, 'repoRoot');
  return [
    {
      id: 'antigravity:config.json',
      scope: 'antigravity',
      kind: 'file',
      repoPath: joinTargetPath(platform, cleanRepo, 'antigravity', 'config.template.json'),
      homePath: joinTargetPath(platform, cleanHome, '.gemini', 'config', 'config.json'),
      mergeSpec: ANTIGRAVITY_CONFIG_MERGE_SPEC,
    },
    {
      id: 'antigravity:claude-mem/settings.json',
      scope: 'antigravity',
      kind: 'file',
      repoPath: joinTargetPath(platform, cleanRepo, 'antigravity', 'claude-mem', 'settings.template.json'),
      homePath: joinTargetPath(platform, cleanHome, '.claude-mem', 'settings.json'),
      mergeSpec: CLAUDE_MEM_SETTINGS_MERGE_SPEC,
    },
  ];
}

export function buildAntigravityEntries({ platform, homeDir, repoRoot, mode }) {
  assertPlatform(platform);
  assertMode(mode);
  const cleanHome = assertNonEmptyString(homeDir, 'homeDir');
  const cleanRepo = assertNonEmptyString(repoRoot, 'repoRoot');
  const isPull = mode === 'pull';

  const makeEntry = ({ id, kind, repoSegments, homeSegments, placeholderMode, mergeSpec, pullable = true }) => {
    if (isPull && !pullable) return null;
    const repoPath = joinTargetPath(platform, cleanRepo, ...repoSegments);
    const homePath = joinTargetPath(platform, cleanHome, ...homeSegments);
    const entry = {
      id,
      scope: 'antigravity',
      kind,
      source: isPull ? homePath : repoPath,
      target: isPull ? repoPath : homePath,
      repoPath,
      homePath,
      backupMode: 'sibling',
      placeholderMode,
    };
    if (mergeSpec !== undefined) {
      entry.mergeSpec = mergeSpec;
    }
    return entry;
  };

  const rawEntries = [
    makeEntry({
      id: 'antigravity:GEMINI.md',
      kind: 'file',
      repoSegments: ['antigravity', 'GEMINI.md'],
      homeSegments: ['.gemini', 'GEMINI.md'],
      placeholderMode: 'home-text',
    }),
    makeEntry({
      id: 'antigravity:agents-rules/claude-mem-context.md',
      kind: 'file',
      repoSegments: ['antigravity', 'agents-rules', 'claude-mem-context.md'],
      homeSegments: ['.agents', 'rules', 'claude-mem-context.md'],
      placeholderMode: 'home-text',
    }),
    makeEntry({
      id: 'antigravity:config.json',
      kind: 'file',
      repoSegments: ['antigravity', 'config.template.json'],
      homeSegments: ['.gemini', 'config', 'config.json'],
      placeholderMode: 'none',
      pullable: false,
      mergeSpec: ANTIGRAVITY_CONFIG_MERGE_SPEC,
    }),
    makeEntry({
      id: 'antigravity:skills.json',
      kind: 'file',
      repoSegments: ['antigravity', 'skills.json'],
      homeSegments: ['.gemini', 'config', 'skills.json'],
      placeholderMode: 'none',
      pullable: false,
      mergeSpec: { type: 'skills-json' },
    }),
    makeEntry({
      id: 'antigravity:hooks.json',
      kind: 'file',
      repoSegments: ['antigravity', 'hooks.json'],
      homeSegments: ['.gemini', 'config', 'hooks.json'],
      placeholderMode: 'antigravity-hooks',
      mergeSpec: { type: 'nested-key', containerKey: null, entryKey: 'claude-mem' },
    }),
    makeEntry({
      id: 'antigravity:mcp_config.json',
      kind: 'file',
      repoSegments: ['antigravity', 'mcp_config.json'],
      homeSegments: ['.gemini', 'config', 'mcp_config.json'],
      placeholderMode: 'antigravity-mcp',
      mergeSpec: { type: 'nested-key', containerKey: 'mcpServers', entryKey: 'claude-mem' },
    }),
    makeEntry({
      id: 'antigravity:sidecars/claude-mem-personal-distill/sidecar.json',
      kind: 'file',
      repoSegments: ['antigravity', 'sidecars', 'claude-mem-personal-distill', 'sidecar.json'],
      homeSegments: ['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'sidecar.json'],
      placeholderMode: 'sidecar-json',
    }),
    makeEntry({
      id: 'antigravity:sidecars/claude-mem-personal-distill/prompt.md',
      kind: 'file',
      repoSegments: ['antigravity', 'sidecars', 'claude-mem-personal-distill', 'prompt.md'],
      homeSegments: ['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'prompt.md'],
      placeholderMode: 'sidecar-prompt',
    }),
    makeEntry({
      id: 'antigravity:sidecars/claude-mem-personal-distill/scheduler-lib.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'sidecars', 'claude-mem-personal-distill', 'scheduler-lib.mjs'],
      homeSegments: ['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'scheduler-lib.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:sidecars/claude-mem-personal-distill/scheduler.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'sidecars', 'claude-mem-personal-distill', 'scheduler.mjs'],
      homeSegments: ['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'scheduler.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:sidecars/claude-mem-personal-distill/scheduler.test.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'sidecars', 'claude-mem-personal-distill', 'scheduler.test.mjs'],
      homeSegments: ['.gemini', 'config', 'sidecars', 'claude-mem-personal-distill', 'scheduler.test.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:claude-mem/settings.json',
      kind: 'file',
      repoSegments: ['antigravity', 'claude-mem', 'settings.template.json'],
      homeSegments: ['.claude-mem', 'settings.json'],
      placeholderMode: 'none',
      pullable: false,
      mergeSpec: CLAUDE_MEM_SETTINGS_MERGE_SPEC,
    }),
    makeEntry({
      id: 'antigravity:claude-mem/scripts/collect-personal-distill.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'claude-mem', 'scripts', 'collect-personal-distill.mjs'],
      homeSegments: ['.claude-mem', 'scripts', 'collect-personal-distill.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:claude-mem/scripts/antigravity-hook-wrapper.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'claude-mem', 'scripts', 'antigravity-hook-wrapper.mjs'],
      homeSegments: ['.claude-mem', 'scripts', 'antigravity-hook-wrapper.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:claude-mem/scripts/antigravity-hook-wrapper.test.mjs',
      kind: 'file',
      repoSegments: ['antigravity', 'claude-mem', 'scripts', 'antigravity-hook-wrapper.test.mjs'],
      homeSegments: ['.claude-mem', 'scripts', 'antigravity-hook-wrapper.test.mjs'],
      placeholderMode: 'none',
    }),
    makeEntry({
      id: 'antigravity:claude-mem/workspaces/general/.claude-mem-project',
      kind: 'file',
      repoSegments: ['antigravity', 'claude-mem', 'workspaces', 'general', '.claude-mem-project'],
      homeSegments: ['.claude-mem', 'workspaces', 'general', '.claude-mem-project'],
      placeholderMode: 'none',
    }),
    ...CODEX_MIGRATED_SUBENTRIES.map((sub) =>
      makeEntry({
        id: `antigravity:plugins/codex-migrated/${sub.name}`,
        kind: sub.kind,
        repoSegments: ['antigravity', 'plugins', 'codex-migrated', sub.name],
        homeSegments: ['.gemini', 'config', 'plugins', 'codex-migrated', sub.name],
        placeholderMode: sub.placeholderMode,
      }),
    ),
  ];

  return rawEntries.filter(Boolean);
}
