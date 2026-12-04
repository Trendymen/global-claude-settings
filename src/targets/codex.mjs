import path from 'node:path';

import { toPosixPath } from '../placeholders.mjs';

const VALID_MODES = new Set(['restore', 'pull', 'status']);

const CODEX_ENTRY_SPECS = Object.freeze([
  Object.freeze({ name: 'AGENTS.md', kind: 'file', placeholderMode: 'home-text', pullable: true }),
  Object.freeze({ name: 'config.toml', kind: 'file', placeholderMode: 'codex-config', pullable: false }),
  Object.freeze({ name: 'agents', kind: 'dir', placeholderMode: 'home-text', pullable: true }),
  Object.freeze({ name: 'hooks', kind: 'dir', placeholderMode: 'none', pullable: true }),
]);

function assertTargetContext({ platform, homeDir, repoRoot, mode }) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new RangeError(`仅支持 darwin 与 win32 平台，收到: ${String(platform)}`);
  }
  if (!VALID_MODES.has(mode)) {
    throw new RangeError(`仅支持 restore、pull 或 status 模式，收到: ${String(mode)}`);
  }
  if (typeof homeDir !== 'string' || homeDir.trim().length === 0) {
    throw new TypeError('homeDir 必须是非空字符串');
  }
  if (typeof repoRoot !== 'string' || repoRoot.trim().length === 0) {
    throw new TypeError('repoRoot 必须是非空字符串');
  }
}

function joinTargetPath(platform, ...segments) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return toPosixPath(pathApi.join(...segments));
}

export function buildCodexEntries({ platform, homeDir, repoRoot, mode }) {
  assertTargetContext({ platform, homeDir, repoRoot, mode });
  const cleanHome = homeDir.trim();
  const cleanRepo = repoRoot.trim();
  const isPull = mode === 'pull';
  const specs = isPull ? CODEX_ENTRY_SPECS.filter((item) => item.pullable) : CODEX_ENTRY_SPECS;

  return specs.map((item) => {
    const repoPath = joinTargetPath(platform, cleanRepo, 'codex', item.name);
    const homePath = joinTargetPath(platform, cleanHome, '.codex', item.name);
    return {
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
  });
}
