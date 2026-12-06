# Antigravity claude-mem 无项目转发与定时补发 Sidecar 实施计划

> **For agentic workers:** 必须按 Task 顺序执行本计划（支持 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans`；按全局规则，两种方式均须维护当前 Plan 专属 SDD workspace 并执行逐 Task 代码审查门禁，完成后再做整分支终审）。使用复选框（`- [ ]`）跟踪进度。本次任务用户已明确要求**暂不自动 `git commit` / `git push`**，各 Task 完成后以测试与 diff 核验替代提交步骤。

**Goal:** 将本机 `claude-mem` 无项目 Hook 转发链路与 `claude-mem-personal-distill` 错过补发 Sidecar 套件纳入 `global-claude-settings` 跨平台可移植还原资料，补齐安装器双向占位符、按项幂等环境合并、Windows `bun.cmd` 解引用、CI 与校验门禁，并将脱敏可移植版本同步回本机实现全项 `in-sync`。

**Architecture:** 延续零第三方运行时依赖的纯 Node ESM 两阶段架构——抽离无内部依赖的 `src/errors.mjs` 消除模块环路；在纯函数层（`src/placeholders.mjs`、`src/json-merge.mjs`、`src/targets/antigravity.mjs`、`src/install-core.mjs`）扩展双向占位符、7 项显式单文件受管条目与 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等合并；在薄 IO 层（`src/install.mjs`）增加 Windows `bun.cmd` → `bun.exe` 解引用；同步收敛两套运行脚本的跨平台边界、门禁测试、双平台 CI 与文档。

**Tech Stack:** Node.js 22+ ESM（仅 `node:*` 内置模块）、`node:test` + `node:assert/strict`、GitHub Actions（`macos-latest` + `windows-latest`）。

**Spec:** `docs/superpowers/specs/2026-12-06-claude-mem-hook-wrapper-and-catchup-sidecar-design.md`

## Global Constraints

- 零第三方运行时依赖，全部核心代码与脚本使用 Node ESM（仅 `node:*` 内置模块）。
- 仅支持 `darwin` 与 `win32` 平台；退出码契约：`0`（成功）、`2`（`CliUsageError`，零写入）、`3`（`ConfigMergeError` / `LegacyMigrationError`，零写入）。
- 不修改第三方插件缓存目录 `~/.claude/plugins/marketplaces/thedotmack/`；不触碰无关的 `codex/config.toml` 与未跟踪目录 `benliu-build/`；不自动执行 `git commit` / `git push`。
- 仓库可恢复载荷（`codex/`、`antigravity/`、`shared/`）与文档中禁止出现本机用户名路径、密钥、设备 UUID 或真实会话 UUID；`restore -> --pull-from-home` 须满足逐字节零 diff 往返。
- 面向用户文档、日志、报错与测试描述使用简体中文，注释与文档遵循 `shuorenhua` `minimal` 原则。
- 所有人工代码、配置与文档修改使用原生编辑工具。

## Review Focus

1. **`hooks.json` 占位符缺参边界与新旧形态双兼容**：模板含 `{{NODE_BIN}}` / `{{BUN_BIN}}` / `{{HOME}}` 但对应入参缺失或空白时须抛 `ConfigMergeError`（退出码 `3`），旧直连形态未传 `nodeBin` 仍保持兼容；由 **Task 1** 锁定。
2. **`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 双口径分离与格式幂等**：`--pull-from-home` 模板漂移诊断不得误报该键，`--status` 准确检出缺 `general` 或非字符串形态；合法 JSON 字符串且已含必需项时不因缩进/空白重写；非法结构（plain object / 非数组 / 重复 `general`）返回退出码 `3` 且错误信息绝不泄露原文；由 **Task 2 / Task 4** 锁定。
3. **Windows `cmd /d /s /c` 百分号与引号转义及 `bun.cmd` 解引用**：`resolveChildInvocation` 须对 `.cmd`/`.bat` 启用 `windowsVerbatimArguments: true`，按先 `"`→`""` 后 `%`→`"^%"` 转义并外包双引号，防止破坏含 `%` 路径或触发 `%VAR%` 注入展开；由 **Task 3** Windows 真实临时 `.cmd` 端到端单测锁定。
4. **`resolveAgentApiCommand` 与 `isSameModulePath` 在 `restore-macos` CI 下的跨平台兼容**：显式传入 `batPath` 且未传 `platform` 时须保持向后兼容，非 Windows 未传 `batPath` 时探测 `bin/agentapi`，`isSameModulePath` 按 `platform` 选 `path.win32` / `path.posix`；由 **Task 3** 单测锁定。
5. **全仓库静态脱敏门禁与双平台 CI 夹具同步**：`.github/workflows/restore-{macos,windows}.yml`、`test/external-skills.test.mjs`、`test/verify-restore.test.mjs` 与 `scripts/verify-restore.mjs` 须同步更新，且全仓库非测试载荷零本机用户名路径与硬编码 UUID v4 残留；由 **Task 4** 锁定。

---

## File Structure

| 文件路径 | 职责与边界 | 所属 Task |
| --- | --- | --- |
| `src/errors.mjs` | 独立无内部依赖错误类模块（`ConfigMergeError`、`LegacyMigrationError`），消除模块循环依赖 | Task 1 |
| `src/placeholders.mjs`、`test/placeholders.test.mjs` | 扩展 `hooks.json` wrapper 双向占位符、缺参校验、`sidecar.json` `command` 字段双向处理与 `isSidecarNodeCommand`、新增 `renderSidecarPrompt` / `desanitizeSidecarPrompt` | Task 1 |
| `src/json-merge.mjs`、`test/json-merge.test.mjs` | Task 1 改为从 `src/errors.mjs` 导入并 re-export 错误类；Task 2 扩展 `mergeFlatWhitelistedKeys`（`requiredProjectEnvironments` 按项幂等合并）与 `diagnoseWhitelistedDrift`（`includeRequiredProjectEnvironments` 双口径） | Task 1 / Task 2 |
| `antigravity/claude-mem/scripts/antigravity-hook-wrapper.{mjs,test.mjs}`、`antigravity/claude-mem/workspaces/general/.claude-mem-project` | 无项目转发脚本（含 `.cmd` 安全调用与防御细节）、脱敏跨平台测试与 0 字节锚点标记 | Task 3 |
| `antigravity/sidecars/claude-mem-personal-distill/{sidecar.json,prompt.md,scheduler-lib.mjs,scheduler.mjs,scheduler.test.mjs}` | 补发定时任务 5 件套：模板化 `sidecar.json` / `prompt.md`、跨平台 `scheduler-lib.mjs` / `scheduler.mjs`（零硬编码 UUID）与脱敏测试 | Task 3 |
| `antigravity/hooks.json`、`src/targets/antigravity.mjs`、`src/install-core.mjs`、`src/install.mjs` | 切换 `hooks.json` 至 wrapper + `{{NODE_BIN}}` 模板并与 `install-core.mjs` 传 `nodeBin` 成对落地；注册 7 项新受管条目与 `REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS`；接线 `sidecar-prompt`、`requiredProjectEnvironments` 与 Windows `bun.cmd` 解引用 | Task 4 |
| `scripts/verify-restore.mjs`、`package.json`、`.github/workflows/restore-{macos,windows}.yml`、`test/{antigravity,external-skills,install,verify-restore}.test.mjs` | 扩展校验脚本、31 脚本 + 16 测试门禁、双平台 CI 老机夹具更新、全仓库通用模式脱敏门禁与端到端回归测试 | Task 4 |
| `AGENTS.md`、`docs/RESTORE.md`、`README.md` | 同步三层矩阵、占位符表、合并边界与门禁计数文档，并执行本机对齐与实盘验收 | Task 5 |

---

### Task 1: 抽离错误模块并扩展双向占位符协议

**Files:**
- Create: `src/errors.mjs`
- Modify: `src/json-merge.mjs:1-22`
- Modify: `src/placeholders.mjs:1-521`
- Test: `test/placeholders.test.mjs`

**Interfaces:**
- Consumes: `src/placeholders.mjs` 既有工具函数（`toPosixPath`、`normalizePlatformPath`、`desanitizeHomeText`、`renderSidecarArgString`、`desanitizeSidecarText`、`extractTrailingExecutableCandidate`）。
- Produces:
  - `src/errors.mjs`: `export class ConfigMergeError extends Error`（`exitCode = 3`）、`export class LegacyMigrationError extends Error`（`exitCode = 3`）
  - `src/json-merge.mjs`: 保持原有 `export { ConfigMergeError, LegacyMigrationError }`
  - `src/placeholders.mjs`:
    - `renderAntigravityHooksEntry(templateEntry, { homeDir, nodeBin, bunBin, platform })`（支持 `{{NODE_BIN}}`、`{{BUN_BIN}}`、`{{HOME}}`，缺所需入参抛 `ConfigMergeError`）
    - `desanitizeAntigravityHooksEntry(homeEntry, { homeDir, platform })`（优先匹配 wrapper + worker 形态并兼容旧直连形态）
    - `renderSidecarConfig(templateObj, { homeDir, nodeBin, platform })`（新增 `command` 平台路径规范化渲染）
    - `desanitizeSidecarConfig(homeObj, { homeDir, nodeBin, platform })`（通过 `isSidecarNodeCommand` 保护非 node 命令不误改、不污染候选）
    - `renderSidecarPrompt(templateText, { homeDir, nodeBin, platform })`
    - `desanitizeSidecarPrompt(homeText, { homeDir, nodeBin, platform })`

- [ ] **Step 1: 在 `test/placeholders.test.mjs` 新增失败测试用例**
  覆盖以下 4 组行为并断言 Spec 精确值：
  1. `hooks.json` 新 wrapper 形态（`win32` 含空格 `nodeBin`/`bunBin`/`homeDir` 纯反斜杠双引号、`darwin` Volta 路径、裸 `node` 命令脱敏升级），以及模板含 `{{NODE_BIN}}` 缺/空白 `nodeBin`、含 `{{BUN_BIN}}` 缺/空白 `bunBin` 或含 `{{HOME}}` 缺/空白 `homeDir` 时均抛出 `ConfigMergeError`（`exitCode === 3`），同时保留旧无 `{{NODE_BIN}}` 形态不传 `nodeBin` 的兼容；
  2. `sidecar.json` `command: "{{NODE_BIN}}"` 在 `win32`/`darwin` 正向渲染（纯反斜杠/纯正斜杠）与反向脱敏（裸 `node`、`node.exe`、绝对路径及与 `nodeBin` 规范化等价），并断言非 node 命令（如 `/Users/alice/bin/custom-runner`）不被替换成 `{{NODE_BIN}}` 且不污染 `args`/`access_grants` 中的同路径文本；
  3. `renderSidecarPrompt` / `desanitizeSidecarPrompt` 在 `darwin` Volta（`nodeBin` 位于 `homeDir` 内）与 `win32` 含空格 `node.exe` + 含空格 `homeDir` 下均往返零 diff；
  4. `src/errors.mjs` 独立导出 `ConfigMergeError` / `LegacyMigrationError` 与 `src/json-merge.mjs` 同引用（`===`）。

- [ ] **Step 2: 运行测试确认新用例按预期失败**
  Run: `node --test test/placeholders.test.mjs`
  Expected: FAIL（`src/errors.mjs` 或 `renderSidecarPrompt` 未定义 / 新断言未通过）。

- [ ] **Step 3: 创建 `src/errors.mjs` 并在 `src/json-merge.mjs` 改为导入并 re-export**
  在 `src/errors.mjs` 定义并导出 `ConfigMergeError` 与 `LegacyMigrationError`（零内部依赖）；`src/json-merge.mjs` 顶部改为 `import { ConfigMergeError, LegacyMigrationError } from './errors.mjs'; export { ConfigMergeError, LegacyMigrationError };`。

- [ ] **Step 4: 更新 `src/placeholders.mjs` 实现全部扩展接口**
  - 导入 `ConfigMergeError` from `./errors.mjs`，新增 `WRAPPER_SCRIPT_SUFFIX = '/.claude-mem/scripts/antigravity-hook-wrapper.mjs'`。
  - `renderHookCommand(command, { homeDir, nodeBin, bunBin, platform })`：
    - 裸占位符与引号正则同时覆盖 `{{NODE_BIN}}`、`{{BUN_BIN}}`、`{{HOME}}`；
    - 对命令中实际出现的占位符校验对应入参为非空字符串，否则抛 `ConfigMergeError`；
    - 替换后经 `normalizePlatformPath(platform, ...)` 并双引号包裹。
  - `desanitizeHookCommand(command, { homeDir, platform })`：
    - 第一分支优先匹配 `<nodeToken> <wrapperPath> <bunToken> <workerPath><rest>`，还原为 `"{{NODE_BIN}}" "{{HOME}}${WRAPPER_SCRIPT_SUFFIX}" "{{BUN_BIN}}" "{{HOME}}${WORKER_SCRIPT_SUFFIX}"${desanitizedRest}`；
    - 保留原第二分支（直连 `worker-service.cjs`）与通用兜底分支。
  - 抽取 `isSidecarNodeCommand(rawCommand, { nodeBin, platform })`：去外层引号与空白后，满足 `isBareNodeCommand`、`isNodeExecutableName` 或与 `nodeBin` 跨平台规范化等价（`stripTrailingSeparators(toPosixPath(...))`，`win32` 忽略大小写）。
  - `renderSidecarConfig` 渲染 `clone.command`（命中 `{{NODE_BIN}}` / `{{HOME}}` 时按 `normalizePlatformPath` 替换）；`collectSidecarNodeCandidates` 与 `desanitizeSidecarConfig` 仅在 `isSidecarNodeCommand` 为真时收集或还原 `command` 为 `'{{NODE_BIN}}'`，否则仅对 `command` 执行 `desanitizeHomeText`。
  - 导出 `renderSidecarPrompt(templateText, { homeDir, nodeBin, platform })` 与 `desanitizeSidecarPrompt(homeText, { homeDir, nodeBin, platform })`，复用 `renderSidecarArgString`、`extractTrailingExecutableCandidate` 与 `desanitizeSidecarText(..., { isArgText: true })`。

- [ ] **Step 5: 运行验证确认通过且不破坏现有 JSON 合并测试**
  Run: `node --check src/errors.mjs && node --check src/placeholders.mjs && node --check src/json-merge.mjs && node --test test/placeholders.test.mjs test/json-merge.test.mjs`
  Expected: PASS（0 fail）。

---

### Task 2: 实现 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等合并与双口径漂移诊断

**Files:**
- Modify: `src/json-merge.mjs:173-201, 322-423`
- Test: `test/json-merge.test.mjs`

**Interfaces:**
- Consumes: `src/errors.mjs` 的 `ConfigMergeError`。
- Produces:
  - `mergeFlatWhitelistedKeys(existingRaw, templateObj, managedKeys, { filePath, requiredProjectEnvironments })` → `{ changed, changedKeys, content }`
  - `diagnoseWhitelistedDrift(existingRaw, templateObj, spec, { filePath, includeRequiredProjectEnvironments = false })` → `{ differs, changedKeys, unknownKeys }`

- [ ] **Step 1: 在 `test/json-merge.test.mjs` 新增失败测试用例**
  覆盖以下全部边界并断言精确结果：
  1. 空机 / 缺失键 / 空白字符串：写入 `JSON.stringify([general])`，`changedKeys` 含 `'CLAUDE_MEM_PROJECT_ENVIRONMENTS'`；
  2. 老机已有业务项目 JSON 字符串数组（如 `'[{"name":"projA","patterns":["**/projA/**"],"inherit":["personal"]}]'`）：原样保留 `projA` 并追加 `general`，序列化为 JSON 字符串；
  3. 老机已有含自定义缩进/换行的合法 JSON 字符串且已包含 `general`（含必需 `patterns` 与 `inherit`）：`changed === false` 且原字符串逐字符不变（不因空白微调重写）；
  4. 老机已有 `name: "general"` 条目且含额外自定义字段/pattern/inherit，但缺少 `patterns` 字段或缺少 `inherit` 字段或缺少必需项：保留原自定义项，初始化缺失数组并仅补齐缺失必需项；
  5. 老机原值为原始 JS 数组：兼容合并并规范化写回为 JSON 字符串（`changed === true`）；
  6. 异常拦截（均抛 `ConfigMergeError`、`exitCode === 3` 且错误文案绝不回显原始值或密钥）：非法 JSON 字符串、解析为非数组、非字符串非数组（plain object / number / null）、数组含非对象元素、重复 `name: "general"`、`general.patterns` 或 `general.inherit` 为非数组；
  7. `diagnoseWhitelistedDrift` 双口径：`includeRequiredProjectEnvironments: false`（默认）不报告缺失 `general`；`includeRequiredProjectEnvironments: true` 在缺失 `general`、缺少必需 `patterns`/`inherit` 或原值为 JS 数组时将 `'CLAUDE_MEM_PROJECT_ENVIRONMENTS'` 记入 `changedKeys`（不泄露任何条目内容），就位合法 JSON 字符串时返回 `differs: false`。

- [ ] **Step 2: 运行测试确认新用例按预期失败**
  Run: `node --test test/json-merge.test.mjs`
  Expected: FAIL（`requiredProjectEnvironments` 尚未处理）。

- [ ] **Step 3: 在 `src/json-merge.mjs` 实现内部辅助函数并接入 `mergeFlatWhitelistedKeys` 与 `diagnoseWhitelistedDrift`**
  - 抽取内部纯函数 `evaluateRequiredProjectEnvironments(targetObj, requiredEnvs, filePath)`：按 Spec §3.3 规则完成解析、校验、按 `name` 查找匹配（0 追加 / 1 补齐缺失 `patterns`/`inherit` / ≥2 抛 `ConfigMergeError`）、格式幂等判断与序列化，返回 `{ changed, serialized }`。
  - 在 `mergeFlatWhitelistedKeys` 末尾：当 `Array.isArray(requiredProjectEnvironments) && requiredProjectEnvironments.length > 0` 时调用该函数，若 `changed` 为真则写入 `target.CLAUDE_MEM_PROJECT_ENVIRONMENTS = serialized` 并将 `'CLAUDE_MEM_PROJECT_ENVIRONMENTS'` 记入 `changedKeys`。
  - 在 `diagnoseWhitelistedDrift` 的 `flat` 分支：仅当 `includeRequiredProjectEnvironments === true` 且 `Array.isArray(spec.requiredProjectEnvironments) && spec.requiredProjectEnvironments.length > 0` 时调用该函数，若 `changed` 为真则将 `'CLAUDE_MEM_PROJECT_ENVIRONMENTS'` 记入 `changedKeys`。

- [ ] **Step 4: 运行测试验证通过**
  Run: `node --check src/json-merge.mjs && node --test test/json-merge.test.mjs`
  Expected: PASS（0 fail）。

---

### Task 3: 落地可移植 Antigravity 载荷与跨平台脚本加固

**Files:**
- Create: `antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs`
- Create: `antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs`
- Create: `antigravity/claude-mem/workspaces/general/.claude-mem-project`
- Modify: `antigravity/sidecars/claude-mem-personal-distill/sidecar.json`
- Create: `antigravity/sidecars/claude-mem-personal-distill/prompt.md`
- Create: `antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs`
- Create: `antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs`
- Create: `antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs`

**Interfaces:**
- Consumes: 本机已通过验证的 `antigravity-hook-wrapper.mjs` 与 `claude-mem-personal-distill` 定时补发脚本作为源素材，按 Spec §3.2、§3.4 脱敏并补齐跨平台边界。
- Produces:
  - `antigravity-hook-wrapper.mjs`: 导出 `DEFAULT_FALLBACK_CWD`、`SELF_NOISE_MARKERS`、`isSelfNoiseUserContent`、`shouldSkipSelfNoise`、`normalizeHookPayload`、`ensureAnchorDirectory`、`processRawHookInput`、`sanitizeHookStdout`、`resolveChildTimeoutMs`、`resolveChildInvocation`
  - `scheduler-lib.mjs`: `resolveAgentApiCommand(env, { batPath, posixBinPath, existsSync, platform = process.platform })`
  - `scheduler.mjs`: 零硬编码 UUID（`FALLBACK_CONVERSATION_ID = (process.env.DISTILL_FALLBACK_CONVERSATION_ID || '').trim()`），`isSameModulePath(a, b, platform)` 按 `platform` 选用 `path.win32` / `path.posix`
  - 模板载荷：`antigravity/sidecars/claude-mem-personal-distill/sidecar.json`、`antigravity/sidecars/claude-mem-personal-distill/prompt.md`、`antigravity/claude-mem/workspaces/general/.claude-mem-project`

- [ ] **Step 1: 创建 `antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs` 与 `antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs`（含新增跨平台与边界失败用例）**
  - **路径夹具约束**：`test/install.test.mjs` 的 `/Users/` 静态门禁扫描 `antigravity/` 下全部文件（含 `.test.mjs`）；两份测试中的 POSIX 路径夹具必须使用 `/opt/...` 或 `/tmp/...`，禁止出现 `/Users/` 字面量。
  - `antigravity-hook-wrapper.test.mjs`：清除全部本机用户名与固定盘符路径（`BUN_PATH` 按环境动态探测），新增测试断言：
    - `resolveChildTimeoutMs({ CLAUDE_MEM_WRAPPER_TIMEOUT_MS: '0.5' })` 返回默认 `28000`（不归零）；
    - `resolveChildInvocation` 在 `win32` 下将 `bun.cmd` 解引用为同级 `node_modules\bun\bin\bun.exe`（存在时返回 `options: {}`）；
    - `resolveChildInvocation` 在 `win32` 下对普通 `.cmd`/`.bat`：显式传入 `env: {}` 时返回 `{ file: 'cmd.exe', args: ['/d', '/s', '/c', wrappedCmdLine], options: { windowsVerbatimArguments: true } }`，显式传入 `env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }` 时优先返回 `env.ComSpec`，对含 `\r`/`\n`/`\0` 抛错；并在 Windows 平台用含空格临时目录的真实 `.cmd` 脚本验证含 `%USERNAME%` 与 `100%` 参数原样传递且不触发展开；
  - `scheduler.test.mjs`：将末尾路径大小写测试夹具中的个人用户名改为 `alice`，为既有 `batPath` 测试补传 `platform: 'win32'`，新增测试断言：
    - 仅传 `{ batPath }` 不传 `platform` 仍走 `.bat` 解析（向后兼容）；
    - `platform: 'darwin'` 下未传 `batPath` 时优先命中 `posixBinPath` / `path.join(appDataDir, 'bin', 'agentapi')`，不存在时回退 `'agentapi'`；
    - 未设置 `FALLBACK_CONVERSATION_ID` 且无历史状态/事件时 `resolveInitialConversationId` 返回 `''`；
    - `isSameModulePath` 在 `darwin`（大小写敏感）与 `win32`（忽略大小写、斜杠归一）均表现正确。

- [ ] **Step 2: 落地无项目转发脚本与锚点文件，并运行 wrapper 测试**
  - 创建 `antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs`（按 Spec §3.4 动态拼装 `SELF_NOISE_HEAD_RE`、`resolveChildTimeoutMs` `raw >= 1`、`resolveChildInvocation` 与 `runCli` 接入）；
  - 创建 0 字节 `antigravity/claude-mem/workspaces/general/.claude-mem-project`；
  - Run: `node --check antigravity/claude-mem/scripts/antigravity-hook-wrapper.mjs && node --test antigravity/claude-mem/scripts/antigravity-hook-wrapper.test.mjs`
  - Expected: PASS（0 fail）。

- [ ] **Step 3: 落地补发 Sidecar 5 件套并运行 scheduler 测试**
  - 更新 `antigravity/sidecars/claude-mem-personal-distill/sidecar.json`（`"command": "{{NODE_BIN}}"`, `"args": ["scheduler.mjs"]`, `"env": { "DISTILL_MODEL": "gemini-4-neon-xhigh" }`, 保留 `{{NODE_BIN}}` / `{{HOME}}` 的 `access_grants` 与新 `description`）；
  - 创建 `antigravity/sidecars/claude-mem-personal-distill/prompt.md`（使用 `{{NODE_BIN}}` 与 `{{HOME}}` 占位符，与原模板路径规范一致）；
  - 创建 `antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs`（扩展 `resolveAgentApiCommand(env, { batPath, posixBinPath, existsSync, platform = process.platform })`）；
  - 创建 `antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs`（移除硬编码本机会话 UUID，修正 `isSameModulePath` 跨平台解析）。
  - Run: `node --check antigravity/sidecars/claude-mem-personal-distill/scheduler-lib.mjs && node --check antigravity/sidecars/claude-mem-personal-distill/scheduler.mjs && node --test antigravity/sidecars/claude-mem-personal-distill/scheduler.test.mjs`
  - Expected: PASS（0 fail）。

---

### Task 4: 接入安装器编排、验证脚本、双平台 CI 与全量测试门禁

**Files:**
- Modify: `antigravity/hooks.json`
- Modify: `src/targets/antigravity.mjs`
- Modify: `src/install-core.mjs:1-16, 391-530, 930-999`
- Modify: `src/install.mjs:100-135`
- Modify: `scripts/verify-restore.mjs:324-482`
- Modify: `package.json:14-15`
- Modify: `.github/workflows/restore-macos.yml:77-83`
- Modify: `.github/workflows/restore-windows.yml:93-99`
- Modify: `test/antigravity.test.mjs`
- Modify: `test/external-skills.test.mjs:616-740`
- Modify: `test/install.test.mjs:820-866`
- Modify: `test/verify-restore.test.mjs:250-440`

**Interfaces:**
- Consumes: Task 1（`src/errors.mjs`、`src/placeholders.mjs` 新接口）、Task 2（`src/json-merge.mjs` `requiredProjectEnvironments` 与双口径诊断）、Task 3（新增 7 个受管载荷与更新后的 `sidecar.json`）。
- Produces:
  - `antigravity/hooks.json`: 5 个 `claude-mem` 钩子切换为 `"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" <event>`
  - `src/targets/antigravity.mjs`: 导出 `REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS`，`buildAntigravityEntries` 返回 `restore: 22 / pull: 19 / status: 22` 项
  - `src/install.mjs`: `detectRuntimeBins` 在 `win32` 下将 `PATH` 中的 `bun.cmd` 解引用为同级 `node_modules\bun\bin\bun.exe`（存在时）
  - `package.json`: `scripts.check`（31 个脚本检查）与 `scripts.test`（16 个测试文件）
  - `scripts/verify-restore.mjs`: 覆盖新受管文件、占位符零残留、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` JSON 字符串数组含 `general` 及老机保留态含业务条目校验

- [ ] **Step 1: 成对更新 `antigravity/hooks.json`、`src/targets/antigravity.mjs`、`src/install-core.mjs`、`src/install.mjs`**
  - `antigravity/hooks.json`：更新 5 个 `claude-mem` 钩子命令为 `"{{NODE_BIN}}" "{{HOME}}/.claude-mem/scripts/antigravity-hook-wrapper.mjs" "{{BUN_BIN}}" "{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs" <event>`（与下方 `src/install-core.mjs` 传入 `nodeBin` 在同一 Step 成对落地，避免中间态断裂）。
  - `src/targets/antigravity.mjs`：导出 `REQUIRED_CLAUDE_MEM_PROJECT_ENVIRONMENTS` 并挂入 `CLAUDE_MEM_SETTINGS_MERGE_SPEC`；在 `buildAntigravityEntries` 中注册 Spec §3.1 的 7 个新受管文件条目（`prompt.md` 用 `sidecar-prompt`，其余 6 项用 `none`）。
  - `src/install-core.mjs`：
    - 导入 `renderSidecarPrompt`、`desanitizeSidecarPrompt`；
    - `renderFileByMode` / `desanitizeFileByMode` 增加 `case 'sidecar-prompt'`；
    - `runControlledJsonMerge` 在 `flat-whitelisted-keys` 分支透传 `requiredProjectEnvironments: spec.requiredProjectEnvironments`，在 `antigravity-hooks` 分支传入 `nodeBin: intent.runtimeBins.nodeBin`；
    - `resolvePullDiagnostics` 保持 `includeRequiredProjectEnvironments: false`（默认）；
    - `resolveStatusReport` 在 `flat-whitelisted-keys` 分支传入 `includeRequiredProjectEnvironments: true`。
  - `src/install.mjs`：`detectRuntimeBins` 在 `win32` 下通过 `probeExecutableInPath` 命中 `/bun\.cmd$/i` 且同级 `node_modules\bun\bin\bun.exe` 存在时，返回该 `bun.exe` 绝对路径。

- [ ] **Step 2: 更新 `scripts/verify-restore.mjs`、`package.json` 与双平台 CI 工作流**
  - `scripts/verify-restore.mjs`：按 Spec §3.5 第 2 项补齐 `antigravity-hook-wrapper.mjs`、`workspaces/general/.claude-mem-project`、`prompt.md`、`scheduler-lib.mjs`、`scheduler.mjs` 存在性与占位符检查、`hooks.json` 含 `antigravity-hook-wrapper.mjs` 检查，以及 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 必须为合法 JSON 字符串数组且含 `general`（`expectPreservedConfig` 时额外断言存在至少一条 `name !== 'general'` 的业务条目）。
  - `package.json`：更新 `scripts.check`（加入 `src/errors.mjs`、`antigravity-hook-wrapper.mjs`、`scheduler-lib.mjs`、`scheduler.mjs`，共 31 项）与 `scripts.test`（加入 `antigravity-hook-wrapper.test.mjs`、`scheduler.test.mjs`，共 16 文件）。
  - `.github/workflows/restore-macos.yml` & `.github/workflows/restore-windows.yml`：将老机升级夹具中的 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 更新为 `'[{"name":"demo","patterns":["**/demo/**"],"inherit":["personal"]}]'`。

- [ ] **Step 3: 更新全部 4 个受影响的仓库测试文件**
  - `test/antigravity.test.mjs`：更新老机 `settings.json` 夹具为合法 JSON 字符串数组并断言 `projA` 与 `general` 并存；验证 `--pull-from-home` 不误报 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 模板漂移；新增 Windows `detectRuntimeBins` 将 `bun.cmd` 解引用为同级 `bun.exe` 的测试；确认全量 `restore → --status → --pull-from-home` 零 diff 往返。
  - `test/external-skills.test.mjs`：更新 `buildAntigravityEntries` 计数断言为 `22 / 19 / 22`，保留第 659–665 行默认 `differs === false` 断言并补充 `includeRequiredProjectEnvironments: true` 检出缺 `general` 的断言。
  - `test/install.test.mjs`：在静态可移植性门禁中增加非 `.test.mjs` 禁止 `[A-Za-z]:[\\/]Users[\\/]`（正反斜杠）以及 `antigravity/sidecars/`、`antigravity/claude-mem/` 非测试文件禁止 UUID v4 字面量与非空 `FALLBACK_CONVERSATION_ID` 字面量。
  - `test/verify-restore.test.mjs`：更新老机夹具，替换原第 404–417 行旧 plain object 兼容用例为新校验契约用例（合法 JSON 字符串数组含 `general` + 业务项通过；plain object / 原始数组 / 缺 `general` / 保留态缺业务项被拦截），并补充 `prompt.md` / `antigravity-hook-wrapper.mjs` / 锚点文件缺失或占位符残留的拦截测试。

- [ ] **Step 4: 运行全量自动化门禁与隔离临时目录端到端验证**
  Run: `npm run check`
  Expected: 31 个脚本 `node --check` 与 16 个测试文件全绿（0 fail）。
  Run: 在隔离临时目录分别对「空机（`--target all` / `--target antigravity`）」与「含业务项目映射的老机」执行 `node install.mjs` 并跑 `scripts/verify-restore.mjs` 与 `node install.mjs --status`
  Expected: `verify-restore.mjs` 均退出码 `0`，空机 `--status` 全项 `in-sync`。

---

### Task 5: 同步文档并执行本机对齐与实盘验收

**Files:**
- Modify: `AGENTS.md`
- Modify: `docs/RESTORE.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: Task 1–4 全部已验证通过的仓库代码、模板与门禁结果。
- Produces: 与代码 100% 一致的仓库文档（经 `shuorenhua` `minimal` 自查），以及与仓库 `in-sync` 的本机 Antigravity / `claude-mem` 配置。

- [ ] **Step 1: 更新 `AGENTS.md`、`docs/RESTORE.md`、`README.md`**
  - `AGENTS.md`：更新三层同步矩阵（补充 `prompt.md`、`scheduler-lib.mjs`、`scheduler.mjs`、`scheduler.test.mjs`、`antigravity-hook-wrapper.{mjs,test.mjs}`、`workspaces/general/.claude-mem-project`）、说明 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 仅按项幂等确保内置 `general` 条目存在且永不回拉业务映射、更新门禁描述为 31 个脚本 + 16 个测试文件。
  - `docs/RESTORE.md` & `README.md`：更新占位符表（`{{NODE_BIN}}` 扩展到 `hooks.json`、`sidecar.json`、`prompt.md`）、受控合并与新机补全说明、校验脚本与测试计数。
  - 对三份文档新增与修改段落执行 `shuorenhua` `minimal` 自查（删模板腔、保留命令/路径/术语与约束）。

- [ ] **Step 2: 重跑全量门禁确认文档与仓库无任何回归**
  Run: `npm run check`
  Expected: PASS（0 fail）。

- [ ] **Step 3: 只读诊断、预演并同步脱敏可移植版本回本机（仅 `--target antigravity`）**
  Run: `node install.mjs --status --target antigravity`
  Expected: 按 `AGENTS.md` 双向同步防倒灌规则确认双边差异仅包含本次预期变更项（`diff` / `repo-only`），无意外覆盖风险。
  Run: `node install.mjs --target antigravity --dry-run`
  Expected: 仅列出预期的 Antigravity / `claude-mem` 写入与跳过项，不触碰 `codex/`、API Key 或其他无关文件。
  Run: `node install.mjs --target antigravity`
  Expected: 退出码 `0`。

- [ ] **Step 4: 本机状态对齐、脱敏核验与真实运行时验收**
  1. Run: `node install.mjs --status --target antigravity`
     Expected: 全部 `shared` 与 `antigravity` 受管条目均为 `in-sync`。
  2. 只读核验本机 `~/.claude-mem/settings.json`：存在非空 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID` 与合法 JSON 字符串 `CLAUDE_MEM_PROJECT_ENVIRONMENTS`（含 `general` 继承 `personal`），**严禁回显任何密钥或设备 ID 值**。
  3. 实测本机新渲染的 `~/.gemini/config/hooks.json` 命令（Node `spawnSync(cmd, { shell: true })` 测 `SessionStart` 与 `PostToolUse` 跳过工具）返回退出码 `0` 与合法 JSON，并核查当日 `claude-mem` 日志确认真实 Antigravity 宿主触发正常入队且无 `invalid_cwd`。
  4. 运行本机 `~/.gemini/config/sidecars/claude-mem-personal-distill/scheduler.mjs --check-once`，确认退出码 `0` 且通过 `scheduler-state.json` 正常读取到既有持久化会话 ID。
  5. 检查 `git status --short`：仓库保留未提交状态（不执行 `git commit` / `git push`），不触碰未跟踪的 `benliu-build/` 与 `codex/config.toml`。
