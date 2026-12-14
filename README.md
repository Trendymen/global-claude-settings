# Codex 与 Antigravity 全局配置备份与恢复

本仓库保存可移植的 Codex、Antigravity（含 `claude-mem`）与共用 skills 全局配置，提供 macOS 与 Windows 的恢复、只读差异检查、回拉同步与自动校验入口。

## 管理范围（三层结构）

| 层级 | 仓库目录 | 目标位置 | 说明 |
| --- | --- | --- | --- |
| **Shared**（所有 `--target` 均生效） | `shared/skills/`、`shared/external-skills.json` | `~/.agents/skills/`、`~/.agents/creatorframework.json` | 3 个自维护 skills 直接恢复（旧目录移至 `~/.agents/.restore-backups/skills/` 防止重复加载）；11 个开源 skills 通过清单独立安装；`--creatorframework-path` 统一写入 `~/.agents/creatorframework.json` |
| **Codex** | `codex/` | `~/.codex/` | 仅恢复 `AGENTS.md`、`config.toml`、`agents/`（4 项）与 `hooks/`（16 个顶层非测试脚本与 `lib/` 2 个公共库）；`config.toml` 新机按模板渲染、老机仅合并受控段并保留本机个人项，`--pull-from-home` 仅输出只读漂移诊断 |
| **Antigravity**（含 `claude-mem`） | `antigravity/` | `~/.gemini/`、`~/.gemini/config/`、`~/.agents/rules/`、`~/.claude-mem/` | 规则文件、`plugins/codex-migrated/` 6 个受管子项、`sidecars/claude-mem-personal-distill/` 5 文件（`sidecar.json`、`prompt.md`、`scheduler-lib.mjs`、`scheduler.mjs`、`scheduler.test.mjs`）、`claude-mem/scripts/` 3 文件（`collect-personal-distill.mjs`、`antigravity-hook-wrapper.{mjs,test.mjs}`）、`workspaces/general/.claude-mem-project`，以及 5 份受控合并 JSON（`config.json` 15 个白名单路径、`claude-mem/settings.json` 36 个行为键 + 幂等补全内置 `general` 环境、`hooks.json` 仅 `"claude-mem"`、`mcp_config.json` 仅 `mcpServers["claude-mem"]`、`skills.json` 幂等合并） |

以下内容不入库，也不会在恢复时清空本机既有状态：认证凭据与 OAuth 会话、`CLAUDE_MEM_OPENAI_COMPAT_API_KEY`、`CLAUDE_MEM_GEMINI_API_KEY`、设备 UUID、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 中的本机业务项目映射、`peekaboo`、市场插件安装包（`superpowers`、`gdrive`）、`engram-memory` 插件及 sidecar、`codex-migrated/agent-tools/`、`sidecar_data/`（含 `scheduler-state.json`）与运行时数据库。

## 快速开始

先安装 Node.js 22+ 与 Git，克隆本仓库后按需执行（将 `<仓库地址>` 替换为实际地址）：

### macOS shell

```bash
git clone <仓库地址> "$HOME/global-claude-settings"
cd "$HOME/global-claude-settings"

# 先只读检查仓库与本机差异
node install.mjs --status

# 恢复全部（shared + codex + antigravity）
node install.mjs

# 同时写入 CreatorFramework 路径（可选；省略时不触碰已有配置）
node install.mjs --creatorframework-path '/Users/你的用户名/projects/CreatorFramework'

# 或仅恢复单端
npm run restore:codex
npm run restore:antigravity

# 安装 11 个第三方开源 skills（独立联网步骤，可先 --dry-run 预览）
node scripts/install-external-skills.mjs --dry-run
npm run skills:install
```

### Windows PowerShell

```powershell
git clone <仓库地址> "$HOME\global-claude-settings"
Set-Location "$HOME\global-claude-settings"

# 先只读检查差异
node install.mjs --status

# 恢复全部，或附带 CreatorFramework 绝对路径（盘符或 UNC）
node install.mjs
node install.mjs --creatorframework-path 'D:\projects\CreatorFramework'

# 安装 11 个第三方开源 skills
node scripts/install-external-skills.mjs --dry-run
npm run skills:install
```

## 新机前置依赖与手动步骤

1. **Antigravity 市场插件**：`superpowers` 与 `gdrive` 不随本仓库复制，请在新机通过 Antigravity 插件市场安装。
2. **`claude-mem` 运行依赖**：需在本地安装 `bun` 与 `thedotmack`（`~/.claude/plugins/marketplaces/thedotmack`），恢复完成后向 `~/.claude-mem/settings.json` 手工填入本机 API Key——默认走 `openai-compatible` 填 `CLAUDE_MEM_OPENAI_COMPAT_API_KEY`，若切回 `gemini` 填 `CLAUDE_MEM_GEMINI_API_KEY`（内置 `general` 环境映射会自动幂等补全，如有业务仓库可按需追加到 `CLAUDE_MEM_PROJECT_ENVIRONMENTS`）。若未检测到上述项，`restore` 末尾会按当前 provider 给出提示而不中断恢复。
3. **11 个外部开源 skills**：`install.mjs` 全程离线，不发起网络请求；通过 `npm run skills:install` 按 `shared/external-skills.json` 分组安装到 `~/.agents/skills/`。

## 常用脚本与校验

```bash
npm run status              # 只读对比仓库与本机差异（含 git/file 时间戳）
npm run restore             # 全量恢复（等价于 node install.mjs）
npm run restore:codex       # 仅恢复 shared + codex
npm run restore:antigravity # 仅恢复 shared + antigravity
npm run pull                # 从本机回拉可自动同步项到仓库
npm run skills:install      # 安装缺失的外部开源 skills
npm run check               # 56 个脚本语法检查 + 32 个测试文件 + 静态可移植性门禁
```

## 验收状态

- **macOS**：自动化测试（`npm run check`）与本机实机迁移验收均覆盖；恢复完成后需独立登录 Codex / Antigravity 并完全重启客户端以加载最新规则与 hooks。
- **Windows（Pending）**：GitHub Actions `restore-windows` 覆盖自动化测试、Junction 清理与产物校验；真实 Windows 机器上的 Codex 登录重启与 `codex mcp list`、Antigravity `skills.json` 加载、`hooks.json` 经 `antigravity-hook-wrapper.mjs` 调用 `bun.exe` 与空项目转发、`mcp_config.json` 启动、含空格 `node.exe` 路径下 `sidecar.json` / `prompt.md` 权限与调度启动、`npm run skills:install`（`npx.cmd`）以及 CreatorFramework worktree hook 触发，仍须在真机单独验收，不能以模拟测试或 CI 替代。

详细参数、双向占位符表（`{{HOME}}` / `{{NODE_BIN}}` / `{{BUN_BIN}}` / `{{CODEX_HOME}}`）、受控 JSON 合并、回滚策略、遗留软链清理、双向同步细则与新机补全步骤见 [docs/RESTORE.md](./docs/RESTORE.md)；AI 协作同步规范见 [AGENTS.md](./AGENTS.md)。
