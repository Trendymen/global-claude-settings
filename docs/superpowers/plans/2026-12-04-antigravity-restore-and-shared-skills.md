# Antigravity 全局配置备份、恢复与共用 Skills 实施计划

> **For agentic workers:** 必须按 Task 顺序执行本计划（支持 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans`；按全局规则，两种方式均须维护当前 Plan 专属 SDD workspace 并执行逐 Task 代码审查门禁，完成后再做整分支终审）。使用复选框（`- [ ]`）跟踪进度。

**Goal:** 将 `global-claude-settings` 扩展为支持 macOS（`darwin`）与 Windows（`win32`）的 Codex + Antigravity + Shared 三层全局配置备份、受控恢复、只读差异诊断与校验工具，并把最新本机规则、共用 skills 与 Antigravity（含 `claude-mem`）配置同步入库再通过新链路迁移回本机验收。

**Architecture:** 延续零第三方运行时依赖的纯 Node ESM 两阶段架构——纯函数模块（`src/placeholders.mjs`、`src/json-merge.mjs`、`src/external-skills.mjs`、`src/targets/{shared,codex,antigravity}.mjs`、`src/install-core.mjs`）负责参数校验、占位符双向转换、受控 JSON 合并、目录外备份、遗留软链判定、`pull` 写入前漂移诊断与 `--status` 差异计算；薄 IO 壳（`src/install.mjs`）统一承担文件系统读取/写入、二进制/git 时间探针与结果输出；`scripts/install-external-skills.mjs` 与 `scripts/verify-restore.mjs` 分别解耦第三方 skill 安装与恢复产物校验。

**Tech Stack:** Node.js 22+ ESM（仅 `node:*` 内置模块）、`node:test` + `node:assert/strict`、GitHub Actions（`macos-latest` + `windows-latest`）。

**Spec:** [2026-12-04-antigravity-restore-and-shared-skills-design.md](file:///Users/liuzhuo/webstorm_project/global-claude-settings/docs/superpowers/specs/2026-12-04-antigravity-restore-and-shared-skills-design.md)

## Global Constraints

- 零第三方运行时依赖，全部核心代码与脚本使用 Node ESM（仅 `node:*` 内置模块）。
- 仅支持 `darwin` 与 `win32` 平台，其余平台在任何状态探测或写入前返回 `CliUsageError`（退出码 `2`）。
- 退出码契约：`0`（成功 / `--help` / `--dry-run` / `--status`）、`2`（`CliUsageError` 参数或平台错误，零写入）、`3`（`ConfigMergeError` / `LegacyMigrationError` 损坏 JSON、结构冲突或非法遗留软链，零写入）。
- 纯函数模块禁止直接访问 `fs`、`os.homedir()`、`process.platform` 或发起子进程；跨平台路径与时间全部经参数注入测试。
- 仓库可恢复载荷（`codex/`、`antigravity/`、`shared/`）内禁止出现本机路径、用户名、主机名、密钥、设备 UUID 或 `engram-memory`；全部用户目录路径存为正交占位符 `{{CODEX_HOME}}`、`{{HOME}}`、`{{NODE_BIN}}`、`{{BUN_BIN}}`，且 `restore -> --pull-from-home` 须满足零 diff 往返。
- `install.mjs` 永不发起网络请求；所有用户可见日志、报错、文档与测试描述使用简体中文，面向用户文档遵循 `shuorenhua` `minimal` 原则。
- `--status` 遇到本机损坏 JSON 时返回退出码 `3`（复用统一解析校验）；遗留 `codex-migrated/skills/` 检测在 `--status` 中作为只读附加状态输出（`none | cleanable-symlinks | conflict`）不中断其余条目。
- **每提交可运行约束**：Task 1 先将现有 7 个预对齐工作区改动与 Spec/Plan 文档提交为干净基线；Task 2–5 仅新增独立模块或向后兼容增强，暂不删旧 `codex/skills/`、不在旧恢复器未支持前向 `codex/` 写入 `{{HOME}}`；Task 6 完成恢复器新契约与 `codex/` 占位符载荷的原子切换，保证每个 Task 提交后仓库均可运行并通过既有校验。

## Review Focus

1. **`sidecar.json` 中位于 `homeDir` 内的 `nodeBin` 与含空格 `node.exe`**：脱敏顺序若先替 `{{HOME}}` 会把 `<home>/.volta/bin/node` 吃成 `{{HOME}}/.volta/bin/node`，按首个空格截断会截断 `C:/Program Files/nodejs/node.exe`；由 **Task 2** 单测锁定。
2. **共用 skill 目录覆盖备份污染扫描目录**：若在 `~/.agents/skills/` 内生成同级 `.before-restore-*` 目录会触发 Codex 与 Antigravity 双重加载同名 skill；由 **Task 6 / Task 7** 锁定扫描目录外备份（`~/.agents/.restore-backups/skills/`）且 `~/.agents/skills/` 零备份目录。
3. **遗留 `codex-migrated/skills/` 异常形态**：路径本身是软链、普通文件、空目录、含悬空软链、含 Windows `\\?\` 前缀、指向 `~/.agents/skills-backup` 前缀欺骗路径或混入真实文件；由 **Task 6** 锁定单层 `lstatSync` 安全判定与退出码 `3` 拒删。
4. **`--pull-from-home` 写入前 JSON 异常与漂移诊断 + 非 Git / 未提交文件 `--status` 降级**：本机 `hooks.json` / `mcp_config.json` / `sidecar.json` / `config.json` / `~/.claude-mem/settings.json` 损坏时须在写入前返回退出码 `3`（零写入），`hooks.json` / `mcp_config.json` 缺 `"claude-mem"` 键时记 `skip (source-missing)`；宿主预设 `CODEX_HOME` 或非 Git / 未提交文件场景下不得崩溃或误报；由 **Task 6 / Task 7** 锁定。
5. **Windows 平台特有回归点**：`hooks.json` 在 `cmd /c` 下混斜杠或裸反斜杠破坏 JSON、`superpowers-document-review-reminder.test.mjs` 的 `0o600` 与 `\n` 断言、`prefer-node-script.test.mjs` 的 `mkdir -p`、`hook-utils.mjs` 的空根误判/`path.win32.resolve`/`isDirectExecution`、`pre-invocation-reminders.test.mjs` 的 `GIT_*` 隔离、静态门禁正则误报现有 hook 与测试夹具、以及 Windows Node 22+ 调用 `npx.cmd`；分别由 **Task 2 / Task 4 / Task 5 / Task 6 / Task 7** 锁定。

---

## File Structure

| 文件路径 | 职责与边界 |
| --- | --- |
| `docs/superpowers/{specs,plans}/2026-12-04-*` + 7 项预对齐基线 | Task 1 固化干净起点（含已删 `zh-typo-guard.mjs` / `session-zh-reminder.mjs` 及配套 8-hook 验证基线） |
| `src/placeholders.mjs` | 纯函数：4 个正交占位符的文本/JSON 值层级正向渲染与结构化反向脱敏、`isHomeTextFile` |
| `src/json-merge.mjs` | 纯函数：`ConfigMergeError`、`LegacyMigrationError`、路径白名单合并、扁平键白名单合并、子键合并、`skills.json` 去重合并、只读漂移诊断 |
| `shared/skills/*`、`shared/external-skills.json`、`antigravity/*` | 新增静态可移植载荷（3 个自维护 skill、11 项外部 skill 清单、Antigravity 与 `claude-mem` 模板及跨平台改造后的 `codex-migrated` hooks） |
| `src/targets/{shared,codex,antigravity}.mjs` | 声明三层受管条目、15 键 `config.json` 路径白名单、30 键 `claude-mem` 白名单与遗留软链清理目标 |
| `src/external-skills.mjs`、`scripts/install-external-skills.mjs` | 纯函数清单校验/命令规划与外部 11 个 skill 独立一键安装 CLI（macOS `npx` + Windows `npx.cmd`） |
| `src/install-core.mjs`、`src/install.mjs` | 原子切换核心编排（CLI、`resolveFilePlan`、`resolvePullDiagnostics`、`resolveStatusReport`）与薄 IO 执行壳，同步切换 `codex/AGENTS.md`、`codex/agents/reviewer.toml` 并移除旧 `codex/skills/` |
| `scripts/verify-restore.mjs`、`test/verify-restore.test.mjs` | 零内部依赖双端恢复产物校验器（直接读取仓库模板 JSON，`VERIFY_TARGET=all\|codex\|antigravity`）与隔离环境单测 |
| `package.json`、`.github/workflows/restore-{macos,windows}.yml` | 全量 14 测试文件脚本、快捷命令与双平台 5 场景 CI（保留 Wrapper 烟雾检查） |
| `README.md`、`docs/RESTORE.md`、`AGENTS.md` | 双端恢复文档、新机补全指南与防倒灌双向同步规则 |

---

### Task 1: 固化预对齐工作区基线与设计文档

**Files:**
- Commit existing modified/deleted tracked files:
  - `codex/AGENTS.md`
  - `codex/config.toml`
  - `codex/hooks/zh-typo-guard.mjs`（deleted）
  - `codex/hooks/session-zh-reminder.mjs`（deleted）
  - `codex/skills/requesting-code-review/SKILL.md`
  - `scripts/verify-restore.mjs`
  - `test/verify-restore.test.mjs`
- Commit new untracked docs:
  - `docs/superpowers/specs/2026-12-04-antigravity-restore-and-shared-skills-design.md`
  - `docs/superpowers/plans/2026-12-04-antigravity-restore-and-shared-skills.md`

**Interfaces:**
- Consumes: 当前工作区已预对齐的 8-hook Codex 基线与已获批 Spec/Plan 文档。
- Produces: 一个 `git status --porcelain` 干净且全绿的基线提交，隔离后续功能开发的 diff 与回滚边界。

- [ ] **Step 1: 核对当前工作区变更清单**

Run: `git status --short`
Expected: 仅列出上述 7 个已跟踪改动文件与 2 个 `docs/superpowers/` 文档，无多余运行态文件。

- [ ] **Step 2: 验证当前预对齐基线测试全绿**

Run: `env -u CODEX_HOME npm run check`
Expected: 全部 44 条现有测试 PASS（0 fail）。

- [ ] **Step 3: 提交基线与设计文档**

```bash
git add codex/AGENTS.md codex/config.toml codex/hooks/zh-typo-guard.mjs codex/hooks/session-zh-reminder.mjs codex/skills/requesting-code-review/SKILL.md scripts/verify-restore.mjs test/verify-restore.test.mjs docs/superpowers/specs/2026-12-04-antigravity-restore-and-shared-skills-design.md docs/superpowers/plans/2026-12-04-antigravity-restore-and-shared-skills.md
git commit -m "chore: commit pre-aligned codex 8-hook baseline and Antigravity design docs"
```

- [ ] **Step 4: 确认工作区干净**

Run: `git status --porcelain`
Expected: 输出为空。

---

### Task 2: 双向占位符纯函数模块

**Files:**
- Create: `src/placeholders.mjs`
- Test: `test/placeholders.test.mjs`

**Interfaces:**
- Consumes: 仅 Node 内置 `node:path`。
- Produces（全部由 `src/placeholders.mjs` 命名导出）:
  - `HOME_TEXT_EXTENSIONS`（`Set`：`'.md'`, `'.toml'`, `'.yaml'`, `'.yml'`, `'.json'`, `'.txt'`）
  - `isHomeTextFile(relativePath: string): boolean`
  - `toPosixPath(value: string): string`
  - `normalizePlatformPath(platform: 'darwin' | 'win32', value: string): string`
  - `renderCodexConfig(template: string, codexHome: string): string`
  - `renderHomeText(text: string, { homeDir: string, platform: 'darwin' | 'win32' }): string`
  - `desanitizeHomeText(text: string, { homeDir: string, platform: 'darwin' | 'win32' }): string`
  - `renderAntigravityMcpEntry(templateEntry: object, { homeDir: string, nodeBin: string, platform: 'darwin' | 'win32' }): object`
  - `desanitizeAntigravityMcpEntry(homeEntry: object, { homeDir: string, platform: 'darwin' | 'win32' }): object`
  - `renderAntigravityHooksEntry(templateEntry: object, { homeDir: string, bunBin: string, platform: 'darwin' | 'win32' }): object`
  - `desanitizeAntigravityHooksEntry(homeEntry: object, { homeDir: string, platform: 'darwin' | 'win32' }): object`
  - `renderSidecarConfig(templateObj: object, { homeDir: string, nodeBin: string, platform: 'darwin' | 'win32' }): object`
  - `desanitizeSidecarConfig(homeObj: object, { homeDir: string, nodeBin?: string, platform: 'darwin' | 'win32' }): object`

- [ ] **Step 1: 编写失败单测 `test/placeholders.test.mjs`**

覆盖以下断言：
1. `isHomeTextFile`：`.md`/`.toml`/`.yaml`/`.yml`/`.json`/`.txt` 返回 `true`，`.mjs`/`.js`/`.png` 返回 `false`。
2. `renderHomeText` 与 `desanitizeHomeText`：
   - `darwin`（`/Users/li`）与 `win32`（`C:\Users\Alice Smith` 含空格、大小写混合 `c:/users/alice smith/.agents/skills/a.md`、`C:\Users\Alice Smith\.agents\skills\a.md`）均正向渲染为正斜杠绝对路径，反向脱敏还原为 `{{HOME}}/...` 且分隔符统一为 `/`；
   - 前缀边界防护：`/Users/li` 不会误替换 `/Users/liuzhuo/.agents/skills`，且合法字面 `~/.gemini/GEMINI.md` 原样保留；
   - 往返断言：`desanitizeHomeText(renderHomeText(src, ctx), ctx) === src`。
3. `renderAntigravityMcpEntry` 与 `desanitizeAntigravityMcpEntry`：
   - `win32` 含空格 `nodeBin = 'C:\\Program Files\\nodejs\\node.exe'`、`homeDir = 'C:\\Users\\Alice Smith'` 渲染后 `command` 与 `args[0]` 均为纯反斜杠（零 `/` 混斜杠），经 `JSON.stringify` 可无损解析；往返脱敏零 diff。
4. `renderAntigravityHooksEntry` 与 `desanitizeAntigravityHooksEntry`：
   - 同时遍历扁平数组（`SessionStart`/`PreInvocation`/`PostInvocation`/`Stop`）与嵌套 `PostToolUse[].hooks[]`；
   - `win32` 渲染出 `"C:\Users\Alice Smith\.bun\bin\bun.exe" "C:\Users\Alice Smith\.claude\plugins\marketplaces\thedotmack\plugin\scripts\worker-service.cjs" hook antigravity-cli context`（零混斜杠、尾部无引号参数）；
   - 旧版无引号本机命令脱敏后自动规范化为带双引号模板；`bunBin` 位于 `homeDir` 内时先脱敏 `{{BUN_BIN}}` 而非 `{{HOME}}/.bun/bin/bun`；往返零 diff。
5. `renderSidecarConfig` 与 `desanitizeSidecarConfig`：
   - 覆盖 `args[]`（含 `--stage` 与 `--commit`）和 `agent_permissions.access_grants[]`；
   - `nodeBin` 位于 `homeDir` 内（`/Users/liuzhuo/.volta/bin/node`）时先脱敏 `{{NODE_BIN}}` 后 `{{HOME}}`，不产生 `{{HOME}}/.volta/bin/node`；
   - `win32` 含空格 `nodeBin`（`C:\Program Files\nodejs\node.exe`）与 `homeDir`（`C:\Users\Alice Smith`）：`args[]` 命令自动双引号保护、`access_grants` 保持无引号；脱敏按 `.claude-mem/scripts/collect-personal-distill.mjs` 后缀锚定提取完整 `nodeBin`，不被空格截断，往返零 diff。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/placeholders.test.mjs`
Expected: FAIL（`ERR_MODULE_NOT_FOUND`）。

- [ ] **Step 3: 实现 `src/placeholders.mjs`**

所有 JSON 结构转换均在解析后的对象字符串值层级完成，绝不拼写裸 JSON 文本。`hooks.json` 脱敏优先按脚本相对后缀锚定提取左侧 `{{BUN_BIN}}` 并规范化双引号输出；`sidecar.json` 脱敏按已知脚本后缀从 `access_grants` 与 `args[]` 收集候选 `nodeBin`（加正斜杠兜底 `nodeBin` 按长度降序去重），严格先脱敏 `{{NODE_BIN}}` 再脱敏 `{{HOME}}`。

- [ ] **Step 4: 运行单测与既有校验验证通过**

Run: `node --check src/placeholders.mjs && node --test test/placeholders.test.mjs && env -u CODEX_HOME npm run check`
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 2**

```bash
git add src/placeholders.mjs test/placeholders.test.mjs
git commit -m "feat: add bidirectional placeholder rendering and desanitization module"
```

---

### Task 3: 受控 JSON 合并与损坏保护模块

**Files:**
- Create: `src/json-merge.mjs`
- Test: `test/json-merge.test.mjs`

**Interfaces:**
- Consumes: `toPosixPath`（from `src/placeholders.mjs`）、`node:path`。
- Produces（全部由 `src/json-merge.mjs` 命名导出）:
  - `ConfigMergeError`（`class extends Error`，`name = 'ConfigMergeError'`，`exitCode = 3`）
  - `LegacyMigrationError`（`class extends Error`，`name = 'LegacyMigrationError'`，`exitCode = 3`）
  - `parseJsonObject(rawText: string, filePath: string): object`
  - `serializeJson(obj: object): string`（`JSON.stringify(obj, null, 2) + '\n'`）
  - `mergeWhitelistedPaths(existingRaw: string | undefined, templateObj: object, managedPaths: string[][], { filePath: string }): { changed: boolean, changedKeys: string[], content: string }`
  - `mergeFlatWhitelistedKeys(existingRaw: string | undefined, templateObj: object, managedKeys: string[], { filePath: string }): { changed: boolean, changedKeys: string[], content: string }`
  - `mergeNestedKey(existingRaw: string | undefined, containerKey: string | null, entryKey: string, renderedValue: unknown, { filePath: string }): { changed: boolean, changedKeys: string[], content: string }`
  - `mergeSkillsJson(existingRaw: string | undefined, { homeDir: string, platform: 'darwin' | 'win32', filePath: string }): { changed: boolean, changedKeys: string[], content: string }`
  - `diagnoseWhitelistedDrift(existingRaw: string, templateObj: object, spec: { mode: 'paths', managedPaths: string[][], ignoredTopKeys?: string[], ignoredNested?: Record<string, string[]> } | { mode: 'flat', managedKeys: string[], excludedKeys: string[] }, { filePath: string }): { differs: boolean, changedKeys: string[], unknownKeys: string[] }`

- [ ] **Step 1: 编写失败单测 `test/json-merge.test.mjs`**

覆盖以下断言：
1. `mergeWhitelistedPaths`：新机写入完整模板；老机保留 `plugins.gdrive`、`plugins.superpowers.installedFrom`、`sidecars`、`remoteControlHostname`、`permissionGrantsV2Migrated` 与未知键；受管键无变化返回 `changed: false`；损坏 JSON、顶层数组或 `userSettings` 非 plain object 抛 `ConfigMergeError`（`exitCode === 3`）。
2. `mergeFlatWhitelistedKeys`：合并 30 个受管键且保留 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID`、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 及未知键；一致时 `changed: false`；损坏 JSON 抛 `ConfigMergeError`。
3. `mergeNestedKey`：`mcpServers["claude-mem"]` 保留 `peekaboo`，顶层 `"claude-mem"` 保留其他全局 hook 组；`mcpServers` 非 plain object 抛 `ConfigMergeError`。
4. `mergeSkillsJson`：新机生成 `{ entries: [{ path: "<homeDir>/.agents/skills" }] }`；精确命中返回 `changed: false`；`~/.agents/skills` / 尾斜杠 / Windows 大小写与反斜杠等价项原地规范化并保留 `exclude`/`include_only` 及 `inherits`；无互异过滤规则的重复等价项去重；存在互异过滤规则的多条等价项抛 `ConfigMergeError`；`entries` 非数组或元素缺少非空字符串 `path` 抛 `ConfigMergeError`。
5. `diagnoseWhitelistedDrift`：仅报差异键名与未归类新增键名，不泄露敏感/非受管值；损坏 JSON 抛 `ConfigMergeError`。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/json-merge.test.mjs`
Expected: FAIL（找不到 `src/json-merge.mjs`）。

- [ ] **Step 3: 实现 `src/json-merge.mjs`**

使用 `structuredClone` 与键序无关的 `deepEqual` 判定无变更；`mergeSkillsJson` 归一化时统一展开 `~/`、剥离尾斜杠、正斜杠化并在 `win32` 下大小写不敏感比较。

- [ ] **Step 4: 运行单测与既有校验验证通过**

Run: `node --check src/json-merge.mjs && node --test test/json-merge.test.mjs && env -u CODEX_HOME npm run check`
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 3**

```bash
git add src/json-merge.mjs test/json-merge.test.mjs
git commit -m "feat: add controlled JSON merge and drift diagnostics module"
```

---

### Task 4: 迁入 `shared/` 与 `antigravity/` 静态载荷及两端 Hook 跨平台治理

**Files:**
- Create: `shared/skills/requesting-code-review/{SKILL.md,code-reviewer.md,agents/openai.yaml,references/reviewer-contract.md}`
- Create: `shared/skills/cocos-editor-devtools/**`、`shared/skills/cocos-preview-polyfills-recovery/**`
- Create: `shared/external-skills.json`
- Create: `antigravity/GEMINI.md`、`antigravity/agents-rules/claude-mem-context.md`、`antigravity/config.template.json`、`antigravity/skills.json`、`antigravity/hooks.json`、`antigravity/mcp_config.json`、`antigravity/sidecars/claude-mem-personal-distill/sidecar.json`
- Create: `antigravity/claude-mem/settings.template.json`、`antigravity/claude-mem/scripts/collect-personal-distill.mjs`
- Create: `antigravity/plugins/codex-migrated/{plugin.json,mcp_config.json,hooks.json,rules/*,agents/*,hooks/*,hooks/lib/hook-utils.mjs,hooks/hook-utils.test.mjs}`
- Modify: `codex/hooks/creatorframework-root.mjs`
- Modify: `codex/hooks/creatorframework-agents-reminder.test.mjs`
- Modify: `codex/hooks/superpowers-document-review-reminder.test.mjs`
- *(注：本 Task 暂不删旧 `codex/skills/`，暂不往 `codex/AGENTS.md` 与 `codex/agents/reviewer.toml` 写入 `{{HOME}}`，留至 Task 6 随新恢复器原子切换以保持每提交可运行。)*

**Interfaces:**
- Consumes: 本机最新配置源文件（只读读取，本 Task 不修改本机文件）。
- Produces:
  - `codex/hooks/creatorframework-root.mjs`：`loadCreatorFrameworkRoot({ homeDir, readFile, env })`（优先级 `env.CREATOR_FRAMEWORK_ROOT` > `~/.agents/creatorframework.json` > `~/.codex/creatorframework.json` > `''`，完全向后兼容既有调用）
  - `antigravity/plugins/codex-migrated/hooks/lib/hook-utils.mjs`：`getCreatorFrameworkRoot({ homeDir, readFile, env })`（同三级回退）、`isPathInside(targetPath, rootPath, { platform })`（`win32` 使用 `path.win32.resolve` 与 `path.win32.relative` 而非绑定宿主 `path.resolve` 的 `normalizeFsPath`）、`isDirectExecution(importMetaUrl, argv1, { platform, realpath })`
  - 完整脱敏后的 `shared/` 与 `antigravity/` 静态载荷（零本机路径、零密钥/UUID、零 `engram-memory`）。

- [ ] **Step 1: 迁入 `shared/` 三项自维护 skill 与 `shared/external-skills.json`**

精确要点：
- `shared/skills/requesting-code-review/`：以本机 2026-12-03 `SKILL.md` 为准（保留 Inline Execution 逐 Task 门禁与整分支持续修复循环），合并仓库 11-24 润色后的 `code-reviewer.md` 与 `references/reviewer-contract.md`（将 `shuorenhua` 路径统一写为 `{{HOME}}/.agents/skills/shuorenhua/SKILL.md`），保留 `agents/openai.yaml`，排除 `.DS_Store`。
- 从本机 `~/.agents/skills/` 复制 `cocos-editor-devtools/` 与 `cocos-preview-polyfills-recovery/` 至 `shared/skills/`（排除 `.DS_Store`）。
- 写入 `shared/external-skills.json`（`schemaVersion: 1`，5 个仓库共 11 个 skill，含 `shuorenhua` 及带 `ref: "3cca18b368ae95cdbdebbff572ccafa662551015"` 的 `mattpocock/skills` 7 项）。

- [ ] **Step 2: 迁入 `antigravity/` 全部静态载荷并脱敏为占位符**

精确要点：
- `antigravity/GEMINI.md`、`antigravity/agents-rules/claude-mem-context.md`；
- `antigravity/config.template.json`（精确 15 个白名单叶路径）、`antigravity/skills.json`（`{ "entries": [{ "path": "{{HOME}}/.agents/skills" }] }`）；
- `antigravity/hooks.json`（仅顶层 `"claude-mem"` 5 个钩子，采用 `"\"{{BUN_BIN}}\" \"{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs\" hook antigravity-cli <subcommand>"`）；
- `antigravity/mcp_config.json`（仅 `mcpServers["claude-mem"]`，使用 `{{NODE_BIN}}` 与 `{{HOME}}`，不含 `peekaboo`）；
- `antigravity/sidecars/claude-mem-personal-distill/sidecar.json`（全部节点与用户路径脱敏为 `{{NODE_BIN}}` 与 `{{HOME}}`）；
- `antigravity/claude-mem/settings.template.json`（精确 30 个纯行为键，不含 API Key / 设备 UUID / 项目路径映射）与 `antigravity/claude-mem/scripts/collect-personal-distill.mjs`；
- `antigravity/plugins/codex-migrated/` 6 个白名单子项：`plugin.json`、`mcp_config.json`（移除 `--workspace=/`）、`hooks.json`、`rules/*` 与 `agents/*`（全部 `/Users/liuzhuo/...` 脱敏为 `{{HOME}}/...`）、`hooks/*`（6 个活动 hook + `lib/hook-utils.mjs` + 4 个现有 `.test.mjs`，不含 `net-guard-commit.mjs` 与 `agent-tools/`）。

- [ ] **Step 3: 编写失败单测 `antigravity/plugins/codex-migrated/hooks/hook-utils.test.mjs` 并补充 Codex 侧三级读取单测**

在 `hook-utils.test.mjs` 覆盖：
1. `getCreatorFrameworkRoot` 三级优先级（`CREATOR_FRAMEWORK_ROOT` > `~/.agents/creatorframework.json` > `~/.codex/creatorframework.json` > `''`）；
2. 未配置 root 时 `getGitInfo(cwd)` 返回 `isCreatorFramework: false`（不因 `path.join('', '.git')` 误判）；
3. `isPathInside` 在 `win32`（即使在 macOS 宿主上模拟）大小写不敏感、盘符根 `D:\` 与前缀防误判（`D:\CreatorFramework-2` 不在 `D:\CreatorFramework` 内）；
4. `isDirectExecution` 在 `win32` 不同盘符大小写（`c:\a\b.mjs` vs `file:///C:/a/b.mjs`）下返回 `true`。

在 `codex/hooks/creatorframework-agents-reminder.test.mjs` 新增用例：验证 `loadCreatorFrameworkRoot` 优先读 `~/.agents/creatorframework.json`，缺省时回退 `~/.codex/creatorframework.json`，环境变量 `CREATOR_FRAMEWORK_ROOT` 优先级最高。

Run: `node --test antigravity/plugins/codex-migrated/hooks/hook-utils.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs`
Expected: FAIL（`hook-utils.mjs` 与 `creatorframework-root.mjs` 尚未升级）。

- [ ] **Step 4: 实现两端 Hook 与测试跨平台升级**

精确要点：
- `codex/hooks/creatorframework-root.mjs`：升级 `loadCreatorFrameworkRoot` 支持三级回退（`env.CREATOR_FRAMEWORK_ROOT` > `~/.agents/creatorframework.json` > `~/.codex/creatorframework.json` > `''`）。
- `codex/hooks/superpowers-document-review-reminder.test.mjs`：第 90 行正则换行改为 `\r?\n` 兼容 CRLF；第 173 行 `logStat.mode & 0o777 === 0o600` 仅在 `process.platform !== 'win32'` 时断言。
- `antigravity/plugins/codex-migrated/hooks/lib/hook-utils.mjs`：删除 `DEFAULT_CREATOR_FRAMEWORK_ROOT`；实现三级 `getCreatorFrameworkRoot`；`getGitInfo()` 空根跳过 `cfCommonDir` 与 `isPathInside`，且 `commonDir` 等价对比支持 `win32` 大小写无关；`isPathInside(targetPath, rootPath, { platform })` 在 `platform === 'win32'` 时使用 `path.win32.resolve` / `path.win32.relative` 脱离宿主 POSIX 路径假设；导出 `isDirectExecution`。
- 将 6 个 Antigravity hook 入口脚本（`pre-invocation-reminders.mjs`、`prefer-node-script.mjs`、`enforce-chinese-ui.mjs`、`no-chrome-bring-to-front.mjs`、`post-tool-tracker.mjs`、`stop-guard.mjs`）的直接执行判断统一改为 `isDirectExecution(import.meta.url)`。
- `antigravity/plugins/codex-migrated/hooks/prefer-node-script.test.mjs`（L28、L116）：将 `execFileSync('mkdir', ['-p', ...])` 替换为 `mkdirSync(..., { recursive: true })`。
- `antigravity/plugins/codex-migrated/hooks/pre-invocation-reminders.test.mjs`（L12–19）：参照 `test/install.test.mjs:664-672` 清理子进程 `GIT_*` 环境变量并传 `-c commit.gpgsign=false`，防止宿主 Git 配置干扰测试。

- [ ] **Step 5: 运行全部 8 个 hook 测试文件与既有校验验证全绿**

Run:
```bash
node --test \
  codex/hooks/creatorframework-agents-reminder.test.mjs \
  codex/hooks/superpowers-document-review-reminder.test.mjs \
  codex/hooks/superpowers-reminder.test.mjs \
  antigravity/plugins/codex-migrated/hooks/hook-utils.test.mjs \
  antigravity/plugins/codex-migrated/hooks/pre-invocation-reminders.test.mjs \
  antigravity/plugins/codex-migrated/hooks/prefer-node-script.test.mjs \
  antigravity/plugins/codex-migrated/hooks/post-tool-and-stop.test.mjs \
  antigravity/plugins/codex-migrated/hooks/no-chrome-bring-to-front.test.mjs && \
env -u CODEX_HOME npm run check
```
Expected: 全部 PASS（0 fail）。

- [ ] **Step 6: 提交 Task 4**

```bash
git add shared antigravity codex/hooks/creatorframework-root.mjs codex/hooks/creatorframework-agents-reminder.test.mjs codex/hooks/superpowers-document-review-reminder.test.mjs
git commit -m "feat: add shared and Antigravity payloads with cross-platform hook fixes"
```

---

### Task 5: Target Adapter 声明层与外部 Skills 独立安装器

**Files:**
- Create: `src/targets/shared.mjs`
- Create: `src/targets/codex.mjs`
- Create: `src/targets/antigravity.mjs`
- Create: `src/external-skills.mjs`
- Create: `scripts/install-external-skills.mjs`
- Test: `test/external-skills.test.mjs`

**Interfaces:**
- Consumes: `src/placeholders.mjs`、`shared/external-skills.json`。
- Produces:
  - `src/targets/shared.mjs`：`SHARED_SKILLS`（`['requesting-code-review', 'cocos-editor-devtools', 'cocos-preview-polyfills-recovery']`）、`buildSharedEntries({ platform, homeDir, repoRoot, mode, creatorFrameworkPath })`
  - `src/targets/codex.mjs`：`buildCodexEntries({ platform, homeDir, repoRoot, mode })`
  - `src/targets/antigravity.mjs`：`MANAGED_ANTIGRAVITY_CONFIG_PATHS`（15 项）、`CLAUDE_MEM_MANAGED_KEYS`（30 项）、`CODEX_MIGRATED_SUBENTRIES`（6 项）、`buildAntigravityEntries({ platform, homeDir, repoRoot, mode })`
  - `src/external-skills.mjs`：`EXTERNAL_SKILL_TOKEN_RE`（`/^[A-Za-z0-9._/@-]+$/`）、`validateExternalSkillsManifest(manifest, selfManagedSkills)`、`findMissingExternalSkills(manifest, installedSkillNames)`、`buildExternalSkillsInstallPlan(manifest, { installedSkillNames, only, force, platform })`、`parseExternalSkillsCliArgs(argv)`
  - `scripts/install-external-skills.mjs`：导出 `runExternalSkillsCli` 与可执行 CLI 入口。

- [ ] **Step 1: 编写失败单测 `test/external-skills.test.mjs`**

覆盖以下断言：
1. 真实 `shared/external-skills.json` 通过 `validateExternalSkillsManifest(manifest, SHARED_SKILLS)`，正好 11 项（含 `shuorenhua`），与 `SHARED_SKILLS` 零交集；
2. 含 shell 元字符（`; rm -rf`、空格、`$(...)`）的非法 `source` 或 `skill` 被拒绝；
3. `buildExternalSkillsInstallPlan` 默认跳过已安装 skill、`force: true` 全量、`only: ['shuorenhua', 'grilling']` 精准过滤、未知 skill 名退出码 `2`；`darwin` 输出 `{ command: 'npx', shell: false }`、`win32` 输出 `{ command: 'npx.cmd', shell: true }`；
4. `scripts/install-external-skills.mjs --dry-run` 零子进程调用，输出 5 组 `npx` 计划并返回退出码 `0`；注入假 `spawnSync` 验证单组失败时继续执行后续组并最终返回退出码 `1`；
5. 额外断言 `antigravity/config.template.json` 与 `MANAGED_ANTIGRAVITY_CONFIG_PATHS` 精确对齐、`antigravity/claude-mem/settings.template.json` 与 `CLAUDE_MEM_MANAGED_KEYS` 精确对齐且不含敏感/设备 UUID 键。

- [ ] **Step 2: 运行单测确认失败**

Run: `node --test test/external-skills.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/targets/{shared,codex,antigravity}.mjs`、`src/external-skills.mjs` 与 `scripts/install-external-skills.mjs`**

精确要点：
- 条目对象统一包含 `{ id, scope, kind: 'file' | 'dir', source, target, backupMode: 'sibling' | 'out-of-band', placeholderMode?, mergeSpec?, content? }`；
- `shared/skills/*` 使用 `backupMode: 'out-of-band'`（备份到 `<homeDir>/.agents/.restore-backups/skills/<name>.before-restore-<ts>-<seq>`）；
- `scripts/install-external-skills.mjs` 入口使用跨平台直接执行判断。

- [ ] **Step 4: 运行单测与既有校验验证通过**

Run:
```bash
node --check src/targets/shared.mjs && node --check src/targets/codex.mjs && node --check src/targets/antigravity.mjs && node --check src/external-skills.mjs && node --check scripts/install-external-skills.mjs && node --test test/external-skills.test.mjs && env -u CODEX_HOME npm run check
```
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 5**

```bash
git add src/targets src/external-skills.mjs scripts/install-external-skills.mjs test/external-skills.test.mjs
git commit -m "feat: add target adapters and declarative external skills installer"
```

---

### Task 6: 原子切换核心编排、薄 IO 执行壳与 Codex 占位符载荷

**Files:**
- Modify: `src/install-core.mjs`
- Modify: `src/install.mjs`
- Modify: `codex/AGENTS.md`（同步 2026-12-04 本机最新内容并脱敏）
- Modify: `codex/agents/reviewer.toml`（路径转 `{{HOME}}/.agents/skills/...`）
- Delete: `codex/skills/**`（已由 `shared/skills/` 承接）
- Modify: `test/install.test.mjs`
- Create: `test/antigravity.test.mjs`

**Interfaces:**
- Consumes: `src/placeholders.mjs`、`src/json-merge.mjs`、`src/targets/{shared,codex,antigravity}.mjs`、`src/external-skills.mjs`。
- Produces:
  - `src/install-core.mjs`：
    - `CliUsageError`（`exitCode = 2`）、`ConfigMergeError`（re-export）、`LegacyMigrationError`（re-export）、`renderCodexConfig`（re-export）
    - `parseCliArgs(argv): { mode: 'restore' | 'pull' | 'status', target: 'all' | 'codex' | 'antigravity', dryRun: boolean, noOverwrite: boolean, creatorFrameworkPath?: string, nodeBin?: string, bunBin?: string }`
    - `buildInstallIntent({ platform, homeDir, repoRoot, args, runtimeBins })`（先校验 `platform`、`homeDir` 与 `--creatorframework-path` / `--node-bin` / `--bun-bin` 绝对路径，非法直接抛 `CliUsageError` 退出码 `2`）
    - `evaluateLegacySymlinks(legacyState, { homeDir, platform }): { status: 'none' | 'cleanable-symlinks' | 'conflict', items: string[], conflictReason?: string }`
    - `resolveFilePlan(intent, fileState): Action[]`（动作：`backup`、`write`、`write-dir`、`prune-legacy-symlinks`、`skip`）
    - `resolvePullDiagnostics(intent, fileState): Array<{ filePath: string, differs: boolean, changedKeys: string[], unknownKeys: string[] }>`（在 `executePlan` 前调用，校验 `~/.gemini/config/config.json` 与 `~/.claude-mem/settings.json`，损坏即抛 `ConfigMergeError` 退出码 `3`、零写入）
    - `resolveStatusReport(intent, statusState): { items, legacySymlinks, externalSkills, prerequisites }`
  - `src/install.mjs`：`detectRuntimeBins`、`collectFileState`、`printPlan`、`executePlan`、`printStatusReport`、`runInstall`、`printUsage`、`runCli`。

- [ ] **Step 1: 同步更新 `codex/AGENTS.md`、`codex/agents/reviewer.toml` 并移除旧 `codex/skills/`**

精确要点：
- 以本机 2026-12-04 `~/.codex/AGENTS.md` 为权威更新 `codex/AGENTS.md`：
  - 第 311–312 行保持仓库既有泛化 `<当前 CreatorFramework 根>`；
  - 第 313 行 `/Users/liuzhuo/.codex/worktrees/<任意哈希>/CreatorFramework` 保持仓库既有泛化 `<Codex worktree>/CreatorFramework`；
  - 第 347 行 `opencodex-relay` 脱敏为 `{{HOME}}/webstorm_project/opencodex-relay`；
  - 所有用户主目录下 `.agents/skills/...` 路径脱敏为 `{{HOME}}/.agents/skills/...`。
- `codex/agents/reviewer.toml` 第 5 行写为 `{{HOME}}/.agents/skills/requesting-code-review/references/reviewer-contract.md`。
- 删除 `codex/skills/`。

- [ ] **Step 2: 编写 `test/antigravity.test.mjs` 并更新 `test/install.test.mjs`（先红）**

覆盖以下关键断言：
1. **CLI 与纯函数编排**：
   - `parseCliArgs` 全部合法/互斥组合；`--node-bin` 与 `--bun-bin` 相对路径、空值、与 `--target codex` 或 `--pull-from-home` 混用均在调用 `detectRuntimeBins` 前抛出 `CliUsageError`（退出码 `2`，零探测、零写入）。
   - `evaluateLegacySymlinks` 全部 7 种形态（不存在、自身软链、自身普通文件、空目录、纯指向 `.agents/skills/<name>` 软链含尾斜杠/Windows `\\?\`/悬空软链、指向 `.agents/skills-backup` 前缀欺骗、混入真实文件/目录）。
2. **`restore` / `--pull-from-home` / `--status` 端到端集成**：
   - 临时 `fakeHome` + `fakeRepo` 全量恢复 → `--status` 全部受管项 `in-sync` → `--pull-from-home` 与恢复前逐字节零 diff 往返；
   - **老机保留配置升级与隔离备份**：预置含 `gdrive`/`superpowers`/`sidecars`/`remoteControlHostname` 的 `config.json`、含 `peekaboo` 的 `mcp_config.json`、含自定义组的 `hooks.json`、含假 `CLAUDE_MEM_GEMINI_API_KEY` 与 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 的 `~/.claude-mem/settings.json`、旧版 `~/.agents/skills/requesting-code-review`、遗留 `plugins/codex-migrated/skills/` 12 条软链（Windows 用 junction）与 `agent-tools/keep.txt` → 跑 `runInstall(['--creatorframework-path', cfRoot])` → 验证本机态完整保留、软链已清、`agent-tools/keep.txt` 未受损、共用 skill 备份仅存于 `~/.agents/.restore-backups/skills/` 且 `~/.agents/skills/` 无 `.before-restore-*`、`~/.agents/creatorframework.json` 已写且 `~/.codex/creatorframework.json` 未创建；
   - **`restore` 与 `pull` 侧 JSON 损坏与缺键保护（Spec 5.2 全覆盖）**：
     - `restore` 侧 5 个受控 JSON 任一损坏，或遗留 `skills/` 混入真实文件 → `runCli` 返回退出码 `3`，磁盘零备份、零写入；
     - `pull` 侧本机 `hooks.json`、`mcp_config.json`、`sidecar.json`、`config.json`、`~/.claude-mem/settings.json` 任一损坏（或 `mcpServers` 非 plain object）→ `runCli` 在写入前返回退出码 `3`，仓库零写入；
     - `pull` 侧 `hooks.json` 缺顶层 `"claude-mem"` 或 `mcp_config.json` 缺 `mcpServers["claude-mem"]` → 记 `skip (source-missing)` 且不覆盖仓库模板；
     - `pull` 侧本机 `config.json` 与 `~/.claude-mem/settings.json` 合法且存在差异时输出只读漂移键名摘要，绝不打印排除键或 API Key 值，也不覆写仓库模板。
   - **`--status` 专项**：非 Git 临时目录及 `git log` 返回空 stdout（未提交新文件）均优雅降级输出 `file:` mtime；遗留 `skills/` 冲突时输出 `conflict` 行并返回 `0`；本机 JSON 损坏返回退出码 `3`。
   - **单端隔离**：`--target codex` 不产生 `.gemini`/`.claude-mem`；`--target antigravity` 不产生 `.codex`。
3. **全仓库静态可移植性门禁（更新 `test/install.test.mjs`）**：
   - 递归扫描 `codex/`、`antigravity/`、`shared/`，全部文件断言不存在 `/Users/`、`liuzhuo`、`/opt/homebrew`、`/Applications/`、`ben-macbook`、`engram-memory`；
   - 非 `*.test.mjs` 文件额外断言不存在 Windows 盘符绝对路径（精确正则 `/(?<![A-Za-z0-9_])[A-Za-z]:\\(?![snSwdDbB])/`，避免误报 hook 中的 `File:\s*` 正则字面量）；
   - 更新 `test/install.test.mjs` 中涉及 `creatorframework.json`（改测 `~/.agents/creatorframework.json` 与 `~/.codex/creatorframework.json` 兼容回退）、`shared/skills` 与默认 `--target all` 的既有断言（`test/install.test.mjs:101` 的 `package.json` 断言保持原状，留待 Task 7 同步更新 `package.json` 时一并更新）。

Run: `node --test test/install.test.mjs test/antigravity.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 升级 `src/install-core.mjs` 与 `src/install.mjs`**

精确要点：
- `runInstall` 严格顺序：① `parseCliArgs(argv)` → ② 校验 `platform`、`homeDir` 与 CLI 路径参数（非法即抛 `CliUsageError` 退出码 `2`）→ ③ `detectRuntimeBins`（仅当 `target !== 'codex'` 且需要渲染/探测时）→ ④ `buildInstallIntent` → ⑤ `collectFileState`（严格只读，零写入）→ ⑥ 依 `mode` 分发：`status` 走 `resolveStatusReport` + `printStatusReport`；`pull` 先执行 `resolvePullDiagnostics` + `resolveExecutionPlan`（先完成全部 JSON 校验再写入）后执行计划并打印漂移摘要；`restore` 先 `resolveExecutionPlan`（含全部 JSON 合并与遗留软链校验）再执行并打印外部 11 个 skill / 市场插件 / `bun` / `thedotmack` / API Key 提示。
- `git log -1 --format=%cI -- <rel>` 退出码非 `0` 或 `stdout.trim() === ''`（未提交新文件）时，均自动回退文件 mtime 并标记 `file:`。
- `runCli` 捕获 `CliUsageError`（退出码 `2`）与 `ConfigMergeError` / `LegacyMigrationError`（退出码 `3`）。

- [ ] **Step 4: 运行全部核心单测与既有测试验证通过**

Run:
```bash
node --check install.mjs && node --check src/install-core.mjs && node --check src/install.mjs && \
node --test test/placeholders.test.mjs test/json-merge.test.mjs test/external-skills.test.mjs test/install.test.mjs test/antigravity.test.mjs && \
env -u CODEX_HOME npm run check
```
Expected: 全部 PASS（0 fail）。

- [ ] **Step 5: 提交 Task 6**

```bash
git add src/install-core.mjs src/install.mjs codex/AGENTS.md codex/agents/reviewer.toml codex/skills test/install.test.mjs test/antigravity.test.mjs
git commit -m "feat: switch installer core and CLI to Codex + Antigravity + Shared architecture"
```

---

### Task 7: 恢复产物验证器、`package.json` 脚本与双平台 CI

**Files:**
- Modify: `scripts/verify-restore.mjs`
- Modify: `test/verify-restore.test.mjs`
- Modify: `package.json`
- Modify: `test/install.test.mjs`（同步 L101 包脚本断言）
- Modify: `.github/workflows/restore-macos.yml`
- Modify: `.github/workflows/restore-windows.yml`

**Interfaces:**
- Consumes: **仅 Node 内置模块（`node:*`）**，通过 `fileURLToPath(import.meta.url)` 直接读取仓库内 `antigravity/config.template.json`、`antigravity/claude-mem/settings.template.json`、`antigravity/skills.json` 等模板文件作为受管键校验基准（零内部源码模块依赖，保持独立可执行）。
- Produces:
  - `scripts/verify-restore.mjs`：支持 `VERIFY_TARGET=all|codex|antigravity`（兼容旧用法：未设 `VERIFY_TARGET` 且传 `CODEX_HOME` 默认 `codex`）、`VERIFY_HOME`、`CODEX_HOME`、`ANTIGRAVITY_HOME`、`CLAUDE_MEM_HOME`、`VERIFY_CREATORFRAMEWORK_ROOT`、`VERIFY_EXPECT_BACKUP=1`、`VERIFY_EXPECT_PRESERVED_CONFIG=1`、`VERIFY_EXPECT_SKILL_BACKUP=1`；退出码 `0` / `1` / `2`。
  - `package.json`：`restore`、`restore:codex`、`restore:antigravity`、`pull`、`pull:codex`、`pull:antigravity`、`status`、`skills:install`、`test`（全部 14 个测试文件）、`check`。

- [ ] **Step 1: 扩展失败单测 `test/verify-restore.test.mjs` 与更新 `test/install.test.mjs` 包脚本断言**

精确要点：
- `test/verify-restore.test.mjs` 的 `runVerify(env)` 显式清理子进程环境中的 `CODEX_HOME`、`VERIFY_TARGET`、`VERIFY_HOME`、`ANTIGRAVITY_HOME`、`CLAUDE_MEM_HOME`、`VERIFY_CREATORFRAMEWORK_ROOT`、`VERIFY_EXPECT_BACKUP`、`VERIFY_EXPECT_PRESERVED_CONFIG`、`VERIFY_EXPECT_SKILL_BACKUP`，彻底消除宿主机环境变量污染。
- 覆盖用例：
  1. 旧兼容用法（仅传 `CODEX_HOME`）：验证 `CODEX_HOME` 顶层固定 4 项、8 个非测试 hook、正向拒绝 `CODEX_HOME/creatorframework.json` 与 `CODEX_HOME/skills`；
  2. `VERIFY_TARGET=codex` 传 `VERIFY_CREATORFRAMEWORK_ROOT` 但缺 `VERIFY_HOME` 返回退出码 `2`；补传 `VERIFY_HOME` 后校验 `<VERIFY_HOME>/.agents/creatorframework.json`；
  3. `VERIFY_TARGET=antigravity`（不要求 `CODEX_HOME`）与 `VERIFY_TARGET=all`：校验 3 个自维护 skill、`~/.agents/skills/` 内无任何 `.before-restore-*`、当 `VERIFY_EXPECT_SKILL_BACKUP=1` 或（`VERIFY_EXPECT_BACKUP=1` 且 `VERIFY_EXPECT_PRESERVED_CONFIG=1`）时必检 `~/.agents/.restore-backups/skills/` 存在备份、`GEMINI.md`、`claude-mem-context.md`、全部 JSON 合法无残留占位符、15 键 `config.json` + 30 键 `~/.claude-mem/settings.json`、`skills.json`、`plugins/codex-migrated/` 6 项基线（空机精确匹配 vs `VERIFY_EXPECT_PRESERVED_CONFIG=1` 允许 `agent-tools/` 且断言本机态完整保留、同时拒绝 `skills/` 与 `net-guard-commit.mjs`）；
  4. 非法环境变量与相对路径均返回退出码 `2`。
- 更新 `test/install.test.mjs:98-105`，断言 `package.json` 的 `scripts.test` 覆盖全部 14 个测试文件且包含新增快捷脚本。

Run: `node --test test/verify-restore.test.mjs`
Expected: FAIL。

- [ ] **Step 2: 升级 `scripts/verify-restore.mjs`、`package.json` 与双平台 CI 工作流**

精确要点：
- 实现 `scripts/verify-restore.mjs` 全部契约（Spec 10.1 节），仅依赖 `node:*` 并直接读取仓库模板 JSON 校验受管键。
- 更新 `package.json`：`test` 列出全部 6 个 `test/*.test.mjs` + Codex 3 个 hook 测试 + Antigravity 5 个 hook 测试（共 14 个测试文件）；`check` 对 `install.mjs`、`src/*.mjs`、`src/targets/*.mjs`、`scripts/*.mjs` 及两端非测试 hook `.mjs` 做 `node --check` 并运行 `npm test`。
- 对称更新 `.github/workflows/restore-macos.yml` 与 `.github/workflows/restore-windows.yml`，覆盖 Spec 10.3 节全部 5 个场景，并明确保留 `./install.sh --help` 与 `./install.ps1 --help` Wrapper 烟雾检查。

- [ ] **Step 3: 运行 `npm run check`（不带 `env -u`，直接验证环境隔离生效）**

Run: `npm run check`
Expected: 全部语法检查与 14 个测试文件 PASS（0 fail）。

- [ ] **Step 4: 提交 Task 7**

```bash
git add scripts/verify-restore.mjs test/verify-restore.test.mjs package.json test/install.test.mjs .github/workflows/restore-macos.yml .github/workflows/restore-windows.yml
git commit -m "feat: extend verify-restore, npm scripts, and dual-platform CI for Antigravity"
```

---

### Task 8: 文档更新、双向同步防倒灌规则与本机 macOS 实机迁移验收

**Files:**
- Modify: `README.md`
- Modify: `docs/RESTORE.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: Task 1–7 全部已完成的实现、CLI 参数与校验命令。
- Produces: 经 `shuorenhua` `minimal` 自查的中文文档，以及通过新恢复链路同步更新并验收的本机 macOS 环境。

- [ ] **Step 1: 更新 `README.md`、`docs/RESTORE.md` 与 `AGENTS.md`**

精确要点（遵守 `shuorenhua` `minimal` 原则）：
- `README.md`：更新为 Codex + Antigravity 跨平台全局配置恢复入口；给出三层范围表、快速开始（全量 / `--target` / `--status` / `npm run skills:install`）、市场插件（`superpowers`、`gdrive`）与 `claude-mem` 前置依赖（`bun`、`thedotmack`、API Key）以及双端验收状态。
- `docs/RESTORE.md`：完整双平台手册——选端参数、受控 JSON 合并与回滚（含 `~/.agents/.restore-backups/skills/` 说明）、双向占位符与 `--node-bin` / `--bun-bin`、遗留软链清理与冲突处理、11 个外部 skill 一键安装、`superpowers` / `gdrive` 市场安装、`claude-mem` 新机补全（含 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 示例、Sidecar 首次授权、以及 `thedotmack` 上游安装器可能再次写入 `~/.gemini/antigravity/mcp_config.json` 的提醒）、`--status` 与 `--pull-from-home` 手工模板同步指南，以及显式标注 **Pending：Windows 实机验收**（`skills.json`、`cmd /c`、`sidecar.json` 含空格 `access_grants`、`npx.cmd`、CreatorFramework worktree hook）。
- `AGENTS.md`：写入三层同步矩阵与**双向同步防倒灌规则**——同步前必跑 `node install.mjs --status`；不单靠 mtime，结合内容 diff、仓库 git 提交时间与本机 mtime 逐项判方向；双边均有独立改动时先语义合并并核对 diff，再同步到仓库与本机；列出 3 个手工审查模板（`codex/config.toml`、`antigravity/config.template.json`、`antigravity/claude-mem/settings.template.json`）与 `shared/external-skills.json` 的判定边界及同步后验证流程。

- [ ] **Step 2: 运行全量校验与只读诊断命令**

Run:
```bash
npm run check
node install.mjs --status
node scripts/install-external-skills.mjs --dry-run
```
Expected: `npm run check` 全绿；`--status` 准确展示本机与仓库差异；`install-external-skills.mjs --dry-run` 输出计划且零网络请求。

- [ ] **Step 3: 提交文档更新并确认仓库干净**

```bash
git add README.md docs/RESTORE.md AGENTS.md
git commit -m "docs: update README, RESTORE guide, and bidirectional sync rules in AGENTS.md"
git status --porcelain
```
Expected: `git status --porcelain` 输出为空。

- [ ] **Step 4: 执行本机 macOS 实机迁移同步与验收（非模拟）**

先演练再执行：
```bash
node install.mjs --creatorframework-path /Users/liuzhuo/webstorm_project/company-projects/CreatorFramework --dry-run
node install.mjs --creatorframework-path /Users/liuzhuo/webstorm_project/company-projects/CreatorFramework
```
逐项核验并记录真实输出证据：
1. `node install.mjs --status` 全部受管条目为 `in-sync`，外部 11 个 skill 显示 `11/11`，遗留软链显示 `none`；
2. 核实 `~/.gemini/config/plugins/codex-migrated/skills/` 已安全清理，`~/.agents/skills/` 内无任何 `.before-restore-*` 目录（14 个实体 skill 完整无损）；
3. 核实 `~/.gemini/config/skills.json` 写入 `/Users/liuzhuo/.agents/skills`；
4. 核实本机态完整保留：`~/.gemini/config/config.json` 保留 `gdrive`/`superpowers`/`sidecars`/`remoteControlHostname`；`~/.gemini/config/mcp_config.json` 保留 `peekaboo` 与 `claude-mem`；`~/.claude-mem/settings.json` 保留原有 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID` 与 `CLAUDE_MEM_PROJECT_ENVIRONMENTS`（校验时仅核对键存在与长度，不打印敏感值）；
5. 核实 `~/.agents/creatorframework.json` 已写入，并实跑本机 `~/.gemini/config/plugins/codex-migrated/hooks/*.test.mjs` 与 `~/.codex/hooks/*.test.mjs` 全绿；
6. 核实 `node install.mjs --pull-from-home --dry-run` 后 `git status --porcelain` 为空；
7. 提示用户重启 Antigravity 桌面端完成最终运行时检查（14 个共用 skill 无重复加载、`claude-mem` 双引号 `hooks.json` 与 `codex-migrated` 6 个 hook 正常触发）。
