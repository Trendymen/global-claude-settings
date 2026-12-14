// 本机一键环境体检（node install.mjs --doctor）：纯只读检查运行时路径、配置完整性、服务存活、密钥就绪态与外部 skills。

import defaultFs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { findMissingExternalSkills } from './external-skills.mjs';
import { evaluateLegacySymlinks } from './install-core.mjs';
import { SHARED_SKILLS } from './targets/shared.mjs';
import { parseTomlBlocks } from './toml-merge.mjs';

const PLACEHOLDER_RE = /\{\{(?:HOME|CODEX_HOME|NODE_BIN|BUN_BIN)\}\}/;
const DEFAULT_WORKER_HOST = '127.0.0.1';
const DEFAULT_WORKER_PORT = 37777;
const DEFAULT_WORKER_TIMEOUT_MS = 1500;
const STALE_LOCK_MS = 120_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_CLAUDE_MEM_API_KEY_NAME = 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY';
const CLAUDE_MEM_PROVIDER_API_KEY_MAP = Object.freeze({
  'openai-compatible': 'CLAUDE_MEM_OPENAI_COMPAT_API_KEY',
  gemini: 'CLAUDE_MEM_GEMINI_API_KEY',
});

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function resolveKnownApiKeyName(provider) {
  if (typeof provider !== 'string') return null;
  const normalized = provider.trim().toLowerCase();
  if (!normalized || normalized === 'none' || normalized === 'off' || normalized === 'false') return null;
  return Object.hasOwn(CLAUDE_MEM_PROVIDER_API_KEY_MAP, normalized)
    ? CLAUDE_MEM_PROVIDER_API_KEY_MAP[normalized]
    : null;
}

function resolveApiKeyName(provider) {
  return resolveKnownApiKeyName(provider) ?? DEFAULT_CLAUDE_MEM_API_KEY_NAME;
}

function hasNonEmptyStringKey(obj, key) {
  return Object.hasOwn(obj, key) && typeof obj[key] === 'string' && obj[key].trim().length > 0;
}

export function splitCommandTokens(commandStr) {
  if (typeof commandStr !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let inToken = false;

  for (let i = 0; i < commandStr.length; i += 1) {
    const ch = commandStr[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && commandStr[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) tokens.push(current);
  return tokens;
}

function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const cleaned = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return LOOPBACK_HOSTS.has(cleaned);
}

export function probeTcpPort({ host, port, timeoutMs = DEFAULT_WORKER_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // 忽略关闭异常
      }
      resolve(result);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ reachable: true, reason: 'ok' }));
    socket.once('timeout', () => finish({ reachable: false, reason: 'timeout' }));
    socket.once('error', (err) => finish({ reachable: false, reason: err?.code || 'error' }));
  });
}

function safeReadTextFile(fsImpl, filePath) {
  let lstat;
  try {
    lstat = fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', error: `无法访问文件 (${err?.code || 'IO_ERROR'})` };
  }

  if (lstat.isSymbolicLink()) {
    try {
      const targetStat = fsImpl.statSync(filePath);
      if (targetStat.isDirectory()) return { status: 'error', error: '目标是目录而非文件' };
    } catch {
      return { status: 'error', error: '目标是悬空符号链接' };
    }
  } else if (lstat.isDirectory()) {
    return { status: 'error', error: '目标是目录而非文件' };
  }

  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { status: 'error', error: `读取失败 (${err?.code || 'IO_ERROR'})` };
  }

  return { status: 'ok', raw, mtimeMs: lstat.mtimeMs };
}

function safeReadJsonFile(fsImpl, filePath) {
  const textRead = safeReadTextFile(fsImpl, filePath);
  if (textRead.status !== 'ok') return textRead;

  let parsed;
  try {
    parsed = JSON.parse(textRead.raw);
  } catch {
    return { status: 'error', error: 'JSON 语法损坏' };
  }

  if (!isPlainObject(parsed)) {
    return { status: 'error', error: 'JSON 顶层必须是对象' };
  }

  return { status: 'ok', raw: textRead.raw, data: parsed, mtimeMs: textRead.mtimeMs };
}

function readTomlSingleLineString(line, startIdx) {
  const quote = line[startIdx];
  if (quote === "'") {
    const endIdx = line.indexOf("'", startIdx + 1);
    if (endIdx === -1) return { value: null, nextIdx: line.length };
    return { value: line.slice(startIdx + 1, endIdx), nextIdx: endIdx + 1 };
  }
  let idx = startIdx + 1;
  while (idx < line.length) {
    if (line[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (line[idx] === '"') {
      const rawLiteral = line.slice(startIdx, idx + 1);
      try {
        return { value: JSON.parse(rawLiteral), nextIdx: idx + 1 };
      } catch {
        return { value: line.slice(startIdx + 1, idx), nextIdx: idx + 1 };
      }
    }
    idx += 1;
  }
  return { value: null, nextIdx: line.length };
}

function scanCodexHookLines(lines, { topLevelOnly = false } = {}) {
  const hookCommands = [];
  let deprecatedTimeoutCount = 0;
  let multilineQuote = null;
  const timeoutRe = topLevelOnly
    ? /(?:^|[{,]\s*)hooks(?:\.[A-Za-z0-9_-]+)*\.timeoutSec\s*=/g
    : /(?:^|[{,]\s*)(?:[A-Za-z0-9_.-]+\.)?timeoutSec\s*=/g;

  for (const line of lines) {
    let idx = 0;
    let codeBuf = '';

    while (idx < line.length) {
      if (multilineQuote === '"""') {
        if (line[idx] === '\\') {
          idx += 2;
          continue;
        }
        if (line.startsWith('"""', idx)) {
          multilineQuote = null;
          idx += 3;
          continue;
        }
        idx += 1;
        continue;
      }
      if (multilineQuote === "'''") {
        if (line.startsWith("'''", idx)) {
          multilineQuote = null;
          idx += 3;
          continue;
        }
        idx += 1;
        continue;
      }

      const ch = line[idx];
      if (ch === '#') break;
      if (line.startsWith('"""', idx)) {
        multilineQuote = '"""';
        codeBuf += ' ';
        idx += 3;
        continue;
      }
      if (line.startsWith("'''", idx)) {
        multilineQuote = "'''";
        codeBuf += ' ';
        idx += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const isHookCommand = !topLevelOnly && /(?:^|[{,]\s*)(?:[A-Za-z0-9_.-]+\.)?command\s*=\s*$/.test(codeBuf);
        const parsedStr = readTomlSingleLineString(line, idx);
        if (isHookCommand && typeof parsedStr.value === 'string') {
          hookCommands.push(parsedStr.value);
        }
        codeBuf += ' ';
        idx = parsedStr.nextIdx;
        continue;
      }

      codeBuf += ch;
      idx += 1;
    }

    const hits = codeBuf.match(timeoutRe);
    if (hits) deprecatedTimeoutCount += hits.length;
  }

  return { hookCommands, deprecatedTimeoutCount };
}

function inspectCodexHookToml(parsedToml) {
  const hookCommands = [];
  let deprecatedTimeoutCount = scanCodexHookLines(parsedToml.headerLines ?? [], {
    topLevelOnly: true,
  }).deprecatedTimeoutCount;

  for (const block of parsedToml.blocks ?? []) {
    if (block.name !== 'hooks' && !block.name.startsWith('hooks.')) continue;
    const result = scanCodexHookLines(block.lines ?? []);
    hookCommands.push(...result.hookCommands);
    deprecatedTimeoutCount += result.deprecatedTimeoutCount;
  }

  return { hookCommands, deprecatedTimeoutCount };
}

function extractClaudeMemHookCommands(hooksObj) {
  const group = hooksObj?.['claude-mem'];
  if (!isPlainObject(group)) return [];
  const commands = [];
  for (const entries of Object.values(group)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.command === 'string') commands.push(entry.command);
      if (Array.isArray(entry.hooks)) {
        for (const nested of entry.hooks) {
          if (isPlainObject(nested) && typeof nested.command === 'string') {
            commands.push(nested.command);
          }
        }
      }
    }
  }
  return commands;
}

function inspectSkillsDirectory(fsImpl, skillsDir, pathApi) {
  let entries;
  try {
    entries = fsImpl.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, installed: [], dangling: [] };
    }
    return { exists: false, installed: [], dangling: [], error: err?.code || 'IO_ERROR' };
  }

  const installed = [];
  const dangling = [];
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) continue;
    const full = pathApi.join(skillsDir, entry.name);
    if (entry.isDirectory()) {
      installed.push(entry.name);
      continue;
    }
    if (entry.isSymbolicLink()) {
      try {
        if (fsImpl.statSync(full).isDirectory()) {
          installed.push(entry.name);
        }
      } catch {
        dangling.push(entry.name);
      }
    }
  }

  return { exists: true, installed, dangling };
}

function inspectLegacySkillsState(fsImpl, legacySkillsDir, pathApi) {
  let rootStat;
  try {
    rootStat = fsImpl.lstatSync(legacySkillsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing', path: legacySkillsDir };
    return { kind: 'file', path: legacySkillsDir };
  }

  if (rootStat.isSymbolicLink()) {
    return { kind: 'symlink', path: legacySkillsDir, linkTarget: fsImpl.readlinkSync(legacySkillsDir) };
  }
  if (!rootStat.isDirectory()) {
    return { kind: 'file', path: legacySkillsDir };
  }

  const children = [];
  for (const name of fsImpl.readdirSync(legacySkillsDir)) {
    const childPath = pathApi.join(legacySkillsDir, name);
    const childStat = fsImpl.lstatSync(childPath);
    if (childStat.isSymbolicLink()) {
      children.push({ name, path: childPath, kind: 'symlink', linkTarget: fsImpl.readlinkSync(childPath) });
    } else if (childStat.isDirectory()) {
      children.push({ name, path: childPath, kind: 'dir' });
    } else if (childStat.isFile()) {
      children.push({ name, path: childPath, kind: 'file' });
    } else {
      children.push({ name, path: childPath, kind: 'other' });
    }
  }
  return { kind: 'dir', path: legacySkillsDir, children };
}

function readExternalManifest(fsImpl, repoRoot, pathApi) {
  const manifestPath = pathApi.join(repoRoot, 'shared', 'external-skills.json');
  const read = safeReadJsonFile(fsImpl, manifestPath);
  return read.status === 'ok' ? read.data : null;
}

export async function runDoctor({
  platform,
  homeDir,
  repoRoot,
  target = 'all',
  fs = defaultFs,
  now = () => new Date(),
  runtimeBins = {},
  probeWorker = probeTcpPort,
} = {}) {
  const pathApi = getPathApi(platform);
  const checks = [];
  const addCheck = (id, scope, status, message, hint = '') => {
    checks.push(hint ? { id, scope, status, message, hint } : { id, scope, status, message });
  };

  const includeCodex = target === 'all' || target === 'codex';
  const includeAntigravity = target === 'all' || target === 'antigravity';

  const sharedSkillsDir = pathApi.join(homeDir, '.agents', 'skills');
  const codexHome = pathApi.join(homeDir, '.codex');
  const agConfigDir = pathApi.join(homeDir, '.gemini', 'config');
  const claudeMemHome = pathApi.join(homeDir, '.claude-mem');

  // 1. Shared：~/.agents/skills 断链与自维护 skills 检查
  const skillsDirInfo = inspectSkillsDirectory(fs, sharedSkillsDir, pathApi);
  if (skillsDirInfo.error) {
    addCheck('shared:skills-dir', 'shared', 'error', `无法读取共用 skills 目录 (${skillsDirInfo.error}): ${sharedSkillsDir}`);
  } else if (skillsDirInfo.dangling.length > 0) {
    addCheck(
      'shared:skills-symlinks',
      'shared',
      'error',
      `~/.agents/skills 存在 ${skillsDirInfo.dangling.length} 个悬空软链: ${skillsDirInfo.dangling.join(', ')}`,
      '请清理失效软链后重新运行 node install.mjs 或 npm run skills:install。',
    );
  } else {
    const installedLower = new Set(
      skillsDirInfo.installed.map((name) => (platform === 'win32' ? name.toLowerCase() : name)),
    );
    const missingSelf = SHARED_SKILLS.filter(
      (name) => !installedLower.has(platform === 'win32' ? name.toLowerCase() : name),
    );
    if (missingSelf.length > 0) {
      addCheck(
        'shared:self-skills',
        'shared',
        'warn',
        `自维护 skills 缺失 (${missingSelf.length}/${SHARED_SKILLS.length}): ${missingSelf.join(', ')}`,
        '运行 node install.mjs 恢复共用 skills。',
      );
    } else {
      addCheck('shared:self-skills', 'shared', 'ok', `共用 skills 目录正常，3/3 自维护 skills 已就位且无悬空软链`);
    }
  }

  // 2. Shared：11 个外部开源 skills 检查
  const extManifest = readExternalManifest(fs, repoRoot, pathApi);
  if (extManifest) {
    const summary = findMissingExternalSkills(extManifest, skillsDirInfo.installed, {
      platform,
      selfManagedSkills: SHARED_SKILLS,
    });
    if (summary.missing.length === 0) {
      addCheck('shared:external-skills', 'shared', 'ok', `外部开源 skills: ${summary.installed.length}/${summary.total} 已就位`);
    } else {
      addCheck(
        'shared:external-skills',
        'shared',
        'warn',
        `外部开源 skills: ${summary.installed.length}/${summary.total} 已就位，缺失 (${summary.missing.length}): ${summary.missing.join(', ')}`,
        '运行 npm run skills:install 安装缺失项（可先 node scripts/install-external-skills.mjs --dry-run 预览）。',
      );
    }
  }

  // 3. Shared：creatorframework.json 路径有效性检查
  const cfCandidates = [
    pathApi.join(homeDir, '.agents', 'creatorframework.json'),
    pathApi.join(codexHome, 'creatorframework.json'),
  ];
  const existingCfPath = cfCandidates.find((candidate) => fs.existsSync(candidate));
  if (!existingCfPath) {
    addCheck('shared:creatorframework', 'shared', 'ok', '未配置 creatorframework.json（非 CreatorFramework 机器无需处理）');
  } else {
    const cfRead = safeReadJsonFile(fs, existingCfPath);
    if (cfRead.status !== 'ok') {
      addCheck('shared:creatorframework', 'shared', 'error', `${existingCfPath} 异常: ${cfRead.error}`);
    } else if (typeof cfRead.data.root !== 'string' || !cfRead.data.root.trim()) {
      addCheck('shared:creatorframework', 'shared', 'error', `${existingCfPath} 缺少有效的 root 字段`);
    } else if (!fs.existsSync(cfRead.data.root.trim())) {
      addCheck(
        'shared:creatorframework',
        'shared',
        'warn',
        `creatorframework.json 指向的目录不存在: ${cfRead.data.root.trim()}`,
        '请通过 node install.mjs --creatorframework-path <abs> 更新路径。',
      );
    } else {
      addCheck('shared:creatorframework', 'shared', 'ok', `CreatorFramework 路径有效: ${cfRead.data.root.trim()}`);
    }
  }

  // 4. Codex 层检查
  if (includeCodex) {
    const codexConfigPath = pathApi.join(codexHome, 'config.toml');
    const codexAgentsPath = pathApi.join(codexHome, 'AGENTS.md');
    const configRead = safeReadTextFile(fs, codexConfigPath);
    if (configRead.status === 'missing') {
      addCheck(
        'codex:config',
        'codex',
        'warn',
        `未找到 ${codexConfigPath}（尚未执行 Codex 恢复）`,
        '运行 npm run restore:codex 恢复 Codex 配置。',
      );
    } else if (configRead.status === 'error') {
      addCheck(
        'codex:config',
        'codex',
        'error',
        `~/.codex/config.toml 读取失败: ${configRead.error}`,
        '请检查文件权限、目录占位或符号链接后重新运行 npm run restore:codex。',
      );
    } else {
      const agentsRead = safeReadTextFile(fs, codexAgentsPath);
      if (agentsRead.status === 'error') {
        addCheck(
          'codex:agents',
          'codex',
          'error',
          `~/.codex/AGENTS.md 读取失败: ${agentsRead.error}`,
          '请检查文件权限、目录占位或符号链接后重新运行 npm run restore:codex。',
        );
      }

      let parsedToml = null;
      try {
        parsedToml = parseTomlBlocks(configRead.raw, codexConfigPath);
      } catch (err) {
        addCheck(
          'codex:config',
          'codex',
          'error',
          `~/.codex/config.toml TOML 语法错误: ${err?.message || '解析失败'}`,
          '请修复 TOML 语法后重新运行 npm run restore:codex。',
        );
      }

      if (parsedToml) {
        const agentsRaw = agentsRead.status === 'ok' ? agentsRead.raw : '';
        if (PLACEHOLDER_RE.test(configRead.raw) || PLACEHOLDER_RE.test(agentsRaw)) {
          addCheck(
            'codex:placeholders',
            'codex',
            'error',
            '~/.codex/config.toml 或 AGENTS.md 存在未渲染的占位符（{{CODEX_HOME}} / {{HOME}}）',
            '请重新运行 npm run restore:codex 重新渲染。',
          );
        } else {
          const { hookCommands, deprecatedTimeoutCount } = inspectCodexHookToml(parsedToml);
          if (deprecatedTimeoutCount > 0) {
            addCheck(
              'codex:hooks-timeout',
              'codex',
              'error',
              `Codex config.toml 的 hooks 段使用了无效键名 timeoutSec（共 ${deprecatedTimeoutCount} 处），请改用 timeout`,
              '请将 hooks 段中的 timeoutSec 改为 timeout，或重新运行 npm run restore:codex。',
            );
          }

          const missingHooks = [];
          let hookRefCount = 0;
          for (const cmd of hookCommands) {
            const tokens = splitCommandTokens(cmd);
            if (tokens.length >= 2 && /(?:^|[\\/])node(?:\.exe)?$/i.test(tokens[0])) {
              hookRefCount += 1;
              if (!fs.existsSync(tokens[1])) {
                missingHooks.push(tokens[1]);
              }
            }
          }
          if (missingHooks.length > 0) {
            addCheck(
              'codex:hooks',
              'codex',
              'error',
              `config.toml 引用的 ${missingHooks.length} 个 Codex hook 脚本不存在: ${missingHooks.join(', ')}`,
              '请重新运行 npm run restore:codex 恢复 ~/.codex/hooks/。',
            );
          } else {
            addCheck(
              'codex:hooks',
              'codex',
              'ok',
              `Codex config.toml 语法有效，${hookRefCount} 个已注册 hook 脚本均存在且无残留占位符`,
            );
          }
        }
      }
    }
  }

  // 5. Antigravity + claude-mem + Sidecar 检查
  if (includeAntigravity) {
    const agConfigPath = pathApi.join(agConfigDir, 'config.json');
    const agHooksPath = pathApi.join(agConfigDir, 'hooks.json');
    const agMcpPath = pathApi.join(agConfigDir, 'mcp_config.json');
    const agSkillsPath = pathApi.join(agConfigDir, 'skills.json');
    const settingsPath = pathApi.join(claudeMemHome, 'settings.json');
    const sidecarDir = pathApi.join(agConfigDir, 'sidecars', 'claude-mem-personal-distill');
    const sidecarJsonPath = pathApi.join(sidecarDir, 'sidecar.json');

    const jsonFiles = [
      ['config.json', agConfigPath],
      ['hooks.json', agHooksPath],
      ['mcp_config.json', agMcpPath],
      ['skills.json', agSkillsPath],
      ['claude-mem/settings.json', settingsPath],
      ['sidecar.json', sidecarJsonPath],
    ];

    const parsedJsonMap = {};
    const brokenJson = [];
    const placeholderJson = [];

    for (const [label, filePath] of jsonFiles) {
      const result = safeReadJsonFile(fs, filePath);
      parsedJsonMap[label] = result;
      if (result.status === 'error') {
        brokenJson.push(`${label}: ${result.error}`);
      } else if (result.status === 'ok' && PLACEHOLDER_RE.test(result.raw)) {
        placeholderJson.push(label);
      }
    }

    if (brokenJson.length > 0 || placeholderJson.length > 0) {
      const reasons = [];
      if (brokenJson.length > 0) reasons.push(`损坏=[${brokenJson.join('；')}]`);
      if (placeholderJson.length > 0) reasons.push(`残留占位符=[${placeholderJson.join(', ')}]`);
      addCheck(
        'antigravity:json-integrity',
        'antigravity',
        'error',
        `Antigravity / claude-mem JSON 配置校验失败: ${reasons.join('；')}`,
        '请修复损坏文件后重新运行 npm run restore:antigravity。',
      );
    } else {
      const presentCount = Object.values(parsedJsonMap).filter((r) => r.status === 'ok').length;
      if (presentCount === 0) {
        addCheck(
          'antigravity:json-integrity',
          'antigravity',
          'warn',
          '未检测到 Antigravity 受管配置文件（尚未执行 Antigravity 恢复）',
          '运行 npm run restore:antigravity 恢复配置。',
        );
      } else {
        addCheck('antigravity:json-integrity', 'antigravity', 'ok', `${presentCount}/${jsonFiles.length} 份受管 JSON 解析正常且无残留占位符`);
      }
    }

    // 5.2 检查实际渲染出的 NODE_BIN、BUN_BIN 与包装/调度脚本路径（抓 Volta/nvm 断链）
    const nodeBinRefs = new Map();
    const bunBinRefs = new Map();
    const scriptRefs = new Map();

    const recordRef = (map, targetPath, sourceLabel) => {
      if (!targetPath || typeof targetPath !== 'string') return;
      const trimmed = targetPath.trim();
      if (!trimmed) return;
      if (!map.has(trimmed)) map.set(trimmed, new Set());
      map.get(trimmed).add(sourceLabel);
    };

    const hooksRes = parsedJsonMap['hooks.json'];
    if (hooksRes?.status === 'ok') {
      for (const cmd of extractClaudeMemHookCommands(hooksRes.data)) {
        const tokens = splitCommandTokens(cmd);
        if (tokens.length >= 1) recordRef(nodeBinRefs, tokens[0], 'hooks.json');
        if (tokens.length >= 2 && /antigravity-hook-wrapper\.mjs$/i.test(tokens[1])) {
          recordRef(scriptRefs, tokens[1], 'hooks.json');
          if (tokens.length >= 3) recordRef(bunBinRefs, tokens[2], 'hooks.json');
        }
      }
    }

    const mcpRes = parsedJsonMap['mcp_config.json'];
    if (mcpRes?.status === 'ok') {
      const memMcp = mcpRes.data?.mcpServers?.['claude-mem'];
      if (isPlainObject(memMcp) && typeof memMcp.command === 'string') {
        recordRef(nodeBinRefs, memMcp.command, 'mcp_config.json');
      }
    }

    const sidecarRes = parsedJsonMap['sidecar.json'];
    if (sidecarRes?.status === 'ok') {
      if (typeof sidecarRes.data.command === 'string') {
        recordRef(nodeBinRefs, sidecarRes.data.command, 'sidecar.json');
      }
      const sidecarArgs = Array.isArray(sidecarRes.data.args) ? sidecarRes.data.args : [];
      for (const arg of sidecarArgs) {
        if (typeof arg === 'string' && arg.endsWith('.mjs')) {
          recordRef(scriptRefs, pathApi.join(sidecarDir, arg), 'sidecar.json');
        }
      }
    }

    const missingNodeBins = [];
    for (const [binPath, sources] of nodeBinRefs.entries()) {
      if (!fs.existsSync(binPath)) {
        missingNodeBins.push(`${binPath} (${[...sources].join(', ')})`);
      }
    }
    const missingScripts = [];
    for (const [scriptPath, sources] of scriptRefs.entries()) {
      if (!fs.existsSync(scriptPath)) {
        missingScripts.push(`${scriptPath} (${[...sources].join(', ')})`);
      }
    }

    if (missingNodeBins.length > 0 || missingScripts.length > 0) {
      const parts = [];
      if (missingNodeBins.length > 0) parts.push(`NODE_BIN 不存在=[${missingNodeBins.join('；')}]`);
      if (missingScripts.length > 0) parts.push(`受管脚本缺失=[${missingScripts.join('；')}]`);
      addCheck(
        'antigravity:node-bin',
        'antigravity',
        'error',
        `已渲染运行时路径断链: ${parts.join('；')}`,
        '可能是 Volta/nvm 切版本导致旧路径失效，请重新运行 npm run restore:antigravity。',
      );
    } else if (nodeBinRefs.size > 0) {
      addCheck('antigravity:node-bin', 'antigravity', 'ok', `已渲染 NODE_BIN (${[...nodeBinRefs.keys()].join(', ')}) 与受管脚本均存在`);
    } else if (runtimeBins?.nodeBin) {
      const ok = fs.existsSync(runtimeBins.nodeBin);
      addCheck(
        'antigravity:node-bin',
        'antigravity',
        ok ? 'ok' : 'error',
        ok ? `探测到 NODE_BIN 可用: ${runtimeBins.nodeBin}` : `探测到的 NODE_BIN 不存在: ${runtimeBins.nodeBin}`,
      );
    }

    const missingBunBins = [];
    for (const [binPath, sources] of bunBinRefs.entries()) {
      if (!fs.existsSync(binPath)) {
        missingBunBins.push(`${binPath} (${[...sources].join(', ')})`);
      }
    }
    if (missingBunBins.length > 0) {
      addCheck(
        'antigravity:bun-bin',
        'antigravity',
        'warn',
        `hooks.json 指向的 BUN_BIN 不存在: ${missingBunBins.join('；')}`,
        '请安装 bun 后重新运行 npm run restore:antigravity（或传 --bun-bin <abs>）。',
      );
    } else if (bunBinRefs.size > 0) {
      addCheck('antigravity:bun-bin', 'antigravity', 'ok', `已渲染 BUN_BIN 存在: ${[...bunBinRefs.keys()].join(', ')}`);
    } else if (runtimeBins?.bunDetected) {
      addCheck('antigravity:bun-bin', 'antigravity', 'ok', `探测到 BUN_BIN 可用: ${runtimeBins.bunBin}`);
    } else {
      addCheck(
        'antigravity:bun-bin',
        'antigravity',
        'warn',
        '未检测到 bun 可执行文件',
        '安装 bun 后重新运行 npm run restore:antigravity。',
      );
    }

    // 5.3 thedotmack 插件源码检查
    const thedotmackScriptsDir = pathApi.join(
      homeDir,
      '.claude',
      'plugins',
      'marketplaces',
      'thedotmack',
      'plugin',
      'scripts',
    );
    const workerServicePath = pathApi.join(thedotmackScriptsDir, 'worker-service.cjs');
    const mcpServerPath = pathApi.join(thedotmackScriptsDir, 'mcp-server.cjs');
    const missingThedotmack = [];
    if (!fs.existsSync(workerServicePath)) missingThedotmack.push('worker-service.cjs');
    if (!fs.existsSync(mcpServerPath)) missingThedotmack.push('mcp-server.cjs');
    if (missingThedotmack.length > 0) {
      addCheck(
        'antigravity:thedotmack',
        'antigravity',
        'warn',
        `thedotmack 插件脚本缺失: ${missingThedotmack.join(', ')}`,
        '请按 docs/RESTORE.md 安装 ~/.claude/plugins/marketplaces/thedotmack。',
      );
    } else {
      addCheck('antigravity:thedotmack', 'antigravity', 'ok', 'thedotmack worker-service.cjs 与 mcp-server.cjs 均已就位');
    }

    // 5.4 claude-mem API Key 就绪态检查（严格不读取/输出任何密钥值）
    const settingsRes = parsedJsonMap['claude-mem/settings.json'];
    let workerHost = DEFAULT_WORKER_HOST;
    let workerPort = DEFAULT_WORKER_PORT;
    if (settingsRes?.status === 'ok') {
      const cfg = settingsRes.data;
      const apiKeyName = resolveApiKeyName(cfg.CLAUDE_MEM_PROVIDER);
      const configured = hasNonEmptyStringKey(cfg, apiKeyName);
      const fallbackProvider =
        typeof cfg.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER === 'string'
          ? cfg.CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER.trim().toLowerCase()
          : '';
      const fallbackKeyName = resolveKnownApiKeyName(fallbackProvider);
      const hasDistinctFallback = Boolean(fallbackKeyName && fallbackKeyName !== apiKeyName);
      const fallbackConfigured = hasDistinctFallback ? hasNonEmptyStringKey(cfg, fallbackKeyName) : true;

      if (configured && fallbackConfigured) {
        const detail = hasDistinctFallback
          ? `${apiKeyName} 与配额回退通道 (${fallbackProvider}) ${fallbackKeyName} 均已配置（仅校验非空，不回显值）`
          : `${apiKeyName} 已配置（仅校验非空，不回显值）`;
        addCheck('antigravity:claude-mem-apikey', 'antigravity', 'ok', detail);
      } else if (!configured && hasDistinctFallback && !fallbackConfigured) {
        addCheck(
          'antigravity:claude-mem-apikey',
          'antigravity',
          'warn',
          `~/.claude-mem/settings.json 尚未配置主通道 ${apiKeyName} 与配额回退通道 (${fallbackProvider}) ${fallbackKeyName}`,
          `请手工在 ~/.claude-mem/settings.json 填入 ${apiKeyName}，并按需补全回退通道 ${fallbackKeyName}。`,
        );
      } else if (!configured) {
        addCheck(
          'antigravity:claude-mem-apikey',
          'antigravity',
          'warn',
          `~/.claude-mem/settings.json 尚未配置 ${apiKeyName}`,
          `请手工在 ~/.claude-mem/settings.json 填入 ${apiKeyName}。`,
        );
      } else {
        addCheck(
          'antigravity:claude-mem-apikey',
          'antigravity',
          'warn',
          `主通道 ${apiKeyName} 已配置，但配额回退通道 (${fallbackProvider}) 尚未配置 ${fallbackKeyName}`,
          `请手工在 ~/.claude-mem/settings.json 填入 ${fallbackKeyName}，或将 CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER 设为空以关闭回退。`,
        );
      }

      if (typeof cfg.CLAUDE_MEM_WORKER_HOST === 'string' && cfg.CLAUDE_MEM_WORKER_HOST.trim()) {
        workerHost = cfg.CLAUDE_MEM_WORKER_HOST.trim();
      }
      const parsedPort = Number(cfg.CLAUDE_MEM_WORKER_PORT);
      if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
        workerPort = parsedPort;
      }
    } else if (settingsRes?.status === 'missing') {
      addCheck(
        'antigravity:claude-mem-apikey',
        'antigravity',
        'warn',
        `未找到 ~/.claude-mem/settings.json，无法确认 ${DEFAULT_CLAUDE_MEM_API_KEY_NAME} 配置状态`,
        '运行 npm run restore:antigravity 后手工填入 API Key。',
      );
    }

    // 5.5 claude-mem 本地 worker 存活探测（仅允许回环地址，防止 SSRF）
    if (!isLoopbackHost(workerHost)) {
      addCheck(
        'antigravity:claude-mem-worker',
        'antigravity',
        'warn',
        `CLAUDE_MEM_WORKER_HOST=${workerHost} 非本机回环地址，出于安全跳过网络探测`,
      );
    } else {
      const probe = await probeWorker({
        host: workerHost,
        port: workerPort,
        timeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
      });
      if (probe?.reachable) {
        addCheck('antigravity:claude-mem-worker', 'antigravity', 'ok', `claude-mem 本地 worker 在线 (${workerHost}:${workerPort})`);
      } else {
        addCheck(
          'antigravity:claude-mem-worker',
          'antigravity',
          'warn',
          `claude-mem 本地 worker 未响应 (${workerHost}:${workerPort}, ${probe?.reason || 'unreachable'})`,
          '若 Antigravity 未启动属正常；启动后如仍不可达，请检查 bun 路径与 worker 日志。',
        );
      }
    }

    // 5.6 personal-distill sidecar 调度状态检查
    const sidecarDataDir = pathApi.join(
      homeDir,
      '.gemini',
      'antigravity',
      'sidecar_data',
      'claude-mem-personal-distill',
      'data',
    );
    const statePath = pathApi.join(sidecarDataDir, 'scheduler-state.json');
    const lockPath = pathApi.join(sidecarDataDir, 'dispatch.lock');
    const cursorPath = pathApi.join(claudeMemHome, 'state', 'personal-distill-cursor.json');

    const stateRes = safeReadJsonFile(fs, statePath);
    const cursorRes = safeReadJsonFile(fs, cursorPath);
    let staleLockAgeSec = null;
    try {
      const lockStat = fs.statSync(lockPath);
      const ageMs = now().getTime() - lockStat.mtimeMs;
      if (ageMs > STALE_LOCK_MS) {
        staleLockAgeSec = Math.round(ageMs / 1000);
      }
    } catch {
      // 无锁文件属正常
    }

    if (stateRes.status === 'error') {
      addCheck('antigravity:sidecar-distill', 'antigravity', 'error', `sidecar 调度状态文件损坏: ${stateRes.error}`);
    } else if (staleLockAgeSec !== null) {
      addCheck(
        'antigravity:sidecar-distill',
        'antigravity',
        'warn',
        `sidecar 存在陈旧锁文件 dispatch.lock（已停留 ${staleLockAgeSec}s）`,
        '调度器下次轮询会自动清理过期锁；若持续卡住请检查 sidecar 进程日志。',
      );
    } else if (stateRes.status === 'ok') {
      const s = stateRes.data;
      const failures = Number(s.consecutiveFailures) || 0;
      if (s.lastAttemptStatus === 'failed' || failures > 0) {
        addCheck(
          'antigravity:sidecar-distill',
          'antigravity',
          'warn',
          `sidecar 最近一次提炼调度失败（槽位=${s.lastAttemptSlot || 'unknown'}，连续失败=${failures} 次）`,
          '请查看 sidecar_data/claude-mem-personal-distill 日志排查模型或会话错误。',
        );
      } else {
        const cursorUpdatedAt = cursorRes.status === 'ok' ? cursorRes.data?.updatedAt || 'unknown' : 'none';
        addCheck(
          'antigravity:sidecar-distill',
          'antigravity',
          'ok',
          `sidecar 调度正常（最近派发槽位=${s.lastDispatchedSlot || 'none'}，游标更新=${cursorUpdatedAt}）`,
        );
      }
    } else {
      addCheck('antigravity:sidecar-distill', 'antigravity', 'ok', 'sidecar 尚未产生调度运行数据（首次启动后会生成）');
    }

    // 5.7 遗留 codex-migrated/skills 软链状态检查
    const legacyDir = pathApi.join(agConfigDir, 'plugins', 'codex-migrated', 'skills');
    const legacyRaw = inspectLegacySkillsState(fs, legacyDir, pathApi);
    const legacyEval = evaluateLegacySymlinks(legacyRaw, { homeDir, platform });
    if (legacyEval.status === 'conflict') {
      addCheck(
        'antigravity:legacy-skills',
        'antigravity',
        'error',
        `遗留目录 ${legacyDir} 存在非受管冲突: ${legacyEval.conflictReason}`,
        '请先手工移走其中的真实文件或目录，避免与 ~/.agents/skills 重复加载。',
      );
    } else if (legacyEval.status === 'cleanable-symlinks') {
      addCheck(
        'antigravity:legacy-skills',
        'antigravity',
        'warn',
        `存在 ${legacyEval.items.length} 项可清理的遗留 skills 软链 (${legacyDir})`,
        '运行 npm run restore:antigravity 可自动安全清理。',
      );
    } else {
      addCheck('antigravity:legacy-skills', 'antigravity', 'ok', '无遗留 codex-migrated/skills 软链冲突');
    }
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    error: checks.filter((c) => c.status === 'error').length,
  };

  return {
    ok: summary.error === 0,
    target,
    platform,
    summary,
    checks,
  };
}

export function formatDoctorReport(report) {
  const lines = [`[doctor] 本机环境体检报告（target=${report.target}, platform=${report.platform}）`];
  for (const item of report.checks) {
    lines.push(`  [${item.status.toUpperCase().padEnd(5)}] ${item.id}: ${item.message}`);
    if (item.hint) {
      lines.push(`          建议: ${item.hint}`);
    }
  }
  lines.push(
    `[doctor] 汇总: ok=${report.summary.ok}, warn=${report.summary.warn}, error=${report.summary.error}`,
  );
  return lines.join('\n');
}
