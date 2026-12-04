#!/usr/bin/env node

import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ExternalSkillsUsageError,
  assertSupportedPlatform,
  buildExternalSkillsInstallPlan,
  parseExternalSkillsCliArgs,
} from '../src/external-skills.mjs';
import { SHARED_SKILLS } from '../src/targets/shared.mjs';

const DEFAULT_MANIFEST_PATH = fileURLToPath(new URL('../shared/external-skills.json', import.meta.url));
const nativeRealpath = fs.realpathSync.native ?? fs.realpathSync;

function isDirectExecution(importMetaUrl, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const resolveCanonical = (value) => {
    const resolved = path.resolve(value);
    try {
      return nativeRealpath(resolved);
    } catch {
      return resolved;
    }
  };
  const selfPath = resolveCanonical(fileURLToPath(importMetaUrl));
  const entryPath = resolveCanonical(argv1);
  return platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

function readInstalledSkills(skillsDir, { readdirSync, statSync, pathApi }) {
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  const names = [];
  for (const item of entries) {
    if (typeof item === 'string') {
      if (item && !item.startsWith('.')) names.push(item);
      continue;
    }
    if (!item || typeof item.name !== 'string' || !item.name || item.name.startsWith('.')) continue;
    if (typeof item.isDirectory === 'function' && item.isDirectory()) {
      names.push(item.name);
      continue;
    }
    if (typeof item.isSymbolicLink === 'function' && item.isSymbolicLink()) {
      try {
        const targetStat = statSync(pathApi.join(skillsDir, item.name));
        if (targetStat && typeof targetStat.isDirectory === 'function' && targetStat.isDirectory()) {
          names.push(item.name);
        }
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'ELOOP') {
          continue;
        }
        throw err;
      }
    }
  }
  return names;
}

export function printExternalSkillsUsage(stdout = process.stdout) {
  stdout.write(
    [
      '用法:',
      '  node scripts/install-external-skills.mjs [--only <a,b>] [--force] [--dry-run]',
      '  node scripts/install-external-skills.mjs --help | -h',
      '',
      '说明:',
      '  从 shared/external-skills.json 读取声明式外部开源 skill 清单并按来源分组安装到 ~/.agents/skills。',
      '  默认跳过已安装目录；传 --force 强制重装；传 --only 仅安装指定名称；传 --dry-run 仅打印计划不联网。',
      '',
    ].join('\n'),
  );
}

export function runExternalSkillsCli(argv = process.argv.slice(2), deps = {}) {
  const {
    platform = process.platform,
    homeDir = os.homedir(),
    manifestPath = DEFAULT_MANIFEST_PATH,
    readFileSync = fs.readFileSync,
    readdirSync = fs.readdirSync,
    statSync = fs.statSync,
    spawnSync = childProcess.spawnSync,
    stdout = process.stdout,
    stderr = process.stderr,
  } = deps;

  let args;
  try {
    args = parseExternalSkillsCliArgs(argv);
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return err instanceof ExternalSkillsUsageError ? err.exitCode : 2;
  }

  if (args.help) {
    printExternalSkillsUsage(stdout);
    return 0;
  }

  try {
    assertSupportedPlatform(platform);
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return err instanceof ExternalSkillsUsageError ? err.exitCode : 2;
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    stderr.write(`读取 external-skills 清单失败 (${manifestPath}): ${err.message}\n`);
    return 1;
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const skillsDir = pathApi.join(homeDir, '.agents', 'skills');

  let installedSkillNames;
  try {
    installedSkillNames = readInstalledSkills(skillsDir, { readdirSync, statSync, pathApi });
  } catch (err) {
    stderr.write(`扫描已安装 skills 目录失败 (${skillsDir}): ${err.message}\n`);
    return 1;
  }

  let plan;
  try {
    plan = buildExternalSkillsInstallPlan(manifest, {
      installedSkillNames,
      only: args.only,
      force: args.force,
      platform,
      selfManagedSkills: SHARED_SKILLS,
    });
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return err instanceof ExternalSkillsUsageError ? err.exitCode : 1;
  }

  if (plan.skippedSkills.length > 0) {
    stdout.write(`跳过已安装 (${plan.skippedSkills.length}): ${plan.skippedSkills.join(', ')}\n`);
  }

  if (plan.steps.length === 0) {
    stdout.write('全部目标外部 skill 已就位，无需执行安装。\n');
    return 0;
  }

  if (args.dryRun) {
    stdout.write(`[dry-run] 计划执行 ${plan.steps.length} 组外部 skill 安装:\n`);
    for (const step of plan.steps) {
      stdout.write(`- ${step.source} (${step.skills.join(', ')}): ${step.displayCommand}\n`);
    }
    return 0;
  }

  const failed = [];
  for (const step of plan.steps) {
    stdout.write(`[install] ${step.source} (${step.skills.join(', ')}): ${step.displayCommand}\n`);
    const result = spawnSync(step.command, step.args, {
      shell: step.shell,
      stdio: 'inherit',
    });
    if (result?.error || result?.status !== 0 || result?.signal) {
      const detail = result?.error
        ? result.error.message
        : result?.signal
          ? `signal ${result.signal}`
          : `exit ${result?.status ?? 'unknown'}`;
      stderr.write(`[error] 安装失败 (${step.source}): ${detail}\n`);
      failed.push({ source: step.source, skills: step.skills, detail });
    }
  }

  if (failed.length > 0) {
    stderr.write(`外部 skill 安装完成，但有 ${failed.length}/${plan.steps.length} 组失败: ${failed.map((f) => f.source).join(', ')}\n`);
    return 1;
  }

  stdout.write(`已完成全部 ${plan.steps.length} 组外部 skill 安装。\n`);
  return 0;
}

if (isDirectExecution(import.meta.url)) {
  process.exitCode = runExternalSkillsCli();
}
