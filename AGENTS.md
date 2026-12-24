# 本仓库协作规则（面向 AI 助手）

本仓库保存可移植的 Codex、Antigravity（含 `claude-mem`）与共用 skills 全局配置。任何「同步/更新/恢复配置」请求，必须遵守以下规则。

## 双向同步防倒灌规则（硬约束）

1. **同步前必跑只读诊断**：动手前先运行 `node install.mjs --status` 查看全部受管项的状态（`in-sync` / `repo-only` / `home-only` / `diff`）、仓库侧时间（`git:` / `file:`）与本机侧 `file:` mtime。严禁不看差异直接盲跑单向 `restore` 或 `--pull-from-home`。
2. **禁止仅凭文件 mtime 判方向**：`git checkout`、复制或编辑工具改写都可能改变 mtime。必须结合**具体内容 diff**、仓库 git 提交时间与本机 mtime 逐项确认更新方向：
   - **仅本机有较新改动**：自动项执行 `--pull-from-home`（按需加 `--target` / `--skip <id>`），手工模板项按下方边界人工审阅合入仓库。
   - **仅仓库有较新改动**：执行 `node install.mjs`（按需加 `--target` / `--skip <id>`，先 `--dry-run` 确认计划）同步到本机。
   - **双边均有独立改动**：先在内存中或人工逐项做语义合并，向用户核对 diff 后，再同步到仓库与本机，确保双方一致且不丢失任一侧改动。
3. **敏感信息零入库、零回显**：严禁把 `CLAUDE_MEM_OPENAI_COMPAT_API_KEY`、`CLAUDE_MEM_GEMINI_API_KEY`、OAuth Token、设备 UUID、本机用户名路径（`/Users/<name>`、`C:\Users\<name>`）或 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 写入仓库或打印到日志。

## 三层同步矩阵：脚本自动 vs 人工/AI 审阅

| 层级与条目 | `--pull-from-home` 行为 | `restore` 行为 | 同步策略 |
| --- | --- | --- | --- |
| `shared/skills/*`（3 项） | 自动回拉并脱敏 `{{HOME}}` | 渲染 `{{HOME}}` 并目录外备份旧目录 | 脚本自动 |
| `shared/external-skills.json` | 不修改 | 只读扫描提示缺失项 | 人工/AI 维护清单 |
| `codex/AGENTS.md`、`codex/agents/`、`codex/hooks/` | 自动回拉并脱敏 `{{HOME}}`（仅 `AGENTS.md`、`agents/`；`hooks/` 原样回拉） | 渲染 `{{HOME}}`（仅 `AGENTS.md`、`agents/`；`hooks/` 原样恢复）并备份覆写 | 脚本自动（注意保持 `AGENTS.md` 中 `<当前 CreatorFramework 根>` 与 `<Codex worktree>/CreatorFramework` 泛化） |
| `codex/config.toml` | **刻意不覆盖**，仅输出受控段只读漂移诊断（不打印敏感值） | 新机按模板渲染 `{{CODEX_HOME}}`；老机仅合并受控表键、受管 Hooks 块与缺失补齐的受控 MCP，保留本机个人项 | 人工/AI 逐段判定 |
| `antigravity/GEMINI.md`、`antigravity/agents-rules/claude-mem-context.md` | 自动回拉并脱敏 `{{HOME}}` | 渲染 `{{HOME}}` | 脚本自动 |
| `antigravity/plugins/codex-migrated/` 6 子项 | 自动回拉并脱敏 `{{HOME}}`（仅 `rules/`、`agents/`） | 仅写入 6 个白名单子项，保留 `agent-tools/` | 脚本自动 |
| `antigravity/hooks.json`、`antigravity/mcp_config.json` | 仅提取 `"claude-mem"` / `mcpServers["claude-mem"]` 并脱敏（`hooks.json` 先 `{{NODE_BIN}}` / `{{BUN_BIN}}` 后 `{{HOME}}`） | 仅合并对应子键并渲染占位符，保留本机其他组与 `peekaboo` | 脚本自动 |
| `antigravity/sidecars/claude-mem-personal-distill/sidecar.json` | 自动回拉并按先 `{{NODE_BIN}}` 后 `{{HOME}}` 脱敏 | 渲染 `{{NODE_BIN}}` 与 `{{HOME}}` | 脚本自动 |
| `antigravity/sidecars/claude-mem-personal-distill/prompt.md` | 自动回拉并按先 `{{NODE_BIN}}` 后 `{{HOME}}` 脱敏 | 渲染 `{{NODE_BIN}}` 与 `{{HOME}}` | 脚本自动 |
| `antigravity/sidecars/claude-mem-personal-distill/{scheduler-lib.mjs,scheduler.mjs,scheduler.test.mjs}` | 自动回拉 | 原样恢复 | 脚本自动 |
| `antigravity/claude-mem/scripts/{collect-personal-distill.mjs,antigravity-hook-wrapper.mjs,antigravity-hook-wrapper.test.mjs}` | 自动回拉 | 原样恢复 | 脚本自动 |
| `antigravity/claude-mem/workspaces/general/.claude-mem-project` | 自动回拉 | 原样恢复 | 脚本自动 |
| `antigravity/skills.json` | **刻意不覆盖** | 幂等确保 `entries` 含 `<homeDir>/.agents/skills` | 模板固定，非必要不动 |
| `antigravity/config.template.json` | **刻意不覆盖**，仅输出只读漂移键名 | 仅合并 16 个白名单叶路径 | 人工/AI 逐键判定 |
| `antigravity/claude-mem/settings.template.json` | **刻意不覆盖**，仅输出只读漂移键名（不回拉也不误报 `CLAUDE_MEM_PROJECT_ENVIRONMENTS`） | 仅合并 36 个白名单行为键，并对 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等补全内置 `general` 条目 | 人工/AI 逐键判定 |

## 手工审阅模板的判定边界

### 1. `codex/config.toml`
- **应同步**：`[features]`、`[features.multi_agent_v2]`、hooks 注册段（`command` 必须写成 `node "{{CODEX_HOME}}/hooks/..."`）、上下文窗口/压缩/搜索/输出样式开关、可移植的 `[model_providers.*]` 能力声明。
- **不同步**：机器绑定路径（如 `model_catalog_json`、App 路径）、凭据与 token、一次性状态（`projects` 信任列表、marketplaces 缓存、环境注入段）。
- **需确认**：`model` / `model_reasoning_effort` 等个人默认值；非 `127.0.0.1` 的网络地址。

### 2. `antigravity/config.template.json`
- **应同步**：跨机器通用的插件启用开关（`plugins.codex-migrated.enabled`、`plugins.swarm.enabled`）与纯行为偏好（`userSettings.*`）。增减白名单路径时必须同步更新 `src/targets/antigravity.mjs` 的 `MANAGED_ANTIGRAVITY_CONFIG_PATHS`。
- **不同步**：市场插件 provenance（`plugins.gdrive`、`plugins.superpowers`、`plugins.gemini-api`）、已停用项（`plugins.engram-memory`）、`sidecars`（含 `projectId` 与 `resolvedPermissions`）、主机名与迁移标记（`remoteControlEnabled`、`remoteControlHostname`、`permissionGrantsV2Migrated`、`sandboxEnabledAtV2Migration`）。

### 3. `antigravity/claude-mem/settings.template.json`
- **应同步**：纯行为开关、模型名、端口、过滤工具列表（`CLAUDE_MEM_SKIP_TOOLS`）等跨机通用键。增减受管键时必须同步更新 `src/targets/antigravity.mjs` 的 `CLAUDE_MEM_MANAGED_KEYS`。
- **不同步（严禁入库）**：任何含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`DEVICE_ID`、`PROJECT_ENVIRONMENTS` 的键。其中 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 仅在 `restore` 时按项幂等确保内置 `general`（`patterns: ["~/.claude-mem/workspaces/general/**"]`，`inherit: ["personal"]`）存在并保留本机全部业务映射，`--pull-from-home` 绝不回拉该键也不将其报为模板漂移。

### 4. `shared/external-skills.json`
- 新增或移除第三方开源 skill 时更新该清单，保持与 `shared/skills/` 零交集，且所有 `source` 与 `name` 均满足 `^[A-Za-z0-9._/@-]+$` 白名单。

## Antigravity ↔ Codex 双端增量同步规范

本仓库用根目录 `parity-sync.json` 记录 `rules-agents`、`hooks`、`config-mcp` 三条轨道的双向同步水位线，配合 `scripts/parity-sync.mjs` 按需切片查看增量。

1. **单端修改不越界**：平时只改 Antigravity 或 Codex 其中一端时，不顺手改另一端，也不运行 `parity:mark` 推进水位线。
2. **明确同步时的标准 4 步流**：
   1. 运行 `npm run parity:diff -- --track <id> --dir <a2c|c2a> --patch` 查看上次水位线以来的增量补丁和 `deferred` 队列（只读检查账本可用 `npm run parity:check`）；
   2. 结合目标端平台能力完成语义迁移，并运行 `npm run check` 验证；
   3. 目标端提交信息末尾附带 `Sync-From: <sourceSide>@<shortSha> (<trackId>)` trailer（一次消化多条源提交就写多行）；
   4. 对本次暂缓、以后还要评估的提交运行 `npm run parity:mark -- --track <id> --dir <dir> --defer <sha> --note "<原因>"`，对已消化的旧暂缓项运行 `npm run parity:mark -- --track <id> --dir <dir> --resolve <shaPrefix>`，最后运行 `npm run parity:mark -- --track <id> --dir <dir> --to <sourceSha>` 推进水位线。
3. **永久不同步项直接跳过**：确认某笔源端提交属于永久单端差异时，直接随水位线推进跳过，不写入 `deferred`。
4. **不下发边界**：`parity-sync.json` 与 `scripts/parity-sync.mjs` 不纳入 `install.mjs` 下发，也不把同步流程说明写入 `antigravity/plugins/codex-migrated/rules/codex-core.md` 或 `codex/AGENTS.md`。

## Codex Hook 开发与维护约定

- Codex hook 与 Claude hook 的生命周期名称相近，但 payload 和输出字段不同；Claude hook 脚本不能直接复制使用。
- Codex hooks 默认可用；若配置中显式声明，使用 `[features].hooks = true`，不使用已废弃的 `codex_hooks`。
- 优先把 hook 放在 `~/.codex/config.toml` 的 inline `[hooks]` 表或 `~/.codex/hooks.json`，同一层不混用；界面警告用 `systemMessage`，给模型的提示用该事件支持的 `hookSpecificOutput.additionalContext`；按实际工具名匹配（Shell 用 `Bash`，补丁用 `apply_patch`），不在 `PreToolUse` 返回 `continue`、`stopReason`、`suppressOutput` 等不支持字段。
- 文档审查联动 Hook 约定：`superpowers-document-review-reminder` 仅登记并提醒；`subagent-review-tracker` 在 `SubagentStart` 登记、在 `SubagentStop` 核对 `REVIEW_DOCUMENT`（SHA256 由 `reviewer` 独立计算）；`stop-guard` 的 Stop 仅提醒文档与 TS 检查，不拦截问号或冒号，也不自动派发 `reviewer`；排查触发以 hook stderr 与运行时诊断为准。
- 新增或修改 hook 后，下一次 Codex 启动可能要求 review/trust，属于正常安全流程，不绕过（除非用户明确要求一次性 `--dangerously-bypass-hook-trust` 验证）。

## 同步后的必做验证

1. **格式解析检查**：确认改动过的 TOML（`codex/config.toml`）与全部 JSON 模板解析无误。
2. **全量自动化门禁**：运行 `npm run check`，确认脚本语法检查、全部测试及全仓库静态可移植性检查通过。
3. **状态与端到端核对**：运行 `node install.mjs --status` 核对双边状态；若修改了恢复逻辑或模板，在临时目录执行一次端到端恢复并用 `scripts/verify-restore.mjs` 校验。
4. **双平台 CI 确认**：推送后确认 GitHub Actions `restore-macos` 与 `restore-windows` 全绿。
