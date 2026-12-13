#!/usr/bin/env node
// 恢复产物验证器：restore 后按目标（all | codex | antigravity）核对三层可移植载荷。
// 零内部源码依赖（仅 node:* + 直接读取仓库模板 JSON），供 CI 与本机验收共用。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_CODEX_HOOK_FILES = [
  'ask-user-question-validator.mjs',
  'creatorframework-agents-reminder.mjs',
  'creatorframework-post-tool-tracker.mjs',
  'creatorframework-pre-tool-guard.mjs',
  'creatorframework-root.mjs',
  'creatorframework-rule-sync-reminder.mjs',
  'creatorframework-tscheck-reminder.mjs',
  'enforce-plain-comments.mjs',
  'no-chrome-bring-to-front.mjs',
  'prefer-node-script.mjs',
  'safe-git-grep.mjs',
  'session-compaction-reinject.mjs',
  'session-context-guard.mjs',
  'stop-guard.mjs',
  'subagent-review-tracker.mjs',
  'superpowers-document-review-reminder.mjs',
  'superpowers-reminder.mjs',
];

const EXPECTED_CODEX_HOOK_LIBS = ['compaction-guard.mjs', 'hook-utils.mjs'];

const EXPECTED_CODEX_HOOK_BINDINGS = [
  ['SessionStart', 'session-compaction-reinject.mjs'],
  ['PostCompact', 'session-compaction-reinject.mjs'],
  ['UserPromptSubmit', 'session-context-guard.mjs'],
  ['UserPromptSubmit', 'superpowers-reminder.mjs'],
  ['UserPromptSubmit', 'creatorframework-agents-reminder.mjs'],
  ['PreToolUse', 'safe-git-grep.mjs'],
  ['PreToolUse', 'creatorframework-pre-tool-guard.mjs'],
  ['PreToolUse', 'enforce-plain-comments.mjs'],
  ['PreToolUse', 'no-chrome-bring-to-front.mjs'],
  ['PreToolUse', 'prefer-node-script.mjs'],
  ['PreToolUse', 'ask-user-question-validator.mjs'],
  ['PostToolUse', 'creatorframework-rule-sync-reminder.mjs'],
  ['PostToolUse', 'creatorframework-tscheck-reminder.mjs'],
  ['PostToolUse', 'superpowers-document-review-reminder.mjs'],
  ['PostToolUse', 'creatorframework-post-tool-tracker.mjs'],
  ['SubagentStart', 'subagent-review-tracker.mjs'],
  ['Stop', 'stop-guard.mjs'],
];

const EXPECTED_CODEX_AGENTS = ['architect.toml', 'explorer.toml', 'general.toml', 'reviewer.toml'];

const EXPECTED_CODEX_MIGRATED_TOP = ['agents', 'hooks', 'hooks.json', 'mcp_config.json', 'plugin.json', 'rules'];

const EXPECTED_CODEX_MIGRATED_HOOKS = [
  'enforce-chinese-ui.mjs',
  'enforce-plain-comments.mjs',
  'no-chrome-bring-to-front.mjs',
  'post-tool-tracker.mjs',
  'pre-invocation-reminders.mjs',
  'prefer-node-script.mjs',
  'safe-git-grep.mjs',
  'stop-guard.mjs',
];

const EXPECTED_SHARED_SKILLS = {
  'requesting-code-review': ['SKILL.md', 'code-reviewer.md', 'references/reviewer-contract.md', 'agents/openai.yaml'],
  'cocos-editor-devtools': ['SKILL.md'],
  'cocos-preview-polyfills-recovery': ['SKILL.md'],
};

const TEXT_EXTENSIONS = new Set(['.md', '.toml', '.yaml', '.yml', '.json', '.txt']);
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const VALID_TARGETS = new Set(['all', 'codex', 'antigravity']);
const PLACEHOLDER_RE = /\{\{(?:HOME|CODEX_HOME|NODE_BIN|BUN_BIN)\}\}/;

function usageError(message) {
  console.error('[verify-restore] ' + message);
  process.exit(2);
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOptionalAbsPath(envName) {
  const raw = process.env[envName];
  if (raw === undefined) return undefined;
  if (raw.trim() === '') usageError(`${envName} 不能为空字符串`);
  if (!path.isAbsolute(raw)) usageError(`${envName} 必须是绝对路径: ${raw}`);
  return path.resolve(raw);
}

function readBoolSentinel(envName) {
  const raw = process.env[envName];
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  usageError(`${envName} 仅支持 0 或 1，收到: ${raw}`);
}

function readConfigFromEnv() {
  const rawTarget = process.env.VERIFY_TARGET;
  const verifyHome = readOptionalAbsPath('VERIFY_HOME');
  const creatorFrameworkRoot = readOptionalAbsPath('VERIFY_CREATORFRAMEWORK_ROOT');
  const expectBackup = readBoolSentinel('VERIFY_EXPECT_BACKUP');
  const expectPreservedConfig = readBoolSentinel('VERIFY_EXPECT_PRESERVED_CONFIG');
  const expectSkillBackup = readBoolSentinel('VERIFY_EXPECT_SKILL_BACKUP');

  let target;
  let codexHomeRaw;
  if (rawTarget === undefined) {
    codexHomeRaw = readOptionalAbsPath('CODEX_HOME');
    if (codexHomeRaw !== undefined) {
      target = 'codex';
    } else {
      usageError('缺少 VERIFY_TARGET 或 CODEX_HOME 环境变量');
    }
  } else {
    if (!VALID_TARGETS.has(rawTarget)) {
      usageError(`VERIFY_TARGET 仅支持 all、codex 或 antigravity，收到: ${rawTarget}`);
    }
    target = rawTarget;
  }

  if ((target === 'all' || target === 'antigravity') && verifyHome === undefined) {
    usageError(`VERIFY_TARGET=${target} 必须提供绝对路径 VERIFY_HOME`);
  }

  if (target === 'codex' && creatorFrameworkRoot !== undefined && verifyHome === undefined) {
    usageError('传入 VERIFY_CREATORFRAMEWORK_ROOT 时必须同时提供 VERIFY_HOME（不从 CODEX_HOME 猜测）');
  }

  if (expectSkillBackup && verifyHome === undefined) {
    usageError('传入 VERIFY_EXPECT_SKILL_BACKUP=1 时必须同时提供 VERIFY_HOME');
  }

  let codexHome;
  if (target === 'all' || target === 'codex') {
    if (codexHomeRaw === undefined) codexHomeRaw = readOptionalAbsPath('CODEX_HOME');
    codexHome = codexHomeRaw ?? (verifyHome ? path.join(verifyHome, '.codex') : undefined);
    if (!codexHome) usageError('VERIFY_TARGET=codex 必须提供 CODEX_HOME 或 VERIFY_HOME');
  }

  let antigravityHome;
  let claudeMemHome;
  if (target === 'all' || target === 'antigravity') {
    const agHomeRaw = readOptionalAbsPath('ANTIGRAVITY_HOME');
    const claudeMemHomeRaw = readOptionalAbsPath('CLAUDE_MEM_HOME');
    antigravityHome = agHomeRaw ?? path.join(verifyHome, '.gemini', 'config');
    claudeMemHome = claudeMemHomeRaw ?? path.join(verifyHome, '.claude-mem');
  }

  return {
    target,
    verifyHome,
    codexHome,
    antigravityHome,
    claudeMemHome,
    creatorFrameworkRoot,
    expectBackup,
    expectPreservedConfig,
    expectSkillBackup,
  };
}

function pathEntryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    throw err;
  }
}

function isJunk(name) {
  return JUNK_FILES.has(name);
}

function listBaseline(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !isJunk(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function assertNoPlaceholdersInFile(filePath, label) {
  const content = fs.readFileSync(filePath, 'utf8');
  const match = content.match(PLACEHOLDER_RE);
  if (match) {
    assert.fail(`${label} 不应残留占位符 (${match[0]}): ${filePath}`);
  }
}

function assertNoPlaceholdersInDir(dirPath, label) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (isJunk(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      assertNoPlaceholdersInDir(full, label);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      assertNoPlaceholdersInFile(full, label);
    }
  }
}

function readJsonFile(filePath, label) {
  assert.equal(fs.existsSync(filePath), true, `缺少 ${label}: ${filePath}`);
  const raw = fs.readFileSync(filePath, 'utf8');
  const placeholderMatch = raw.match(PLACEHOLDER_RE);
  if (placeholderMatch) {
    assert.fail(`${label} 不应残留占位符 (${placeholderMatch[0]}): ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    assert.fail(`${label} 不是合法 JSON: ${filePath}`);
  }
  assert.equal(isPlainObject(parsed), true, `${label} 顶层必须是 JSON 对象: ${filePath}`);
  return parsed;
}

function collectLeafEntries(obj, prefix = []) {
  const leaves = [];
  for (const [key, value] of Object.entries(obj)) {
    const next = [...prefix, key];
    if (isPlainObject(value)) {
      leaves.push(...collectLeafEntries(value, next));
    } else {
      leaves.push([next, value]);
    }
  }
  return leaves;
}

function getNestedValue(obj, segments) {
  let cursor = obj;
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, seg)) return { found: false };
    cursor = cursor[seg];
  }
  return { found: true, value: cursor };
}

function toPosixNoTrailingSlash(value) {
  const posix = value.replaceAll('\\', '/');
  if (/^[A-Za-z]:\/+$/.test(posix)) return `${posix.slice(0, 2)}/`;
  if (/^\/+$/.test(posix)) return '/';
  return posix.replace(/\/+$/, '');
}

function verifyShared(cfg) {
  if (cfg.verifyHome === undefined) return;

  const skillsRoot = path.join(cfg.verifyHome, '.agents', 'skills');
  assert.equal(fs.existsSync(skillsRoot), true, `缺少共用 skills 根目录: ${skillsRoot}`);

  const rootEntries = fs.readdirSync(skillsRoot);
  assert.equal(
    rootEntries.some((name) => name.includes('.before-restore-')),
    false,
    `~/.agents/skills 内禁止出现 .before-restore-* 备份目录: ${skillsRoot}`,
  );

  for (const [skillName, requiredFiles] of Object.entries(EXPECTED_SHARED_SKILLS)) {
    const skillDir = path.join(skillsRoot, skillName);
    assert.equal(fs.existsSync(skillDir), true, `缺少自维护共用 skill: ${skillDir}`);
    for (const rel of requiredFiles) {
      assert.equal(
        fs.existsSync(path.join(skillDir, ...rel.split('/'))),
        true,
        `共用 skill ${skillName} 缺少 ${rel}: ${skillDir}`,
      );
    }
    assertNoPlaceholdersInDir(skillDir, `shared skill ${skillName}`);
  }

  const cfPath = path.join(cfg.verifyHome, '.agents', 'creatorframework.json');
  if (cfg.creatorFrameworkRoot === undefined) {
    assert.equal(fs.existsSync(cfPath), false, `未传 VERIFY_CREATORFRAMEWORK_ROOT 时不应存在 ${cfPath}`);
  } else {
    const parsed = readJsonFile(cfPath, '~/.agents/creatorframework.json');
    assert.equal(
      typeof parsed.root === 'string' && parsed.root.trim() !== '' && path.isAbsolute(parsed.root),
      true,
      '~/.agents/creatorframework.json 的 root 必须是非空绝对路径',
    );
    assert.equal(
      path.resolve(parsed.root),
      cfg.creatorFrameworkRoot,
      '~/.agents/creatorframework.json 的 root 与预期不符',
    );
  }

  const shouldCheckSkillBackup =
    cfg.expectSkillBackup || (cfg.expectBackup && cfg.expectPreservedConfig);
  if (shouldCheckSkillBackup) {
    const backupDir = path.join(cfg.verifyHome, '.agents', '.restore-backups', 'skills');
    assert.equal(fs.existsSync(backupDir), true, `预期存在共用 skill 目录外备份目录: ${backupDir}`);
    const hasSkillBackup = fs.readdirSync(backupDir).some((name) => name.includes('.before-restore-'));
    assert.equal(hasSkillBackup, true, `预期 ${backupDir} 中存在 .before-restore-* 共用 skill 备份`);
  }
}

// 剥离单行 TOML 行尾注释，保留引号里的 # 字符
function stripTomlLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

// 扫描单行 TOML，更新多行引号与数组括号深度并返回去注释后的文本
function scanTomlLine(line, state) {
  let idx = 0;
  let codeEnd = line.length;

  while (idx < line.length) {
    if (state.multilineQuote === '"""') {
      if (line[idx] === '\\') {
        idx += 2;
        continue;
      }
      if (line.startsWith('"""', idx)) {
        state.multilineQuote = null;
        idx += 3;
        continue;
      }
      idx += 1;
      continue;
    }
    if (state.multilineQuote === "'''") {
      if (line.startsWith("'''", idx)) {
        state.multilineQuote = null;
        idx += 3;
        continue;
      }
      idx += 1;
      continue;
    }

    const ch = line[idx];
    if (ch === '#') {
      codeEnd = idx;
      break;
    }
    if (line.startsWith('"""', idx)) {
      state.multilineQuote = '"""';
      idx += 3;
      continue;
    }
    if (line.startsWith("'''", idx)) {
      state.multilineQuote = "'''";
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
    if (ch === '[') {
      state.bracketDepth += 1;
    } else if (ch === ']' && state.bracketDepth > 0) {
      state.bracketDepth -= 1;
    }
    idx += 1;
  }

  return line.slice(0, codeEnd);
}

// 按顶层区与节块拆分 TOML，避免注释、多行字符串或多行数组干扰
function parseCodexConfigSections(config) {
  const preambleStatements = [];
  const sections = [];
  let currentSection = null;
  const state = { multilineQuote: null, bracketDepth: 0 };

  for (const line of config.split(/\r?\n/)) {
    const wasContinuation = state.multilineQuote !== null || state.bracketDepth > 0;
    if (!wasContinuation) {
      const headerCandidate = stripTomlLineComment(line).trim();
      if (headerCandidate.startsWith('[[') && headerCandidate.endsWith(']]') && headerCandidate.length > 4) {
        currentSection = {
          kind: 'array-table',
          name: headerCandidate.slice(2, -2).trim(),
          statements: [],
        };
        sections.push(currentSection);
        continue;
      }
      if (headerCandidate.startsWith('[') && headerCandidate.endsWith(']') && headerCandidate.length > 2) {
        currentSection = {
          kind: 'table',
          name: headerCandidate.slice(1, -1).trim(),
          statements: [],
        };
        sections.push(currentSection);
        continue;
      }
    }

    const codePart = scanTomlLine(line, state);
    const targetStatements = currentSection ? currentSection.statements : preambleStatements;
    if (wasContinuation) {
      if (targetStatements.length > 0) {
        targetStatements[targetStatements.length - 1] += `\n${codePart}`;
      }
    } else {
      const trimmed = codePart.trim();
      if (trimmed !== '') targetStatements.push(trimmed);
    }
  }

  return { preambleStatements, sections };
}

function getUniqueTableSection(sections, tableName) {
  const matches = sections.filter((sec) => sec.kind === 'table' && sec.name === tableName);
  assert.equal(
    matches.length,
    1,
    `预期 config.toml 包含且仅包含 1 个 [${tableName}] 节，实际找到 ${matches.length} 个`,
  );
  return matches[0];
}

// 提取单行 TOML 字符串值，支持单引号字面量与双引号转义
function parseTomlSingleLineString(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function verifyCodex(cfg) {
  const codexHome = cfg.codexHome;
  const expectedTop = ['AGENTS.md', 'agents', 'config.toml', 'hooks'];
  const actualTop = fs
    .readdirSync(codexHome, { withFileTypes: true })
    .filter((entry) => !entry.name.includes('.before-restore-') && !isJunk(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(actualTop, expectedTop, 'CODEX_HOME 顶层载荷应精确匹配四项（忽略 restore 备份与系统杂物）');

  assert.equal(
    fs.existsSync(path.join(codexHome, 'creatorframework.json')),
    false,
    'CODEX_HOME 内不应生成旧版 creatorframework.json',
  );
  assert.equal(fs.existsSync(path.join(codexHome, 'skills')), false, 'CODEX_HOME 内不应出现 skills/ 双写');

  const configPath = path.join(codexHome, 'config.toml');
  const config = fs.readFileSync(configPath, 'utf8');
  if (/\{\{CODEX_HOME\}\}/.test(config)) {
    assert.fail(`config.toml 不应残留占位符 ({{CODEX_HOME}}): ${configPath}`);
  }
  const hooksPrefix = 'node "' + codexHome.replaceAll('\\', '/') + '/hooks/';
  assert.ok(config.includes(hooksPrefix), 'config.toml 应包含渲染后的 hook 路径前缀: ' + hooksPrefix);

  if (cfg.expectPreservedConfig) {
    const { preambleStatements, sections } = parseCodexConfigSections(config);

    // 校验顶层 model 位于首个表头之前的非注释区域
    assert.equal(
      preambleStatements.some((stmt) => /^model\s*=\s*"gpt-6\.2-sol"$/.test(stmt)),
      true,
      '预期在顶层区域保留老机 config.toml 的 model = "gpt-6.2-sol"',
    );

    // 校验关键老机保留单表节唯一存在且关键值完好
    const providerSection = getUniqueTableSection(sections, 'model_providers.custom');
    assert.equal(
      providerSection.statements.some((stmt) => /^base_url\s*=\s*"https:\/\/ci\.example\/v1"$/.test(stmt)),
      true,
      '预期保留老机 config.toml 的 [model_providers.custom] 与 base_url = "https://ci.example/v1"',
    );
    getUniqueTableSection(sections, 'projects."/ci/kept-project"');
    getUniqueTableSection(sections, 'hooks.state."ci:key"');
    getUniqueTableSection(sections, 'mcp_servers.node_repl');

    const chromeMcpSection = getUniqueTableSection(sections, 'mcp_servers.chrome-devtools');
    const chromeArgsStmt = chromeMcpSection.statements.find((stmt) => /^args\s*=/.test(stmt));
    assert.ok(
      chromeArgsStmt &&
        /(?:^|[\[,]\s*)(?:"--workspace=\/"|'--workspace=\/')\s*(?:,|\]|$)/.test(
          chromeArgsStmt.replace(/^args\s*=\s*/, ''),
        ),
      '预期保留老机 config.toml 的 chrome-devtools 非注释 args "--workspace=/" 参数',
    );

    // 校验受控表键与缺失受控 MCP 已合并且不重复定义表头
    const featuresSection = getUniqueTableSection(sections, 'features');
    assert.equal(
      featuresSection.statements.some((stmt) => /^hooks\s*=\s*true$/.test(stmt)),
      true,
      '预期合并受控开关 features.hooks = true',
    );
    getUniqueTableSection(sections, 'mcp_servers.playwright');
    getUniqueTableSection(sections, 'mcp_servers.ben-cocos-mcp');

    // 按 [[hooks.<Event>]] 与紧随其后的 [[hooks.<Event>.hooks]] 提取真实绑定
    const actualManagedBindings = [];
    let currentHookEvent = null;
    for (const sec of sections) {
      if (sec.kind === 'array-table') {
        const eventMatch = sec.name.match(/^hooks\.([^.]+)$/);
        if (eventMatch) {
          currentHookEvent = eventMatch[1];
          continue;
        }
        if (currentHookEvent !== null && sec.name === `hooks.${currentHookEvent}.hooks`) {
          const cmdStmt = sec.statements.find((stmt) => /^command\s*=/.test(stmt));
          const cmdVal = cmdStmt ? parseTomlSingleLineString(cmdStmt.replace(/^command\s*=\s*/, '')) : null;
          if (cmdVal && cmdVal.startsWith(hooksPrefix)) {
            const tail = cmdVal.slice(hooksPrefix.length);
            const endQuote = tail.indexOf('"');
            const scriptName = endQuote === -1 ? '' : tail.slice(0, endQuote);
            assert.equal(
              sec.statements.some((stmt) => /^timeoutSec\s*=/.test(stmt)),
              false,
              `受管 Hook ${currentHookEvent} -> ${scriptName} 不应使用无效键名 timeoutSec`,
            );
            assert.equal(
              sec.statements.some((stmt) => /^timeout\s*=\s*[1-9]\d*$/.test(stmt)),
              true,
              `受管 Hook ${currentHookEvent} -> ${scriptName} 缺少有效 timeout 键`,
            );
            actualManagedBindings.push(`${currentHookEvent} -> ${scriptName}`);
          }
          continue;
        }
      }
      currentHookEvent = null;
    }

    const expectedBindings = EXPECTED_CODEX_HOOK_BINDINGS.map(([event, script]) => `${event} -> ${script}`);
    assert.equal(
      actualManagedBindings.length,
      expectedBindings.length,
      `预期老机合并后的 config.toml 包含 ${expectedBindings.length} 组受管 Hook 绑定，实际为 ${actualManagedBindings.length}`,
    );
    for (const binding of expectedBindings) {
      assert.ok(
        actualManagedBindings.includes(binding),
        `预期老机合并后的 config.toml 包含受管 Hook 绑定: ${binding}`,
      );
    }
  }

  assertNoPlaceholdersInFile(path.join(codexHome, 'AGENTS.md'), 'CODEX_HOME/AGENTS.md');

  const agentsDir = path.join(codexHome, 'agents');
  assert.deepEqual(listBaseline(agentsDir), EXPECTED_CODEX_AGENTS, 'agents/ 文件清单不符');
  assertNoPlaceholdersInDir(agentsDir, 'CODEX_HOME/agents');

  const hooksDir = path.join(codexHome, 'hooks');
  const actualHooks = fs
    .readdirSync(hooksDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.test.mjs') && !isJunk(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(actualHooks, EXPECTED_CODEX_HOOK_FILES, 'hooks/ 基线清单不符');
  for (const libName of EXPECTED_CODEX_HOOK_LIBS) {
    assert.equal(
      fs.existsSync(path.join(hooksDir, 'lib', libName)),
      true,
      `缺少 CODEX_HOME/hooks/lib/${libName}`,
    );
  }

  if (cfg.expectBackup) {
    const hasBackup = fs.readdirSync(codexHome).some((name) => name.includes('.before-restore-'));
    assert.equal(hasBackup, true, '预期 CODEX_HOME 内存在 .before-restore-* 备份产物，但未找到');
  }
}

function verifyAntigravity(cfg) {
  const { verifyHome, antigravityHome, claudeMemHome, expectBackup, expectPreservedConfig } = cfg;

  // 1. 文本规则文件
  const geminiMd = path.join(verifyHome, '.gemini', 'GEMINI.md');
  const cmRuleMd = path.join(verifyHome, '.agents', 'rules', 'claude-mem-context.md');
  assert.equal(fs.existsSync(geminiMd), true, `缺少 ${geminiMd}`);
  assert.equal(fs.existsSync(cmRuleMd), true, `缺少 ${cmRuleMd}`);
  assertNoPlaceholdersInFile(geminiMd, 'GEMINI.md');
  assertNoPlaceholdersInFile(cmRuleMd, 'claude-mem-context.md');

  // 2. 读取仓库模板作为唯一权威校验基准
  const configTemplate = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'antigravity', 'config.template.json'), 'utf8'),
  );
  const settingsTemplate = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'antigravity', 'claude-mem', 'settings.template.json'), 'utf8'),
  );

  // 3. 校验全部 6 份 JSON 合法且无残留占位符
  const liveConfig = readJsonFile(path.join(antigravityHome, 'config.json'), 'config.json');
  const liveSkills = readJsonFile(path.join(antigravityHome, 'skills.json'), 'skills.json');
  const liveHooks = readJsonFile(path.join(antigravityHome, 'hooks.json'), 'hooks.json');
  const liveMcp = readJsonFile(path.join(antigravityHome, 'mcp_config.json'), 'mcp_config.json');
  const sidecarDir = path.join(antigravityHome, 'sidecars', 'claude-mem-personal-distill');
  readJsonFile(path.join(sidecarDir, 'sidecar.json'), 'sidecar.json');
  const sidecarPrompt = path.join(sidecarDir, 'prompt.md');
  const schedulerLib = path.join(sidecarDir, 'scheduler-lib.mjs');
  const schedulerScript = path.join(sidecarDir, 'scheduler.mjs');
  assert.equal(fs.existsSync(sidecarPrompt), true, `缺少 ${sidecarPrompt}`);
  assertNoPlaceholdersInFile(sidecarPrompt, 'sidecar prompt.md');
  assert.equal(fs.existsSync(schedulerLib), true, `缺少 ${schedulerLib}`);
  assert.equal(fs.existsSync(schedulerScript), true, `缺少 ${schedulerScript}`);

  const liveSettings = readJsonFile(path.join(claudeMemHome, 'settings.json'), 'claude-mem/settings.json');

  const distillScript = path.join(claudeMemHome, 'scripts', 'collect-personal-distill.mjs');
  const hookWrapperScript = path.join(claudeMemHome, 'scripts', 'antigravity-hook-wrapper.mjs');
  const generalWorkspaceAnchor = path.join(claudeMemHome, 'workspaces', 'general', '.claude-mem-project');
  assert.equal(fs.existsSync(distillScript), true, `缺少 ${distillScript}`);
  assert.equal(fs.existsSync(hookWrapperScript), true, `缺少 ${hookWrapperScript}`);
  assert.equal(fs.existsSync(generalWorkspaceAnchor), true, `缺少 ${generalWorkspaceAnchor}`);

  // 4. 校验 config.json 全部 15 个白名单受管叶路径
  const configLeaves = collectLeafEntries(configTemplate);
  assert.equal(configLeaves.length, 15, 'config.template.json 受管叶路径应为 15 项');
  for (const [segments, expectedVal] of configLeaves) {
    const actual = getNestedValue(liveConfig, segments);
    assert.equal(actual.found, true, `config.json 缺少受管键 ${segments.join('.')}`);
    assert.deepEqual(actual.value, expectedVal, `config.json 受管键 ${segments.join('.')} 与模板不符`);
  }

  // 5. 校验 ~/.claude-mem/settings.json 全部 36 个受管键
  const settingsEntries = Object.entries(settingsTemplate);
  assert.equal(settingsEntries.length, 36, 'settings.template.json 受管键应为 36 项');
  for (const [key, expectedVal] of settingsEntries) {
    assert.equal(Object.hasOwn(liveSettings, key), true, `claude-mem/settings.json 缺少受管键 ${key}`);
    assert.deepEqual(liveSettings[key], expectedVal, `claude-mem/settings.json 受管键 ${key} 与模板不符`);
  }

  // 5b. 校验 ~/.claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS（绝不回显原始值或业务项目名）
  const rawProjectEnvs = liveSettings.CLAUDE_MEM_PROJECT_ENVIRONMENTS;
  assert.equal(
    typeof rawProjectEnvs === 'string' && rawProjectEnvs.trim().length > 0,
    true,
    'claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS 必须是非空 JSON 字符串',
  );
  let parsedProjectEnvs;
  try {
    parsedProjectEnvs = JSON.parse(rawProjectEnvs);
  } catch {
    assert.fail('claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS 不是合法 JSON');
  }
  assert.equal(
    Array.isArray(parsedProjectEnvs),
    true,
    'claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS 必须解析为 JSON 数组',
  );
  for (let idx = 0; idx < parsedProjectEnvs.length; idx += 1) {
    assert.equal(
      isPlainObject(parsedProjectEnvs[idx]),
      true,
      `claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS[${idx}] 必须是对象`,
    );
  }
  const generalEntries = parsedProjectEnvs.filter((item) => item.name === 'general');
  assert.equal(
    generalEntries.length,
    1,
    'claude-mem/settings.json 的 CLAUDE_MEM_PROJECT_ENVIRONMENTS 必须包含且仅包含 1 条 general 条目',
  );
  const generalEntry = generalEntries[0];
  assert.equal(
    Array.isArray(generalEntry.patterns) &&
      generalEntry.patterns.includes('~/.claude-mem/workspaces/general/**'),
    true,
    'claude-mem/settings.json 的 general 条目 patterns 必须包含 ~/.claude-mem/workspaces/general/**',
  );
  assert.equal(
    Array.isArray(generalEntry.inherit) && generalEntry.inherit.includes('personal'),
    true,
    'claude-mem/settings.json 的 general 条目 inherit 必须包含 personal',
  );

  // 6. 校验 skills.json、hooks.json、mcp_config.json 受管结构
  const posixHome = toPosixNoTrailingSlash(verifyHome);
  const expectedSkillsPath = posixHome.endsWith('/') ? `${posixHome}.agents/skills` : `${posixHome}/.agents/skills`;
  assert.equal(Array.isArray(liveSkills.entries), true, 'skills.json.entries 必须是数组');
  assert.equal(
    liveSkills.entries.some((item) => isPlainObject(item) && item.path === expectedSkillsPath),
    true,
    `skills.json.entries 应包含 ${expectedSkillsPath}`,
  );
  assert.equal(isPlainObject(liveHooks['claude-mem']), true, 'hooks.json 缺少 claude-mem 对象');
  const claudeMemHookCommands = [];
  const collectClaudeMemHookCommands = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) collectClaudeMemHookCommands(item);
    } else if (isPlainObject(node)) {
      if (typeof node.command === 'string') {
        claudeMemHookCommands.push(node.command);
      }
      for (const value of Object.values(node)) collectClaudeMemHookCommands(value);
    }
  };
  collectClaudeMemHookCommands(liveHooks['claude-mem']);
  assert.equal(claudeMemHookCommands.length > 0, true, 'hooks.json["claude-mem"] 至少应包含一条钩子命令');
  for (const cmd of claudeMemHookCommands) {
    assert.equal(
      cmd.includes('antigravity-hook-wrapper.mjs'),
      true,
      'hooks.json["claude-mem"] 钩子命令必须包含 antigravity-hook-wrapper.mjs',
    );
  }
  assert.equal(
    isPlainObject(liveMcp.mcpServers) && isPlainObject(liveMcp.mcpServers['claude-mem']),
    true,
    'mcp_config.json 缺少 mcpServers["claude-mem"] 对象',
  );

  // 7. 老机保留态正向断言（绝不打印敏感值）
  if (expectPreservedConfig) {
    assert.ok(liveConfig.plugins?.superpowers?.installedFrom, '预期保留 config.json 的 plugins.superpowers.installedFrom');
    assert.ok(isPlainObject(liveConfig.plugins?.gdrive), '预期保留 config.json 的 plugins.gdrive');
    assert.ok(isPlainObject(liveConfig.sidecars), '预期保留 config.json 的 sidecars');
    assert.ok(liveConfig.userSettings?.remoteControlHostname, '预期保留 config.json 的 userSettings.remoteControlHostname');
    assert.ok(isPlainObject(liveMcp.mcpServers?.peekaboo), '预期保留 mcp_config.json 的 peekaboo');
    assert.ok(
      Object.keys(liveHooks).some((key) => key !== 'claude-mem'),
      '预期保留 hooks.json 中其他用户自定义 hook 组',
    );
    assert.ok(
      typeof liveSettings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY === 'string' &&
        liveSettings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY.trim().length > 0,
      '预期保留 ~/.claude-mem/settings.json 中的 CLAUDE_MEM_OPENAI_COMPAT_API_KEY',
    );
    assert.ok(
      typeof liveSettings.CLAUDE_MEM_GEMINI_API_KEY === 'string' && liveSettings.CLAUDE_MEM_GEMINI_API_KEY.trim().length > 0,
      '预期保留 ~/.claude-mem/settings.json 中的 CLAUDE_MEM_GEMINI_API_KEY',
    );
    assert.ok(
      typeof liveSettings.CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID === 'string' && liveSettings.CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID.trim().length > 0,
      '预期保留 ~/.claude-mem/settings.json 中的 CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID',
    );
    assert.equal(
      parsedProjectEnvs.some(
        (item) => isPlainObject(item) && typeof item.name === 'string' && item.name.trim() !== '' && item.name !== 'general',
      ),
      true,
      '预期保留 ~/.claude-mem/settings.json 中的业务 CLAUDE_MEM_PROJECT_ENVIRONMENTS 条目',
    );
  }

  // 8. plugins/codex-migrated/ 基线与清理校验
  const pluginDir = path.join(antigravityHome, 'plugins', 'codex-migrated');
  assert.equal(fs.existsSync(pluginDir), true, `缺少插件目录: ${pluginDir}`);
  assert.equal(pathEntryExists(path.join(pluginDir, 'skills')), false, 'codex-migrated/skills/ 遗留软链目录不应存在');
  assert.equal(
    pathEntryExists(path.join(pluginDir, 'hooks', 'net-guard-commit.mjs')),
    false,
    '已排除的 net-guard-commit.mjs 不应存在',
  );

  const pluginTop = fs
    .readdirSync(pluginDir, { withFileTypes: true })
    .filter((entry) => !entry.name.includes('.before-restore-') && !isJunk(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!expectPreservedConfig) {
    assert.deepEqual(pluginTop, EXPECTED_CODEX_MIGRATED_TOP, '空机 codex-migrated/ 顶层应精确匹配 6 项');
  } else {
    for (const required of EXPECTED_CODEX_MIGRATED_TOP) {
      assert.ok(pluginTop.includes(required), `codex-migrated/ 缺少受管子项: ${required}`);
    }
  }

  const pluginHooksJson = readJsonFile(path.join(pluginDir, 'hooks.json'), 'codex-migrated/hooks.json');
  const pluginHooksDir = path.join(pluginDir, 'hooks');
  const actualPluginHooks = fs
    .readdirSync(pluginHooksDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.test.mjs') && !isJunk(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(actualPluginHooks, EXPECTED_CODEX_MIGRATED_HOOKS, 'codex-migrated/hooks/ 非测试脚本基线不符');
  assert.equal(fs.existsSync(path.join(pluginHooksDir, 'lib', 'hook-utils.mjs')), true, '缺少 hook-utils.mjs');
  assert.equal(fs.existsSync(path.join(pluginHooksDir, 'lib', 'compaction-guard.mjs')), true, '缺少 compaction-guard.mjs');

  const hookCommandScripts = new Set();
  const collectCommands = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) collectCommands(item);
    } else if (isPlainObject(node)) {
      if (typeof node.command === 'string') {
        const match = node.command.match(/\.\/hooks\/([A-Za-z0-9._-]+\.mjs)/);
        if (match) hookCommandScripts.add(match[1]);
      }
      for (const value of Object.values(node)) collectCommands(value);
    }
  };
  collectCommands(pluginHooksJson);
  assert.equal(
    hookCommandScripts.size,
    EXPECTED_CODEX_MIGRATED_HOOKS.length,
    `codex-migrated/hooks.json 应引用 ${EXPECTED_CODEX_MIGRATED_HOOKS.length} 个活动 hook 脚本`,
  );
  for (const scriptName of hookCommandScripts) {
    assert.equal(fs.existsSync(path.join(pluginHooksDir, scriptName)), true, `hooks.json 引用的脚本缺失: ${scriptName}`);
  }

  assertNoPlaceholdersInDir(path.join(pluginDir, 'rules'), 'codex-migrated/rules');
  assertNoPlaceholdersInDir(path.join(pluginDir, 'agents'), 'codex-migrated/agents');

  // 9. Antigravity 备份哨兵校验
  if (expectBackup) {
    const hasAgBackup =
      fs.readdirSync(antigravityHome).some((name) => name.includes('.before-restore-')) ||
      fs.readdirSync(claudeMemHome).some((name) => name.includes('.before-restore-'));
    assert.equal(hasAgBackup, true, '预期 Antigravity / claude-mem 目录内存在 .before-restore-* 备份产物');
  }
}

const cfg = readConfigFromEnv();
verifyShared(cfg);
if (cfg.target === 'all' || cfg.target === 'codex') {
  verifyCodex(cfg);
}
if (cfg.target === 'all' || cfg.target === 'antigravity') {
  verifyAntigravity(cfg);
}
console.log(`[verify-restore] OK (${cfg.target}): ${cfg.verifyHome ?? cfg.codexHome}`);
