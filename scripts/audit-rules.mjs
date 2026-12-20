#!/usr/bin/env node
// 配置与规则静态体检脚本：只读检查规则存在性、引用死链、Hook matcher/白名单一致性与双端漂移（体量增长仅告警，不阻断）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateExternalSkillsManifest } from '../src/external-skills.mjs';
import { auditParityLedger } from '../src/parity-sync.mjs';
import {
  CLAUDE_MEM_MANAGED_KEYS,
  MANAGED_ANTIGRAVITY_CONFIG_PATHS,
} from '../src/targets/antigravity.mjs';
import {
  MANAGED_CODEX_MCP_SERVERS,
  MANAGED_CODEX_TOML_TABLE_KEYS,
} from '../src/targets/codex.mjs';
import { validateCodexConfigTomlTemplate } from '../src/toml-merge.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const FORBIDDEN_ANTIGRAVITY_EDIT_TOOLS = Object.freeze([
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);

export const MANAGED_RULE_FILES = Object.freeze([
  'codex/AGENTS.md',
  'antigravity/plugins/codex-migrated/rules/codex-core.md',
  'antigravity/plugins/codex-migrated/rules/codex-superpowers.md',
  'antigravity/GEMINI.md',
  'antigravity/agents-rules/claude-mem-context.md',
]);

// 常驻规则体量增长软告警线（仅输出 WARN 提醒，不设 error 硬上限，不阻断默认 check；
// Antigravity 单文件超过 24,000 字节会被平台按行截断，因此 codex-core.md 提前在 22,000 字节告警）
export const DEFAULT_RULE_SIZE_WARNINGS = Object.freeze({
  files: Object.freeze({
    'codex/AGENTS.md': Object.freeze({ warnLines: 375, warnBytes: 38000 }),
    'antigravity/plugins/codex-migrated/rules/codex-core.md': Object.freeze({ warnLines: 240, warnBytes: 22000 }),
    'antigravity/plugins/codex-migrated/rules/codex-superpowers.md': Object.freeze({ warnLines: 110, warnBytes: 13 * 1024 }),
    'antigravity/GEMINI.md': Object.freeze({ warnLines: 35, warnBytes: 4 * 1024 }),
    'antigravity/agents-rules/claude-mem-context.md': Object.freeze({ warnLines: 20, warnBytes: 2 * 1024 }),
  }),
  antigravityAlwaysOnTotal: Object.freeze({ warnLines: 350, warnBytes: 37 * 1024 }),
});

// Antigravity 无需 frontmatter 即常驻生效的全局规则文件（与插件 always_on 规则共享同一规则预算）
const ANTIGRAVITY_GLOBAL_ALWAYS_ON_FILES = new Set([
  'antigravity/GEMINI.md',
  'antigravity/agents-rules/claude-mem-context.md',
]);

const CODEX_HOOK_LIBRARIES = new Set([
  'creatorframework-root.mjs',
  'enforce-plain-comments.mjs',
  'safe-git-grep.mjs',
  'session-context-guard.mjs',
  'superpowers-document-review-reminder.mjs',
]);
const SENSITIVE_CLAUDE_MEM_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|DEVICE_ID|PROJECT_ENVIRONMENTS)/i;

const REQUIRED_PARITY_TOPICS = Object.freeze([
  { id: 'language', label: '语言硬约束', codexRe: /^## 语言/m, agRe: /^## 语言/m },
  { id: 'shuorenhua', label: '说人话约束', codexRe: /shuorenhua/i, agRe: /shuorenhua/i },
  { id: 'dir-rules', label: '目录规则检查', codexRe: /目录规则检查/, agRe: /目录规则检查/ },
  { id: 'session-constraints', label: '会话级授权与边界持久化', codexRe: /会话级授权与边界持久化/, agRe: /会话级授权与边界持久化/ },
  { id: 'large-file', label: '大文件读取限制', codexRe: /大文件读取限制/, agRe: /大文件读取限制/ },
  { id: 'file-edit', label: '文件编辑工具规则', codexRe: /文件编辑工具规则/, agRe: /文件编辑工具规则/ },
  { id: 'shell-cmd', label: 'Shell 命令使用规则', codexRe: /Shell 命令使用规则/, agRe: /Shell 命令使用规则/ },
  { id: 'script-lang', label: '脚本语言优先级', codexRe: /脚本语言优先级规则/, agRe: /脚本语言优先级规则/ },
  { id: 'subagent', label: 'Subagent 默认规则', codexRe: /Subagent 默认规则/, agRe: /Subagent 默认规则/ },
  { id: 'code-review', label: '代码审查门禁', codexRe: /代码审查门禁/, agRe: /代码审查门禁/ },
  { id: 'parallel', label: '多 Agent 与并行规则', codexRe: /多 Agent 与并行规则/, agRe: /多 Agent 与并行规则/ },
  { id: 'browser-focus', label: 'chrome-devtools 前台焦点约束', codexRe: /chrome-devtools` 前台焦点约束/, agRe: /chrome-devtools` 前台焦点约束/ },
  { id: 'background-task', label: '长任务后台化规则', codexRe: /长任务后台化规则/, agRe: /长任务后台化规则/ },
  { id: 'doc-review', label: 'Superpowers Spec/Plan 审查门禁', codexRe: /Superpowers Spec \/ Plan 审查门禁/, agRe: /Superpowers Spec \/ Plan 审查门禁/ },
  { id: 'sdd-recovery', label: 'Architectural SDD 恢复材料', codexRe: /Architectural 任务的 SDD 恢复材料/, agRe: /Architectural 任务的 SDD 恢复材料/ },
  { id: 'user-question', label: '用户提问规则', codexRe: /用户提问|选项提问/, agRe: /用户提问|选项提问/ },
  { id: 'brainstorming-multi', label: 'Brainstorming 多方案规则', codexRe: /Brainstorming 多方案规则/, agRe: /Brainstorming 多方案规则/ },
  { id: 'creatorframework', label: 'CreatorFramework 项目规则', codexRe: /CreatorFramework/, agRe: /CreatorFramework/ },
  { id: 'opencodex-relay', label: 'OpenCodex Relay 项目规则', codexRe: /OpenCodex Relay/, agRe: /OpenCodex Relay/ },
]);

export class AuditRulesUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuditRulesUsageError';
    this.exitCode = 2;
  }
}

export function parseAuditRulesCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new AuditRulesUsageError('参数必须是数组');
  }
  const args = {
    help: false,
    json: false,
    strict: false,
  };
  const seen = new Set();

  for (const arg of argv) {
    if (typeof arg !== 'string') {
      throw new AuditRulesUsageError('参数必须是字符串');
    }
    if (arg === '--help' || arg === '-h') {
      if (argv.length !== 1) {
        throw new AuditRulesUsageError('--help / -h 不能与其他参数同时使用');
      }
      args.help = true;
      return args;
    }
    if (seen.has(arg)) {
      throw new AuditRulesUsageError(`参数重复指定: ${arg}`);
    }
    if (arg === '--json') {
      seen.add(arg);
      args.json = true;
    } else if (arg === '--strict') {
      seen.add(arg);
      args.strict = true;
    } else {
      throw new AuditRulesUsageError(`未知参数: ${arg}`);
    }
  }

  return args;
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readTextIfExists(fsImpl, filePath) {
  if (!fsImpl.existsSync(filePath)) return null;
  return fsImpl.readFileSync(filePath, 'utf8');
}

function collectLeafPaths(obj, prefix = []) {
  const leaves = [];
  if (!isPlainObject(obj)) return leaves;
  for (const [key, value] of Object.entries(obj)) {
    const next = [...prefix, key];
    if (isPlainObject(value) && Object.keys(value).length > 0) {
      leaves.push(...collectLeafPaths(value, next));
    } else {
      leaves.push(next.join('.'));
    }
  }
  return leaves;
}

function hasAlwaysOnFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return false;
  return /^\s*trigger\s*:\s*always_on\s*$/m.test(match[1]);
}

function isAntigravityAlwaysOnRule(relPath, text) {
  if (ANTIGRAVITY_GLOBAL_ALWAYS_ON_FILES.has(relPath)) return true;
  return relPath.startsWith('antigravity/plugins/codex-migrated/rules/') && hasAlwaysOnFrontmatter(text);
}

function splitMatcherTokens(matcher) {
  if (typeof matcher !== 'string') return [];
  return matcher
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
}

function collectMatchersFromHookGroup(group) {
  const matchers = [];
  if (!isPlainObject(group)) return matchers;
  for (const [eventName, entries] of Object.entries(group)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (isPlainObject(entry) && typeof entry.matcher === 'string') {
        matchers.push({ eventName, matcher: entry.matcher, tokens: splitMatcherTokens(entry.matcher) });
      }
    }
  }
  return matchers;
}

function collectHookCommands(group) {
  const commands = [];
  if (!isPlainObject(group)) return commands;
  for (const entries of Object.values(group)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue;
      if (typeof entry.command === 'string') {
        commands.push(entry.command);
      }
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

function listFilesByExt(fsImpl, dirPath, ext) {
  if (!fsImpl.existsSync(dirPath)) return [];
  return fsImpl
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
    .map((entry) => entry.name)
    .sort();
}

function listDirNames(fsImpl, dirPath) {
  if (!fsImpl.existsSync(dirPath)) return [];
  return fsImpl
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

function formatSize(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`;
}

// 找出 TOML 非注释且非多行字符串区域中使用 timeoutSec 键的行号
function findDeprecatedCodexTimeoutLines(raw) {
  const lines = raw.split(/\r?\n/);
  const hitLines = [];
  let multilineQuote = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (multilineQuote === null && /^\s*(?:[A-Za-z0-9_.-]+\.)?timeoutSec\s*=/.test(line)) {
      hitLines.push(i + 1);
    }

    let idx = 0;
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
        idx += 3;
        continue;
      }
      if (line.startsWith("'''", idx)) {
        multilineQuote = "'''";
        idx += 3;
        continue;
      }
      if (ch === '"') {
        idx += 1;
        while (idx < line.length) {
          if (line[idx] === '\\') {
            idx += 2;
            continue;
          }
          if (line[idx] === '"') {
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (ch === "'") {
        idx += 1;
        while (idx < line.length && line[idx] !== "'") idx += 1;
        if (idx < line.length) idx += 1;
        continue;
      }
      idx += 1;
    }
  }

  return hitLines;
}

export function auditRepositoryRules({
  repoRoot = DEFAULT_REPO_ROOT,
  fsImpl = fs,
  ruleFiles = MANAGED_RULE_FILES,
  sizeWarnings = DEFAULT_RULE_SIZE_WARNINGS,
  runGit,
} = {}) {
  const findings = [];
  const addFinding = (severity, ruleId, message, file = '') => {
    findings.push({ severity, ruleId, message, file });
  };

  // 1. 受管规则文件存在性检查与体量增长告警（仅输出 WARN，不设 error 硬上限）
  const ruleFileMetrics = [];
  let alwaysOnLines = 0;
  let alwaysOnBytes = 0;

  for (const relPath of ruleFiles) {
    const absPath = path.join(repoRoot, ...relPath.split('/'));
    const text = readTextIfExists(fsImpl, absPath);
    if (text === null) {
      addFinding('error', 'rule-file-missing', `缺少受管规则文件: ${relPath}`, relPath);
      continue;
    }

    const lines = text.split(/\r?\n/).length;
    const bytes = Buffer.byteLength(text, 'utf8');
    const alwaysOn = isAntigravityAlwaysOnRule(relPath, text);

    ruleFileMetrics.push({ file: relPath, lines, bytes, alwaysOn });
    if (alwaysOn) {
      alwaysOnLines += lines;
      alwaysOnBytes += bytes;
    }

    const limit = sizeWarnings?.files?.[relPath];
    if (limit && (lines > limit.warnLines || bytes > limit.warnBytes)) {
      addFinding(
        'warn',
        'rule-size-warning',
        `${relPath} 体量增长超过提醒线（${lines} 行 / ${formatSize(bytes)}，提醒线 ${limit.warnLines} 行 / ${formatSize(limit.warnBytes)}；仅告警不阻断）`,
        relPath,
      );
    }
  }

  const agTotalWarn = sizeWarnings?.antigravityAlwaysOnTotal;
  if (agTotalWarn && (alwaysOnLines > agTotalWarn.warnLines || alwaysOnBytes > agTotalWarn.warnBytes)) {
    addFinding(
      'warn',
      'always-on-size-warning',
      `Antigravity 常驻规则合计超过提醒线（${alwaysOnLines} 行 / ${formatSize(alwaysOnBytes)}，提醒线 ${agTotalWarn.warnLines} 行 / ${formatSize(agTotalWarn.warnBytes)}；含 GEMINI.md / agents-rules / always_on，仅告警不阻断）`,
      'antigravity',
    );
  }

  // 2. Skill 清单校验与文档引用死链检查
  const selfSkillNames = listDirNames(fsImpl, path.join(repoRoot, 'shared', 'skills'));
  const selfSkillSet = new Set(selfSkillNames);
  let externalSkillSet = new Set();

  const extManifestRel = 'shared/external-skills.json';
  const extManifestRaw = readTextIfExists(fsImpl, path.join(repoRoot, 'shared', 'external-skills.json'));
  if (extManifestRaw === null) {
    addFinding('error', 'external-skills-missing', `缺少外部 skills 清单: ${extManifestRel}`, extManifestRel);
  } else {
    try {
      const parsed = JSON.parse(extManifestRaw);
      const validated = validateExternalSkillsManifest(parsed, selfSkillNames);
      externalSkillSet = new Set(validated.skillNames);
    } catch (err) {
      addFinding('error', 'external-skills-invalid', `外部 skills 清单校验失败: ${err.message}`, extManifestRel);
    }
  }

  const docScanTargets = [
    'codex/AGENTS.md',
    'antigravity/GEMINI.md',
    'antigravity/agents-rules/claude-mem-context.md',
    ...listFilesByExt(fsImpl, path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'rules'), '.md').map(
      (name) => `antigravity/plugins/codex-migrated/rules/${name}`,
    ),
    ...listFilesByExt(fsImpl, path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'agents'), '.md').map(
      (name) => `antigravity/plugins/codex-migrated/agents/${name}`,
    ),
    ...listFilesByExt(fsImpl, path.join(repoRoot, 'codex', 'agents'), '.toml').map((name) => `codex/agents/${name}`),
  ];

  for (const relPath of docScanTargets) {
    const text = readTextIfExists(fsImpl, path.join(repoRoot, ...relPath.split('/')));
    if (text === null) continue;
    for (const match of text.matchAll(/\.agents\/skills\/([A-Za-z0-9._-]+)(?:\/([A-Za-z0-9._/-]+))?/g)) {
      const skillName = match[1];
      const subPath = match[2];
      if (!selfSkillSet.has(skillName) && !externalSkillSet.has(skillName)) {
        addFinding(
          'error',
          'skill-ref-missing',
          `${relPath} 引用了未注册的 skill: .agents/skills/${skillName}`,
          relPath,
        );
        continue;
      }
      if (selfSkillSet.has(skillName) && subPath) {
        const targetSub = path.join(repoRoot, 'shared', 'skills', skillName, ...subPath.split('/'));
        if (!fsImpl.existsSync(targetSub)) {
          addFinding(
            'error',
            'skill-subpath-missing',
            `${relPath} 引用的自维护 skill 文件不存在: shared/skills/${skillName}/${subPath}`,
            relPath,
          );
        }
      }
    }
  }

  // 3. Codex hooks 注册与脚本存在性检查
  const codexConfigRel = 'codex/config.toml';
  const codexConfigRaw = readTextIfExists(fsImpl, path.join(repoRoot, 'codex', 'config.toml'));
  const codexHookDiskFiles = listFilesByExt(fsImpl, path.join(repoRoot, 'codex', 'hooks'), '.mjs').filter(
    (name) => !name.endsWith('.test.mjs'),
  );
  const codexHookRegistered = new Set();

  if (codexConfigRaw === null) {
    addFinding('error', 'codex-config-missing', `缺少 ${codexConfigRel}`, codexConfigRel);
  } else {
    for (const match of codexConfigRaw.matchAll(/\{\{CODEX_HOME\}\}\/hooks\/([A-Za-z0-9._-]+\.mjs)/g)) {
      const scriptName = match[1];
      codexHookRegistered.add(scriptName);
      if (!codexHookDiskFiles.includes(scriptName)) {
        addFinding(
          'error',
          'codex-hook-missing',
          `${codexConfigRel} 引用的 Codex hook 脚本不存在: codex/hooks/${scriptName}`,
          codexConfigRel,
        );
      }
    }
    for (const diskFile of codexHookDiskFiles) {
      if (CODEX_HOOK_LIBRARIES.has(diskFile)) continue;
      if (!codexHookRegistered.has(diskFile)) {
        addFinding(
          'error',
          'codex-hook-orphan',
          `codex/hooks/${diskFile} 未在 ${codexConfigRel} 中注册`,
          `codex/hooks/${diskFile}`,
        );
      }
    }

    try {
      const { missingTables, missingKeys, missingMcpServers } = validateCodexConfigTomlTemplate({
        templateRaw: codexConfigRaw,
        tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS,
        mcpServers: MANAGED_CODEX_MCP_SERVERS,
        filePath: codexConfigRel,
      });
      if (missingTables.length > 0 || missingKeys.length > 0 || missingMcpServers.length > 0) {
        const parts = [];
        if (missingTables.length > 0) parts.push(`缺少受控表=[${missingTables.join(', ')}]`);
        if (missingKeys.length > 0) parts.push(`缺少受控键=[${missingKeys.join(', ')}]`);
        if (missingMcpServers.length > 0) parts.push(`缺少受控 MCP=[${missingMcpServers.join(', ')}]`);
        addFinding(
          'error',
          'codex-config-whitelist-missing',
          `${codexConfigRel} 缺少受控模板项: ${parts.join('；')}`,
          codexConfigRel,
        );
      }
    } catch (err) {
      addFinding(
        'error',
        'codex-config-invalid-toml',
        `${codexConfigRel} 不是合法 TOML: ${err.message}`,
        codexConfigRel,
      );
    }

    const deprecatedTimeoutLines = findDeprecatedCodexTimeoutLines(codexConfigRaw);
    if (deprecatedTimeoutLines.length > 0) {
      addFinding(
        'error',
        'codex-hook-deprecated-timeout-key',
        `${codexConfigRel} 使用了无效 Hook 键名 timeoutSec（第 ${deprecatedTimeoutLines.join(', ')} 行），请改用 timeout`,
        codexConfigRel,
      );
    }
  }

  // 4. Antigravity codex-migrated hooks.json 注册、matcher 与工具名一致性检查
  const agHooksRel = 'antigravity/plugins/codex-migrated/hooks.json';
  const agHooksRaw = readTextIfExists(fsImpl, path.join(repoRoot, ...agHooksRel.split('/')));
  const agHookDiskFiles = listFilesByExt(
    fsImpl,
    path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'hooks'),
    '.mjs',
  ).filter((name) => !name.endsWith('.test.mjs'));
  const agHookRegistered = new Set();

  if (agHooksRaw === null) {
    addFinding('error', 'antigravity-hooks-missing', `缺少 ${agHooksRel}`, agHooksRel);
  } else {
    let parsedHooks = null;
    try {
      parsedHooks = JSON.parse(agHooksRaw);
    } catch (err) {
      addFinding('error', 'antigravity-hooks-invalid-json', `${agHooksRel} 不是合法 JSON: ${err.message}`, agHooksRel);
    }

    if (isPlainObject(parsedHooks)) {
      for (const [groupName, groupBody] of Object.entries(parsedHooks)) {
        for (const cmd of collectHookCommands(groupBody)) {
          for (const match of cmd.matchAll(/\.\/hooks\/([A-Za-z0-9._-]+\.mjs)/g)) {
            const scriptName = match[1];
            agHookRegistered.add(scriptName);
            if (!agHookDiskFiles.includes(scriptName)) {
              addFinding(
                'error',
                'antigravity-hook-missing',
                `${agHooksRel} (${groupName}) 引用的脚本不存在: antigravity/plugins/codex-migrated/hooks/${scriptName}`,
                agHooksRel,
              );
            }
          }
        }

        for (const item of collectMatchersFromHookGroup(groupBody)) {
          const forbiddenHits = item.tokens.filter((token) => FORBIDDEN_ANTIGRAVITY_EDIT_TOOLS.includes(token));
          if (forbiddenHits.length > 0) {
            addFinding(
              'error',
              'forbidden-edit-tool-matcher',
              `${agHooksRel} (${groupName}) 的 matcher 不得包含非标准编辑工具名: ${forbiddenHits.join(', ')}（统一只保留 edit_file|write_file）`,
              agHooksRel,
            );
          }
        }
      }

      for (const diskFile of agHookDiskFiles) {
        if (!agHookRegistered.has(diskFile)) {
          addFinding(
            'error',
            'antigravity-hook-orphan',
            `antigravity/plugins/codex-migrated/hooks/${diskFile} 未在 ${agHooksRel} 中注册`,
            `antigravity/plugins/codex-migrated/hooks/${diskFile}`,
          );
        }
      }

      // 关键组 matcher 必含工具检查
      const checkRequiredTokens = (groupName, requiredTokens, ruleId) => {
        const matchers = collectMatchersFromHookGroup(parsedHooks[groupName]);
        const tokenSet = new Set(matchers.flatMap((m) => m.tokens));
        const missing = requiredTokens.filter((token) => !tokenSet.has(token));
        if (missing.length > 0) {
          addFinding(
            'error',
            ruleId,
            `${agHooksRel} (${groupName}) 的 matcher 缺少必需工具: ${missing.join(', ')}`,
            agHooksRel,
          );
        }
      };

      checkRequiredTokens(
        'codex-migrated-post-tool-tracker',
        ['edit_file', 'write_file', 'invoke_subagent', 'send_message', 'call_mcp_tool'],
        'post-tool-matcher-mismatch',
      );
      checkRequiredTokens(
        'codex-migrated-enforce-chinese-ui',
        ['update_steps', 'update_focus', 'run_command', 'ask_question'],
        'chinese-ui-matcher-mismatch',
      );
      checkRequiredTokens(
        'codex-migrated-enforce-plain-comments',
        ['edit_file', 'write_file'],
        'plain-comments-matcher-mismatch',
      );
      checkRequiredTokens(
        'codex-migrated-safe-git-grep',
        ['run_command'],
        'safe-git-grep-matcher-mismatch',
      );
    }
  }

  // 5. antigravity/hooks.json 与 sidecar.json 仓库受管脚本存在性检查
  const globalHooksRaw = readTextIfExists(fsImpl, path.join(repoRoot, 'antigravity', 'hooks.json'));
  if (globalHooksRaw !== null && globalHooksRaw.includes('antigravity-hook-wrapper.mjs')) {
    const wrapperAbs = path.join(repoRoot, 'antigravity', 'claude-mem', 'scripts', 'antigravity-hook-wrapper.mjs');
    if (!fsImpl.existsSync(wrapperAbs)) {
      addFinding(
        'error',
        'claude-mem-wrapper-missing',
        'antigravity/hooks.json 引用了 antigravity-hook-wrapper.mjs，但仓库中缺失该脚本',
        'antigravity/hooks.json',
      );
    }
  }

  const sidecarRel = 'antigravity/sidecars/claude-mem-personal-distill/sidecar.json';
  const sidecarRaw = readTextIfExists(fsImpl, path.join(repoRoot, ...sidecarRel.split('/')));
  if (sidecarRaw !== null) {
    try {
      const sidecar = JSON.parse(sidecarRaw);
      const args = Array.isArray(sidecar?.args) ? sidecar.args : [];
      for (const arg of args) {
        if (typeof arg === 'string' && arg.endsWith('.mjs')) {
          const target = path.join(repoRoot, 'antigravity', 'sidecars', 'claude-mem-personal-distill', arg);
          if (!fsImpl.existsSync(target)) {
            addFinding(
              'error',
              'sidecar-script-missing',
              `${sidecarRel} 引用的脚本不存在: antigravity/sidecars/claude-mem-personal-distill/${arg}`,
              sidecarRel,
            );
          }
        }
      }
      if (sidecarRaw.includes('collect-personal-distill.mjs')) {
        const collectorAbs = path.join(repoRoot, 'antigravity', 'claude-mem', 'scripts', 'collect-personal-distill.mjs');
        if (!fsImpl.existsSync(collectorAbs)) {
          addFinding(
            'error',
            'sidecar-collector-missing',
            `${sidecarRel} 引用了 collect-personal-distill.mjs，但仓库中缺失该脚本`,
            sidecarRel,
          );
        }
      }
    } catch (err) {
      addFinding('error', 'sidecar-invalid-json', `${sidecarRel} 不是合法 JSON: ${err.message}`, sidecarRel);
    }
  }

  // 6. 受管 JSON 模板与 src/targets/antigravity.mjs 白名单双向同步检查
  const configTplRel = 'antigravity/config.template.json';
  const configTplRaw = readTextIfExists(fsImpl, path.join(repoRoot, ...configTplRel.split('/')));
  if (configTplRaw !== null) {
    try {
      const parsed = JSON.parse(configTplRaw);
      const actualLeaves = new Set(collectLeafPaths(parsed));
      const expectedLeaves = new Set(MANAGED_ANTIGRAVITY_CONFIG_PATHS.map((segments) => segments.join('.')));
      const extraInTemplate = [...actualLeaves].filter((k) => !expectedLeaves.has(k)).sort();
      const missingInTemplate = [...expectedLeaves].filter((k) => !actualLeaves.has(k)).sort();
      if (extraInTemplate.length > 0 || missingInTemplate.length > 0) {
        const parts = [];
        if (extraInTemplate.length > 0) parts.push(`模板多出=[${extraInTemplate.join(', ')}]`);
        if (missingInTemplate.length > 0) parts.push(`模板缺少=[${missingInTemplate.join(', ')}]`);
        addFinding(
          'error',
          'config-whitelist-drift',
          `${configTplRel} 与 MANAGED_ANTIGRAVITY_CONFIG_PATHS 不一致: ${parts.join('；')}`,
          configTplRel,
        );
      }
    } catch (err) {
      addFinding('error', 'config-template-invalid-json', `${configTplRel} 不是合法 JSON: ${err.message}`, configTplRel);
    }
  }

  const claudeMemTplRel = 'antigravity/claude-mem/settings.template.json';
  const claudeMemTplRaw = readTextIfExists(fsImpl, path.join(repoRoot, ...claudeMemTplRel.split('/')));
  if (claudeMemTplRaw !== null) {
    try {
      const parsed = JSON.parse(claudeMemTplRaw);
      const actualKeys = Object.keys(parsed).sort();
      const actualSet = new Set(actualKeys);
      const expectedSet = new Set(CLAUDE_MEM_MANAGED_KEYS);

      const secretHits = actualKeys.filter((key) => SENSITIVE_CLAUDE_MEM_KEY_RE.test(key));
      if (secretHits.length > 0) {
        addFinding(
          'error',
          'claude-mem-secret-key',
          `${claudeMemTplRel} 包含禁止入库的敏感键: ${secretHits.join(', ')}`,
          claudeMemTplRel,
        );
      }

      const extraKeys = actualKeys.filter((k) => !expectedSet.has(k));
      const missingKeys = CLAUDE_MEM_MANAGED_KEYS.filter((k) => !actualSet.has(k));
      if (extraKeys.length > 0 || missingKeys.length > 0) {
        const parts = [];
        if (extraKeys.length > 0) parts.push(`模板多出=[${extraKeys.join(', ')}]`);
        if (missingKeys.length > 0) parts.push(`模板缺少=[${missingKeys.join(', ')}]`);
        addFinding(
          'error',
          'claude-mem-whitelist-drift',
          `${claudeMemTplRel} 与 CLAUDE_MEM_MANAGED_KEYS 不一致: ${parts.join('；')}`,
          claudeMemTplRel,
        );
      }
    } catch (err) {
      addFinding(
        'error',
        'claude-mem-template-invalid-json',
        `${claudeMemTplRel} 不是合法 JSON: ${err.message}`,
        claudeMemTplRel,
      );
    }
  }

  // 7. Codex / Antigravity 双端角色与核心规则主题对齐检查
  const codexAgentRoles = listFilesByExt(fsImpl, path.join(repoRoot, 'codex', 'agents'), '.toml').map((f) =>
    f.replace(/\.toml$/, ''),
  );
  const agAgentRoles = listFilesByExt(
    fsImpl,
    path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'agents'),
    '.md',
  ).map((f) => f.replace(/\.md$/, ''));

  const codexOnlyRoles = codexAgentRoles.filter((r) => !agAgentRoles.includes(r));
  const agOnlyRoles = agAgentRoles.filter((r) => !codexAgentRoles.includes(r));
  if (codexOnlyRoles.length > 0 || agOnlyRoles.length > 0) {
    addFinding(
      'error',
      'agent-role-parity-mismatch',
      `双端 subagent 角色集不一致（仅 Codex=[${codexOnlyRoles.join(', ')}]，仅 Antigravity=[${agOnlyRoles.join(', ')}]）`,
      'codex/agents',
    );
  }

  const codexAgentsMd = readTextIfExists(fsImpl, path.join(repoRoot, 'codex', 'AGENTS.md')) ?? '';
  const agCombinedRules = [
    readTextIfExists(fsImpl, path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'rules', 'codex-core.md')) ?? '',
    readTextIfExists(
      fsImpl,
      path.join(repoRoot, 'antigravity', 'plugins', 'codex-migrated', 'rules', 'codex-superpowers.md'),
    ) ?? '',
  ].join('\n');

  for (const topic of REQUIRED_PARITY_TOPICS) {
    const inCodex = topic.codexRe.test(codexAgentsMd);
    const inAg = topic.agRe.test(agCombinedRules);
    if (!inCodex || !inAg) {
      const missingSides = [];
      if (!inCodex) missingSides.push('Codex');
      if (!inAg) missingSides.push('Antigravity');
      addFinding(
        'error',
        'rule-topic-parity-mismatch',
        `核心规则主题「${topic.label}」在以下端缺失: ${missingSides.join(' / ')}`,
        missingSides.includes('Codex') ? 'codex/AGENTS.md' : 'antigravity/plugins/codex-migrated/rules',
      );
    }
  }

  // 记录已知能力级单端独占 Hook 供巡检观察（info 级不阻断）
  const agOnlyHooks = ['enforce-chinese-ui.mjs'].filter((name) => agHookRegistered.has(name));
  const codexOnlyHooks = ['subagent-review-tracker.mjs'].filter((name) => codexHookRegistered.has(name));
  if (agOnlyHooks.length > 0 || codexOnlyHooks.length > 0) {
    addFinding(
      'info',
      'hook-parity-info',
      `单端专属 Hook 清单（供双端演进参考）— 仅 Antigravity: [${agOnlyHooks.join(', ')}]；仅 Codex: [${codexOnlyHooks.join(', ')}]`,
      '',
    );
  }

  // 8. 双端增量同步账本静态结构、路径边界与 Git 提交引用校验
  const parityAudit = auditParityLedger({ repoRoot, fsImpl, runGit });
  for (const item of parityAudit.errors) {
    addFinding('error', item.ruleId, item.message, item.file);
  }
  for (const item of parityAudit.warnings) {
    addFinding('warn', item.ruleId, item.message, item.file);
  }
  for (const item of parityAudit.infos) {
    addFinding('info', item.ruleId, item.message, item.file);
  }

  const summary = {
    error: findings.filter((f) => f.severity === 'error').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
    info: findings.filter((f) => f.severity === 'info').length,
  };

  return {
    ok: summary.error === 0,
    summary,
    metrics: {
      ruleFiles: ruleFileMetrics,
      alwaysOnTotals: { lines: alwaysOnLines, bytes: alwaysOnBytes },
      skills: { selfManaged: selfSkillNames.length, external: externalSkillSet.size },
      hooks: { codexRegistered: codexHookRegistered.size, antigravityRegistered: agHookRegistered.size },
    },
    findings,
  };
}

export function formatAuditReport(report) {
  const lines = ['[audit-rules] 规则与配置静态体检报告'];
  lines.push('--- 常驻规则体量（增长仅告警，不阻断） ---');
  for (const item of report.metrics.ruleFiles) {
    const tag = item.alwaysOn ? ' [Antigravity 常驻]' : '';
    lines.push(`  - ${item.file}: ${item.lines} 行 / ${formatSize(item.bytes)}${tag}`);
  }
  lines.push(
    `  - Antigravity 常驻规则合计（含 GEMINI.md / agents-rules / always_on）: ${report.metrics.alwaysOnTotals.lines} 行 / ${formatSize(report.metrics.alwaysOnTotals.bytes)}`,
  );
  lines.push(
    `--- 清单统计: 自维护 skills=${report.metrics.skills.selfManaged}，外部 skills=${report.metrics.skills.external}，Codex hooks=${report.metrics.hooks.codexRegistered}，Antigravity hooks=${report.metrics.hooks.antigravityRegistered} ---`,
  );

  if (report.findings.length > 0) {
    lines.push('--- 检查项 ---');
    for (const item of report.findings) {
      lines.push(`  [${item.severity.toUpperCase()}] (${item.ruleId}) ${item.message}`);
    }
  }

  lines.push(
    `[audit-rules] 汇总: error=${report.summary.error}, warn=${report.summary.warn}, info=${report.summary.info}`,
  );
  return lines.join('\n');
}

export function printAuditRulesUsage(io = console) {
  const usage = `Usage:
  node scripts/audit-rules.mjs [--json] [--strict]
  node scripts/audit-rules.mjs --help | -h

只读静态检查规则文件存在性、技能与脚本死链、Hook matcher / 白名单一致性以及 Codex 与 Antigravity 双端对齐（常驻规则行数/字节数增长仅输出 WARN 告警，不设硬阻断上限）。`;
  if (typeof io?.log === 'function') io.log(usage);
}

export function runAuditRulesCli({
  argv = process.argv.slice(2),
  repoRoot = DEFAULT_REPO_ROOT,
  fsImpl = fs,
  io = console,
  ruleFiles = MANAGED_RULE_FILES,
  sizeWarnings = DEFAULT_RULE_SIZE_WARNINGS,
  runGit,
} = {}) {
  let args;
  try {
    args = parseAuditRulesCliArgs(argv);
  } catch (err) {
    if (err instanceof AuditRulesUsageError) {
      if (typeof io?.error === 'function') io.error(`[audit-rules] 参数错误: ${err.message}`);
      return err.exitCode;
    }
    throw err;
  }

  if (args.help) {
    printAuditRulesUsage(io);
    return 0;
  }

  const report = auditRepositoryRules({ repoRoot, fsImpl, ruleFiles, sizeWarnings, runGit });
  const failed = report.summary.error > 0 || (args.strict && report.summary.warn > 0);
  if (args.json) {
    if (typeof io?.log === 'function') io.log(JSON.stringify({ ...report, ok: !failed }, null, 2));
  } else if (typeof io?.log === 'function') {
    io.log(formatAuditReport(report));
  }
  return failed ? 1 : 0;
}

function isDirectEntry(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const selfPath = path.resolve(fileURLToPath(importMetaUrl));
  const entryPath = path.resolve(argv1);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectEntry(import.meta.url)) {
  process.exitCode = runAuditRulesCli();
}
