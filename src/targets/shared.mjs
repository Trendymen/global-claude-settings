import path from 'node:path';

import { toPosixPath } from '../placeholders.mjs';

export const SHARED_SKILLS = Object.freeze([
  'requesting-code-review',
  'cocos-editor-devtools',
  'cocos-preview-polyfills-recovery',
]);

const VALID_MODES = new Set(['restore', 'pull', 'status']);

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

export function buildSharedEntries({ platform, homeDir, repoRoot, mode, creatorFrameworkPath }) {
  assertTargetContext({ platform, homeDir, repoRoot, mode });
  const cleanHome = homeDir.trim();
  const cleanRepo = repoRoot.trim();
  if (creatorFrameworkPath !== undefined) {
    if (mode !== 'restore') {
      throw new RangeError(`creatorFrameworkPath 仅支持 restore 模式，收到: ${mode}`);
    }
    if (typeof creatorFrameworkPath !== 'string' || creatorFrameworkPath.trim().length === 0) {
      throw new TypeError('creatorFrameworkPath 必须是非空字符串');
    }
  }
  const isPull = mode === 'pull';
  const backupRoot = joinTargetPath(platform, cleanHome, '.agents', '.restore-backups', 'skills');

  const entries = SHARED_SKILLS.map((skillName) => {
    const repoPath = joinTargetPath(platform, cleanRepo, 'shared', 'skills', skillName);
    const homePath = joinTargetPath(platform, cleanHome, '.agents', 'skills', skillName);
    return {
      id: `shared:skills/${skillName}`,
      scope: 'shared',
      kind: 'dir',
      source: isPull ? homePath : repoPath,
      target: isPull ? repoPath : homePath,
      repoPath,
      homePath,
      backupMode: 'out-of-band',
      backupRoot,
      backupName: skillName,
      placeholderMode: 'home-text',
    };
  });

  if (mode === 'restore' && creatorFrameworkPath !== undefined) {
    const cfTarget = joinTargetPath(platform, cleanHome, '.agents', 'creatorframework.json');
    entries.push({
      id: 'shared:creatorframework.json',
      scope: 'shared',
      kind: 'file',
      source: null,
      target: cfTarget,
      repoPath: null,
      homePath: cfTarget,
      backupMode: 'sibling',
      content: `${JSON.stringify({ root: creatorFrameworkPath.trim() }, null, 2)}\n`,
    });
  }

  return entries;
}
