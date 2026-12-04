export const EXTERNAL_SKILL_TOKEN_RE = /^[A-Za-z0-9._/@-]+$/;

export class ExternalSkillsUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExternalSkillsUsageError';
    this.exitCode = 2;
  }
}

export function assertSupportedPlatform(platform) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new ExternalSkillsUsageError(`仅支持 darwin 与 win32 平台，收到: ${String(platform)}`);
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeSourceToken(value) {
  if (typeof value !== 'string' || !value || !EXTERNAL_SKILL_TOKEN_RE.test(value)) {
    throw new Error(`非法 external skills source（未通过白名单校验）: ${String(value)}`);
  }
  if (
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.startsWith('.') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(value)
  ) {
    throw new Error(`非法 external skills source（禁止参数、本地路径或路径穿越）: ${value}`);
  }
}

function assertSafeSkillName(value) {
  if (typeof value !== 'string' || !value || !EXTERNAL_SKILL_TOKEN_RE.test(value)) {
    throw new Error(`非法 external skill 名称（未通过白名单校验）: ${String(value)}`);
  }
  if (value.startsWith('-') || value.includes('/') || value === '.' || value === '..') {
    throw new Error(`非法 external skill 名称（禁止斜杠、参数前缀或特殊目录名）: ${value}`);
  }
}

function assertSafeAgentToken(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    !EXTERNAL_SKILL_TOKEN_RE.test(value) ||
    value.startsWith('-') ||
    value.includes('/') ||
    value === '.' ||
    value === '..'
  ) {
    throw new Error(`非法 external skills agent（未通过白名单校验）: ${String(value)}`);
  }
}

function normalizeSkillKey(name, platform) {
  return platform === 'win32' ? name.toLowerCase() : name;
}

export function validateExternalSkillsManifest(manifest, selfManagedSkills = []) {
  if (!isPlainObject(manifest)) {
    throw new Error('external-skills 清单顶层必须是对象');
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(`不支持的 external-skills schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  if (!Array.isArray(manifest.sources) || manifest.sources.length === 0) {
    throw new Error('external-skills 清单必须包含非空 sources 数组');
  }

  let defaultAgents = ['codex'];
  if (manifest.defaultAgents !== undefined) {
    if (!Array.isArray(manifest.defaultAgents) || manifest.defaultAgents.length === 0) {
      throw new Error('external-skills 清单的 defaultAgents 必须是非空数组');
    }
    const seenAgents = new Set();
    for (const agent of manifest.defaultAgents) {
      assertSafeAgentToken(agent);
      const loweredAgent = agent.toLowerCase();
      if (seenAgents.has(loweredAgent)) {
        throw new Error(`external-skills 清单包含重复 defaultAgent: ${agent}`);
      }
      seenAgents.add(loweredAgent);
    }
    defaultAgents = [...manifest.defaultAgents];
  }

  const selfSet = new Set();
  for (const item of selfManagedSkills ?? []) {
    if (typeof item === 'string' && item.trim()) {
      selfSet.add(item.trim().toLowerCase());
    }
  }
  const seenSources = new Set();
  const seenSkills = new Set();
  const skillNames = [];
  const sources = [];

  for (const group of manifest.sources) {
    if (!isPlainObject(group)) {
      throw new Error('external-skills sources 条目必须是对象');
    }
    assertSafeSourceToken(group.source);
    const loweredSource = group.source.toLowerCase();
    if (seenSources.has(loweredSource)) {
      throw new Error(`external-skills 清单包含重复 source: ${group.source}`);
    }
    seenSources.add(loweredSource);

    if (!Array.isArray(group.skills) || group.skills.length === 0) {
      throw new Error(`external-skills source(${group.source}) 必须包含非空 skills 数组`);
    }

    const groupSkillNames = [];
    for (const skill of group.skills) {
      if (!isPlainObject(skill)) {
        throw new Error(`external-skills source(${group.source}) 的 skill 条目必须是对象`);
      }
      assertSafeSkillName(skill.name);
      const loweredSkill = skill.name.toLowerCase();
      if (seenSkills.has(loweredSkill)) {
        throw new Error(`external-skills 清单包含重复 skill: ${skill.name}`);
      }
      if (selfSet.has(loweredSkill)) {
        throw new Error(`external-skills 清单与自维护 skill 冲突: ${skill.name}`);
      }
      seenSkills.add(loweredSkill);
      skillNames.push(skill.name);
      groupSkillNames.push(skill.name);
    }

    sources.push({
      source: group.source,
      ref: typeof group.ref === 'string' ? group.ref : undefined,
      skills: groupSkillNames,
    });
  }

  return {
    totalSkills: skillNames.length,
    skillNames,
    defaultAgents,
    sources,
  };
}

export function findMissingExternalSkills(manifest, installedSkillNames = [], { platform = 'darwin', selfManagedSkills = [] } = {}) {
  assertSupportedPlatform(platform);
  const validated = validateExternalSkillsManifest(manifest, selfManagedSkills);
  const installedSet = new Set();
  for (const name of installedSkillNames ?? []) {
    if (typeof name === 'string' && name.trim()) {
      installedSet.add(normalizeSkillKey(name.trim(), platform));
    }
  }

  const installed = [];
  const missing = [];
  for (const skillName of validated.skillNames) {
    if (installedSet.has(normalizeSkillKey(skillName, platform))) {
      installed.push(skillName);
    } else {
      missing.push(skillName);
    }
  }

  return {
    total: validated.totalSkills,
    installed,
    missing,
  };
}

export function buildExternalSkillsInstallPlan(
  manifest,
  { installedSkillNames = [], only, force = false, platform = 'darwin', selfManagedSkills = [] } = {},
) {
  assertSupportedPlatform(platform);

  const validated = validateExternalSkillsManifest(manifest, selfManagedSkills);
  const knownSet = new Set(validated.skillNames);

  let onlySet = null;
  if (only !== undefined) {
    if (!Array.isArray(only) || only.length === 0) {
      throw new ExternalSkillsUsageError('--only 至少需要指定一个 skill 名称');
    }
    onlySet = new Set();
    const unknown = [];
    for (const rawName of only) {
      if (typeof rawName !== 'string' || rawName.trim().length === 0) {
        throw new ExternalSkillsUsageError('--only 包含空 skill 名称');
      }
      const name = rawName.trim();
      if (!knownSet.has(name)) {
        unknown.push(name);
      } else {
        onlySet.add(name);
      }
    }
    if (unknown.length > 0) {
      throw new ExternalSkillsUsageError(`未知外部 skill: ${unknown.join(', ')}`);
    }
  }

  const installedSet = new Set();
  for (const name of installedSkillNames ?? []) {
    if (typeof name === 'string' && name.trim()) {
      installedSet.add(normalizeSkillKey(name.trim(), platform));
    }
  }

  const command = platform === 'win32' ? 'npx.cmd' : 'npx';
  const shell = platform === 'win32';
  const agentArgs = validated.defaultAgents.flatMap((agent) => ['--agent', agent]);

  const selectedSkills = [];
  const skippedSkills = [];
  const steps = [];

  for (const group of validated.sources) {
    const candidates = onlySet ? group.skills.filter((name) => onlySet.has(name)) : group.skills;
    const toInstall = [];

    for (const skillName of candidates) {
      selectedSkills.push(skillName);
      if (!force && installedSet.has(normalizeSkillKey(skillName, platform))) {
        skippedSkills.push(skillName);
      } else {
        toInstall.push(skillName);
      }
    }

    if (toInstall.length > 0) {
      const args = ['-y', 'skills', 'add', group.source, '--skill', ...toInstall, '--global', ...agentArgs, '-y'];
      steps.push({
        source: group.source,
        skills: toInstall,
        command,
        args,
        shell,
        displayCommand: `${command} ${args.join(' ')}`,
      });
    }
  }

  return {
    totalSkills: validated.totalSkills,
    selectedSkills,
    skippedSkills,
    steps,
  };
}

export function parseExternalSkillsCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new ExternalSkillsUsageError('参数必须是数组');
  }

  const args = {
    help: false,
    dryRun: false,
    force: false,
  };
  const seen = new Set();

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (typeof arg !== 'string') {
      throw new ExternalSkillsUsageError('参数必须是字符串');
    }

    if (arg === '--help' || arg === '-h') {
      if (argv.length !== 1) {
        throw new ExternalSkillsUsageError('--help / -h 不能与其他参数同时使用');
      }
      args.help = true;
      return args;
    }

    if (seen.has(arg)) {
      throw new ExternalSkillsUsageError(`参数重复指定: ${arg}`);
    }

    switch (arg) {
      case '--dry-run':
        seen.add(arg);
        args.dryRun = true;
        break;
      case '--force':
        seen.add(arg);
        args.force = true;
        break;
      case '--only': {
        seen.add(arg);
        const raw = argv[idx + 1];
        if (raw === undefined || typeof raw !== 'string') {
          throw new ExternalSkillsUsageError('--only 缺少有效 skill 列表（格式: --only a,b）');
        }
        const trimmed = raw.trim();
        if (trimmed.length === 0 || trimmed.startsWith('-')) {
          throw new ExternalSkillsUsageError('--only 缺少有效 skill 列表（格式: --only a,b）');
        }
        const parts = trimmed.split(',').map((item) => item.trim());
        if (parts.some((item) => item.length === 0 || item.startsWith('-'))) {
          throw new ExternalSkillsUsageError(`--only 包含非法项: ${raw}`);
        }
        args.only = parts;
        idx += 1;
        break;
      }
      default:
        throw new ExternalSkillsUsageError(`未知参数: ${arg}`);
    }
  }

  return args;
}
