# Codex 与 Antigravity 配置恢复手册

本手册适用于 macOS 与 Windows。开始前请安装 Node.js 22+ 与 Git；若启用 Antigravity 侧的 `claude-mem`，还需安装 `bun` 与 `thedotmack` 插件源码。

## CLI 参数矩阵与退出码

```text
node install.mjs [--target all|codex|antigravity] [--skip <id[,id...]>] [--creatorframework-path <abs>] [--node-bin <abs>] [--bun-bin <abs>] [--no-overwrite] [--dry-run]
node install.mjs --pull-from-home [--target all|codex|antigravity] [--skip <id[,id...]>] [--no-overwrite] [--dry-run]
node install.mjs --status [--target all|codex|antigravity] [--node-bin <abs>] [--bun-bin <abs>]
node install.mjs --doctor [--target all|codex|antigravity] [--json]
node install.mjs --help | -h
node scripts/install-external-skills.mjs [--only <a,b>] [--force] [--dry-run]
```

- `--target`：`all`（默认）、`codex` 或 `antigravity`。`shared/` 层（3 个共用 skills 与可选 `creatorframework.json`）在三种目标下均生效。
- `--creatorframework-path <abs>`：校验并规范化为目标平台绝对路径（macOS POSIX 路径；Windows 盘符或 UNC 路径），统一写入 `~/.agents/creatorframework.json`，不再写入 `~/.codex/creatorframework.json`。省略时不创建、不修改、不删除已有文件。两端 hook 按 `CREATOR_FRAMEWORK_ROOT` > `~/.agents/creatorframework.json` > `~/.codex/creatorframework.json` > 空串三级回退读取。
- `--node-bin <abs>` / `--bun-bin <abs>`：显式覆盖渲染 `mcp_config.json`、`hooks.json`、`sidecar.json`、`prompt.md` 时使用的可执行文件绝对路径；与 `--pull-from-home`、`--target codex` 互斥。
- `--skip <id[,id...]>`：按 `--status` 输出的受管条目 ID 细粒度跳过指定项（支持逗号分隔与重复传参，例如 `--target codex --skip codex:config.toml`）；仅用于 `restore` 与 `--pull-from-home`，与 `--status`、`--doctor` 互斥。传入未知或不属于当前模式与目标的 ID 时以退出码 `2` 中止，零探测、零写入；被跳过项不读取目标文件也不产生备份。跳过 `antigravity:skills.json` 时，遗留 `codex-migrated/skills/` 同样跳过清理。
- `--dry-run`：仅输出计划，不备份、不写入。
- `--no-overwrite`：跳过所有已存在目标（受控 JSON/TOML 合并目标也不读取、不改写；遗留 `codex-migrated/skills/` 同样跳过并打印重复加载提示）。
- `--status`：只读差异诊断，零写入、零备份、零网络；与 `--pull-from-home`、`--dry-run`、`--no-overwrite`、`--skip`、`--creatorframework-path` 互斥。

`install.mjs` 退出码约定（`install-external-skills.mjs` 用法错误返回 `2`，清单异常或安装失败返回 `1`）：
- `0`：执行成功（含 `--help`、`--dry-run`、`--status`）。
- `2`：参数用法错误（缺值、重复、互斥组合、相对路径、非 `darwin`/`win32` 平台），零探测、零写入。
- `3`：配置校验或迁移冲突（目标/本机 JSON 或 `codex/config.toml` 损坏、结构冲突、或遗留 `codex-migrated/skills/` 混入真实文件/非预期软链），在任何备份或写入之前中止。

## 双向占位符与运行时探测

仓库使用 4 个正交占位符，保证跨机器、跨平台往返零 diff：

| 占位符 | 作用域 | `restore` 正向渲染 | `--pull-from-home` 反向脱敏 |
| --- | --- | --- | --- |
| `{{CODEX_HOME}}` | `codex/config.toml` | `<homeDir>/.codex`（正斜杠） | 不适用（`config.toml` 手工同步） |
| `{{HOME}}` | 文本规则/代理/skills、`skills.json`、`hooks.json`、`mcp_config.json`、`sidecar.json`、`prompt.md` | 文本/`skills.json`/`sidecar.json`/`prompt.md` 用正斜杠绝对路径（`prompt.md` 命令在路径含空格时加双引号）；`hooks.json` 与 `mcp_config.json` 按目标平台规范化（Windows 纯反斜杠，macOS 纯正斜杠） | 匹配正/反斜杠 `homeDir`（Windows 忽略大小写）还原为 `{{HOME}}` 并统一为 `/`，保留原文中的字面 `~` |
| `{{NODE_BIN}}` | `antigravity/hooks.json`、`antigravity/mcp_config.json`、`sidecar.json`、`prompt.md` | 优先级：`--node-bin` > 稳定 Volta shim（`~/.volta/bin/node` 或 `VOLTA_HOME/bin/node.exe` / `AppData/Local/Volta/bin/node.exe`）> `process.execPath` | 严格先脱敏 `{{NODE_BIN}}` 再脱敏 `{{HOME}}`（覆盖 `hooks.json` wrapper、`mcp_config.json`、`sidecar.json` 与 `prompt.md`） |
| `{{BUN_BIN}}` | `antigravity/hooks.json` | 优先级：`--bun-bin` > `~/.bun/bin/bun(.exe)` > `PATH` 探测（Windows 命中 `bun.cmd` 时若同级 `node_modules\bun\bin\bun.exe` 存在则直指 `bun.exe`）> 约定默认路径并打印未检测到提示 | 严格先脱敏 `{{BUN_BIN}}` 再脱敏 `{{HOME}}`，同时兼容 wrapper 与直连 `worker-service.cjs` 形态并规范化引号 |

## 受控配置合并（JSON / TOML）、备份与回滚

以下 6 个文件在已有本机配置时不整份覆写，而是按受管边界做受控合并（5 份 Antigravity / `claude-mem` JSON + 1 份 Codex TOML）；若受管项与模板已一致则 `skip (unchanged)`，不产生冗余备份；若本机文件损坏或存在结构冲突，直接以退出码 `3` 中止且零写入：

1. `~/.gemini/config/config.json`：仅覆盖 16 个白名单叶路径（`plugins.codex-migrated.enabled`、`plugins.swarm.enabled` 与 14 个 `userSettings.*`）。完整保留 `plugins.gdrive`、`plugins.superpowers`、`plugins.gemini-api`、`plugins.engram-memory`、`sidecars`（含 `projectId` 与 `resolvedPermissions`）、`remoteControlEnabled`、`remoteControlHostname` 及其他未知键。
2. `~/.claude-mem/settings.json`：仅覆盖 36 个纯行为键，并对 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 按项幂等确保内置 `general` 条目（`patterns: ["~/.claude-mem/workspaces/general/**"]`，`inherit: ["personal"]`）存在且序列化为 JSON 字符串。完整保留 `CLAUDE_MEM_OPENAI_COMPAT_API_KEY`、`CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID`、全部本机业务项目映射条目及任何未知键；若 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 非合法 JSON 数组或存在重复 `general` 条目，以退出码 `3` 中止。
3. `~/.gemini/config/mcp_config.json`：仅管理 `mcpServers["claude-mem"]`，完整保留 `peekaboo` 等本机 MCP。
4. `~/.gemini/config/hooks.json`：仅管理顶层 `"claude-mem"`（通过 `antigravity-hook-wrapper.mjs` 转发到 `worker-service.cjs`），完整保留其他用户自定义 hook 组。
5. `~/.gemini/config/skills.json`：幂等确保 `entries` 含渲染后的 `<homeDir>/.agents/skills`。保留其他条目、`inherits` 与单条上的 `exclude`/`include_only`；多条等价项若过滤规则互异则以退出码 `3` 交人工合并。
6. `~/.codex/config.toml`：新机空目录按模板整份渲染；已有本机配置时仅合并白名单受控表键、受管 `[[hooks.*]]` 块，并对受控 MCP（`chrome-devtools`、`playwright`、`ben-cocos-mcp`）按缺失补齐（`ensure-present`）处理。完整保留本机顶层键（如 `model`）、`[model_providers.*]`、`[projects.*]`、`[hooks.state.*]`、已有受控 MCP 的定制参数（如 `--workspace=/`）及第三方 MCP / Hooks。

### 备份位置与回滚

- **普通文件、目录与受控合并配置**：覆盖前重命名为同级 `<目标>.before-restore-<时间戳>-<序号>`。回滚时直接删除新目标并将对应备份重命名回原路径即可。
- **共用 skills（`shared/skills/*`）**：`~/.agents/skills/` 会被 Codex 与 Antigravity 共同扫描，同级 `.before-restore-*` 会导致同名 skill 重复加载。因此共用 skills 的旧目录统一备份到扫描目录之外：
  `~/.agents/.restore-backups/skills/<skill名>.before-restore-<时间戳>-<序号>`。
  `~/.agents/skills/` 内不会生成任何 `.before-restore-*` 子目录。回滚时从 `~/.agents/.restore-backups/skills/` 移回即可。

## 遗留 `codex-migrated/skills/` 软链安全迁移

老机若曾在 `~/.gemini/config/plugins/codex-migrated/skills/` 放过指向 `~/.agents/skills/*` 的符号链接（或 Windows Junction），与新引入的 `~/.gemini/config/skills.json` 并存会导致重复加载。

`restore` 会在写入前对该路径执行单层 `lstatSync` 检查（不递归、不跟随链接）：
- 不存在：无动作。
- 空目录（忽略 `.DS_Store`、`Thumbs.db`、`desktop.ini`）、自身是指向 `~/.agents/skills` 的软链，或目录内全部直接子项都是严格指向 `~/.agents/skills/<name>` 的软链（含悬空软链与 Windows `\\?\` 前缀）：自动安全卸载软链并移除该目录，不触碰 `~/.agents/skills/` 实体目录。
- 混入真实文件/子目录，或存在指向 `~/.agents/skills` 之外（含 `.agents/skills-backup` 前缀欺骗）的软链：以退出码 `3` 中止，零备份、零写入，请手工移走无关文件后再重跑。
- 传入 `--no-overwrite` 或 `--skip antigravity:skills.json`：跳过清理并提示确认 `~/.gemini/config/skills.json` 状态。

## 11 个外部开源 Skills 独立安装

`shared/external-skills.json` 声明了 5 个 GitHub 来源共 11 个开源 skills（含 `shuorenhua`、`find-skills`、`code-humanizer`、`remove-ai-comments` 与 7 个 `mattpocock/skills`）。`install.mjs` 永不联网，仅在恢复末尾报告就位数量与缺失清单。需要安装时单独运行：

```bash
# 预览分组 npx 安装命令（零网络）
node scripts/install-external-skills.mjs --dry-run

# 安装全部缺失项（默认跳过已存在目录）
npm run skills:install

# 仅安装指定 skill 或强制重装
node scripts/install-external-skills.mjs --only shuorenhua,grilling
node scripts/install-external-skills.mjs --force
```

Windows 下自动使用 `npx.cmd`（`shell: true`），所有 `source`、`skill` 与 `agent` 名称均先通过严格字符白名单校验；单组失败会继续安装其余组并最终返回退出码 `1`。

## Antigravity 新机补全步骤

1. **安装市场插件**：在 Antigravity 插件市场中安装 `superpowers`、`gdrive` 与 `gemini-api`。
2. **安装 `bun` 与 `thedotmack`（`claude-mem`）**：
   - 安装 `bun`（默认路径 `~/.bun/bin/bun` 或 `bun.exe`），若路径非默认可重跑 `node install.mjs --target antigravity --bun-bin <abs>`。
   - 按 `claude-mem` 官方步骤将插件源码安装到 `~/.claude/plugins/marketplaces/thedotmack`。
   - 注意：`thedotmack` 上游安装器或更新流程可能会再次写入 `~/.gemini/antigravity/mcp_config.json`。本仓库只维护 `~/.gemini/config/mcp_config.json`，若发现 `claude-mem` MCP 重复注册，请检查并清理 `~/.gemini/antigravity/mcp_config.json`。
3. **补全本机私有配置（`~/.claude-mem/settings.json`）**：
   `restore` 已自动补全内置 `general` 环境映射并保留已有业务条目。新机按 `CLAUDE_MEM_PROVIDER` 手工填入本机密钥（默认走 `openai-compatible` 填 `CLAUDE_MEM_OPENAI_COMPAT_API_KEY`；若切回 `gemini` 填 `CLAUDE_MEM_GEMINI_API_KEY`），并按需向 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` JSON 数组字符串追加业务项目映射（切勿提交到 Git）：
   ```json
   {
     "CLAUDE_MEM_OPENAI_COMPAT_API_KEY": "<你的 OpenAI Compatible API Key>",
     "CLAUDE_MEM_PROJECT_ENVIRONMENTS": "[{\"name\":\"general\",\"patterns\":[\"~/.claude-mem/workspaces/general/**\"],\"inherit\":[\"personal\"]},{\"name\":\"example-repo\",\"patterns\":[\"**/example-repo/**\"],\"inherit\":[\"personal\"]}]"
   }
   ```
4. **Sidecar 首次授权**：恢复已包含 `claude-mem-personal-distill` 套件（`sidecar.json`、`prompt.md`、`scheduler-lib.mjs`、`scheduler.mjs`、`scheduler.test.mjs`）。重启 Antigravity 后，按需确认该 sidecar 的执行权限（状态由 Antigravity 写入 `config.json` 的 `sidecars`，后续恢复会自动保留）；新机首次触发且尚无 `scheduler-state.json` 时，`scheduler.mjs` 会自动调用 `agentapi new-conversation` 创建会话并落盘。

## 差异检查与双向同步

同步前务必先执行只读检查：

```bash
node install.mjs --status
```

`--status` 会逐项列出 `in-sync` / `repo-only` / `home-only` / `diff`（`codex/config.toml` 与 5 份受控 JSON 均仅比对受管状态：`codex/config.toml` 按受控合并结果核对白名单表键、受管 Hooks 与缺失受控 MCP；`settings.json` 核对 36 个行为键与内置 `general` 环境条目，不回显、不比对业务项目映射、密钥或 `peekaboo`），并附带仓库侧时间（优先 `git:` 提交时间，非 Git 目录或尚无 Git 提交记录的文件降级为 `file:` mtime）与本机 `file:` mtime，以及遗留软链、11 个外部 skills 和前置依赖状态。

确认方向后再执行同步：
- 本机较新且属于可自动回拉项：`node install.mjs --pull-from-home`（或 `npm run pull:codex` / `npm run pull:antigravity`）。`--pull-from-home` 自动将路径还原为 `{{HOME}}` / `{{NODE_BIN}}` / `{{BUN_BIN}}`，且只提取 `hooks.json` 的 `"claude-mem"` 与 `mcp_config.json` 的 `mcpServers["claude-mem"]`。
- 仓库较新：`node install.mjs`（可先加 `--dry-run` 预演）。
- **手工维护模板**：`codex/config.toml`、`antigravity/config.template.json` 与 `antigravity/claude-mem/settings.template.json` 刻意不由 `--pull-from-home` 覆写。执行 `--pull-from-home` 时会对 `codex/config.toml`、`config.json` 与 `settings.json` 输出只读键名漂移提示（`settings.json` 仅检查模板 36 个受管键与未归类键，不把 `CLAUDE_MEM_OPENAI_COMPAT_API_KEY`、`CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID` 与 `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 报为漂移；所有漂移提示绝不打印敏感值）；具体人工判定边界见 [AGENTS.md](../AGENTS.md)。

## 恢复后校验

```bash
# 1. 仓库全量脚本语法检查、全部测试文件与静态可移植性门禁
npm run check

# 2. 独立校验脚本（零内部依赖）
# 示例：校验全量恢复到隔离目录
VERIFY_TARGET=all VERIFY_HOME="$FAKE_HOME" CODEX_HOME="$FAKE_HOME/.codex" node scripts/verify-restore.mjs

# 3. 独立登录并完全退出重启 Codex 与 Antigravity，核对 MCP 与 hooks
codex --version
codex mcp list
```

## Pending：Windows 实机验收

`npm run check` 与 GitHub Actions `restore-windows` 不能替代真实 Windows 机器上的运行时验收。在完成以下实机核对前，Windows 支持保持 Pending：

1. **Codex**：实机恢复、独立登录并重启 Codex、执行 `codex mcp list`，以及在已配置 CreatorFramework worktree 中触发全部 CreatorFramework 专属 hooks。
2. **Antigravity**：
   - `~/.gemini/config/skills.json` 正常加载 `~/.agents/skills/` 全部 14 个共用 skills 且无重复；
   - `~/.gemini/config/hooks.json` 经 Antigravity 宿主外层引号语义（勿用裸 verbatim `cmd /c`）调用 `node.exe`、`antigravity-hook-wrapper.mjs` 与 `bun.exe` 执行 `worker-service.cjs`，空项目会话转发正常且无 `invalid_cwd`；
   - `~/.gemini/config/mcp_config.json` 正常启动 `claude-mem` MCP；
   - 含空格 `node.exe` 路径（如 `C:\Program Files\nodejs\node.exe`）下，`sidecar.json` 的 `command` / `agent_permissions.access_grants` 与 `prompt.md` 命令渲染、权限匹配及 `scheduler.mjs` 启动实测通过；
   - `npm run skills:install` 通过 `npx.cmd` 正常安装外部 skill；
   - `plugins/codex-migrated/hooks/` 在 CreatorFramework worktree 下正常触发提醒。
