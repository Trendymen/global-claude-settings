#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  getGitWorktreeRoot,
  getHookCwd,
  isCreatorFrameworkWorkspace,
  isDirectExecution,
  loadCreatorFrameworkRoot,
  readHookInput,
} from './creatorframework-root.mjs';

export function runCreatorFrameworkRuleSyncReminder({
  rawInput,
  cwd,
  homeDir,
  execute = spawnSync,
  write = process.stdout.write.bind(process.stdout),
  error = process.stderr.write.bind(process.stderr),
} = {}) {
  const root = loadCreatorFrameworkRoot({ homeDir });
  const input = readHookInput(rawInput);
  const hookCwd = cwd ?? getHookCwd(input);
  if (!root || !isCreatorFrameworkWorkspace(hookCwd, root)) return 0;

  const worktreeRoot = getGitWorktreeRoot(hookCwd);
  const candidateRoots = [...new Set([worktreeRoot, root].filter(Boolean))];
  let target = '';
  let execCwd = root;
  for (const baseDir of candidateRoots) {
    const candidate = path.join(baseDir, 'agent-tools', 'hooks', 'check-rule-sync.js');
    if (existsSync(candidate)) {
      target = candidate;
      execCwd = baseDir;
      break;
    }
  }
  if (!target) return 0;

  const result = execute(process.execPath, [target, '--platform=codex'], {
    cwd: execCwd,
    encoding: 'utf8',
    input: rawInput ?? '',
    windowsHide: true,
  });
  if (result.stdout) write(result.stdout);
  if (result.stderr) error(result.stderr);
  if (result.error) return 1;
  return typeof result.status === 'number' ? result.status : 1;
}

function main() {
  let rawInput = '';
  try {
    rawInput = readFileSync(0, 'utf8');
  } catch {
    rawInput = '';
  }
  process.exitCode = runCreatorFrameworkRuleSyncReminder({ rawInput });
}

if (isDirectExecution(import.meta.url)) {
  main();
}
