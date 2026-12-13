# 双仓 Codex 能力补齐、TOML 受控合并与双端同步实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Note: per global review gate rules, both execution modes require independent per-task reviewer verification (L2/L3: `SPEC_COMPLIANCE` + `CODE_QUALITY`) and whole-branch final review.

**Goal:** 按已批准的设计文档，为 Codex 补齐相对 Antigravity 缺失的确定性 Hook 门禁、防压缩约束重注、规则与 Agent 对齐、`codex/config.toml` 无损受控段合并以及 `CreatorFramework-ai` 私仓委托闭环，并在两仓完成门禁验收与本机安全下发。

**Architecture:** 全局通用 Hook、公共库、防压缩状态机与零依赖无损 TOML 合并引擎（`src/toml-merge.mjs`）落在 `<global-claude-settings>`；CreatorFramework 专属业务校验与状态追踪集中在 `<CreatorFramework-ai>/payload/tools/hooks/cf-codex-hook.mjs`（随 `agent-tools` 共享软链覆盖所有 worktree），由 `~/.codex/hooks/` 薄入口按工作区委托。`Stop` 统一由单一入口 `codex/hooks/stop-guard.mjs` 串行裁决 P1/P2/P3，避免并发冲突与死循环。

**Tech Stack:** Node.js 22+ 原生 ESM（`node:*` 零外部依赖）、`node:test`、`node:assert/strict`、TOML 无损节级合并、Codex CLI `0.177.4` / `0.171.0` Hook JSON 协议、GitHub Actions（macOS / Windows）。

**Spec:** `docs/superpowers/specs/2026-12-13-codex-parity-and-sync-design.md`

## Global Constraints

- 双仓零外部依赖（纯 Node ESM，仅使用 `node:*`），跨平台兼容 macOS 与 Windows（正斜杠渲染、大小写不敏感比较、Windows 引号兼容）；`scripts/verify-restore.mjs` 继续保持零内部源码依赖（仅使用 `node:*` 与直接读取仓库模板）。
- 严格遵守 Codex `0.177.4` / `0.171.0` Hook JSON Schema（`additionalProperties: false`）：`PreToolUse` 无改写放行严禁单独返回 `permissionDecision: "allow"`（须静默退出或 `{}`）；改参必须同传 `permissionDecision: "allow"` + `updatedInput`；严禁在 `PreToolUse` 返回 `continue: false`/`suppressOutput`/`stopReason`/`permissionDecision: "ask"`；`PostToolUse` 严禁返回 `suppressOutput`；`PostCompact` 不返回 `hookSpecificOutput`；`Stop` 在 `stop_hook_active === true` 时直接放行。
- 兼容 `0.177.4` 新增字段：`review_only === true` 时不写去重/观察状态；`tool_target_is_remote === true` 时跳过本地目录探测；工作区解析（含 `hook-utils.mjs` 与 `creatorframework-root.mjs`）回退 `workspace_cwd`。
- 所有会话状态文件使用同目录随机临时文件 + `fs.renameSync` 原子写盘（目录 `0700`、文件 `0600`），写入时惰性清理 7 天前旧文件，绝不落盘到业务仓库。
- 严禁向仓库写入密钥、Token、本机用户名路径（如 `/Users/<name>`、`C:\Users\<name>`）或临时产物；严禁修改 `CreatorFramework` 主仓库追踪文件（含 `.codex/config.toml`、`AGENTS.md`、`.claude/hooks/*`）；`CLAUDE.local.md`、`ask-user-question-validator.mjs` 与 7 个私有 Skill 的 `openai.yaml` 均按非目标保持不动；不接入 `claude-mem` 到 Codex。
- `codex/AGENTS.md` 增量严格控制在 ≤ 45 行 / ≤ 5 KB，保持在 `audit-rules.mjs` 软告警线（380 行 / 38 KB）以内；所有面向用户的文案与注释遵循 `shuorenhua` 与代码注释三条硬标准。
- **阶段性门禁验收边界**：Task 3、Task 4、Task 6 陆续新增 9 个顶层 `codex/hooks/*.mjs`，但在 Task 7 统一接入 `codex/config.toml`、`scripts/audit-rules.mjs`、`scripts/verify-restore.mjs` 与 `package.json`。因此 Task 3/4/6 期间全仓 `npm run check` 会预期触发 `codex-hook-orphan` 与 `hooks/` 清单基线差异，这些中间 Task 以定向 `node --check` + 定向 `node --test` 验收；Task 7 统一恢复全仓 `npm run check` 与 `audit-rules.mjs --strict` 全绿。
- **文档提交节点**：设计文档 `docs/superpowers/specs/2026-12-13-codex-parity-and-sync-design.md` 与本计划 `docs/superpowers/plans/2026-12-13-codex-parity-and-sync.md` 随 Task 1 前置一并提交（独立 `docs(superpowers)` 提交或作为 Task 1 之前的首个提交），确保 Task 8 收尾验收时两仓工作区完全干净。

## Review Focus

- **穿插表、空父表与多行数组无损保留**：`~/.codex/config.toml` 中存在被 `[desktop]` 夹断的多个 `[projects.*]`、空父表 `[mcp_servers]`、紧跟子表 `[mcp_servers.node_repl.env]`、多行数组键值、省略 `matcher` 的 `[[hooks.Stop]]` 与 `[hooks.state."..."]` 时，`mergeCodexConfigToml` 不丢任何非受控项且二次合并严格幂等（由 Task 1 单测锁定）。
- **压缩双事件任意顺序去重与长日志快路径**：同一次压缩无论触发 `PostCompact → SessionStart(compact)`、`SessionStart(compact) → PostCompact` 或仅 `PostCompact → UserPromptSubmit`，均只注入一次防压缩上下文；`content[i]` 与 `content_item_metadata[i]` 同下标配对绝不混入 `agents_md`/`harness` 文本；常态 `UserPromptSubmit` 不全量解析几十 MB 历史日志（由 Task 3 单测锁定）。
- **`apply_patch` 防误报与状态目录测试隔离**：`prefer-node-script.mjs` 不把 `apply_patch` 的 `tool_input.command` 误判为 shell `python3` 命令；所有调用 Hook CLI 的既有与新增测试均隔离 `CODEX_HOOK_STATE_DIR` 防止污染 `~/.codex/hook-state` 及二次跑测失败（由 Task 4 与 Task 6 单测锁定）。
- **大日志增量扫描换行对齐与截断重置**：`cf-codex-hook.mjs` 读取超过单次 1 MB 上限、末尾半行或被重建变小的 `transcript_path` 时，按最后 `\n` 对齐推进偏移或自动归零不崩溃（由 Task 5 单测锁定）。
- **Spec/Plan 复审 `RE_REVIEW` 与无提问工具模式防误拦**：修改 Spec/Plan 后复用原 reviewer 发送 `send_message`（不触发 `SubagentStart`），`stop-guard.mjs` 按 `transcriptOffsetAtWrite` 增量核销并放行；`permission_mode === "default"` 且 `transcript` 未声明 `request_user_input_async` 时，列方案 A/B 并以问句收尾不触发 `block`，但冒号悬空收尾仍触发 `block`（由 Task 6 单测锁定）。

---

## File Structure

### 仓库 A：`<global-claude-settings>`
- **新增**：
  - `src/toml-merge.mjs` + `test/toml-merge.test.mjs` — 零依赖行/节级 TOML 无损受控合并与漂移诊断
  - `codex/hooks/lib/hook-utils.mjs` — 会话状态原子读写、路径/工具输入解析、Codex Schema 输出构造器
  - `codex/hooks/lib/compaction-guard.mjs` — 高信号约束检测、快路径压缩统计、同下标 transcript 解析与单锚点重注
  - `codex/hooks/session-compaction-reinject.mjs` + `.test.mjs` — `SessionStart(compact)` / `PostCompact` 防压缩重注
  - `codex/hooks/session-context-guard.mjs` + `.test.mjs` — `UserPromptSubmit` 记录 prompt、补注压缩上下文与约束持久化提醒
  - `codex/hooks/safe-git-grep.mjs` + `.test.mjs` — `PreToolUse(Bash)` 防 macOS `regexec` 内存泄漏硬拦截
  - `codex/hooks/enforce-plain-comments.mjs` + `.test.mjs` — `PreToolUse(apply_patch|Write|Edit)` 新增行注释说人话硬拦截
  - `codex/hooks/no-chrome-bring-to-front.mjs` + `.test.mjs` — `PreToolUse(mcp__chrome-devtools__*)` 后台焦点改参保护
  - `codex/hooks/prefer-node-script.test.mjs`、`codex/hooks/ask-user-question-validator.test.mjs` — 补齐既有脚本单测
  - `codex/hooks/creatorframework-pre-tool-guard.mjs`、`codex/hooks/creatorframework-post-tool-tracker.mjs` — CreatorFramework `PreToolUse` / `PostToolUse(Bash)` 薄入口
  - `codex/hooks/subagent-review-tracker.mjs` + `.test.mjs` — `SubagentStart(reviewer)` 核销待审 Spec/Plan
  - `codex/hooks/stop-guard.mjs` + `.test.mjs` — 统一单一 `Stop` 入口串行裁决 P1/P2/P3
  - `codex/hooks/creatorframework-delegates.test.mjs` — 覆盖 CreatorFramework 各薄入口委托/回退与 `creatorframework-root.mjs`
- **修改**：
  - `src/targets/codex.mjs`、`src/install-core.mjs`、`src/install.mjs`、`src/doctor.mjs`
  - `codex/hooks/creatorframework-root.mjs`、`codex/hooks/prefer-node-script.mjs`、`codex/hooks/creatorframework-agents-reminder.mjs`、`codex/hooks/creatorframework-tscheck-reminder.mjs`、`codex/hooks/superpowers-document-review-reminder.mjs`
  - `codex/hooks/creatorframework-agents-reminder.test.mjs`、`codex/hooks/superpowers-document-review-reminder.test.mjs`
  - `codex/AGENTS.md`、`codex/agents/general.toml`、`codex/config.toml`
  - `scripts/audit-rules.mjs`、`scripts/verify-restore.mjs`、`package.json`
  - `.github/workflows/restore-macos.yml`、`.github/workflows/restore-windows.yml`
  - `test/install.test.mjs`、`test/doctor.test.mjs`、`test/audit-rules.test.mjs`、`test/verify-restore.test.mjs`、`test/external-skills.test.mjs`
  - `AGENTS.md`、`README.md`、`docs/RESTORE.md`

### 仓库 B：`<CreatorFramework-ai>`
- **新增**：
  - `payload/tools/hooks/cf-codex-hook.mjs`（`0755`）— 自包含 CreatorFramework Codex 4 事件委托脚本
  - `test/cf-codex-hook.test.mjs` — 全覆盖 4 事件、增量 transcript 扫描与 `analyzeGitCommitCommand` 一致性对照
- **修改**：
  - `payload/rules/AGENTS.local.md`、`payload/rules/agents-rules/creatorframework.md`
  - `src/manifest.mjs`、`package.json`、`scripts/audit-repo.mjs`、`scripts/verify-restore.mjs`
  - `test/install-core.test.mjs`、`test/audit-repo.test.mjs`、`AGENTS.md`、`README.md`

---

### Task 1: 提交设计与计划文档，并实现 `src/toml-merge.mjs` 无损 TOML 受控段合并引擎（`<global-claude-settings>`）

**Files:**
- Commit (pre-step): `docs/superpowers/specs/2026-12-13-codex-parity-and-sync-design.md`, `docs/superpowers/plans/2026-12-13-codex-parity-and-sync.md`
- Create: `src/toml-merge.mjs`
- Test: `test/toml-merge.test.mjs`

**Interfaces:**
- Consumes: `ConfigMergeError` from `src/errors.mjs`, `toPosixPath` from `src/placeholders.mjs`
- Produces:
  - `parseTomlBlocks(raw: string, filePath?: string) -> { headerLines: string[], blocks: Array<{ kind: 'table' | 'array-table', name: string, rawHeader: string, lines: string[] }>, eol: '\n' | '\r\n' }`
  - `mergeCodexConfigToml({ existingRaw?: string, templateRendered: string, codexHome: string, tableKeys: Record<string, readonly string[]>, mcpServers: readonly string[], filePath?: string }) -> { content: string, changed: boolean, changedKeys: string[] }`
  - `diagnoseCodexConfigTomlDrift({ existingRaw: string, templateRendered: string, codexHome: string, tableKeys: Record<string, readonly string[]>, mcpServers: readonly string[], filePath?: string }) -> { differs: boolean, changedKeys: string[], mcpDiffKeys: string[], unknownKeys: string[] }`
  - `validateCodexConfigTomlTemplate({ templateRaw: string, tableKeys: Record<string, readonly string[]>, mcpServers: readonly string[], filePath?: string }) -> { missingTables: string[], missingKeys: string[], missingMcpServers: string[] }`

- [ ] **Step 0: 先行提交已批准的 Spec 与 Plan 文档**

```bash
cd <global-claude-settings>
git add docs/superpowers/specs/2026-12-13-codex-parity-and-sync-design.md docs/superpowers/plans/2026-12-13-codex-parity-and-sync.md
git commit -m "docs(superpowers): 归档双仓 Codex 补齐设计与实施计划"
```

- [ ] **Step 1: 编写 `test/toml-merge.test.mjs` 失败测试**

覆盖以下精确用例与断言：
1. `新机场景 existingRaw 为 undefined`：直接返回 `templateRendered`、`changed: true`。
2. `老机无损合并（含穿插表、空父表、子表、多行数组、无 matcher 的 Stop Hook、第三方 Hook 与 hooks.state）`：预置含顶层 `model = "gpt-6.2-sol"`、`[model_providers.custom]`、夹在 `[desktop]` 前后的 2 组 `[projects."..."]`、`[hooks.state]` 与 `[hooks.state."..."]`、老格式无内层引号的受管 `[[hooks.UserPromptSubmit]]`、第三方 `[[hooks.PostToolUse]]`（命令指向 `/opt/custom/tool.mjs`）、空父表 `[mcp_servers]`、带多行数组及 `"--workspace=/"` 的 `[mcp_servers.chrome-devtools]`、`[mcp_servers.node_repl]` + `[mcp_servers.node_repl.env]`、`[shell_environment_policy]` + `[shell_environment_policy.set]`、`[memories]` 含 `extract_model` 的老机 TOML；验证：
   - 合并后全部非受控段与 `[mcp_servers.chrome-devtools]` 的多行数组与 `"--workspace=/"` 完整保留；
   - 受控白名单表键（包括被替换为单行/多行数组的新值时无残留旧数组行）与全部受管 `[[hooks.*]]`（含省略 `matcher` 的 `[[hooks.Stop]]`）已更新为模板版本；
   - 缺失的 `[mcp_servers.playwright]` 与 `[mcp_servers.ben-cocos-mcp]` 按 `ensure-present` 补齐；
   - **严格幂等**：二次调用 `mergeCodexConfigToml` 返回 `changed: false` 且 `content` 逐字节相等。
3. `极简模板过渡期静默跳过`：当 `templateRendered` 仅含部分受控表或缺失某些受控 MCP（如单测最小夹具或 Task 2 过渡期）时，`mergeCodexConfigToml` 与 `diagnoseCodexConfigTomlDrift` 对模板缺失的白名单项静默跳过不抛错。
4. `Windows 反斜杠与大小写路径识别`：旧受管 hook 命令为 `'node "C:\\Users\\Demo\\.codex\\hooks\\superpowers-reminder.mjs"'` 且 `codexHome` 为 `'C:/Users/Demo/.codex'` 时，正确识别为受管组并替换，不产生重复 hook。
5. `损坏 TOML 拦截`：未闭合多行字符串 `"""abc`、未闭合多行数组 `args = [\n "a"` 或损坏表头 `[features` 抛出 `ConfigMergeError`（`err.exitCode === 3`）。
6. `漂移诊断 diagnoseCodexConfigTomlDrift`：当受控键与受管 hooks 一致、但本机 `chrome-devtools` 含 `"--workspace=/"` 时，`changedKeys` 为空，但 `mcpDiffKeys` 包含 `'mcp_servers.chrome-devtools'` 且 `differs === true`。
7. `模板单向存在性校验 validateCodexConfigTomlTemplate`：能检出模板缺失的受控键或受控 MCP，对额外顶层键/`[desktop]` 不报错。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test test/toml-merge.test.mjs`
Expected: FAIL（`ERR_MODULE_NOT_FOUND: src/toml-merge.mjs`）

- [ ] **Step 3: 实现 `src/toml-merge.mjs`**

实现上述 4 个导出函数，核心状态机约束：
- 行级词法扫描同时跟踪单行引号（`"..."` / `'...'`）、多行引号（`"""..."""` / `'''...'''`）、注释（`#`）以及方括号嵌套深度 `bracketDepth`（仅在 `bracketDepth === 0` 且不在多行引号内时识别顶层键值边界与 `[table]`/`[[array_table]]` 表头）；解析结束时若仍处于未闭合多行引号、`bracketDepth !== 0` 或遇到非法表头，一律抛出 `ConfigMergeError`。
- 支持多行数组值（跨行收集整个键值范围，原位替换时整体替换旧值全部行不残留碎片）。
- 将 `[[hooks.<Event>]]` 及其后连续的 `[[hooks.<Event>.hooks]]` 归为一个逻辑组（不假设必含 `matcher` 键）；仅当组内全部 `command` 首 token 为 `node`/`node.exe` 且脚本路径落在 `<codexHome>/hooks/*.mjs`（POSIX 与 Windows 大小写归一后比对）时判为受管组。
- `mergeCodexConfigToml` 与 `diagnoseCodexConfigTomlDrift` 对 `templateRendered` 中不存在的白名单表、键或 MCP 静默跳过（模板完整性交由 `validateCodexConfigTomlTemplate` 校验）；受控 MCP 精确比对完整表名，采用 `ensure-present` 缺失补齐且不触碰空父表 `[mcp_servers]` 及任意子表。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd <global-claude-settings> && node --check src/toml-merge.mjs && node --test test/toml-merge.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 1**

```bash
cd <global-claude-settings>
git add src/toml-merge.mjs test/toml-merge.test.mjs
git commit -m "feat(codex): 新增零依赖 TOML 无损受控段合并与漂移诊断引擎"
```

---

### Task 2: 接入 `codex:config.toml` 受控段合并与修复 `src/doctor.mjs` sidecar 路径（`<global-claude-settings>`）

**Files:**
- Modify: `src/targets/codex.mjs:1-56`
- Modify: `src/install-core.mjs:756-790,887-925,1045-1135`
- Modify: `src/install.mjs`（确认 `diagnosticEntries` 读取与 `--pull-from-home` 漂移打印兼容 `codex-toml`）
- Modify: `src/doctor.mjs:418`
- Modify: `test/install.test.mjs:315-351,369-385`（及新增受控合并用例）、`test/doctor.test.mjs`、`test/external-skills.test.mjs`

**Interfaces:**
- Consumes: `parseTomlBlocks`, `mergeCodexConfigToml`, `diagnoseCodexConfigTomlDrift` from `src/toml-merge.mjs`, `renderCodexConfig` from `src/placeholders.mjs`
- Produces:
  - `MANAGED_CODEX_TOML_TABLE_KEYS`、`MANAGED_CODEX_MCP_SERVERS`、`buildCodexDiagnosticEntries({ platform, homeDir, repoRoot })` exported from `src/targets/codex.mjs`
  - `entry.mergeSpec = { type: 'codex-toml', tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS, mcpServers: MANAGED_CODEX_MCP_SERVERS }` on `codex:config.toml`

- [ ] **Step 1: 编写失败测试并同步更新受影响的既有夹具断言**

1. 在 `test/install.test.mjs`：
   - 同步更新 `315-351` 与 `369-385` 两处调用 `resolveFilePlan` 的旧用例：为 `codex:config.toml` 补齐 `sources` 模板内容并按受控合并契约断言 `type: 'write'` + 渲染后的 `content`（替代原 `transform: 'render-codex-config'`）；
   - 新增受控合并用例：老机已有含个人 `model`/`[projects.*]`/`[hooks.state.*]`/`[mcp_servers.node_repl]` 与带 `"--workspace=/"` 的 `chrome-devtools` 的 `~/.codex/config.toml` 时，`restore` 无损保留个人段；再次 `--status` 报告 `codex:config.toml` 为 `in-sync`；再次 `restore` 跳过写入且无二次备份；
   - 新增 `--no-overwrite` 用例：目标 `~/.codex/config.toml` 已存在（含损坏内容）时直接跳过不读取不报错；
   - 新增 `--pull-from-home` 漂移诊断用例：不覆写仓库 `codex/config.toml`，只读输出受控表/Hooks/MCP 漂移摘要（零敏感值输出），且当本机 `config.toml` 损坏（即使 `repoRaw` 缺失）时提前抛 `ConfigMergeError`（退出码 `3`）。
2. 在 `test/doctor.test.mjs`：补充断言——在 fakeHome 的 `.gemini/config/sidecars/claude-mem-personal-distill/sidecar.json` 写入合法 JSON（不在 `.gemini/antigravity/sidecars/`），确认 `antigravity:json-integrity` 报告 `6 份` JSON 全部正常；损坏该路径下的 `sidecar.json` 时 `antigravity:json-integrity` 精准报 `error`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test test/install.test.mjs test/doctor.test.mjs`
Expected: 新增与更新后的用例 FAIL。

- [ ] **Step 3: 改造 `src/targets/codex.mjs`、`src/install-core.mjs`、`src/install.mjs` 与 `src/doctor.mjs`**

1. `src/targets/codex.mjs`：导出 `MANAGED_CODEX_TOML_TABLE_KEYS`（Spec §4.3.2 全部 8 张表与 16 键）、`MANAGED_CODEX_MCP_SERVERS`（`['mcp_servers.chrome-devtools', 'mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp']`）与 `buildCodexDiagnosticEntries({ platform, homeDir, repoRoot })`；为 `codex:config.toml` 附加 `mergeSpec: { type: 'codex-toml', tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS, mcpServers: MANAGED_CODEX_MCP_SERVERS }`。
2. `src/install-core.mjs`：
   - `buildInstallIntent` 在 `includeCodex` 时将 `buildCodexDiagnosticEntries({ platform, homeDir: ctx.normalizedHome, repoRoot })` 并入 `diagnosticEntries`；
   - `resolveFilePlan` 与 `resolveStatusReport` 在 `entry.mergeSpec?.type === 'codex-toml'` 时，**先调用 `renderCodexConfig(templateRaw, intent.codexHome)`** 渲染模板，再调用 `mergeCodexConfigToml`（传入 `codexHome: intent.codexHome`、`tableKeys`、`mcpServers`、`filePath`）；
   - `resolvePullDiagnostics` 在 `diag.mergeSpec?.type === 'codex-toml'` 时，**先调用 `parseTomlBlocks(homeRecord.raw, diag.homePath)` 校验本机文件合法性**，再判断 `if (repoRaw === undefined) continue;`，接着先调用 `renderCodexConfig(repoRaw, intent.codexHome)` 渲染模板再调 `diagnoseCodexConfigTomlDrift`，返回 `{ id, filePath, differs, changedKeys: [...drift.changedKeys, ...drift.mcpDiffKeys], unknownKeys: [] }`；
   - 将 L894/897/900/1054/1057/1103/1106 中写死的“受控 JSON”错误文案按 `codex-toml` 泛化为“受控配置”（或按类型显示“受控 TOML” / “受控 JSON”）。
3. `src/install.mjs`：确认 `collectPullDiagnostics`、`printPullDiagnostics` 与 `collectStatusState` 对 `codex-toml` 正常读取 `repoRaw`/`homeRaw`（含 `--target codex` 模式）。
4. `src/doctor.mjs:418`：改为 `const sidecarDir = pathApi.join(agConfigDir, 'sidecars', 'claude-mem-personal-distill');`。

- [ ] **Step 4: 运行全量既有测试与 check 门禁确认通过**

Run: `cd <global-claude-settings> && npm run check && node --test test/toml-merge.test.mjs`
Expected: 全部 PASS（Task 2 尚未新增 `codex/hooks/` 顶层脚本，全仓 `npm run check` 应继续全绿）。

- [ ] **Step 5: 提交 Task 2**

```bash
cd <global-claude-settings>
git add src/targets/codex.mjs src/install-core.mjs src/install.mjs src/doctor.mjs test/install.test.mjs test/doctor.test.mjs test/external-skills.test.mjs
git commit -m "feat(sync): 接入 codex/config.toml 受控段合并并修正 doctor sidecar 路径"
```

---

### Task 3: 实现 Codex Hooks 公共库与防压缩重注状态机（`<global-claude-settings>`）

**Files:**
- Create: `codex/hooks/lib/hook-utils.mjs`
- Create: `codex/hooks/lib/compaction-guard.mjs`
- Create: `codex/hooks/session-compaction-reinject.mjs`
- Create: `codex/hooks/session-context-guard.mjs`
- Test: `codex/hooks/session-compaction-reinject.test.mjs`
- Test: `codex/hooks/session-context-guard.test.mjs`

**Interfaces:**
- Consumes: `isDirectExecution` from `codex/hooks/creatorframework-root.mjs`
- Produces:
  - `codex/hooks/lib/hook-utils.mjs`: `readStdinJson()`, `writeJson(obj)`, `getSessionId(input)`, `sanitizeSessionId(id)`, `getEffectiveCwd(input)`, `readSessionState(sessionId)`, `writeSessionState(sessionId, state)`, `getSessionConstraintsPath(sessionId)`, `extractToolName(input)`, `extractToolCommand(input)`, `extractPatchText(input)`, `buildPreToolDeny(reason)`, `buildPreToolUpdatedInput(updatedInput)`, `buildHookContext(eventName, additionalContext)`, `buildStopBlock(reason)`
  - `codex/hooks/lib/compaction-guard.mjs`: `shouldPromptConstraintPersistence(prompt)`, `recordUserPrompt(state, prompt, turnId)`, `countTranscriptCompactionsFast(transcriptPath, state)`, `extractFallbackUserPromptsFromTranscript(transcriptPath)`, `buildCompactionReinjectMessage({ sessionId, state, transcriptPath })`
  - `codex/hooks/session-compaction-reinject.mjs`: `handleCompactionEvent(input)`
  - `codex/hooks/session-context-guard.mjs`: `handleSessionContextGuard(input)`

- [ ] **Step 1: 编写失败单测 `session-compaction-reinject.test.mjs` 与 `session-context-guard.test.mjs`**

使用 `CODEX_HOOK_STATE_DIR` 和 `CODEX_CONSTRAINTS_DIR` 隔离临时目录，断言：
1. **原子写盘与目录权限**：`writeSessionState` 创建 `0700` 目录与 `0600` 文件、不遗留 `.tmp-*` 文件，并自动清理修改时间早于 7 天的过期 `.json`。
2. **同下标配对解析与长日志快路径**：
   - 构造含 `agents_md` + `harness` + `user` 多段 `content` 和 `content_item_metadata`（及 1 条空 metadata 消息）的 Codex JSONL，验证 `extractFallbackUserPromptsFromTranscript` 仅提取 `provenance.type === "user"` 的 `input_text`；
   - 构造追加写入的 JSONL，验证 `countTranscriptCompactionsFast` 利用 `state.compactionScan = { path, offset, mtimeMs, count }` 做增量偏移统计（文件未变时直接命中缓存，追加新 `compacted` 行后准确递增，文件缩短/切路径时自动归零重置），避免每轮 `UserPromptSubmit` 全量 `JSON.parse` 几十 MB 日志。
3. **双事件任意顺序严格单次注入**：
   - 场景 A：`PostCompact` → `SessionStart(compact)` → `UserPromptSubmit`：仅 `SessionStart(compact)` 返回 `hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ... }`（含 `session_constraints.md` 与超出最近 10 轮的早期用户原话），后续 `UserPromptSubmit` 不重复注入；
   - 场景 B：`SessionStart(compact)` → `PostCompact` → `UserPromptSubmit`：`PostCompact` 发现锚点已注入不再置位，`UserPromptSubmit` 不重复注入；
   - 场景 C：仅 `PostCompact` → `UserPromptSubmit`：`PostCompact` 静默返回 `null` 并置位，`UserPromptSubmit` 通过 `hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ... }` 补注一次并清标，下一轮不再注入。
4. **高信号边界提醒与普通问句不误报**：`"本会话放行单测，不要动上一阶段提交"` 触发 `[会话边界持久化提醒]`（含 `~/.codex/session-constraints/<safeId>.md`）；`"为什么这里不能放行单测？"` 不触发。
5. **`UserPromptSubmit` 持久化 `lastUserInput`**：写入 `state.lastUserInput` 供 `no-chrome-bring-to-front.mjs` 读取。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test codex/hooks/session-compaction-reinject.test.mjs codex/hooks/session-context-guard.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `hook-utils.mjs`、`compaction-guard.mjs`、`session-compaction-reinject.mjs` 与 `session-context-guard.mjs`**

按 Spec §2 与 §4.2 精确实现：
- `countTranscriptCompactionsFast` 仅按 `offset` 增量读取新增字节并统计 `"type":"compacted"` / 逐行检查 `type === 'compacted'`（换行对齐），仅当确认需要重注且 `state.userPrompts` 为空/不足时才调用 `extractFallbackUserPromptsFromTranscript`；
- `buildPreToolUpdatedInput` 必带 `permissionDecision: 'allow'`；无动作时静默不写 stdout；`PostCompact` 绝不返回 `hookSpecificOutput`；
- `getEffectiveCwd(input)` 依次读取 `input.cwd`、`input.workspace_cwd`、`input.current_working_directory`、`input.project_root`、`process.cwd()`。

- [ ] **Step 4: 定向语法检查与单测验证通过**（注：按阶段边界，全仓 `npm run check` 在 Task 7 恢复）

Run:
```bash
cd <global-claude-settings>
node --check codex/hooks/lib/hook-utils.mjs && node --check codex/hooks/lib/compaction-guard.mjs && node --check codex/hooks/session-compaction-reinject.mjs && node --check codex/hooks/session-context-guard.mjs
node --test codex/hooks/session-compaction-reinject.test.mjs codex/hooks/session-context-guard.test.mjs
```
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 3**

```bash
cd <global-claude-settings>
git add codex/hooks/lib/hook-utils.mjs codex/hooks/lib/compaction-guard.mjs codex/hooks/session-compaction-reinject.mjs codex/hooks/session-compaction-reinject.test.mjs codex/hooks/session-context-guard.mjs codex/hooks/session-context-guard.test.mjs
git commit -m "feat(codex-hooks): 新增公共状态库与上下文防压缩重注钩子"
```

---

### Task 4: 实现 Codex `PreToolUse` 安全与质量拦截钩子并升级 `prefer-node-script.mjs`（`<global-claude-settings>`）

**Files:**
- Create: `codex/hooks/safe-git-grep.mjs`
- Create: `codex/hooks/enforce-plain-comments.mjs`
- Create: `codex/hooks/no-chrome-bring-to-front.mjs`
- Modify: `codex/hooks/prefer-node-script.mjs`
- Modify: `codex/hooks/creatorframework-agents-reminder.test.mjs:320-336`（隔离 `CODEX_HOOK_STATE_DIR`）
- Test:
  - `codex/hooks/safe-git-grep.test.mjs`
  - `codex/hooks/enforce-plain-comments.test.mjs`
  - `codex/hooks/no-chrome-bring-to-front.test.mjs`
  - `codex/hooks/prefer-node-script.test.mjs`
  - `codex/hooks/ask-user-question-validator.test.mjs`

**Interfaces:**
- Consumes: `codex/hooks/lib/hook-utils.mjs`（`readSessionState`, `writeSessionState`, `buildPreToolDeny`, `buildPreToolUpdatedInput`, `extractToolName`, `extractToolCommand`, `extractPatchText`, `getSessionId`）
- Produces:
  - `handleSafeGitGrep(input)` in `codex/hooks/safe-git-grep.mjs`
  - `handleEnforcePlainComments(input)` & `extractPatchAddedCodeFiles(patchText)` in `codex/hooks/enforce-plain-comments.mjs`
  - `handleNoChromeBringToFront(input)` in `codex/hooks/no-chrome-bring-to-front.mjs`
  - `handlePreferNodeScript(input)`（同时保留既有 `buildPreferNodeReminder(input)` 与 `detectPythonUsage(input)` 导出）in `codex/hooks/prefer-node-script.mjs`

- [ ] **Step 1: 编写 5 个 `PreToolUse` 钩子测试文件并加固既有 CLI 测试隔离**

精确断言：
1. `safe-git-grep.test.mjs`：拦截裸 `git grep foo`、管道与 `bash -c "git grep foo"` 子 Shell（返回 `hookSpecificOutput.permissionDecision === 'deny'`）；放行 `git grep -I foo`、`git grep -P foo`、`LC_ALL=C git grep foo`、`git grep foo -- '*.ts'`、`rg foo` 且放行返回 `null`（绝不返回 `permissionDecision: 'allow'`）。
2. `enforce-plain-comments.test.mjs`：
   - 解析 `tool_input.command` 的 `*** Begin Patch`：命中 `+` 新增行里的黑话（`在途`/`收口`/`回写`/`透传`）或 `@returns 无返回值` 或新增完整 `/**` 超长首句返回 `permissionDecision === 'deny'`；
   - 兼容 `Write` / `Edit` 载荷（`file_path` + `content` / `new_string` / `Replacement`）同样正常拦截与放行；
   - `-` 删除行与空格上下文行里的旧黑话不拦截；局部修改多行注释续行不误判为超长首句；
   - 合法“点击透传”放行；编辑 `codex/hooks/enforce-plain-comments.mjs`、`codex-migrated/hooks/*`、`agent-tools/hooks/*`、`foo.test.ts` 与 `.md` 文件跳过放行（返回 `null`）。
3. `no-chrome-bring-to-front.test.mjs`：
   - 会话未要求切前台时，`mcp__chrome-devtools__select_page`（及下划线变体 `mcp__chrome_devtools__select_page`）且 `tool_input: { pageId: 2, bringToFront: true }` 返回 `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { pageId: 2, bringToFront: false } } }`；`new_page` 返回 `background: true`；
   - 参数已为 `bringToFront: false` / `background: true` 或 `state.lastUserInput` 明确要求“切到前台给我看”时返回 `null`（静默放行，不单独返回 `allow`）；含否定词“别切到前台”仍强制后台。
4. `prefer-node-script.test.mjs`：
   - 同会话首次 Python 调用返回 `systemMessage`，二次调用去重返回 `null`；
   - **`apply_patch` 防误报**：当 `tool_name === "apply_patch"`（或 `tool_input.command` 含 `*** Begin Patch`）编辑 `.md`/`.ts` 文件且正文含 `python3` / `pip3` / `foo.py` 时，**不**误判为 Python 命令调用（返回 `null`）；编辑 `.py` 文件才命中；
   - `review_only: true` 返回提醒但不写入去重状态；`tool_target_is_remote: true` 跳过本地目录探测。
5. `ask-user-question-validator.test.mjs`：覆盖首项缺 `(Recommended)`、description < 15 字、含“哪些”多选词告警及合规静默。
6. 更新 `codex/hooks/creatorframework-agents-reminder.test.mjs:320-336`：启动 `prefer-node-script.mjs` 子进程时传入临时隔离的 `CODEX_HOOK_STATE_DIR`（确保连续多次跑测幂等且不污染宿主机 `~/.codex/hook-state/`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test codex/hooks/safe-git-grep.test.mjs codex/hooks/enforce-plain-comments.test.mjs codex/hooks/no-chrome-bring-to-front.test.mjs codex/hooks/prefer-node-script.test.mjs codex/hooks/ask-user-question-validator.test.mjs`
Expected: 新增 4 个测试文件 FAIL。

- [ ] **Step 3: 实现 3 个新增 Hook 并升级 `prefer-node-script.mjs`**

- 所有无动作放行路径直接退出（绝不输出单独 `permissionDecision: "allow"`）；
- `safe-git-grep.mjs` 复用反重力最新 Shell 词法引擎（含子 Shell `-c` 与命令替换）；
- `enforce-plain-comments.mjs` 复用反重力注释词法规则，`SKIP_PATH_RE` 排除 `codex/hooks/`、`codex-migrated/hooks/`、`agent-tools/hooks/` 与 `*.test/spec.*`，支持 `apply_patch` 分文件与 `@@` hunk 新增行提取及 `Write`/`Edit` 兼容字段；
- `prefer-node-script.mjs` 保留 `detectPythonUsage` 与 `buildPreferNodeReminder` 导出，补丁/编辑类工具或 `*** Begin Patch` 载荷跳过 `PYTHON_CMD_RE`，新增 `handlePreferNodeScript` 实现按 `session_id` 去重及 `review_only` / `tool_target_is_remote` 兼容。

- [ ] **Step 4: 定向语法检查与单测验证（连续跑 2 次验证幂等无宿主机污染）**

Run:
```bash
cd <global-claude-settings>
node --check codex/hooks/safe-git-grep.mjs && node --check codex/hooks/enforce-plain-comments.mjs && node --check codex/hooks/no-chrome-bring-to-front.mjs && node --check codex/hooks/prefer-node-script.mjs
node --test codex/hooks/safe-git-grep.test.mjs codex/hooks/enforce-plain-comments.test.mjs codex/hooks/no-chrome-bring-to-front.test.mjs codex/hooks/prefer-node-script.test.mjs codex/hooks/ask-user-question-validator.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs
node --test codex/hooks/prefer-node-script.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs
```
Expected: 两次运行全部 PASS。

- [ ] **Step 5: 提交 Task 4**

```bash
cd <global-claude-settings>
git add codex/hooks/safe-git-grep.mjs codex/hooks/safe-git-grep.test.mjs codex/hooks/enforce-plain-comments.mjs codex/hooks/enforce-plain-comments.test.mjs codex/hooks/no-chrome-bring-to-front.mjs codex/hooks/no-chrome-bring-to-front.test.mjs codex/hooks/prefer-node-script.mjs codex/hooks/prefer-node-script.test.mjs codex/hooks/ask-user-question-validator.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs
git commit -m "feat(codex-hooks): 补齐 git grep、注释规范、浏览器后台焦点拦截与 Python 去重"
```

---

### Task 5: 实现 `<CreatorFramework-ai>` 规则对齐与 `cf-codex-hook.mjs` 委托套件

**Files:**
- Modify: `<CreatorFramework-ai>/payload/rules/AGENTS.local.md:82-135`
- Modify: `<CreatorFramework-ai>/payload/rules/agents-rules/creatorframework.md:41-46`
- Create: `<CreatorFramework-ai>/payload/tools/hooks/cf-codex-hook.mjs`（`chmod 0755`）
- Test: `<CreatorFramework-ai>/test/cf-codex-hook.test.mjs`
- Modify: `<CreatorFramework-ai>/src/manifest.mjs:62-90`
- Modify: `<CreatorFramework-ai>/package.json:15`
- Modify: `<CreatorFramework-ai>/scripts/audit-repo.mjs:137-138,496`
- Modify: `<CreatorFramework-ai>/scripts/verify-restore.mjs:28-57,134`
- Modify: `<CreatorFramework-ai>/test/install-core.test.mjs:131,143,154,664`、`test/audit-repo.test.mjs:197`
- Modify: `<CreatorFramework-ai>/AGENTS.md`、`README.md`

**Interfaces:**
- Consumes: 标准 Codex Hook stdin JSON（含 `session_id`、`cwd`、`workspace_cwd`、`transcript_path`、`prompt`、`tool_name`、`tool_input`、`tool_response`、`review_only`、`stop_hook_active`）
- Produces:
  - CLI 入口：`node <worktree-or-root>/agent-tools/hooks/cf-codex-hook.mjs --event=<user-prompt-submit|pre-tool-use|post-tool-use|stop>`
  - 模块导出：`analyzeGitCommitCommand(command)`、`handleCfCodexHook(eventName, input, options)`
  - stdout 协议：
    - `user-prompt-submit`：统一输出 `{ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "..." } }`（首次进入 worktree 提醒与后续写/MCP 意图补读提醒均走同一规范字段）；
    - `pre-tool-use`：违规 `git commit` 返回 `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "..." } }`，合规提交静默退出，漏读规则返回 `PreToolUse` `additionalContext`；
    - `post-tool-use`：`.ts` 编辑返回 `{ systemMessage: "[tscheck 提醒] ..." }`，`Bash` 规则追踪/清除静默退出；
    - `stop`：未跑 `tscheck.mjs` 返回 `{ decision: "block", reason: "[tscheck 未执行提醒] ..." }`，否则静默退出。

- [ ] **Step 1: 编写 `<CreatorFramework-ai>/test/cf-codex-hook.test.mjs` 失败测试**

通过 `CF_CODEX_HOOK_STATE_DIR` 隔离状态目录，覆盖断言：
1. **与 `cf-net-guard-commit.mjs` 行为一致性对照**：8 组典型命令（`SKIP_GRPC_GUARD=1`、`--no-verify`、`-n`、`Co-Authored-By:`、heredoc 内字样不误报、合规提交等）双侧比对 `isGitCommit` 与 `violations` 逐项一致；`pre-tool-use` 违规返回 `deny`，合规返回 `null`。
2. **规则已读追踪与增量 transcript 扫描边界**：
   - `user-prompt-submit` 首次提醒返回 `UserPromptSubmit` `additionalContext`（含跳过空壳的两档直读）；写意图追问仅报未读核心规则（必读集明确含 `AGENTS.local.md`）；`MCP_INTENT_RE` 命中（如“修改 Prefab”）时提醒 `.cursor/rules/mcp-use.mdc` 与 `cocos-visual-verification.mdc`；排除正则（如“解释一下为什么”）不误报；
   - `post-tool-use(Bash)` 执行 `sed -n ... docs/ai/rules/coding.md` 后正确登记 `readRules[repoKey]`，使后续写前/MCP 前补读不再重复提醒；
   - 构造 >1 MB 且末尾带半行 JSON 的 transcript，验证 `offset` 严格停在最后 `\n` 后，追加完成半行能正确读取；替换更短文件或换 `transcript_path` 自动归零不崩溃。
3. **`pre-tool-use` 编辑/MCP 补读、`review_only` 保护与跨 worktree / `workspace_cwd` 识别**：
   - 编辑非规则 `.ts` 漏读核心规则返回 `additionalContext`（二次去重）；仅编辑规则文件本身不提醒；`mcp__ben-cocos-mcp__*` 或 `Bash` 含 `cocos_mcp.js` 漏读 `.cursor/rules/mcp-use.mdc` 返回 `additionalContext`；`review_only: true` 不写入 `remindedGuards`；
   - 独立 linked worktree 路径与仅传 `workspace_cwd`（`cwd` 为空或为子目录）均能正确解析 `worktreeRoot` 并按独立 `repoKey` 隔离追踪。
4. **`.ts` 编辑追踪 + `tscheck.mjs` 清除 + `stop` 强拦截**：
   - `post-tool-use(apply_patch)` 修改 `.ts` 登记 `pendingTsCheck` 并输出 `[tscheck 提醒]`；
   - `post-tool-use(Bash)` 执行 `tscheck.mjs` 失败（含 `Process exited with code 1` / `Found 2 errors`）时保留 `pendingTsCheck`，成功执行时清除；
   - `stop` 仍有 `pendingTsCheck` 时清空并返回 `{ decision: 'block', reason: '[tscheck 未执行提醒] ...' }`；`stop_hook_active === true` 返回 `null`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <CreatorFramework-ai> && node --test test/cf-codex-hook.test.mjs`
Expected: FAIL（`cf-codex-hook.mjs` 不存在）。

- [ ] **Step 3: 更新规则文件、实现 `cf-codex-hook.mjs` 并同步私仓清单/审计/测试入口**

1. 修改 `payload/rules/AGENTS.local.md`（§4 下沉多 worktree MCP 端口隔离与 `ben-cocos-mcp` `list-tools` 兜底；§9 删除 2 个空转发壳并保留直指正文 `@path` 的两档分组）和 `payload/rules/agents-rules/creatorframework.md`（§4/§5 指向 `AGENTS.local.md` §4）。确认不改动 `CLAUDE.local.md`。
2. 创建 `payload/tools/hooks/cf-codex-hook.mjs`（带 `#!/usr/bin/env node` 并执行 `chmod 0755`），零跨目录依赖、原子写盘。
3. 更新 `src/manifest.mjs`（`SINGLE_TOOL_FILES` 与 `EXECUTABLE_TOOL_FILES` 新增 `'hooks/cf-codex-hook.mjs'`）、`package.json`（`scripts.test` 追加 `test/cf-codex-hook.test.mjs`）、`scripts/audit-repo.mjs`（41 → 42）、`scripts/verify-restore.mjs`（14 → 15 与 `EXECUTABLE_TOOL_RELS`）、`test/install-core.test.mjs`、`test/audit-repo.test.mjs`、`AGENTS.md`（42 项矩阵与 10 个测试文件）、`README.md`。

- [ ] **Step 4: 运行 `<CreatorFramework-ai>` 全量门禁**

Run: `cd <CreatorFramework-ai> && npm run check`
Expected: `audit-repo` 42 项 PASS + 10 个测试文件全绿 + `smoke-restore` PASS。

- [ ] **Step 5: 暂存后二次审计索引执行位并提交 Task 5**

```bash
cd <CreatorFramework-ai>
git add payload/rules/AGENTS.local.md payload/rules/agents-rules/creatorframework.md payload/tools/hooks/cf-codex-hook.mjs test/cf-codex-hook.test.mjs src/manifest.mjs package.json scripts/audit-repo.mjs scripts/verify-restore.mjs test/install-core.test.mjs test/audit-repo.test.mjs AGENTS.md README.md
git ls-files -s payload/tools/hooks/cf-codex-hook.mjs
npm run audit
git commit -m "feat(codex): 补齐 CreatorFramework Codex 委托钩子套件与双端分级规则"
```
Expected: `git ls-files -s` 显示 `100755` 且 `npm run audit` PASS。

---

### Task 6: 实现 CreatorFramework 全局薄入口、`SubagentStart` 追踪与统一 `stop-guard.mjs`（`<global-claude-settings>`）

**Files:**
- Modify: `codex/hooks/creatorframework-root.mjs`（补 `workspace_cwd` 回退 + 统一委托执行函数）
- Create: `codex/hooks/creatorframework-pre-tool-guard.mjs`
- Create: `codex/hooks/creatorframework-post-tool-tracker.mjs`
- Create: `codex/hooks/subagent-review-tracker.mjs`
- Create: `codex/hooks/stop-guard.mjs`
- Modify: `codex/hooks/creatorframework-agents-reminder.mjs`
- Modify: `codex/hooks/creatorframework-tscheck-reminder.mjs`
- Modify: `codex/hooks/superpowers-document-review-reminder.mjs`
- Test:
  - `codex/hooks/subagent-review-tracker.test.mjs`
  - `codex/hooks/stop-guard.test.mjs`
  - `codex/hooks/creatorframework-delegates.test.mjs`
  - Modify: `codex/hooks/creatorframework-agents-reminder.test.mjs`、`codex/hooks/superpowers-document-review-reminder.test.mjs`（为 CLI 子进程测试隔离 `CODEX_HOOK_STATE_DIR`）

**Interfaces:**
- Consumes: `codex/hooks/lib/hook-utils.mjs`、`agent-tools/hooks/cf-codex-hook.mjs`（来自 Task 5）
- Produces:
  - `codex/hooks/creatorframework-root.mjs`:
    - `getHookCwd(input, fallback?)`（新增 `input?.workspace_cwd` 回退，位次紧跟 `input?.cwd`）
    - `resolveCfCodexHookScript(hookCwd, root) -> { scriptPath: string, execCwd: string } | null`（先当前 worktree 后主仓根）
    - `runCreatorFrameworkDelegate({ input, homeDir, relativeScriptPath, args, rawInput }) -> { delegated: boolean, stdout: string, stderr: string, status: number }`（原样转发 stdin 并将子进程输出交由调用方决策，不直接写 stdout）
  - `codex/hooks/subagent-review-tracker.mjs`: `handleSubagentStart(input)`
  - `codex/hooks/stop-guard.mjs`: `handleStop(input, deps?)`、`detectMissedPromptTool(content, input)`

- [ ] **Step 1: 编写失败测试并隔离既有文档审查 CLI 测试**

1. `subagent-review-tracker.test.mjs`：验证 `agent_type === "reviewer"` 按 `session_id` 清除 `pendingStopDocReview`；`agent_type === "explorer"` 不清除。
2. `stop-guard.test.mjs`：
   - `stop_hook_active === true` 一律放行（返回 `null`）；
   - **P1 优先级最高**：同时存在未审 Spec、未跑 `tscheck` 与漏弹选项时，先返回 Spec 审查 `block` 并清空 `pendingStopDocReview`；
   - **P1 多次编辑合并与 `RE_REVIEW` 核销**：连续修改 `specs/a.md` 与 `plans/b.md` 后 `pendingStopDocReview` 合并去重 `paths`/`modes` 并更新 `transcriptOffsetAtWrite`；在 `transcript_path` 晚于偏移处追加 `function_call`（`name: "send_message"` / `"spawn_agent"`）或 `custom_tool_call(name="exec")` 含 `REVIEW_PHASE: RE_REVIEW` 与 `REVIEW_MODE: SPEC_DOCUMENT`，仅核销 `SPEC_DOCUMENT` 并保留 `PLAN_DOCUMENT`；两者均核销时放行；transcript 变短/重建时安全归零扫描不崩溃；
   - **P2 → P3 串行裁决**：P1 为空时调 `runCreatorFrameworkDelegate`；当委托脚本返回非空 `block` JSON 时直接输出 P2 `block`；当委托返回空输出或未命中 CreatorFramework 时才继续进入 P3；
   - **P3 提问兜底分模式**：
     - 冒号悬空（`"请确认以下两点："`）在 `permission_mode: "default"` 无提问工具时仍返回 `block`；
     - 多方案反问（`"方案 A ... 方案 B ... 你选哪个？"`）在 `permission_mode: "plan"` 或 transcript 含 `request_user_input_async` 时返回 `block`（文案引用 `functions.request_user_input_async` / `functions.request_user_input`，不含 `ask_question`），同 `turn_id` 去重；
     - 多方案反问在 `permission_mode: "default"` 且 transcript 无 `request_user_input_async` 时返回 `null`（不误拦）。
3. `creatorframework-delegates.test.mjs`：覆盖 `pre-tool-guard`、`post-tool-tracker`、`tscheck-reminder`、`rule-sync-reminder`、`agents-reminder` 对假工作区 `agent-tools/hooks/cf-codex-hook.mjs` 的委托转发、非 CreatorFramework 目录静默退出、脚本缺失安全回退，以及 `creatorframework-root.mjs` 的 `workspace_cwd` 回退与 worktree 路径定位。
4. 更新 `superpowers-document-review-reminder.test.mjs`：为子进程测试（L145-163）传入隔离 `CODEX_HOOK_STATE_DIR`，并断言连续写入 Spec 与 Plan 后会话状态中 `pendingStopDocReview` 合并去重 `paths`/`modes` 并刷新 `transcriptOffsetAtWrite`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test codex/hooks/subagent-review-tracker.test.mjs codex/hooks/stop-guard.test.mjs codex/hooks/creatorframework-delegates.test.mjs codex/hooks/superpowers-document-review-reminder.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs`
Expected: 新增断言 FAIL。

- [ ] **Step 3: 实现 4 个新脚本并升级 4 个既有脚本**

- 升级 `creatorframework-root.mjs`：`getHookCwd` 增加 `input?.workspace_cwd` 回退；导出 `resolveCfCodexHookScript` 与 `runCreatorFrameworkDelegate`（原样转发 stdin 并返回 `{ delegated, stdout, stderr, status }`）；
- 实现 `creatorframework-pre-tool-guard.mjs`、`creatorframework-post-tool-tracker.mjs`、`subagent-review-tracker.mjs`、`stop-guard.mjs`；
- 升级 `creatorframework-agents-reminder.mjs`、`creatorframework-tscheck-reminder.mjs`（优先委托 `cf-codex-hook.mjs`，目标不存在时回退既有轻量提醒）、`superpowers-document-review-reminder.mjs`（连续写入合并去重 `paths`/`modes` 并刷新 `transcriptOffsetAtWrite`）。

- [ ] **Step 4: 定向语法检查与单测验证通过**

Run:
```bash
cd <global-claude-settings>
node --check codex/hooks/creatorframework-root.mjs && node --check codex/hooks/creatorframework-pre-tool-guard.mjs && node --check codex/hooks/creatorframework-post-tool-tracker.mjs && node --check codex/hooks/creatorframework-agents-reminder.mjs && node --check codex/hooks/creatorframework-tscheck-reminder.mjs && node --check codex/hooks/superpowers-document-review-reminder.mjs && node --check codex/hooks/subagent-review-tracker.mjs && node --check codex/hooks/stop-guard.mjs
node --test codex/hooks/subagent-review-tracker.test.mjs codex/hooks/stop-guard.test.mjs codex/hooks/creatorframework-delegates.test.mjs codex/hooks/superpowers-document-review-reminder.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs codex/hooks/superpowers-reminder.test.mjs
```
Expected: 全部 PASS。

- [ ] **Step 5: 提交 Task 6**

```bash
cd <global-claude-settings>
git add codex/hooks/creatorframework-root.mjs codex/hooks/creatorframework-pre-tool-guard.mjs codex/hooks/creatorframework-post-tool-tracker.mjs codex/hooks/creatorframework-agents-reminder.mjs codex/hooks/creatorframework-tscheck-reminder.mjs codex/hooks/superpowers-document-review-reminder.mjs codex/hooks/subagent-review-tracker.mjs codex/hooks/stop-guard.mjs codex/hooks/subagent-review-tracker.test.mjs codex/hooks/stop-guard.test.mjs codex/hooks/creatorframework-delegates.test.mjs codex/hooks/creatorframework-agents-reminder.test.mjs codex/hooks/superpowers-document-review-reminder.test.mjs
git commit -m "feat(codex-hooks): 新增 CreatorFramework 薄入口、reviewer 追踪与统一 Stop 门禁"
```

---

### Task 7: 对齐 `codex/AGENTS.md` / `general.toml` / `config.toml` 及更新审计、CI 与恢复校验（`<global-claude-settings>`）

**Files:**
- Modify: `codex/AGENTS.md`
- Modify: `codex/agents/general.toml`
- Modify: `codex/config.toml`
- Modify: `scripts/audit-rules.mjs`
- Modify: `scripts/verify-restore.mjs`（保持零内部源码依赖）
- Modify: `.github/workflows/restore-macos.yml`
- Modify: `.github/workflows/restore-windows.yml`
- Modify: `package.json`
- Modify: `test/audit-rules.test.mjs`、`test/verify-restore.test.mjs:20-59,244-312`（及负向测试）、`test/install.test.mjs:106-160`
- Modify: `AGENTS.md:21,55`、`README.md:76`、`docs/RESTORE.md:120`

**Interfaces:**
- Consumes: Task 1–4 & Task 6 全部产出脚本、`MANAGED_CODEX_TOML_TABLE_KEYS`、`MANAGED_CODEX_MCP_SERVERS`、`validateCodexConfigTomlTemplate`
- Produces: 完整的 `codex/config.toml`（17 组事件、16 个顶层注册脚本 + 3 个受控 MCP）、全仓 `57 个脚本` 语法检查与 `33 个测试文件` 门禁及双平台 CI 覆盖

- [ ] **Step 1: 先更新审计、校验与入口测试断言确认红灯**

1. `test/audit-rules.test.mjs`：将 `codexRegistered` 预期更新为 `16`，新增断言验证 `session-constraints` 双端主题通过与 `codex/config.toml` 单向白名单存在性校验生效。
2. `test/verify-restore.test.mjs`：
   - 更新 `HOOK_FILES`（17 个顶层 `.mjs`）与 `makeCodexHome`（生成 `hooks/lib/{hook-utils,compaction-guard}.mjs` stub）；
   - **更新既有全量老机升级用例（L244-312，特别是 L255-261）**：在 `codexHome/config.toml` 预置与两份 CI workflow 一致的老机哨兵夹具（`model = "gpt-6.2-sol"`、`[model_providers.custom]` 含 `base_url = "https://ci.example/v1"`、`[projects."/ci/kept-project"]`、`[hooks.state."ci:key"]`、`[mcp_servers.chrome-devtools]` 含 `"--workspace=/"`、`[mcp_servers.node_repl]`）；
   - 新增负向断言：删除老机保留哨兵段或删除 `hooks/lib/hook-utils.mjs` 时，`verify-restore.mjs` 返回退出码 `1`。
3. `test/install.test.mjs`：同步 `expectedTests`（33 个测试文件）与 `pkg.scripts.check`（57 个脚本）覆盖全部新增脚本与测试。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd <global-claude-settings> && node --test test/audit-rules.test.mjs test/verify-restore.test.mjs test/install.test.mjs`
Expected: FAIL（模板、审计脚本、校验脚本与 `package.json` 尚未同步）。

- [ ] **Step 3: 更新规则、Agent、模板、审计、验证脚本、CI 与文档**

1. `codex/AGENTS.md`（控制总行数 ≤ 375、总字节 ≤ 38 KB，严格遵守 `shuorenhua`）：按 Spec §4.1.1 完成 5 处升级（选项提问收尾约束、注释说人话三条硬标准、会话级授权与边界持久化、Hook 标注、CreatorFramework 两档直读清单）。
2. `codex/agents/general.toml`：按 Spec §4.1.2 补充 `AGENTS.local.md`/目录规则与原生 `apply_patch` 约束。
3. `codex/config.toml`：合入 `[mcp_servers.ben-cocos-mcp]` 并注册全部 17 组 Hooks（命令格式 `'node "{{CODEX_HOME}}/hooks/<file>.mjs"'`）。
4. `scripts/audit-rules.mjs`：新增 `session-constraints` 双端主题；更新能力级单端独占清单（`agOnlyHooks = ['enforce-chinese-ui.mjs']`、`codexOnlyHooks = ['ask-user-question-validator.mjs']`）；调用 `validateCodexConfigTomlTemplate` 对 `codex/config.toml` 做单向存在性校验。
5. `scripts/verify-restore.mjs`（仅使用 `node:*`，零内部源码依赖）：更新 `EXPECTED_CODEX_HOOK_FILES`（17 个按字母序）、校验 `hooks/lib/{hook-utils,compaction-guard}.mjs`；当 `VERIFY_EXPECT_PRESERVED_CONFIG=1` 时断言老机 `~/.codex/config.toml` 保留哨兵项（`model = "gpt-6.2-sol"`、`[model_providers.custom]`、`[projects."/ci/kept-project"]`、`[hooks.state."ci:key"]`、`"--workspace=/"`、`[mcp_servers.node_repl]`）同时包含新受管 Hooks 与 `[mcp_servers.playwright]`、`[mcp_servers.ben-cocos-mcp]`。
6. `.github/workflows/restore-macos.yml` 与 `.github/workflows/restore-windows.yml`：在老机升级步骤（`VERIFY_EXPECT_PRESERVED_CONFIG=1`）同步预置上述完全一致的老机 `~/.codex/config.toml` 夹具。
7. `package.json`（57 个脚本语法检查 + 33 个测试文件）、`AGENTS.md`（第 21 行 `codex/config.toml` 受控段合并与漂移诊断说明、第 55 行更新为 `57 个脚本` 与 `33 个测试文件`）、`README.md:76`、`docs/RESTORE.md:120` 同步更新。

- [ ] **Step 4: 运行全量门禁与双场景临时 HOME 端到端恢复验证**

Run:
```bash
cd <global-claude-settings>
npm run check
node scripts/audit-rules.mjs --strict
```
并在隔离临时 `HOME` 分别跑一遍空目录全量 `restore` + `verify-restore.mjs` 与老机预置 `config.toml` 升级 `restore` + `VERIFY_EXPECT_PRESERVED_CONFIG=1 verify-restore.mjs`，确认退出码均为 `0` 且 `codex/AGENTS.md` 零告警。

- [ ] **Step 5: 提交 Task 7**

```bash
cd <global-claude-settings>
git add codex/AGENTS.md codex/agents/general.toml codex/config.toml scripts/audit-rules.mjs scripts/verify-restore.mjs .github/workflows/restore-macos.yml .github/workflows/restore-windows.yml package.json test/audit-rules.test.mjs test/verify-restore.test.mjs test/install.test.mjs AGENTS.md README.md docs/RESTORE.md
git commit -m "feat(codex): 对齐规则与模板、接入受控合并 CI 验证并更新全仓门禁"
```

---

### Task 8: 双仓本机安全下发、防倒灌复核与 `codex-cli 0.177.4` 冒烟验收

**Files:**
- 本机应用目标（非仓内源码改动）：
  - `~/.codex/{AGENTS.md,config.toml,agents/,hooks/}`
  - `~/.gemini/config/plugins/codex-migrated/hooks/`（同步仓库领先本机的 `safe-git-grep.mjs`、`stop-guard.mjs` 及测试）
  - `<CreatorFramework 根>`（主仓及 `develop` worktree 的私有配置项）

**Interfaces:**
- Consumes: Task 1–7 完成并通过 `npm run check` 的双仓最新状态
- Produces: 双边 `in-sync` + `doctor` 全绿实证记录、脱敏后的本机 `~/.codex/config.toml` 保真核对记录

- [ ] **Step 1: 下发 `<global-claude-settings>` 到本机并核对防倒灌**

```bash
cd <global-claude-settings>
node install.mjs --status
node install.mjs --dry-run
node install.mjs
node install.mjs --status
node install.mjs --doctor --json
```
Expected:
- `--dry-run` 仅计划写入 Codex 侧 4 项（含无损合并 `~/.codex/config.toml`）与 Antigravity 领先本机的 `plugins/codex-migrated/hooks`；
- 下发后 `--status` 全部受管项为 `in-sync`；
- `--doctor --json` 全绿，`antigravity:json-integrity` 确认校验全部 6 份 JSON、`codex:hooks` 确认至少 17 个已注册命令脚本全部存在且无残留占位符。

- [ ] **Step 2: 脱敏核对本机 `~/.codex/config.toml` 个人配置无损保留**

运行只读脱敏 Node 校验脚本（严禁打印任何 token/key 值），核对：
- 顶层 `model`、`approval_policy`、`model_provider`、`model_catalog_json` 与下发前一致；
- `[projects.*]` 节数（116）、`[plugins.*]` 节数、`[hooks.state.*]` 节数、`[desktop*]`、`[mcp_servers.node_repl]` 与 `[mcp_servers.chrome-devtools]` 的 `"--workspace=/"` 全部完整保留；
- `[mcp_servers.playwright]` 与全部 17 组受管 `[[hooks.*]]` 已正确写入。

- [ ] **Step 3: 下发 `<CreatorFramework-ai>` 到主仓与全部 linked worktree**

```bash
cd <CreatorFramework-ai>
npm run status:all
node install.mjs --dry-run --all-worktrees
npm run restore:all
npm run status:all
npm run doctor:all
```
Expected:
- 主仓与 `develop` worktree 全部 42 项 `in-sync` / `worktree-symlink`；
- `doctor:all` `ok: true`、`fail: 0`、`warn: 0`；
- `<CreatorFramework 根>` 与其 `develop` worktree 的 `git status --short` 不引入任何未忽略的新文件，主仓追踪的 `.codex/config.toml` / `AGENTS.md` / `.claude/hooks/*` 零改动；
- 验证主仓与 `develop` worktree 的 `agent-tools/hooks/cf-codex-hook.mjs` 均可直接执行。

- [ ] **Step 4: 用本机 `codex-cli 0.177.4` 做配置解析与 Hook 离线载荷冒烟验证**

```bash
/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex debug prompt-input "ping" > /dev/null
```
并使用真实 Codex `0.177.4` 载荷格式通过管道离线冒烟调用本机 `~/.codex/hooks/{safe-git-grep,enforce-plain-comments,no-chrome-bring-to-front,stop-guard,creatorframework-pre-tool-guard}.mjs`（使用临时隔离 `CODEX_HOOK_STATE_DIR` / `CF_CODEX_HOOK_STATE_DIR`），确认零解析报错且输出严格符合 Schema（如实记录 `/compact`、实时 `SubagentStart(reviewer)` 与 `chrome-devtools` MCP 改参需在真实交互会话于 `/hooks` 信任后验证的残余项）。

- [ ] **Step 5: 检查两仓 Git 状态与收尾交接**

确认 `<global-claude-settings>` 与 `<CreatorFramework-ai>` 工作区均干净（是否 `git push` 遵循用户明确确认，不在未获指令时强行 push 远端）；向用户汇报全部变更、验证证据与下次启动 Codex 在 `/hooks` 核对信任指纹的提示。
