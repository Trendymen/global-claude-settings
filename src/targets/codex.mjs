import path from 'node:path';

import { toPosixPath } from '../placeholders.mjs';

const VALID_MODES = new Set(['restore', 'pull', 'status']);

export const MANAGED_CODEX_TOML_TABLE_KEYS = Object.freeze({
  features: Object.freeze([
    'enable_request_compression',
    'goals',
    'multi_agent',
    'memories',
    'hooks',
    'chronicle',
    'js_repl',
    'standalone_web_search',
  ]),
  'features.multi_agent_v2': Object.freeze(['enabled']),
  'tools.update_plan': Object.freeze(['enabled']),
  sandbox_workspace_write: Object.freeze(['network_access']),
  shell_environment_policy: Object.freeze(['inherit']),
  memories: Object.freeze(['generate_memories', 'use_memories']),
  agents: Object.freeze(['max_concurrent_threads_per_session']),
  notice: Object.freeze(['hide_rate_limit_model_nudge']),
});

export const MANAGED_CODEX_MCP_SERVERS = Object.freeze([
  'mcp_servers.chrome-devtools',
  'mcp_servers.playwright',
  'mcp_servers.ben-cocos-mcp',
]);

const CODEX_CONFIG_MERGE_SPEC = Object.freeze({
  type: 'codex-toml',
  tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS,
  mcpServers: MANAGED_CODEX_MCP_SERVERS,
});

const CODEX_ENTRY_SPECS = Object.freeze([
  Object.freeze({ name: 'AGENTS.md', kind: 'file', placeholderMode: 'home-text', pullable: true }),
  Object.freeze({
    name: 'config.toml',
    kind: 'file',
    placeholderMode: 'codex-config',
    pullable: false,
    mergeSpec: CODEX_CONFIG_MERGE_SPEC,
  }),
  Object.freeze({ name: 'agents', kind: 'dir', placeholderMode: 'home-text', pullable: true }),
  Object.freeze({ name: 'hooks', kind: 'dir', placeholderMode: 'none', pullable: true }),
]);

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

export function buildCodexDiagnosticEntries({ platform, homeDir, repoRoot }) {
  assertPlatform(platform);
  const cleanHome = assertNonEmptyString(homeDir, 'homeDir');
  const cleanRepo = assertNonEmptyString(repoRoot, 'repoRoot');
  return [
    {
      id: 'codex:config.toml',
      scope: 'codex',
      kind: 'file',
      repoPath: joinTargetPath(platform, cleanRepo, 'codex', 'config.toml'),
      homePath: joinTargetPath(platform, cleanHome, '.codex', 'config.toml'),
      mergeSpec: CODEX_CONFIG_MERGE_SPEC,
    },
  ];
}

export function buildCodexEntries({ platform, homeDir, repoRoot, mode }) {
  assertPlatform(platform);
  assertMode(mode);
  const cleanHome = assertNonEmptyString(homeDir, 'homeDir');
  const cleanRepo = assertNonEmptyString(repoRoot, 'repoRoot');
  const isPull = mode === 'pull';
  const specs = isPull ? CODEX_ENTRY_SPECS.filter((item) => item.pullable) : CODEX_ENTRY_SPECS;

  return specs.map((item) => {
    const repoPath = joinTargetPath(platform, cleanRepo, 'codex', item.name);
    const homePath = joinTargetPath(platform, cleanHome, '.codex', item.name);
    const entry = {
      id: `codex:${item.name}`,
      scope: 'codex',
      kind: item.kind,
      source: isPull ? homePath : repoPath,
      target: isPull ? repoPath : homePath,
      repoPath,
      homePath,
      backupMode: 'sibling',
      placeholderMode: item.placeholderMode,
    };
    if (item.mergeSpec !== undefined) {
      entry.mergeSpec = item.mergeSpec;
    }
    return entry;
  });
}
