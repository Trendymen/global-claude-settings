# 双仓 Codex 能力补齐、TOML 受控合并与双端同步设计

## 1. 背景与目标

当前全局配置仓 `global-claude-settings` 与个人配置私仓 `CreatorFramework-ai` 已完成 Antigravity 侧的规则、Hook 门禁、防压缩重注和受控 JSON 合并体系，但 Codex 侧仍存在能力落差：

1. 全局层缺少 5 类在 Antigravity 已落地的确定性门禁与保护：`git grep` 防 macOS 内存泄漏硬拦截、JS/TS 注释说人话硬拦截、`chrome-devtools` 后台焦点强制改参、Spec/Plan 文档审查 `Stop` 强闭环与选项提问/冒号悬空 `Stop` 兜底、上下文压缩后的会话约束持久化与自动重注；此外 `prefer-node-script.mjs` 缺少同会话去重，`codex/AGENTS.md` 与 `codex/agents/general.toml` 在硬约束细节上落后于反重力规则。
2. `global-claude-settings` 的 `codex/config.toml` 目前只支持整文件覆写，不能在已有本机配置上安全下发新的 Hooks、基础开关和受控 MCP，否则会覆盖本机 `model`、`model_providers`、`projects`、`plugins`、`desktop` 和 `hooks.state`；另外仓库内存在 2 处现网待修/待发项（`src/doctor.mjs:418` 校验 sidecar 路径笔误；仓库内 2 个反重力 Hook 修复领先本机尚未下发）。
3. `CreatorFramework-ai` 私仓中，反重力已具备 `git commit` 违规参数硬拦截、规则已读追踪与写前/MCP 前补读、`Stop` 阶段未跑 `tscheck.mjs` 强制续跑，以及跳过空转发壳的两档分级直读路由和多 worktree MCP 端口隔离规则；Codex 侧仅有静态提醒，缺少硬拦截与状态闭环。

本次设计目标是结合最新版 Codex CLI（已对本机 `ChatGPT.app` 内置 `codex-cli 0.177.4` 与独立版 `0.171.0` 完成全量 23 份内置 Hook JSON Schema 与 `CoreToolRuntime` 符号实证）和 Antigravity 各自的能力边界，把上述缺失能力以符合 Codex 原生协议的方式补齐到 Codex 侧，在 `global-claude-settings` 与 `CreatorFramework-ai` 两个仓库完成同步与测试验证，并安全下发到本机各应用位置（`~/.codex`、`~/.gemini/config`、`CreatorFramework` 主仓及所有 linked worktree）。

### 1.1 非目标与约束边界（已由用户确认）

以下内容明确排除在本次改造范围外：

1. **不接入 `claude-mem` 到 Codex**：Codex 继续使用原生 `[memories]`，不配置 `claude-mem` MCP、Hooks 或开启转录摄取。
2. **不删除现有 `ask-user-question-validator.mjs`**：虽然 `0.171.0` 与 `0.177.4` 中 `request_user_input*` 均未接入 `PreToolUse`，但保留该脚本与注册项以兼容未来新版 Codex 开放该事件，同时用 `Stop` 钩子补齐兜底。
3. **不补齐 `CreatorFramework-ai` 剩余 7 个私有 Skill 的 `agents/openai.yaml`**。
4. **不照搬 Antigravity 独占的 `enforce-chinese-ui.mjs`**：Codex 无 `update_steps`/`update_focus`/`toolSummary`，其 `update_plan` 与 `request_user_input*` 不触发 `PreToolUse`；保留 `codex/AGENTS.md` 中文硬约束，不增加易误报的纯文本拦截。
5. **不修改 `CreatorFramework` 主仓库 Git 追踪文件**：包括团队 `AGENTS.md`、`.codex/config.toml` 与 `.claude/hooks/net-guard-commit-reminder.mjs`；私仓内的 `CLAUDE.local.md` 亦保持不动。
6. **保持两仓零外部依赖与跨平台约束**：纯 Node ESM（`node:*`），兼容 macOS 与 Windows（含路径分隔符、引号与大小写差异），严禁把密钥、Token、本机用户名路径或临时运行数据写入仓库。

---

## 2. Codex `0.177.4` / `0.171.0` 实证协议基线

对 `0.177.4`（`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`）与 `0.171.0` 二进制对比确认，全部 23 份 Hook Schema 与 4 个底层 `CoreToolRuntime` 实现保持向后兼容，且 `0.177.4` 在 `PreToolUse` / `PostToolUse` 输入新增了 4 个可选字段。所有 Codex Hook 严格按以下协议编写：

1. **底层工具名与载荷格式**：
   - Shell 执行（`ExecCommandHandler` / `WriteStdinHandler`）：`tool_name` 为 `"Bash"`，`tool_input` 为 `{ "command": "<cmd>" }`；为兼容不同模型形态与后续版本，matcher 覆盖 `^(Bash|exec_command|shell|shell_command)$`，脚本内同时读取 `tool_input.command ?? tool_input.cmd`。
   - 补丁与编辑（`ApplyPatchHandler`）：`tool_name` 为 `"apply_patch"`（aliases `["Write", "Edit"]`），`tool_input` 为 `{ "command": "<patchText>" }`；matcher 覆盖 `^(apply_patch|Write|Edit|create_file_code|replace_lines_code|copy_file_code|move_file_code|rename_file_code)$`。
   - MCP 调用（`McpHandler`）：`tool_name` 为 `"mcp__<server>__<tool>"`，`tool_input` 直接为参数对象（如 `{ "pageId": 1, "bringToFront": true }`）。
2. **`0.177.4` 新增输入字段兼容**：
   - `review_only: boolean`（`PreToolUse`）：为 `true` 时表示仅做记录型预审、工具不会实际执行且后续无 `PostToolUse`。所有带会话状态写入的观察/提醒去重钩子（`prefer-node-script`、`cf-codex-hook` 的 `remindedGuards`）必须跳过写盘；纯决策/改参钩子（`safe-git-grep`、`enforce-plain-comments`、`no-chrome-bring-to-front`、`git commit` 硬拦截）照常评估返回结果。
   - `workspace_cwd: string`（`PreToolUse` / `PostToolUse`）：作为定位工作区目录时的回退候选（优先 `cwd`，缺省或解析失败时回退 `workspace_cwd`）。
   - `tool_target_is_remote: boolean`（`PreToolUse` / `PostToolUse`）：为 `true` 时跳过对目标路径的本地文件系统探测（如 `isPythonProjectDir`）。
   - `parent_tool_use_id: string`（`PreToolUse` / `PostToolUse`）：记录外层 shell 拦截 `apply_patch` 时的父工具调用 ID（不影响主逻辑，忽略即可）。
3. **输出 JSON Schema 硬约束（`additionalProperties: false`）**：
   - `PreToolUse` **无改写放行**：**严禁单独返回 `permissionDecision: "allow"`**（二进制会报错 `PreToolUse hook returned unsupported permissionDecision:allow`），必须静默退出（空 stdout）或仅返回 `{}`。
   - `PreToolUse` 拦截：返回 `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "<原因>" } }`。
   - `PreToolUse` 改写参数：必须同时返回 `permissionDecision: "allow"` 与 `updatedInput`（MCP 工具直接传改写后的参数对象；Shell 传 `{ "command": "..." }`）。严禁返回 `continue: false`、`suppressOutput`、`stopReason`、`permissionDecision: "ask"`。
   - `PreToolUse` / `UserPromptSubmit` / `SessionStart` 注入上下文：返回 `{ "hookSpecificOutput": { "hookEventName": "<事件名>", "additionalContext": "<文本>" } }`（或顶层 `systemMessage`）。
   - `PostToolUse`：仅返回 `systemMessage` 或 `hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "..." }`，严禁返回 `suppressOutput`。
   - `PostCompact`：Schema 不支持 `hookSpecificOutput`，仅做状态标记与静默退出。
   - `Stop` 强制续跑：先检查 `input.stop_hook_active === true` 时直接退出防死循环；需要拦截时返回 `{ "decision": "block", "reason": "<非空提示>" }`。
4. **跨事件状态与日志锚点**：
   - `SubagentStart` 传入的 `session_id` 经实证直接继承父/根会话 ID，`agent_type` 为角色名（如 `"reviewer"`），`matcher` 匹配 `agent_type`；但 `send_message`（复用原 reviewer 做 `RE_REVIEW`）不触发 `SubagentStart` 也不触发 `PostToolUse`，需在 `Stop` 阶段补充扫描 `transcript_path` 核销。
   - `SessionStart` 的 `matcher` 匹配 `source`（`"compact"`），`PostCompact` 的 `matcher` 匹配 `trigger`（`"auto|manual"`）；`UserPromptSubmit` 与 `Stop` 忽略 `matcher` 字段。
   - `transcript_path` 在压缩前后原地追加到同一 JSONL：压缩事件为顶层 `type === "compacted"`；真实用户输入位于 `response_item(type="message", role="user")` 中，需将 `payload.content[i]` 与 `payload.internal_chat_message_metadata_passthrough.content_item_metadata[i]` 同下标配对，仅抽取 `provenance.type === "user"` 且 `type === "input_text"` 的片段；Code Mode 读文件操作记录在 `response_item(type="custom_tool_call", name="exec").input`。
5. **Hook Trust 机制**：
   - 新增或更新 `~/.codex/config.toml` 的 `[[hooks.*]]` 后，Codex 下次启动会提示 `/hooks` 核对并信任对应内容哈希；同步脚本绝不绕过 trust，也绝不清空本机已有的 `[hooks.state.*]`。

---

## 3. 备选方案与核心架构决策（Approaches）

### 3.1 CreatorFramework 专属 Codex Hooks 托管位置

- **方案 A（采用）：全局薄入口 + 私仓脚本委托**
  - `CreatorFramework-ai/payload/tools/hooks/cf-codex-hook.mjs` 承载全部 CreatorFramework 业务规则、状态机与校验逻辑，随 `agent-tools` 整目录软链天然共享给主仓与所有 linked worktree。
  - `global-claude-settings/codex/hooks/` 中的薄入口脚本识别到当前工作区属于 CreatorFramework 时，按“当前 worktree 的 `agent-tools/hooks/cf-codex-hook.mjs` → 主仓根回退”定位，将 stdin 原样转发给子进程并回传 stdout；非 CreatorFramework 仓库秒退。
  - **优点**：不修改主仓 `.codex/config.toml`；不在 `.codex/` 放同层 `hooks.json` 触发 Codex 混用警告；新建 worktree 零重复 trust 审批；两仓职责边界清晰；无需改动 `WORKTREE_SHARED_SYMLINK_PATHS` 或 `init-worktree.js`。
  - **代价**：跨双仓协同需约定稳定的 CLI 参数与 stdin/stdout JSON 契约（通过双仓单元测试锁定）。
- **方案 B（放弃）：全部放进 `global-claude-settings/codex/hooks/`**
  - 会把 CreatorFramework 私有路径、规则表与 `tscheck.mjs` 逻辑固化到通用全局仓，破坏两仓隔离。
- **方案 C（放弃）：在私仓托管项目级 `.codex/hooks.json`**
  - 与主仓追踪的 `.codex/config.toml` 内联 `[[hooks.PreToolUse]]` 同层混用会触发 Codex 警告，且每个新 worktree 都要重新做 hook trust 审批，还要扩充 `WORKTREE_SHARED_SYMLINK_PATHS` 和 `git-exclude`。

### 3.2 `codex/config.toml` 同步策略

- **方案 A（采用）：零依赖行/节级无损受控段合并（`src/toml-merge.mjs`）**
  - 目标文件不存在时（全新机器 / CI 临时 HOME）：直接整文件渲染模板。
  - 目标文件已存在时：按显式白名单合并受控表键、受管 `[[hooks.*]]` 块，并对受控 MCP server 表执行**缺失补齐（`ensure-present`）**；原样保留其余所有本机个人项、注释、空行与动态写入段（含穿插排列的 `[projects.*]`、`[hooks.state.*]`、`[plugins.*]`、`[desktop*]`、`[model_providers.*]`、空父表 `[mcp_servers]` 及其子表）。
  - `--status` 比较“受控合并结果 vs 本机现状”，使本机个性化配置下也能准确显示 `in-sync`；`--pull-from-home` 维持 `pullable: false` 并输出受控段（含已存在受控 MCP 的参数差异）只读漂移诊断。
  - **优点**：零外部依赖、无损保注释、不静默倒灌覆盖本机定制参数（如 `chrome-devtools` 的 `--workspace=/`）、支持幂等增量下发、兼容 CI 全新恢复和老机升级。
  - **代价**：需谨慎实现 TOML 字符串/多行字符串/表头词法切分与格式损坏防护，并配完整单元测试。
- **方案 B（放弃）：继续整文件覆盖或手工比对**
  - 每次下发新 Hook 都会覆写本机 `model`、116 个 trusted projects 和 `hooks.state`，只能反复手工改本机配置。

### 3.3 `Stop` 钩子并发冲突治理

Codex 对同一事件下的多个 Hook 并发执行。为避免多个 `Stop` Hook 同时返回相互冲突的 `block` 提示，本次设计将 Codex `Stop` 合并为单一入口 `codex/hooks/stop-guard.mjs`，在单进程内按明确优先级串行裁决：

1. **P1**：Superpowers Spec/Plan 写入后未派发 `reviewer`（先核查 `transcript_path` 是否有 `RE_REVIEW` 的 `send_message` / `spawn_agent` 核销，仍未核销则消费并清除 `pendingStopDocReview`）。
2. **P2**：CreatorFramework 修改 `.ts` 后未成功运行 `tscheck.mjs`（委托 `cf-codex-hook.mjs --event=stop` 消费并清除 `pendingTsCheck`）。
3. **P3**：检查末条助手回复（`last_assistant_message`），区分两类拦截条件（按 `turn_id` 去重）：
   - **冒号悬空（`dangling_colon`）**：所有模式下生效（回复以“请确认以下两点：”等冒号收尾却未附问题属于残缺输出），提示补全具体问题或调用可用提问工具。
   - **多方案纯文本反问（`choices`）**：仅当确认当前会话存在可用提问工具时生效——判定条件为 `input.permission_mode === "plan"`（Plan 模式 `functions.request_user_input` 可用），或 `transcript_path` 中检测到会话暴露/使用过 `request_user_input_async`；默认非 Plan 且无异步提问工具时不拦截，避免迫使模型误调不可用工具。提示文案明确使用 Codex 实际工具名（`functions.request_user_input_async` / Plan 模式 `functions.request_user_input`），不出现 `ask_question`。

任一优先级命中即返回单条 `{ decision: "block", reason }` 并结束；且任何 `stop_hook_active === true` 的续跑回合一律直接放行，彻底杜绝死循环。

---

## 4. `global-claude-settings` 详细设计

### 4.1 规则与 Agent 文件更新

#### 4.1.1 `codex/AGENTS.md`（总增量严格控制在 ≤ 45 行 / ≤ 5 KB，保持在 380 行 / 38 KB 告警线以内）
1. **强化「用户提问」节的选项收尾硬约束**：在既有「用户提问」节内精简补充——当需要用户在多个方案/执行方式间抉择且当前模式提供适用提问工具（`functions.request_user_input_async` 或 Plan 模式 `functions.request_user_input`）时，正文说明差异后直接调用提问工具（推荐项置顶加 `(Recommended)`），禁止以末尾纯文本反问或冒号悬空结束本轮（由 `stop-guard` Hook 兜底）；无适用提问工具、简单是非题或开放输入时用普通文本提问。
2. **强化「说人话（shuorenhua）约束」**：补充代码注释与 JSDoc 三条硬标准（首句白话 ≤25/35 字；禁 `在途`/`缩收`/`落位`/`收口`/`回写`/`回调逻辑层`/非特定语境 `透传`/`抓手`/`赋能`；`void` 方法禁写 `@returns 无返回值`/`void`；内部辅助函数优先单行注释）与 1 组精简正反例，注明由 `enforce-plain-comments` Hook 自动拦截。
3. **新增「会话级授权与边界持久化（防压缩丢失）」节**（精简 6–8 行）：
   - 用户给出覆盖默认规则授权、明确阶段/Git 提交边界或强约束纠偏时，当轮写入 `~/.codex/session-constraints/<session_id>.md`（不写入业务仓库；拿不到 `session_id` 时跳过落盘并在回复中复述边界）。
   - 记录固定包含：用户原话摘录、生效范围、覆盖的默认规则；撤销或调整时原位更新。
   - 压缩后 Hook 自动重注该文件与被挤出窗口的早期用户原话，继续执行前须核对仍有效的用户授权。
4. **同步 Hook 标注（就地追加短句，不另起段落）**：
   - 「Shell 命令使用规则」注明 macOS `git grep` 规则由 `safe-git-grep` Hook 自动拦截；
   - 「浏览器工具选择」注明 `chrome-devtools` 后台焦点规则由 `no-chrome-bring-to-front` Hook 自动改参保护；
   - 「Superpowers Spec / Plan 审查门禁」注明由 `superpowers-document-review-reminder` + `subagent-review-tracker`（`SubagentStart`）+ `stop-guard`（`Stop`）形成闭环拦截。
5. **升级 CreatorFramework 主动 Read 清单**（原地替换 L319-329，几乎不增行数）：
   - 显式跳过 `cocos_creator.mdc` 与 `pre-commit-review.mdc` 两个空转发壳，改为两档直读清单：
     - 动手改代码或审查前必读：`docs/ai/rules/{project,coding,resource-paths}.md` + 沿途局部 `AGENTS.md`；
     - 按场景触发读取：`code-review.md`、`workflow.md`、`.cursor/rules/mcp-use.mdc`、`.cursor/rules/cocos-visual-verification.mdc`、`docs/ai/agent-reference.md`、`docs/agents/domain.md`、`CONTEXT.md`。

#### 4.1.2 `codex/agents/general.toml`
- 在 `developer_instructions` 中补充：
  - 若仓库存在 `<worktree 根>/AGENTS.local.md`，动手前优先读取并按 `AGENTS.local.md` > `AGENTS.md` 执行，同时沿目录补查适用子目录 `AGENTS.md`；
  - 人工编写的代码、配置与文档修改必须使用原生 `apply_patch` 工具，不得用脚本或 Shell 重定向绕过；命中合法批量例外须汇报实际工具与例外原因。

### 4.2 Codex Hooks 模块与生命周期全表

新增公共库目录 `codex/hooks/lib/`（`src/install.mjs` 递归目录同步已原生支持）：

1. **`codex/hooks/lib/hook-utils.mjs`**：
   - 统一 `readStdinJson()`、`writeJson()`、`getSessionId(input)`（`session_id ?? sessionId ?? thread_id ?? threadId ?? 'default'`）、`sanitizeSessionId(id)`、`getEffectiveCwd(input)`（依次读取 `cwd`、`workspace_cwd`、`current_working_directory`、`project_root`、`process.cwd()`）；
   - 状态目录解析：`process.env.CODEX_HOOK_STATE_DIR || path.join(homedir(), '.codex', 'hook-state')`，提供 `readSessionState(sessionId)` / `writeSessionState(sessionId, state)`：
     - 目录权限 `0700`、文件权限 `0600`；
     - **原子写盘**：写入同目录随机临时文件 `.tmp-<pid>-<rand>` 后调用 `fs.renameSync` 原子替换目标文件，并在写入后惰性清理超过 7 天的旧状态文件，避免并发 Hook 写坏 JSON；
   - 会话约束文件路径：`getSessionConstraintsPath(sessionId)` → `${process.env.CODEX_CONSTRAINTS_DIR || path.join(homedir(), '.codex', 'session-constraints')}/${safeId}.md`；
   - 工具输入提取器：`extractToolName(input)`、`extractToolCommand(input)`、`extractPatchText(input)`；
   - Codex 规范输出构造器：`buildPreToolDeny(reason)`、`buildPreToolUpdatedInput(updatedInput)`（必带 `permissionDecision: "allow"`）、`buildHookContext(eventName, additionalContext)`、`buildStopBlock(reason)`。
2. **`codex/hooks/lib/compaction-guard.mjs`**：
   - 复用反重力 `compaction-guard.mjs` 的高信号约束检测规则（`shouldPromptConstraintPersistence(prompt)`）；
   - `recordUserPrompt(state, prompt, turnId)`：将当前轮真实用户输入截断摘要（≤400 字符）按 `turnId`/内容去重追加至 `state.userPrompts`（最多保留 60 条），同时记录 `state.lastUserInput`；
   - `scanTranscriptCompactionAndPrompts(transcriptPath)`：
     - 统计顶层 `type === "compacted"` 出现次数 `compactedCount`；
     - 遍历 `response_item(type="message", role="user")`，按 `payload.content[i]` 与 `payload.internal_chat_message_metadata_passthrough.content_item_metadata[i]` **同下标配对**，仅抽取 `provenance.type === "user"` 且 `type === "input_text"` 的片段（`content_item_metadata` 缺失/为空时跳过，绝不混入 `agents_md` 或 `harness` 注入文本）；
   - **单锚点去重状态机**（彻底消除 `PostCompact` 与 `SessionStart(compact)` 同次压缩重复注入）：
     - 以 `transcript_path` 中的 `compactedCount` 作为主锚点（`transcript_path` 缺失或不可读时回退用 `turn_id` 去重）；
     - `PostCompact`：读取当前 `compactedCount`（无 transcript 时用 `turn_id`），仅当锚点严格晚于 `state.lastInjectedCompactionCount`（或回退模式下 `turn_id !== state.lastInjectedTurnId`）时置 `state.pendingCompactionReinject = true`、`state.pendingCompactionAnchor = compactedCount`；若当前锚点已注入则不置位；
     - `SessionStart(compact)`：满足 `compactedCount > state.lastInjectedCompactionCount` 或 `state.pendingCompactionReinject === true` 时生成重注文本并通过 `SessionStart` `additionalContext` 输出，**同时**更新 `state.lastInjectedCompactionCount = Math.max(state.lastInjectedCompactionCount, compactedCount)`、`state.lastInjectedTurnId = turn_id` 并**清除 `state.pendingCompactionReinject = false`**；
     - `UserPromptSubmit`：若 `state.pendingCompactionReinject === true` 或 `compactedCount > state.lastInjectedCompactionCount`，通过 `UserPromptSubmit` `additionalContext` 补注一次，并同步推进锚点与清除 `state.pendingCompactionReinject = false`；
   - `buildCompactionReinjectMessage({ sessionId, state, transcriptPath })`：读取 `session-constraints/<safeId>.md`（截断至 3000 字符）+ 取超出最近 10 轮窗口的早期用户原话（总计 ≤4000 字符），拼装 `[上下文压缩防失忆重注]` 文本。
3. **`codex/hooks/enforce-plain-comments.mjs` 细节边界**：
   - `SKIP_PATH_RE` 同时排除 `codex/hooks/`、`codex-migrated/hooks/`、`agent-tools/hooks/` 及 `*.test/spec.[cm]?[jt]sx?`（防止编辑钩子自身黑话词表被误拦）；
   - `apply_patch` 解析器按 `*** Add/Update/Move/Delete File:` 分文件、按 `@@` 分 hunk，区分 `-` 删除行、上下文行与 `+` 新增行：仅扫描 `+` 新增行中的黑话与无意义 `@returns void`；JSDoc 首句字数与连词定语检查仅当该 hunk 新增了完整的 `/**` 起始块时触发，局部修改多行注释中间续行不误判为首句。

完整注册在 `codex/config.toml` 的 Codex Hooks 清单（按事件组织）：

| 事件 | Matcher | 脚本（`codex/hooks/...`） | 类型 | 核心职责 |
| :--- | :--- | :--- | :--- | :--- |
| `SessionStart` | `compact` | `session-compaction-reinject.mjs` | 新增 | 按单锚点去重通过 `SessionStart` `additionalContext` 重注 `session_constraints.md` 与早期用户原话，并清除 `pendingCompactionReinject` |
| `PostCompact` | `auto\|manual` | `session-compaction-reinject.mjs` | 新增 | 按 `hook_event_name === "PostCompact"` 路由：若当前锚点未注入则标记 `pendingCompactionReinject = true`，作为不触发 `SessionStart(compact)` 时的补注保险 |
| `UserPromptSubmit` | `.*` | `session-context-guard.mjs` | 新增 | ① 记录本轮用户 prompt 供防压缩和 `no-chrome-bring-to-front` 判定；② 消费未完成的 `pendingCompactionReinject` 或新 `compacted` 锚点并注入 `additionalContext`；③ 命中高信号会话边界指令时提醒写入 `~/.codex/session-constraints/<session_id>.md` |
| `UserPromptSubmit` | `.*` | `superpowers-reminder.mjs` | 保留 | 输出 `[技能分流提醒]` |
| `UserPromptSubmit` | `.*` | `creatorframework-agents-reminder.mjs` | 升级 | CreatorFramework 工作区优先委托 `cf-codex-hook.mjs --event=user-prompt-submit`（首次分级提醒 + 写/MCP 意图动态补读）；非 CreatorFramework 含 `AGENTS.local.md` 仓库沿用现有回退提醒 |
| `PreToolUse` | `^(Bash\|exec_command\|shell\|shell_command)$` | `safe-git-grep.mjs` | 新增 | 复用反重力最新 Shell 词法拆解（含命令替换与 `sh/bash/zsh/dash -c` 子 Shell），拦截未跳过二进制的 `git grep`，返回 `permissionDecision: "deny"` |
| `PreToolUse` | `^(Bash\|exec_command\|shell\|shell_command\|apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code\|mcp__ben[-_]cocos[-_]mcp__.*)$` | `creatorframework-pre-tool-guard.mjs` | 新增薄入口 | 仅在 CreatorFramework 工作区委托 `cf-codex-hook.mjs --event=pre-tool-use`：`Bash` 拦截违规 `git commit`（`deny`）与检测 `cocos_mcp.js` 补读；编辑工具与 `ben-cocos-mcp` 检查漏读核心/MCP 规则并注入去重 `additionalContext`（`review_only: true` 时跳过写去重状态） |
| `PreToolUse` | `^(apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code)$` | `enforce-plain-comments.mjs` | 新增 | 按文件与 hunk 解析 `apply_patch`（`tool_input.command`）及兼容字段，校验新增注释中的黑话/长定语/`@returns void`，违规返回 `permissionDecision: "deny"` |
| `PreToolUse` | `^mcp__chrome[-_]devtools__(select_page\|new_page)$` | `no-chrome-bring-to-front.mjs` | 新增 | 检查本会话 `state.lastUserInput` 是否明确要求切前台；未要求时对 `select_page` 返回 `permissionDecision: "allow"` + `updatedInput: { ...tool_input, bringToFront: false }`，对 `new_page` 设 `background: true`；无需改写时静默放行 |
| `PreToolUse` | `^(Bash\|exec_command\|shell\|shell_command\|apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code)$` | `prefer-node-script.mjs` | 升级 | 收敛 matcher 避开 MCP 调用；增加按 `session_id` 去重（`review_only: true` 不写状态、`tool_target_is_remote: true` 跳过本地目录探测） |
| `PreToolUse` | `^(request_user_input\|functions\\.request_user_input\|request_user_input_async\|functions\\.request_user_input_async)$` | `ask-user-question-validator.mjs` | 保留 | 按用户边界保持不动 |
| `PostToolUse` | `^(apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code)$` | `creatorframework-rule-sync-reminder.mjs` | 保留 | 委托 `agent-tools/hooks/check-rule-sync.js --platform=codex` |
| `PostToolUse` | `^(apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code)$` | `creatorframework-tscheck-reminder.mjs` | 升级 | 优先委托 `cf-codex-hook.mjs --event=post-tool-use` 登记 `pendingTsCheck` 并返回提示；委托目标不存在时回退现有即时提醒 |
| `PostToolUse` | `^(exec\|functions\\.exec\|apply_patch\|Write\|Edit\|create_file_code\|replace_lines_code\|copy_file_code\|move_file_code\|rename_file_code)$` | `superpowers-document-review-reminder.mjs` | 升级 | 保留审计日志与即时提醒，同时将待审 `{ paths, modes, updatedAt, transcriptOffsetAtWrite }` 写入会话状态 `pendingStopDocReview` |
| `PostToolUse` | `^(Bash\|exec_command\|shell\|shell_command)$` | `creatorframework-post-tool-tracker.mjs` | 新增薄入口 | 在 CreatorFramework 工作区委托 `cf-codex-hook.mjs --event=post-tool-use`：识别成功执行 `tscheck.mjs` 后清除 `pendingTsCheck`，识别命令读取规则路径后记入 `readRules` |
| `SubagentStart` | `reviewer` | `subagent-review-tracker.mjs` | 新增 | 按继承的父会话 `session_id` 清除 `pendingStopDocReview` |
| `Stop` | （省略） | `stop-guard.mjs` | 新增 | 串行裁决 P1 未审 Spec/Plan（含 `transcript_path` `RE_REVIEW` 核销）-> P2 CreatorFramework 未跑 `tscheck.mjs`（委托 `cf-codex-hook.mjs --event=stop`）-> P3 冒号悬空（全模式）或具备可用提问工具时的多方案反问；命中返回 `{ decision: "block", reason }` |

> 注：`codex/config.toml` 共注册 17 组事件条目、引用 16 个独立顶层 `.mjs` 脚本（`session-compaction-reinject.mjs` 复用于 `SessionStart` 与 `PostCompact`），外加顶层公共库 `creatorframework-root.mjs`（顶层共 17 个 `.mjs` 文件）与 `codex/hooks/lib/{hook-utils,compaction-guard}.mjs`。

### 4.3 `codex/config.toml` 无损受控段合并（`src/toml-merge.mjs`）

#### 4.3.1 仓库模板与本机现状的双边差异声明（遵循防倒灌规则）
本次同步前已逐项核对 `codex/config.toml` 与本机 `~/.codex/config.toml` 的受控 MCP 差异，明确方向如下：

1. **`[mcp_servers.ben-cocos-mcp]`**：本机已有（`type = "http"`, `url = "http://127.0.0.1:3334/mcp"`），仓库模板缺失 → **从本机合入仓库模板**，与 Antigravity 插件 `mcp_config.json` 对齐。
2. **`[mcp_servers.chrome-devtools]`**：仓库模板为跨平台通用参数（无 `--workspace=/`），本机额外带有 macOS 定制参数 `"--workspace=/"` → **受控 MCP 在老机合并时采用 `ensure-present`（缺失补齐、已有保留）**，绝不静默覆盖抹掉本机 `"--workspace=/"`，同时在 `--pull-from-home` 漂移诊断中只读报出参数差异。
3. **`[mcp_servers.playwright]`**：仓库模板已有（与 `codex/AGENTS.md:148` 一致），本机缺失 → 在 `ensure-present` 策略下，**本次下发会向本机补齐 `[mcp_servers.playwright]`**（不触碰本机其他 MCP 如 `node_repl`）。

模板内所有受管 Hook 的 `command` 统一写成 `'node "{{CODEX_HOME}}/hooks/<script>.mjs"'`。

#### 4.3.2 白名单定义（`src/targets/codex.mjs` 导出常量）
1. **`MANAGED_CODEX_TOML_TABLE_KEYS`**（仅合并列出的表下对应键，保留表内其他键与所有子表）：
   - `features`：`['enable_request_compression', 'goals', 'multi_agent', 'memories', 'hooks', 'chronicle', 'js_repl', 'standalone_web_search']`
   - `features.multi_agent_v2`：`['enabled']`
   - `tools.update_plan`：`['enabled']`
   - `sandbox_workspace_write`：`['network_access']`
   - `shell_environment_policy`：`['inherit']`（绝不触碰 `[shell_environment_policy.set]`）
   - `memories`：`['generate_memories', 'use_memories']`（保留 `extract_model`、`consolidation_model`）
   - `agents`：`['max_concurrent_threads_per_session']`
   - `notice`：`['hide_rate_limit_model_nudge']`
2. **`MANAGED_CODEX_MCP_SERVERS`**（采用 `ensure-present` 缺失补齐策略）：
   - `['mcp_servers.chrome-devtools', 'mcp_servers.playwright', 'mcp_servers.ben-cocos-mcp']`
   - **精确表头边界约束**：匹配时严格比对完整表头名（如 `[mcp_servers.chrome-devtools]`）；原样保留空父表 `[mcp_servers]`、其后紧跟的任何子表（如 `[mcp_servers.<name>.env]`）以及其他非受控兄弟表（如 `[mcp_servers.node_repl]`、`[mcp_servers.node_repl.env]`）。
3. **受管 Hooks 数组表识别**：
   - 逻辑组切分规则：识别每个 `[[hooks.<Event>]]`（**不假设其必然包含 `matcher` 键**，兼容省略 `matcher` 的 `[[hooks.Stop]]`）以及紧随其后的一个或多个 `[[hooks.<Event>.hooks]]` 子节为一个逻辑组。
   - 仅当该逻辑组内所有子节的 `command` 均指向 `<codexHome>/hooks/<file>.mjs`（兼容带引号与历史无引号、POSIX 与 Windows 反斜杠）时，视为受管组，整体替换为渲染后的模板受管 Hooks 块（保留首个受管组的位置，移除其余旧位置重复受管组）。
   - **严格保留**：本机所有 `[hooks.state]`、`[hooks.state."..."]` 信任记录，以及任何非 `<codexHome>/hooks/` 路径的用户自定义 `[[hooks.*]]` 组。
4. **明确不覆盖区域**：
   - 所有顶层键（`model`、`approval_policy`、`sandbox_mode`、`notify`、`model_provider`、`model_reasoning_effort`、`model_catalog_json` 等）；
   - `[model_providers.*]`、`[projects.*]`、`[plugins.*]`、`[marketplaces.*]`、`[desktop*]`、`[[skills.config]]`、`[apps.*]`、`[tui*]`、`[hooks.state*]`、`[shell_environment_policy.set]`。

#### 4.3.3 合并算法与 `install-core.mjs` / `install.mjs` 接入契约
1. **错误类复用**：`src/toml-merge.mjs` 在检测到现有 `config.toml` 存在未闭合多行字符串或非法表头（如 `[unclosed`）时，统一抛出既有 `ConfigMergeError`（`src/errors.mjs`，`exitCode = 3`），直接命中 `src/install.mjs:911-914` 既有错误处理分支，不引入未捕获异常类。
2. **`src/targets/codex.mjs` 接入**：
   - 为 `codex:config.toml` 附加 `mergeSpec: { type: 'codex-toml', tableKeys: MANAGED_CODEX_TOML_TABLE_KEYS, mcpServers: MANAGED_CODEX_MCP_SERVERS }`；
   - 新增 `buildCodexDiagnosticEntries({ platform, homeDir, repoRoot })`（对齐 `buildAntigravityDiagnosticEntries` 与 `buildCodexEntries` 的参数风格），供 `--pull-from-home` 输出只读漂移诊断。
3. **`src/install-core.mjs` 接入**：
   - `buildInstallIntent`：在 `includeCodex` 时将 `buildCodexDiagnosticEntries(...)` 并入 `diagnosticEntries`（此前仅覆盖 `includeAntigravity`）；
   - `resolveFilePlan`、`resolveStatusReport` 与 `resolvePullDiagnostics`：当 `entry.mergeSpec?.type === 'codex-toml'` 时，显式分派到 `src/toml-merge.mjs` 的 `mergeCodexConfigToml` 与 `diagnoseCodexConfigTomlDrift`（不走现有 JSON 分支）；
   - 保持 `--no-overwrite` 语义不变：目标 `config.toml` 已存在且传入 `--no-overwrite` 时直接跳过不读不写；
   - 目标 `config.toml` 不存在（新机 / CI 空目录）时直接渲染完整模板 `renderCodexConfig(templateRaw, codexHome)`；
   - 目标 `config.toml` 已存在且合并结果与原文件逐字节相等时，返回 `{ changed: false }`，不写文件也不生成备份，`--status` 判为 `in-sync`。
4. **`--pull-from-home` 漂移诊断**：保持 `pullable: false`，仅输出受控表键、受管 Hooks 集合及已存在受控 MCP 的差异摘要（只打印表名/键名与脱敏状态，严禁打印任何敏感键值或非受控段内容）。

### 4.4 `src/doctor.mjs` 修复与静态门禁 / CI / 测试入口同步

1. **修复 `src/doctor.mjs:418`**：将 `pathApi.join(homeDir, '.gemini', 'antigravity', 'sidecars', 'claude-mem-personal-distill')` 改为 `pathApi.join(agConfigDir, 'sidecars', 'claude-mem-personal-distill')`，并在 `test/doctor.test.mjs` 补充回归断言（确认 `antigravity:json-integrity` 校验全部 6/6 份 JSON）。
2. **同步静态审计（`scripts/audit-rules.mjs`）**：
   - `REQUIRED_PARITY_TOPICS` 新增 `session-constraints`（会话级授权与边界持久化）；
   - 单端观察清单 `agOnlyHooks` / `codexOnlyHooks` 按**能力级单端独占项**维护（Antigravity 独占 `enforce-chinese-ui.mjs`；Codex 独占 `ask-user-question-validator.mjs`）；
   - 对 `codex/config.toml` 执行**单向存在性校验**：确保 `MANAGED_CODEX_TOML_TABLE_KEYS` 与 `MANAGED_CODEX_MCP_SERVERS` 中声明的每一项均存在于模板中（不禁止模板中的非受控新机默认段如 `model`、`[desktop*]`、`[tui]`）。
3. **同步验证脚本与双平台 CI**：
   - `scripts/verify-restore.mjs`：更新 `EXPECTED_CODEX_HOOK_FILES`（17 个顶层 `.mjs`，含 16 个注册脚本与 `creatorframework-root.mjs`），补充校验 `codex/hooks/lib/{hook-utils,compaction-guard}.mjs` 存在性；当 `VERIFY_EXPECT_PRESERVED_CONFIG=1` 时补充断言预置老机 `~/.codex/config.toml` 中的 `model`、`[model_providers.custom]`、`[projects.*]`、`[hooks.state.*]`、`[mcp_servers.node_repl]` 以及本机 `chrome-devtools` 定制参数均被完整保留、且新受管 Hooks 与缺失受控 MCP 已合并生效。
   - `.github/workflows/restore-macos.yml` 与 `.github/workflows/restore-windows.yml`：在老机升级步骤（`VERIFY_EXPECT_PRESERVED_CONFIG=1`）同步预置上述老机 `~/.codex/config.toml` 夹具，确保双平台 CI 真实覆盖老机 TOML 合并。
4. **同步测试与文档入口**：
   - `package.json`：更新 `check` 语法检查列表与 `test` 测试文件列表，纳入 `test/toml-merge.test.mjs`、全部新增 Codex Hook 单元测试，并补齐既有 4 个缺少单测的 Codex Hook 覆盖；
   - `test/{install,audit-rules,verify-restore,doctor}.test.mjs` 同步更新预期脚本清单与计数断言；
   - `global-claude-settings/AGENTS.md`（同步矩阵表第 21 行 `codex/config.toml` 的受控段合并与漂移诊断说明，及第 55 行脚本与测试数量）、`README.md`、`docs/RESTORE.md` 同步更新。

---

## 5. `CreatorFramework-ai` 详细设计

### 5.1 规则对齐（单一事实源）

1. **`payload/rules/AGENTS.local.md`**：
   - **第 4 节「Cocos MCP 使用原则」**：补充两项来自 `creatorframework.md` 的跨端通用约束：
     - 多 worktree 编辑器 MCP 端口隔离（全局 `ben-cocos-mcp` 固定连主仓 `3334`，独立 worktree 的 `.mcp.json` 使用独立端口如 `3335`，操作该 worktree 编辑器须通过 `node agent-tools/cocos_mcp.js call <tool> '<json>'` 或 `COCOS_MCP_URL`）；
     - `ben-cocos-mcp` 4 个本地 schema `parameters: null` 工具调用前须对照 `.cursor/rules/mcp-use.mdc` / `cocos-visual-verification.mdc` 或运行 `node agent-tools/cocos_mcp.js list-tools` 查原始 `inputSchema`，不得盲猜参数。
   - **第 9 节「补充规则入口」**：删除对 2 个空转发壳（`@.cursor/rules/cocos_creator.mdc`、`@.cursor/rules/pre-commit-review.mdc`）的引用，保留直指目标正文的 `@path` 语法并按「动手改代码或审查前必读」（`@docs/ai/rules/project.md`、`@docs/ai/rules/coding.md`、`@docs/ai/rules/resource-paths.md`）与「按场景触发读取」（`@docs/ai/rules/code-review.md`、`@docs/ai/rules/workflow.md`、`@.cursor/rules/mcp-use.mdc`、`@.cursor/rules/cocos-visual-verification.mdc`、`@docs/ai/agent-reference.md`）两档分组，兼顾支持 `@import` 的读取端与 Codex 直读。
2. **`payload/rules/agents-rules/creatorframework.md`**：第 4、5 条精简指向 `AGENTS.local.md` §4，消除重复维护漂移。
3. **`payload/rules/CLAUDE.local.md`**：明确保持不动，不扩大至 Claude Code 侧改造。

### 5.2 Codex 委托 Hook 套件：`payload/tools/hooks/cf-codex-hook.mjs`

新增单一可执行脚本 `payload/tools/hooks/cf-codex-hook.mjs`（带 `#!/usr/bin/env node`、`chmod 0755`），部署到 `agent-tools/hooks/cf-codex-hook.mjs`（天然经 `agent-tools` 共享软链覆盖主仓与全部 linked worktree），**零跨目录导入**（不 `import` `.agents/hooks/`，自包含内联同源 `analyzeGitCommitCommand` 并以对照单元测试锁定与 `payload/hooks/scripts/cf-net-guard-commit.mjs` 行为一致）。

- **调用约定**：`node <worktree-or-root>/agent-tools/hooks/cf-codex-hook.mjs --event=<user-prompt-submit|pre-tool-use|post-tool-use|stop>`，经 stdin 接收 Codex Hook 原始 JSON，按 Codex Schema 向 stdout 输出 JSON（无动作时静默退出 `0`）。
- **状态隔离与原子写盘**：存储于 `${process.env.CF_CODEX_HOOK_STATE_DIR || path.join(os.tmpdir(), 'codex-cf-hooks')}/state/<safe-session-id>.json`，绝不写入业务仓库；采用同目录随机临时文件 + `fs.renameSync` 原子落盘，并在写入时惰性清理 7 天旧状态。
- **规则已读追踪（双来源 + 健壮增量扫描）**：
  1. `PostToolUse(Bash)` 解析命令中出现过的 14 条 `CF_TRACKED_RULE_PATHS`；
  2. 在 `user-prompt-submit` 与 `pre-tool-use` 判定漏读前，按 `state.transcriptScan = { path, offset, mtimeMs }` 增量读取 `input.transcript_path`：
     - 若 `transcript_path` 变化或当前文件 `size < offset`（文件重建/截断），自动重置 `offset = 0`；
     - 单次最多读 1 MB，将新 `offset` 严格对齐到本次缓冲区的最后一个 `\n`（`lastIndexOf(0x0a) + 1`），避免截断半行 JSON 或 UTF-8 多字节字符；
     - 提取 Code Mode `custom_tool_call(name="exec").input` 与 `function_call` 参数中引用过的规则相对路径，命中即记入 `state.readRules[repoKey]`。
- **Codex 必读规则集**：由于 Codex 不加载 `.agents/rules/local-entry.md`，`user-prompt-submit` 与 `pre-tool-use` 检查写前必读规则时，一律同时包含 `AGENTS.local.md`（若当前 worktree 存在）与 `docs/ai/rules/{project,coding,resource-paths}.md`。
- **四个子事件行为**：
  1. **`--event=user-prompt-submit`**：
     - 首次进入某 worktree：输出完整 `[CreatorFramework AGENTS 提醒]`（含跳过空壳的两档分级直读路由与目录 `AGENTS.md` 检查）；
     - 后续新 prompt 命中写意图（`WRITE_INTENT_RE`）或 MCP 意图（`MCP_INTENT_RE`）且不命中排除正则：先同步增量 transcript 扫描，核对 `readRules[repoKey]`，缺失必读规则时输出去重补读提醒（`hookSpecificOutput.additionalContext`）。
  2. **`--event=pre-tool-use`**：
     - **`Bash`（含 `exec_command`）**：
       - 调用自包含 `analyzeGitCommitCommand` 校验 `git commit`：命中 `SKIP_GRPC_GUARD=1`、`--no-verify`/`-n` 或 `Co-Authored-By:` 直接返回 `PreToolUse` `permissionDecision: "deny"`；合规提交静默退出（交由主仓 `.codex/config.toml` 现有 hook 输出提醒，不重复）；
       - 命中 `cocos_mcp.js` 调用且未读 `.cursor/rules/mcp-use.mdc` 时返回去重 `additionalContext` 提醒（`review_only: true` 时不写去重状态，不阻断调用）。
     - **`apply_patch` / 编辑工具**：提取变更文件路径，全部是规则文件本身时跳过；否则同步增量 transcript 扫描后核对必读规则集，缺失时返回去重 `additionalContext` 补读提醒（`review_only: true` 时不写去重状态，不阻断编辑）。
     - **`mcp__ben-cocos-mcp__*`**：核对 `.cursor/rules/mcp-use.mdc` 已读状态，缺失时返回去重 `additionalContext` 提醒（`review_only: true` 时不写去重状态，不阻断调用）。
  3. **`--event=post-tool-use`**：
     - **`apply_patch` / 编辑工具**：提取 `.ts` 路径，登记到 `state.pendingTsCheck = { worktreeRoot, files, updatedAt }`，同时返回简短 `[tscheck 提醒]` `systemMessage`（保持即时反馈）；
     - **`Bash`**：
       - 若命令匹配 `tscheck.mjs` 且 `tool_response` 未表明失败（检测 `exit_code`/`exitCode` 非 0 或标准失败标记如 `Process exited with code [1-9]` / `Found [1-9]+ error`），清除 `state.pendingTsCheck`；
       - 扫描命令中读取的规则路径更新 `state.readRules[repoKey]`。
  4. **`--event=stop`**：
     - 若 `input.stop_hook_active === true` 或 `state.pendingTsCheck.files` 为空，静默退出；
     - 否则清空 `state.pendingTsCheck` 并返回 `{ decision: "block", reason: "[tscheck 未执行提醒] ..." }`。

### 5.3 `CreatorFramework-ai` 清单、审计与测试同步

- `src/manifest.mjs`：`SINGLE_TOOL_FILES` 与 `EXECUTABLE_TOOL_FILES` 新增 `'hooks/cf-codex-hook.mjs'`（受管条目由 41 项增至 42 项，`tools` scope 由 16 项增至 17 项）。
- `AGENTS.md` & `README.md`：更新 42 项矩阵表、总计数及第 5 节测试文件数量说明（9 → 10）。
- `package.json`：`scripts.test` 显式追加 `test/cf-codex-hook.test.mjs`，确保 `npm run check` 自动执行新单测。
- `scripts/audit-repo.mjs`：更新 `MANAGED_ENTRIES.length !== 42` 与通过提示文案。
- `scripts/verify-restore.mjs`：更新 `SINGLE_TOOL_FILES`（长度 15）与 `EXECUTABLE_TOOL_RELS`（含 `'agent-tools/hooks/cf-codex-hook.mjs'`）。
- `test/cf-codex-hook.test.mjs`（新增）：全覆盖 4 个子事件（含与 `cf-net-guard-commit.mjs` 的 `analyzeGitCommitCommand` 行为一致性对照、换行对齐与截断重置的增量 transcript 扫描、必读规则含 `AGENTS.local.md`、`.ts` 编辑登记与 `tscheck.mjs` 成功清除/失败保留、`Stop` 强拦截与 `stop_hook_active` 防死循环、`review_only` 不写状态、跨 worktree 路径识别）。
- `test/install-core.test.mjs` / `test/audit-repo.test.mjs`：更新 42 项与 `tools: 17` 计数断言。

---

## 6. 同步、下发与验收标准

严格遵守两仓 `AGENTS.md` 的双向防倒灌规则：

1. **仓内门禁验收**：
   - `global-claude-settings`：`npm run check` 全绿（全部 `.mjs` 语法检查 + `audit-rules.mjs` 零 error 且 `codex/AGENTS.md` 不触发体量告警 + 全部单元测试通过），并在临时 `HOME` 执行端到端恢复 + `scripts/verify-restore.mjs` 校验（同时覆盖新机空目录恢复与老机 `config.toml` 无损合并）。
   - `CreatorFramework-ai`：`npm run check` 全绿（`audit-repo.mjs` 42 项校验 + 全量 10 个测试文件 + `smoke-restore.mjs` 端到端校验）。
2. **本机安全下发与漂移清零**：
   - `global-claude-settings`：先 `node install.mjs --status` 核对差异，再 `node install.mjs --dry-run` 确认计划（Codex 侧受控合并 `~/.codex/config.toml`、恢复 `~/.codex/AGENTS.md` / `agents/` / `hooks/`，同时下发领先本机的 2 个 Antigravity Hook 修复到 `~/.gemini/config/plugins/codex-migrated/hooks/`），执行 `node install.mjs` 下发，最后跑 `node install.mjs --status`（全部受管项 `in-sync`）与 `node install.mjs --doctor --json`（全绿，且 `antigravity:json-integrity` 确认 6/6 份 JSON 全检）。
   - `CreatorFramework-ai`：先 `npm run status:all` 与 `node install.mjs --dry-run --all-worktrees` 核对，再执行 `npm run restore:all` 同步到主仓与 `develop` worktree，最后跑 `npm run status:all` 与 `npm run doctor:all` 全绿。
   - **安全核实**：下发后核对本机 `~/.codex/config.toml` 中的 `model`、`model_providers.custom`、`[projects.*]`（116 节）、`[plugins.*]`、`[hooks.state.*]`、`[desktop*]`、`[mcp_servers.chrome-devtools]` 的 `"--workspace=/"` 以及 `[mcp_servers.node_repl]` 均完好无损。
3. **交接提醒**：向用户提示下次启动 Codex 时在 `/hooks` 核对并信任新增/更新的 Hook 指纹，并确认两个仓库的 Git 提交与推送状态。
