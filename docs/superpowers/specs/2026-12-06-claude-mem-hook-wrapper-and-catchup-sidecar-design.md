# Antigravity claude-mem 无项目转发与定时补发 Sidecar 同步设计

## 1. 目标、背景与范围

将当前本机围绕 `claude-mem` 的两项新增能力纳入 `global-claude-settings` 的跨平台（`darwin` / `win32`）还原资料，并扩展安装器、双向占位符、受控 JSON 合并、CI 工作流、测试与校验门禁，使新机一键 `node install.mjs` 后即可开箱复用，老机升级不丢失任何本机私有配置，且仓库与本机达到 `node install.mjs --status` 全项 `in-sync`（本次暂不自动 `git commit` / `push`）。

### 纳入范围（均属 Antigravity 层及配套门禁）

1. **无项目会话 Hook 转发链路**：
   - `antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs` ↔ `~/.claude-mem/scripts/antigravity-hook-wrapper.mjs`
   - `antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs` ↔ `~/.claude-mem/scripts/antigravity-hook-wrapper.test.mjs`
   - `antigravity/claude-mem/workspaces/general/.claude-mem-project` ↔ `~/.claude-mem/workspaces/general/.claude-mem-project`
   - `antigravity/hooks.json` ↔ `~/.gemini/config/hooks.json`（仅管理顶层 `"claude-mem"` 键）
   - `~/.claude-mem/settings.json` 的 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等合并，确保内置可移植 `general`（继承 `personal`）条目存在
2. **`claude-mem-personal-distill` 错过补发 Sidecar 套件**：
   - `antigravity/sidecars/claude-mem-personal-distill/sidecar.json` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/sidecar.json`
   - `antigravity/sidecars/claude-mem-personal-distill/prompt.md` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/prompt.md`
   - `antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/scheduler-lib.mjs`
   - `antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/scheduler.mjs`
   - `antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/scheduler.test.mjs`
3. **安装器、CI 与门禁配套更新**：
   - `src/errors.mjs`、`src/install.mjs`、`src/install-core.mjs`、`src/targets/antigravity.mjs`、`src/placeholders.mjs`、`src/json-merge.mjs`
   - `scripts/verify-restore.mjs`、`package.json`
   - `.github/workflows/restore-macos.yml`、`.github/workflows/restore-windows.yml`
   - `test/placeholders.test.mjs`、`test/json-merge.test.mjs`、`test/antigravity.test.mjs`、`test/external-skills.test.mjs`、`test/install.test.mjs`、`test/verify-restore.test.mjs`
   - `AGENTS.md`、`docs/RESTORE.md`、`README.md`

### 明确非目标与排除项

- 不修改第三方插件缓存目录 `~/.claude/plugins/marketplaces/thedotmack/`。
- 不同步本机运行态数据与敏感信息：`claude-mem.db`、`chroma/`、`state/`（含 `personal-distill-cursor.json`、`personal-distill-batch.json`）、`sidecar_data/`（含 `scheduler-state.json`、`scheduler-owner.json`、`events/`、`logs/`）、`CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID`，以及用户本机自定义的业务仓库 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 条目。
- 不修改仓库中与本次无关的 `codex/config.toml` 与未跟踪目录 `benliu-build/`。
- 不自动执行 `git commit` 或 `git push`（由用户审阅 diff 后自行决定）。

---

## 2. 候选架构与选定方案

### 2.1 `sidecars/claude-mem-personal-distill/` 与 `claude-mem/scripts/` 同步粒度

- **备选 A（整目录复合变换模式）**：将 `sidecars/claude-mem-personal-distill/` 和 `claude-mem/scripts/` 改为 `kind: 'dir'`，扩展 `transformDirTree` 按文件名分发不同占位符策略。缺点：整目录覆写会备份并替换整个目录，若用户在 `~/.claude-mem/scripts/` 或 sidecar 目录内有其他本地文件会被一并移走，且破坏 `transformDirTree` 现有单一 `placeholderMode` 语义。
- **选定方案（逐文件显式受管条目，与 `CODEX_MIGRATED_SUBENTRIES` / `collect-personal-distill.mjs` 对齐）**：在 `src/targets/antigravity.mjs` 中为新增的 sidecar 文件、hook wrapper 文件与锚点标记文件分别声明显式文件级受管条目，按文件类型声明 `placeholderMode`（`sidecar-json` / `sidecar-prompt` / `none`）。完全复用既有单文件 `restore` / `pull` / `status` / `sibling backup` 管道，零误伤目录内其他文件。

### 2.2 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 合并边界

- **备选 B（仅文档指引）**：保持 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 完全不触碰，只在 `docs/RESTORE.md` 提醒新机手工补填 `general` 映射。缺点：新机若主目录含 `.git`（例如 dotfiles 仓库）且用户漏填，无项目对话会被错误归档到主目录仓库名。
- **选定方案（用户已确认：按项幂等合并内置 `general` 条目，零覆盖用户自定义映射）**：
  - `restore` 时保留用户本机 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 中的全部自定义业务项目条目，仅幂等确保可移植条目 `{"name":"general","patterns":["~/.claude-mem/workspaces/general/**"],"inherit":["personal"]}` 存在并序列化为 `claude-mem` 使用的 JSON 字符串；
  - `--pull-from-home` 仍绝不回拉 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 内容，不在模板漂移诊断中误报该键，也不在任何日志中打印其值或业务仓库名。

---

## 3. 详细设计

### 3.1 新增受管条目清单（`src/targets/antigravity.mjs`）

在 `buildAntigravityEntries` 中新增以下 7 个受管文件条目（全部支持 `restore`、`pull`、`status`，`backupMode: 'sibling'`）：

| 受管 ID | 仓库路径 | 本机路径（相对 `~`） | `placeholderMode` |
| --- | --- | --- | --- |
| `antigravity:sidecars/claude-mem-personal-distill/prompt.md` | `antigravity/sidecars/claude-mem-personal-distill/prompt.md` | `.gemini/config/sidecars/claude-mem-personal-distill/prompt.md` | `sidecar-prompt` |
| `antigravity:sidecars/claude-mem-personal-distill/scheduler-lib.mjs` | `antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs` | `.gemini/config/sidecars/claude-mem-personal-distill/scheduler-lib.mjs` | `none` |
| `antigravity:sidecars/claude-mem-personal-distill/scheduler.mjs` | `antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs` | `.gemini/config/sidecars/claude-mem-personal-distill/scheduler.mjs` | `none` |
| `antigravity:sidecars/claude-mem-personal-distill/scheduler.test.mjs` | `antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs` | `.gemini/config/sidecars/claude-mem-personal-distill/scheduler.test.mjs` | `none` |
| `antigravity:claude-mem/scripts/antigravity-hook-wrapper.mjs` | `antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs` | `.claude-mem/scripts/antigravity-hook-wrapper.mjs` | `none` |
| `antigravity:claude-mem/scripts/antigravity-hook-wrapper.test.mjs` | `antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs` | `.claude-mem/scripts/antigravity-hook-wrapper.test.mjs` | `none` |
| `antigravity:claude-mem/workspaces/general/.claude-mem-project` | `antigravity/claude-mem/workspaces/general/.claude-mem-project` | `.claude-mem/workspaces/general/.claude-mem-project` | `none` |

注：`antigravity:sidecars/claude-mem-personal-distill/sidecar.json` 已存在，保持原 ID 与 `placeholderMode: 'sidecar-json'`，新增其 `command` 字段双向渲染与脱敏。新增 7 项后，`buildAntigravityEntries` 条目总数由 `restore: 15 / pull: 12 / status: 15` 变为 `restore: 22 / pull: 19 / status: 22`。

同时导出常量 `REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS`：
```js
export const REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS = Object.freeze([
  Object.freeze({
    name: 'general',
    patterns: Object.freeze(['~/.claude-mem/workspaces/general/**']),
    inherit: Object.freeze(['personal']),
  }),
]);
```
并将其挂载到 `CLAUDE_MEM_SETTINGS_MERGE_SPEC.requiredProjectEnvironments` 中。

---

### 3.2 双向占位符协议扩展（`src/placeholders.mjs` & `src/install-core.mjs`）

#### A. `antigravity-hooks`（`hooks.json`）

1. **仓库模板格式（`antigravity/hooks.json`）**：
   5 个生命周期钩子（`SessionStart` → `context`、`PreInvocation` → `session-init`、`PostToolUse` → `observation`、`PostInvocation` → `observation`、`Stop` → `summarize`）统一使用：
   ```text
   "{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" <event>
   ```
   - 与既有 `"{{BUN_BIN}}" "{{HOME}}/..."` 规范保持一致：所有可执行与脚本路径均由双引号包裹，支持含空格的 `nodeBin`、`bunBin` 与 `homeDir`，且使用 `{{NODE_BIN}}` 绝对路径避免 macOS Antigravity GUI 进程在精简 `PATH` 下找不到 `node`。
   - **Windows `cmd /c` 说明**：裸 verbatim `cmd /c <command>` 在首字符为 `"` 且总引号数大于 2 时会剥离首尾一对引号；Antigravity Windows 宿主（以及 Node `spawnSync(cmd, { shell: true })`、`cmd /d /s /c "<command>"`）采用外层包引号方式执行 `hooks.json` 命令（已由本机既有双引号 `"<bun.exe>" "<worker-service.cjs>" ...` 在宿主中的实际运行记录验证）。因此验证步骤禁止误用裸 verbatim `cmd /c` 或 PowerShell 自动重引，应同时以 `spawnSync(cmd, { shell: true })` 探测与真实 Antigravity 会话触发作为验收依据。
2. **正向渲染 `renderAntigravityHooksEntry(templateEntry, { homeDir, nodeBin, bunBin, platform })`**：
   - `renderHookCommand` 正则的引号分支与裸占位符分支均需覆盖 `{{NODE_BIN}}`、`{{BUN_BIN}}`、`{{HOME}}` 三个占位符（裸占位符分支：`(\{\{NODE_BIN\}\}|\{\{BUN_BIN\}\}|\{\{HOME\}\}[^\s"']*)`），替换后经 `normalizePlatformPath(platform, ...)` 规范化并用双引号包裹。
   - **缺参 fail-fast 边界与无环依赖**：仅当模板命令实际包含对应占位符时才要求对应入参非空；若模板含 `{{NODE_BIN}}` 但 `nodeBin` 缺失/非字符串/空白（或含 `{{BUN_BIN}}` 但 `bunBin` 缺失/空白、含 `{{HOME}}` 但 `homeDir` 缺失/空白），直接抛出 `ConfigMergeError`（退出码 `3`），绝不静默渲染出 `"."`。为避免 `src/placeholders.mjs` 与 `src/json-merge.mjs` 形成循环依赖，将 `ConfigMergeError`（与 `LegacyMigrationError`）抽离至无内部依赖的 `src/errors.mjs`，由 `src/json-merge.mjs` 与 `src/install-core.mjs` 保持原 re-export 不变。旧调用方若模板不含 `{{NODE_BIN}}` 且未传 `nodeBin`，保持向后兼容。
   - `src/install-core.mjs` 的 `runControlledJsonMerge` 调用 `renderAntigravityHooksEntry` 时补充传入 `nodeBin: intent.runtimeBins.nodeBin`。
3. **反向脱敏 `desanitizeAntigravityHooksEntry(homeEntry, { homeDir, platform })`**：
   - 在 `desanitizeHookCommand` 中**优先匹配 wrapper 形态**（`WRAPPER_SCRIPT_SUFFIX = '/.claude-mem/scripts/antigravity-hook-wrapper.mjs'` + `WORKER_SCRIPT_SUFFIX`）：
     ```text
     ^\s*(.+?)\s+("?<home><wrapperSuffix>"?)\s+(.+?)\s+("?<home><workerSuffix>"?)(\s+.*)?$
     ```
     无论首 token 是裸 `node`/`node.exe` 还是任意带/不带引号的 `node` 绝对路径，也无论第三个 token 是带/不带引号的 `bun` 路径，均规范脱敏为：
     ```text
     "{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs"<desanitizedRest>
     ```
   - 保留原有直连 `worker-service.cjs` 形态与通用兜底分支，保证既有单元测试与旧配置 100% 向后兼容。

#### B. `sidecar-json`（`sidecar.json`）

1. **仓库模板格式（`antigravity/sidecars/claude-mem-personal-distill/sidecar.json`）**：
   - 使用 `"command": "{{NODE_BIN}}"`、`"args": ["scheduler.mjs"]`、`"env": { "DISTILL_MODEL": "gemini-4-neon-xhigh" }`、`"restart_policy": "always"`，保留原有 `display_name`、更新后的补发 `description` 与 `agent_permissions.access_grants`（继续使用 `{{NODE_BIN}}` 与 `{{HOME}}`）。
2. **正向渲染 `renderSidecarConfig`**：
   - 新增对 `clone.command` 的处理：当 `typeof clone.command === 'string'` 且包含 `{{NODE_BIN}}` 或 `{{HOME}}` 时，替换为平台规范化绝对路径（`normalizePlatformPath(platform, ...)`，与 `renderAntigravityMcpEntry` 一致，Windows 纯反斜杠、macOS 纯正斜杠）。
   - 保持现有 `args`（含空格加双引号保护）与 `agent_permissions.access_grants`（正斜杠无引号）逻辑不变。
3. **反向脱敏 `desanitizeSidecarConfig`**：
   - 抽取统一的跨平台可执行匹配判定 `isSidecarNodeCommand(rawCommand, { nodeBin, platform })`：去除外层引号和首尾空白后，满足 `isBareNodeCommand(cmd)`、`isNodeExecutableName(cmd)`，或与 `nodeBin` 规范化等价（均经 `stripTrailingSeparators(toPosixPath(...))`，`platform === 'win32'` 时忽略大小写）才判定为 node 命令。
   - `collectSidecarNodeCandidates` **仅在** `homeObj?.command` 满足 `isSidecarNodeCommand` 时才调用 `addSidecarCandidate` 收集为候选，避免把非 node 绝对路径命令误加入 `pathCandidates` 导致误替换 `args`/`access_grants`。
   - 对 `clone.command` 复用同一判定：命中 `isSidecarNodeCommand` 时还原为 `'{{NODE_BIN}}'`；未命中时仅执行 `desanitizeHomeText(clone.command, { homeDir, platform })`，不误改非 node 命令。
   - 旧版 `builtin: "schedule"` 形态无 `command` 字段，完全不受影响。

#### C. 新增 `sidecar-prompt`（`prompt.md`）

1. **仓库模板格式（`antigravity/sidecars/claude-mem-personal-distill/prompt.md`）**：
   - 将本机 `prompt.md` 中三处本机路径还原为：
     - `{{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --stage`
     - `{{HOME}}/.claude-mem/state/personal-distill-batch.json`
     - `{{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs --commit`
2. **新增导出函数（`src/placeholders.mjs`）**：
   - `renderSidecarPrompt(templateText, { homeDir, nodeBin, platform })`：复用 `renderSidecarArgString` 逻辑，使用正斜杠路径，仅当 `nodeBin` 或脚本路径含空格时为 `{{NODE_BIN}} {{HOME}}/.claude-mem/scripts/collect-personal-distill.mjs` 自动加双引号保护，其余 `{{HOME}}` 替换为正斜杠绝对路径。
   - `desanitizeSidecarPrompt(homeText, { homeDir, nodeBin, platform })`：从文本各行中锚定 `collect-personal-distill.mjs` 前的可执行候选（复用 `extractTrailingExecutableCandidate` + 可选兜底 `nodeBin`），按先 `{{NODE_BIN}}` 后 `{{HOME}}` 顺序脱敏（复用 `desanitizeSidecarText(..., { isArgText: true })`）。
3. **接入 `src/install-core.mjs`**：
   - `renderFileByMode` 与 `desanitizeFileByMode` 新增 `case 'sidecar-prompt'` 分支，传入 `{ homeDir: intent.homeDir, nodeBin: intent.runtimeBins.nodeBin, platform: intent.platform }`。

---

### 3.3 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等合并（`src/json-merge.mjs` & `src/install-core.mjs`）

在 `src/json-merge.mjs` 中为 `mergeFlatWhitelistedKeys`（及 `diagnoseWhitelistedDrift` 的 `flat` 模式）增加可选参数 `requiredProjectEnvironments`（不传时保持原行为 100% 兼容）：

1. **调用透传与诊断口径分离（`src/install-core.mjs`）**：
   - `runControlledJsonMerge` 在 `spec.type === 'flat-whitelisted-keys'` 分支中，显式向 `mergeFlatWhitelistedKeys` 传入 `{ filePath, requiredProjectEnvironments: spec.requiredProjectEnvironments }`。
   - `diagnoseWhitelistedDrift` 的选项新增 `includeRequiredProjectEnvironments = false`：
     - `resolvePullDiagnostics`（`--pull-from-home` 检查模板键漂移）保持默认 `false`：仅校验 30 个模板受管键与未归类键，**绝不**将 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 报告为模板漂移，保持与 `AGENTS.md` 和既有 `test/antigravity.test.mjs`、`test/external-skills.test.mjs` 口径一致；
     - `resolveStatusReport`（`--status` 状态检查）显式传入 `includeRequiredProjectEnvironments: true`，使 `--status` 准确感知本机 `settings.json` 是否已就位内置 `general` 条目且为字符串格式。
2. **解析与校验规则**：
   - 键不存在、`undefined` 或空白字符串（`typeof raw === 'string' && raw.trim() === ''`）：视为空数组 `[]`，且标记需要写入（`needsRewrite = true`）。
   - 非空字符串：以 `JSON.parse` 解析；若语法错误或解析结果不是数组 → 抛 `ConfigMergeError`（退出码 `3`，错误文案仅含文件路径与结构错误类型，**绝不回显原始值**）。
   - 原始 JS 数组：兼容接受为现有条目数组，同时标记 `needsRewrite = true`（合并后统一序列化为标准 JSON 字符串，与 `claude-mem` 官方格式及历史提交 `7567b57` 对齐）。
   - 非字符串非数组（例如 plain object、number、boolean、null）：抛 `ConfigMergeError`（退出码 `3`），拒绝静默覆写损坏结构。
   - 校验数组内每个元素均为 plain object，否则抛 `ConfigMergeError`（退出码 `3`）。
3. **按项幂等合并规则（针对每条 `required` 环境项，当前为 `general`）**：
   - 按 `item.name === required.name` 查找匹配索引集合 `matchingIndices`：
     - **0 命中**：原样保留全部现有条目，在末尾追加 `structuredClone(required)`，标记 `needsRewrite = true`。
     - **≥2 命中**：存在同名重复条目，抛 `ConfigMergeError`（退出码 `3`）交人工合并，不静默丢弃。
     - **1 命中**：保留该条目的全部其他自定义字段、其他 `patterns` 和其他 `inherit` 项：
       - `patterns` 处理：若 `item.patterns === undefined`，初始化为 `[]` 并标记 `needsRewrite = true`；若已存在但非数组，抛 `ConfigMergeError`（退出码 `3`）；逐项检查 `required.patterns`，缺失则追加并标记 `needsRewrite = true`。
       - `inherit` 处理：若 `item.inherit === undefined`，初始化为 `[]` 并标记 `needsRewrite = true`；若已存在但非数组，抛 `ConfigMergeError`（退出码 `3`）；逐项检查 `required.inherit`，缺失则追加并标记 `needsRewrite = true`。
4. **格式幂等性与写回**：
   - 若本机原值本身就是 `string`（合法 plain-object 数组 JSON），且上述检查未触发 `needsRewrite`，则**原样保留原字符串**（不比较缩进空白与键序，`changed = false`，不产生冗余备份）。
   - 仅当 `needsRewrite === true` 时，以 `JSON.stringify(mergedArray)` 写回 `target.CLAUDE_MEM_PROJECT_ENVIRONMENTS`，并将 `'CLAUDE_MEM_PROJECT_ENVIRONMENTS'` 记入 `changedKeys`。
   - `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 仍保留在 `CLAUDE_MEM_EXCLUDED_KEYS` 中，避免被报为 `unknownKeys`；`antigravity/claude-mem/settings.template.json` 仍保持 30 个受管键不变，不存储该键。

---

### 3.4 Windows `bun.cmd` 解引用、跨平台加固与待同步脚本收敛

1. **`src/install.mjs` 的 `detectRuntimeBins()`**：
   - 在 `win32` 下，当 `PATH` 探测命中 `<dir>\bun.cmd` 时，优先检查同级 `<dir>\node_modules\bun\bin\bun.exe` 是否存在；存在则返回该 `bun.exe` 绝对路径，避开 Node 22 无 shell `spawnSync` `.cmd` 抛 `EINVAL` 与多余 `cmd.exe` 开销。
   - 显式传入 `--bun-bin` 时保持尊重用户指定路径，不擅自改写。
2. **`antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs`**（仓库与本机同步）：
   - 收敛两处防御细节：从 `SELF_NOISE_MARKERS` 动态转义拼装 `SELF_NOISE_HEAD_RE`（消除双写漂移）；`resolveChildTimeoutMs` 条件改为 `raw >= 1`（避免 `(0, 1)` 小数向下取整为 `0` 变成无超时）。
   - 新增可测导出函数 `resolveChildInvocation(runtimePath, childArgs, { platform, existsSync, env })`，返回 `{ file, args, options }`：
     - `win32` 下若 `runtimePath` 匹配 `/bun\.cmd$/i` 且同级 `node_modules\bun\bin\bun.exe` 存在，直接返回 `{ file: bunExe, args: childArgs, options: {} }`；
     - `win32` 下若 `runtimePath` 仍匹配 `/\.(?:cmd|bat)$/i`，构造安全的 `cmd.exe` 调用：
       - 若 `runtimePath` 或任一参数含 `\r`、`\n` 或 `\0`，直接抛出错误交由外层 fail-open 收口（返回 `{}` 与退出码 `0`）；
       - 每个 token 按 `cmd.exe /c` 命令行解析规则安全引用：先将内部 `"` 替换为 `""`、将 `%` 替换为 `"^%"`（闭合引号 + `^%` + 重开引号，保留字面 `%` 并阻止 `%VAR%` 环境变量展开），再以双引号包裹各 token，整条命令外层再包裹一对双引号 `""<exe>" "<arg1>" ..."`；
       - 返回 `{ file: env?.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', wrappedCmdLine], options: { windowsVerbatimArguments: true } }`，避免 Node 22 `spawnSync` 抛 `EINVAL` 或对参数二次转义。
     - 其余情况返回 `{ file: runtimePath, args: childArgs, options: {} }`。
3. **`antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs`**（仓库与本机同步）：
   - 清除所有本机用户名与固定盘符路径，改用通用测试夹具路径与按环境动态探测可用 `bun`（缺失时跳过 Bun 子分支）；
   - 新增单测覆盖 `resolveChildTimeoutMs` 小数边界、Windows `bun.cmd` 同级 `bun.exe` 解引用，以及在 Windows 平台上通过含空格临时目录中的真实 `.cmd` 文件验证 `windowsVerbatimArguments: true` 端到端转发（含带 `%` 参数原样传递且不触发环境变量展开）。
4. **`antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs`**（仓库与本机同步）：
   - 扩展 `resolveAgentApiCommand(env, { batPath, posixBinPath, existsSync, platform = process.platform })` 的 `darwin` / 非 Windows 精简 `PATH` 兼容，同时完整保留既有 `batPath` 注入接口：
     - 在 `ANTIGRAVITY_AGENTAPI_EXE` 未命中后，当显式传入 `batPath` 或 `platform === 'win32'` 时，继续走 `agentapi.bat` 解析逻辑；
     - 否则（非 Windows 且未显式传 `batPath`），探测 `posixBinPath || path.join(appDataDir, 'bin', 'agentapi')`（存在即返回该绝对路径），最后回退 `'agentapi'`。
5. **`antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs`**（仓库与本机同步）：
   - 移除硬编码的本机会话 UUID，改为 `const FALLBACK_CONVERSATION_ID = (process.env.DISTILL_FALLBACK_CONVERSATION_ID || '').trim();`。本机运行态目录的 `scheduler-state.json`（及 `events/`）已持久化既有会话 ID，复用不受影响；新机首次运行时无旧 ID，自动调用 `agentapi new-conversation` 创建并落盘。
   - 修正 `isSameModulePath(a, b, platform)`：内部使用 `const pathApi = platform === 'win32' ? path.win32 : path.posix;` 解析路径，确保 macOS 与 Windows 双平台路径比对与测试夹具语义一致。
6. **`antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs`**（仓库与本机同步）：
   - 将末尾路径大小写测试夹具中的本机用户名替换为通用占位名 `alice`；
   - 为既有 `batPath` 用例显式补传 `platform: 'win32'`，并补充未传 `platform` 仅传 `batPath` 的向后兼容断言、无默认 `FALLBACK_CONVERSATION_ID` 时 `resolveInitialConversationId` 返回空串、`resolveAgentApiCommand` 在 `darwin` 下命中 `bin/agentapi`、`isSameModulePath` 在 `darwin` 与 `win32` 下的跨平台解析单测。

---

### 3.5 验证脚本、CI 工作流、测试套件与文档同步

1. **`package.json`**：
   - `scripts.check` 补充语法检查：`src/errors.mjs`、`antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs`、`antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs`、`antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs`（总计 31 个受检脚本）。
   - `scripts.test` 补充运行：`antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs`、`antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs`（总计 16 个测试文件）。
2. **`scripts/verify-restore.mjs`**：
   - 校验 `~/.claude-mem/scripts/antigravity-hook-wrapper.mjs` 与 `~/.claude-mem/workspaces/general/.claude-mem-project` 存在；
   - 校验 `~/.gemini/config/sidecars/claude-mem-personal-distill/` 下 `sidecar.json`、`prompt.md`、`scheduler-lib.mjs`、`scheduler.mjs` 存在，且 `sidecar.json` 与 `prompt.md` 无残留 `{{...}}` 占位符；
   - 校验 `~/.gemini/config/hooks.json` 的 `claude-mem` 钩子命令包含 `antigravity-hook-wrapper.mjs` 且无残留占位符；
   - 校验 `~/.claude-mem/settings.json` 的 `CLAUDE_MEM_PROJECT_ENVIRONMENTS`：必须为非空 JSON 字符串且解析为 plain-object 数组，包含 `name === 'general'`（其 `patterns` 含 `~/.claude-mem/workspaces/general/**` 且 `inherit` 含 `personal`）；当 `expectPreservedConfig` 为真时，额外断言 `parsed.some((item) => isPlainObject(item) && typeof item.name === 'string' && item.name !== 'general')`（确认原有业务项目条目已完整保留）。
3. **双平台 CI 工作流（`.github/workflows/restore-macos.yml`、`.github/workflows/restore-windows.yml`）**：
   - 将两份工作流中老机升级夹具的 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 从旧 plain object（`{ demo: ... }`）更新为合法 JSON 字符串数组（如 `'[{"name":"demo","patterns":["**/demo/**"],"inherit":["personal"]}]'`），与新合并及校验契约对齐。
4. **测试套件更新**：
   - `test/placeholders.test.mjs`：覆盖 `hooks.json` 新 wrapper 形态渲染/脱敏、缺 `nodeBin`/`bunBin` 抛 `ConfigMergeError` 与旧形态兼容、`sidecar.json` `command` 字段双向处理与非 node 命令保护、`sidecar-prompt`（`prompt.md`）跨平台含空格/Volta 路径往返零 diff。
   - `test/json-merge.test.mjs`：覆盖 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 空机写入、老机保留业务条目并追加 `general`、已有 `general` 含任意合法空白格式时幂等零改动、已有 `general` 缺 `patterns`/`inherit` 键或部分缺项时补齐、JS 数组规范化为 JSON 字符串、重复 `general`/非法 JSON/plain object 抛退出码 3 且不泄露原文，以及 `diagnoseWhitelistedDrift` 的 `includeRequiredProjectEnvironments: false/true` 双口径行为。
   - `test/antigravity.test.mjs`：更新老机 `settings.json` 夹具为合法 JSON 字符串数组并断言业务条目与 `general` 并存；验证 `--pull-from-home` 不将 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 误报为模板漂移；覆盖 `detectRuntimeBins` 在 Windows 下将 `bun.cmd` 解引用为 `node_modules\bun\bin\bun.exe`；验证全量 `restore` → `--status` 全项 `in-sync` → `--pull-from-home` 逐字节零 diff 往返。
   - `test/external-skills.test.mjs`：更新 `buildAntigravityEntries` 条目数断言（`restore: 22`、`pull: 19`、`status: 22`），保持第 659–665 行默认模板漂移诊断 `differs === false`，并补充 `includeRequiredProjectEnvironments: true` 时检出缺 `general` 的断言。
   - `test/install.test.mjs`：增强全仓库静态可移植性门禁，采用通用模式校验（不在代码或测试中明文写入本机用户名或真实会话 UUID）：
     - 非 `.test.mjs` 文件禁止正反斜杠 Windows 用户目录路径（`/[A-Za-z]:[\\/]Users[\\/]/i`）；
     - `antigravity/sidecars/` 与 `antigravity/claude-mem/` 下的非测试文件禁止硬编码 UUID v4 字面量（`/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i`）与非空硬编码 `FALLBACK_CONVERSATION_ID`（`/FALLBACK_CONVERSATION_ID\s*=\s*['"][^'"]+['"]/`）。
   - `test/verify-restore.test.mjs`：替换旧第 404–417 行的 plain object 兼容用例，改为验证「合法 JSON 字符串数组含 `general` + 业务项通过」与「plain object / 原始数组 / 缺 `general` / 缺业务项（保留态下）被拦截」，并补充新受管脚本、`prompt.md` 与锚点文件缺失或残留占位符的拦截用例。
5. **文档同步**：
   - `AGENTS.md`：更新三层同步矩阵（新增 7 个受管文件）、`settings.json` 合并边界说明（写明仅按项幂等确保内置 `general` 条目存在、绝不回拉本机业务映射）与 `npm run check` 脚本/测试计数（31 脚本 + 16 测试文件）。
   - `docs/RESTORE.md` & `README.md`：更新受管文件清单、占位符表（`{{NODE_BIN}}` 扩展到 `hooks.json`、`sidecar.json`、`prompt.md`）、`settings.json` 合并规则及新机补全说明。

---

## 4. 验收标准与本机对齐步骤

1. 在仓库根目录执行 `npm run check`，31 个脚本语法检查与 16 个测试文件（含静态可移植性门禁）全部通过，零失败。
2. 在隔离临时目录分别对「空机（`antigravity` / `all`）」和「含业务项目映射的老机」执行 `node install.mjs` 并运行 `scripts/verify-restore.mjs`，全部退出码 `0`。
3. 对本机执行 `node install.mjs --target antigravity --dry-run` 确认变更计划无意外覆盖，再执行 `node install.mjs --target antigravity` 将脱敏可移植版同步回本机：
   - 核验本机 `~/.claude-mem/settings.json` 的 API Key、设备 ID 与 `general` 映射完好（不回显任何敏感值）；
   - 运行 `node install.mjs --status --target antigravity`，所有 `shared` 与 `antigravity` 受管项均为 `in-sync`；
   - 运行本机实测：通过 Node `spawnSync(cmd, { shell: true })` 实测新渲染的 `hooks.json` 命令（`SessionStart` 与 `PostToolUse`）返回退出码 `0` 与合法 JSON，并在 Antigravity 宿主真实触发一次工具调用确认 `claude-mem` 当日日志正常入队且零 `invalid_cwd`；运行 `scheduler.mjs --check-once` 确认仍能通过 `scheduler-state.json` 读取到已持久化的原会话 ID 且 `exit 0`。
4. 仓库保持未提交状态（不执行 `git commit` / `git push`），同时向用户清晰展示 `git status` 与改动汇总。
