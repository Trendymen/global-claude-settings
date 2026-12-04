# Antigravity 全局配置备份、恢复与共用 Skills 设计

## 1. 目标、范围与架构路线

将 `global-claude-settings` 从纯 Codex 恢复器扩展为 **Codex + Antigravity + Shared** 三层跨平台全局配置备份与恢复器，支持 macOS（`darwin`）与 Windows（`win32`），继续保持零第三方运行时依赖（纯 Node ESM）以及「纯函数计划推导 + 薄 IO 执行」的两阶段可测试架构。仓库名称与 Git remote 保持不变。

### 候选路线比较与选定方案

设计前对比了两条实现路径：

- **方案 A（极简同构 / 整文件模板覆盖）**：`~/.gemini/config/config.json` 与 `skills.json` 均采用与 `codex/config.toml` 同构的整文件覆盖，老机需手动删除旧软链并从 `.before-restore-*` 回填本机状态；`creatorframework.json` 按端双写。优势是代码增量最小；代价是 Antigravity UI、插件市场（`superpowers`、`gdrive`）和 Sidecar 会持续写入 `config.json`，重复运行恢复会覆盖这些本机态。
- **方案 B（受控字段级合并 + 自动迁移安全阀，已选定）**：
  1. 对与本机状态共存的 JSON 配置（`~/.gemini/config/config.json`、`~/.claude-mem/settings.json`、`~/.gemini/config/mcp_config.json`、`~/.gemini/config/hooks.json`、`~/.gemini/config/skills.json`）实施受控白名单/子键合并，完整保留本机态与密钥，无变更时跳过避免冗余备份，JSON 损坏或结构冲突时 fail-fast 零写入；
  2. 通过 `~/.gemini/config/skills.json` 挂载 `~/.agents/skills`，并在默认 `restore` 时用单层 `lstatSync` 自动安全清理纯软链的遗留 `~/.gemini/config/plugins/codex-migrated/skills/`；对 `~/.agents/skills/<name>` 的覆盖备份隔离到扫描目录之外（`~/.agents/.restore-backups/skills/`），避免同级备份触发同名 skill 重复加载；
  3. 将 `--creatorframework-path` 统一写入 `~/.agents/creatorframework.json`，两端 hook 优先读取该文件并向后兼容回退 `~/.codex/creatorframework.json`；
  4. `claude-mem` 记忆体系配置直接并入默认 `antigravity` 恢复目标；
  5. 引入**双向占位符路径机制**：仓库内不存本机绝对路径，也不强行在本机规则/技能里改写 `~`；`restore` 渲染为目标机真实绝对路径，`--pull-from-home` 自动反向脱敏回占位符；
  6. 增加**只读 `--status` 差异诊断**，并在仓库 `AGENTS.md` 固化双向同步防倒灌规则，脚本写入仍保持显式单向（`restore` 与 `--pull-from-home`）。

## 2. 资产边界与双边同步权威

### 2.1 纳入版本控制与恢复的三层资产

#### A. Shared 层（跨端共享，任意 `--target` 均自动激活）
- `shared/skills/requesting-code-review/` ↔ `~/.agents/skills/requesting-code-review/`（从 `codex/skills/` 升格，双向占位符，目录外备份）
- `shared/skills/cocos-editor-devtools/` ↔ `~/.agents/skills/cocos-editor-devtools/`（自建，双向同步，目录外备份）
- `shared/skills/cocos-preview-polyfills-recovery/` ↔ `~/.agents/skills/cocos-preview-polyfills-recovery/`（自建，双向同步，目录外备份）
- `shared/external-skills.json`：11 个第三方开源 skill 的单一声明式清单（含 `shuorenhua`），由独立脚本按需安装，主恢复器保持 100% 离线。
- `~/.agents/creatorframework.json`：仅在传入 `--creatorframework-path <abs>` 时写入，不入库、不自动 pull。

#### B. Codex 层（`--target all` 或 `--target codex`）
- `codex/AGENTS.md` ↔ `~/.codex/AGENTS.md`（双向占位符）
- `codex/config.toml` → `~/.codex/config.toml`（仅 restore，沿用 `{{CODEX_HOME}}` 渲染与整文件备份覆盖，刻意不自动 pull）
- `codex/agents/`（4 个 `.toml`）↔ `~/.codex/agents/`（双向占位符）
- `codex/hooks/`（**8 个**非测试 `.mjs` + 3 个 `.test.mjs`，已移除 `zh-typo-guard.mjs` 与 `session-zh-reminder.mjs`）↔ `~/.codex/hooks/`
- 移除旧目录 `codex/skills/`，消除共用 skill 归属歧义。

#### C. Antigravity 层（`--target all` 或 `--target antigravity`，含 `claude-mem` 联动配置）
- `antigravity/GEMINI.md` ↔ `~/.gemini/GEMINI.md`（`<claude-mem-context>` 全局规则，双向占位符）
- `antigravity/agents-rules/claude-mem-context.md` ↔ `~/.agents/rules/claude-mem-context.md`（规则指针，双向占位符）
- `antigravity/config.template.json` → `~/.gemini/config/config.json`（受控白名单字段级 JSON 合并，刻意不自动 pull）
- `antigravity/skills.json` → `~/.gemini/config/skills.json`（受控 `entries` 数组幂等合并，渲染 `{{HOME}}` 绝对路径，刻意不自动 pull）
- `antigravity/plugins/codex-migrated/` 按 **6 个显式白名单子项**同步（不整目录拷贝，避开运行产物与旧软链）：
  - `plugin.json`（restore + pull）
  - `mcp_config.json`（restore + pull；移除 Unix 专属 `--workspace=/` 与 Codex 对齐）
  - `hooks.json`（restore + pull；全部使用插件内相对路径 `node ./hooks/...`）
  - `rules/`（`codex-core.md`、`codex-superpowers.md`，restore + pull，双向占位符）
  - `agents/`（`architect.md`、`explorer.md`、`general.md`、`reviewer.md`，restore + pull，双向占位符）
  - `hooks/`（6 个活动 hook 含 `no-chrome-bring-to-front.mjs`、`lib/hook-utils.mjs` 及 **5 个** `.test.mjs` 含新增的 `hook-utils.test.mjs`，restore + pull；不含已移除的废弃空壳 `net-guard-commit.mjs`）
- `antigravity/hooks.json` ↔ `~/.gemini/config/hooks.json`（仅管理顶层 `"claude-mem"` 键；restore 按顶层键受控合并并渲染 `{{BUN_BIN}}`、`{{HOME}}`；pull 仅提取 `"claude-mem"` 键并结构化脱敏）
- `antigravity/mcp_config.json` ↔ `~/.gemini/config/mcp_config.json`（仅管理 `mcpServers["claude-mem"]`；restore 按子键受控合并并渲染 `{{NODE_BIN}}`、`{{HOME}}`，保留本机 `peekaboo` 等其他 MCP；pull 仅提取 `mcpServers["claude-mem"]` 并结构化脱敏）
- `antigravity/sidecars/claude-mem-personal-distill/sidecar.json` ↔ `~/.gemini/config/sidecars/claude-mem-personal-distill/sidecar.json`（restore + pull，双向 `{{NODE_BIN}}` / `{{HOME}}`）
- `antigravity/claude-mem/scripts/collect-personal-distill.mjs` ↔ `~/.claude-mem/scripts/collect-personal-distill.mjs`（restore + pull，无硬编码路径）
- `antigravity/claude-mem/settings.template.json` → `~/.claude-mem/settings.json`（受控白名单字段级 JSON 合并，刻意不自动 pull；仅管 30 个纯行为键，保留本机 API Key、设备 UUID 与项目路径映射）

### 2.2 明确排除（不备份、不恢复、不拉取）

- 已停用的 `engram-memory` 插件与 `engram-memory-consolidate` sidecar；
- Antigravity Marketplace 插件源码包（`superpowers`、`gdrive`）及 `gdrive/auth.json`（仅在恢复提示与文档中给出市场安装指引）；
- `~/.gemini/antigravity/` 全部运行态目录、会话库、缓存、内置插件及已删除的冗余 `~/.gemini/antigravity/mcp_config.json`（文档注明 `thedotmack` 上游安装器默认会同时写两处路径，本仓库只维护官方主路径 `~/.gemini/config/mcp_config.json`）；
- `~/Library/Application Support/Antigravity/` 与 macOS plist；
- `~/.gemini/config/projects/`、`~/.gemini/config/node_modules/`；
- `~/.gemini/antigravity-cli/`（`settings.json`、`statusline.mjs`）；
- macOS 专属 `peekaboo` MCP 配置（合并 `mcp_config.json` 时保留本机已有项，不入库、不写入新机）；
- `claude-mem` 运行态与敏感数据（`~/.claude-mem/claude-mem.db`、`chroma/`、`supervisor.json`、`state/`、`CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID`、`CLAUDE_MEM_PROJECT_ENVIRONMENTS`）及 Claude Code 插件目录 `~/.claude/plugins/marketplaces/thedotmack/` 源码主体；
- `codex-migrated` 内已清理的 `agent-tools/` 与 `hooks/net-guard-commit.mjs`；
- 既有 Codex 排除项不变（`projects`、`hooks.state`、认证、sessions、worktrees、`notify`、`node_repl`、`/Applications/...`、marketplace 缓存等）。

### 2.3 首次迁移的双边权威方向与项目路径策略

- **Codex 侧已预对齐部分（保持现状）**：`codex/hooks/`（8 个非测试脚本 + 3 个测试文件）、`codex/agents/`（4 个 `.toml`，`reviewer.toml` 转用 `{{HOME}}` 占位符）、`codex/config.toml`（已移除 `zh-typo-guard.mjs`）均已与本机对齐。
- **以本机最新内容为准并脱敏入库**：
  - `~/.codex/AGENTS.md`（2026-12-04 最新内容）→ `codex/AGENTS.md`；
  - `~/.agents/skills/requesting-code-review/`（以本机 2026-12-03 `SKILL.md` 为准并保留仓库 11-24 润色稿的 `code-reviewer.md` 与 `references/reviewer-contract.md`）+ 2 个自建 Cocos skill → `shared/skills/`；
  - 本机最新 `codex-migrated`（6 项）、`GEMINI.md`、`claude-mem` 配置与脚本 → `antigravity/`。
- **规则文件中个人项目目录路径策略（避免跨机冲突）**：
  - **CreatorFramework 路径**：`codex/AGENTS.md` 中所有 CreatorFramework 目录引用统一保持仓库既有泛化表述 `<当前 CreatorFramework 根>`（与第 8 节 `--creatorframework-path` 跨盘符设计和既有 `test/install.test.mjs` 断言一致），同步回本机后消除本机旧硬编码路径；
  - **`opencodex-relay` 路径**：`codex/AGENTS.md` 与 `antigravity/plugins/codex-migrated/rules/codex-core.md` 中的 `/Users/liuzhuo/webstorm_project/opencodex-relay` 统一脱敏为 `{{HOME}}/webstorm_project/opencodex-relay`（`restore` 渲染为目标机 `<homeDir>/webstorm_project/opencodex-relay`，`pull` 还原回 `{{HOME}}/webstorm_project/opencodex-relay`）；
  - **共用技能与审查契约路径**：规则、代理与 `reviewer-contract.md` 中所有用户主目录下 `.agents/skills/...` 路径统一存为 `{{HOME}}/.agents/skills/...`。

## 3. 仓库目录结构与模块拆分

```text
global-claude-settings/
├── install.mjs / install.sh / install.ps1
├── package.json
├── AGENTS.md / README.md
├── docs/
│   ├── RESTORE.md
│   └── superpowers/{specs,plans}/...
├── src/
│   ├── install-core.mjs             # CLI 解析、target 编排、占位符渲染/脱敏规划、统一执行计划与 --status 差异计算
│   ├── install.mjs                  # 只读状态采集（含目录快照、JSON 原文、lstat 软链检查、二进制/git 时间探针）、执行壳、收尾提示
│   ├── placeholders.mjs             # 双向占位符纯函数：文本/JSON 字符串层级渲染与脱敏、hooks/mcp/sidecar 结构化脱敏
│   ├── json-merge.mjs               # 受控白名单对象合并、顶层/嵌套子键合并、skills.json 数组去重合并、损坏 fail-fast
│   ├── external-skills.mjs          # 外部 skill 清单校验、本地缺口检查、分组 npx 命令计划生成
│   └── targets/
│       ├── shared.mjs               # 3 个自维护 skill（目录外备份）+ ~/.agents/creatorframework.json
│       ├── codex.mjs                # codex/{AGENTS.md,config.toml,agents,hooks}
│       └── antigravity.mjs          # GEMINI.md、rules、config/skills/hooks/mcp 合并、codex-migrated 6 项、sidecar、claude-mem、遗留软链清理
├── shared/
│   ├── skills/
│   │   ├── requesting-code-review/
│   │   ├── cocos-editor-devtools/
│   │   └── cocos-preview-polyfills-recovery/
│   └── external-skills.json
├── codex/
│   ├── AGENTS.md
│   ├── config.toml
│   ├── agents/
│   └── hooks/
├── antigravity/
│   ├── GEMINI.md
│   ├── agents-rules/claude-mem-context.md
│   ├── config.template.json
│   ├── skills.json
│   ├── hooks.json
│   ├── mcp_config.json
│   ├── sidecars/claude-mem-personal-distill/sidecar.json
│   ├── claude-mem/
│   │   ├── settings.template.json
│   │   └── scripts/collect-personal-distill.mjs
│   └── plugins/codex-migrated/
│       ├── plugin.json
│       ├── mcp_config.json
│       ├── hooks.json
│       ├── rules/{codex-core.md,codex-superpowers.md}
│       ├── agents/{architect.md,explorer.md,general.md,reviewer.md}
│       └── hooks/
├── scripts/
│   ├── verify-restore.mjs
│   └── install-external-skills.mjs
└── test/
    ├── install.test.mjs
    ├── placeholders.test.mjs
    ├── json-merge.test.mjs
    ├── antigravity.test.mjs
    ├── external-skills.test.mjs
    └── verify-restore.test.mjs
```

核心纪律不变：`src/install-core.mjs`、`src/placeholders.mjs`、`src/json-merge.mjs`、`src/external-skills.mjs` 与 `src/targets/*.mjs` 全部为**零文件系统 IO、零宿主环境依赖的纯函数**；所有 `fs`、`os`、`process` 与外部探测集中在 `src/install.mjs` 和 `scripts/*.mjs`，通过依赖注入测试 macOS 与 Windows 双平台路径。

## 4. 双向占位符与跨平台路径契约

仓库定义 4 个职责正交、互不重叠的占位符：

| 占位符 | 作用域 | `restore` 正向渲染规则 | `--pull-from-home` 反向脱敏规则 |
| --- | --- | --- | --- |
| `{{CODEX_HOME}}` | 仅 `codex/config.toml` | `<homeDir>/.codex`（正斜杠，保持既有行为） | 不适用（`config.toml` 不自动 pull） |
| `{{HOME}}` | `home-text` 文本文件、`skills.json`、`hooks.json`、`mcp_config.json`、`sidecar.json` | 文本/Markdown/TOML/`skills.json`/`sidecar.json` 渲染为正斜杠绝对路径（`darwin`: `/Users/<u>`，`win32`: `C:/Users/<u>`）；`mcp_config.json` 与 `hooks.json` 在解析后的 JSON 字符串值层级替换并对整条路径按目标平台规范化（`win32` 纯反斜杠、`darwin` 纯正斜杠） | 同时匹配正斜杠与反斜杠形式的当前 `homeDir`（`win32` 盘符与路径大小写不敏感），还原为 `{{HOME}}` 并将其后路径段分隔符规范化为 `/`；**不改写原文中合法的字面 `~`** |
| `{{NODE_BIN}}` | `antigravity/mcp_config.json`、`sidecar.json` | 按优先级解析：① `--node-bin <abs>`；② 稳定 Volta shim（`darwin`: `<homeDir>/.volta/bin/node`；`win32`: `VOLTA_HOME/bin/node.exe` 或 `<homeDir>/AppData/Local/Volta/bin/node.exe`）若存在；③ 当前 `process.execPath`。`mcp_config.json` 使用平台原生分隔符（`win32` 反斜杠，`darwin` 正斜杠）；`sidecar.json` 统一正斜杠 | 见 4.2 节结构化脱敏顺序（先 `{{NODE_BIN}}` 后 `{{HOME}}`） |
| `{{BUN_BIN}}` | `antigravity/hooks.json` | 按优先级解析：① `--bun-bin <abs>`；② `<homeDir>/.bun/bin/bun`（`win32`: `bun.exe`）若存在；③ `PATH` 中探测到的 `bun`；④ 仍不存在时回退为约定默认路径 `<homeDir>/.bun/bin/bun(.exe)` 并在 restore 末尾提示“未检测到 bun”。`win32` 使用原生反斜杠以兼容 `cmd /c` | 见 4.2 节结构化脱敏顺序（先 `{{BUN_BIN}}` 后 `{{HOME}}`） |

### 4.1 JSON 字符串值层级渲染与跨平台路径规范化

`hooks.json`、`mcp_config.json`、`sidecar.json` 与 `skills.json` 的所有占位符渲染和反向脱敏均在**解析后的 JSON 字符串值层级**完成，最终统一由 `JSON.stringify(obj, null, 2) + '\n'` 序列化，禁止对 JSON 原文做裸字符串反斜杠替换（防止 `\U`/`\n`/`\t` 破坏 JSON 转义）。

1. **`antigravity/mcp_config.json`**：
   - `mcpServers["claude-mem"].command`（`"{{NODE_BIN}}"`）与 `args[]`（`["{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/mcp-server.cjs"]`）替换占位符后，对每条完整路径调用平台原生规范化（`win32` 使用 `path.win32.normalize` 得纯反斜杠，`darwin` 使用 `path.posix.normalize` 得纯正斜杠），不产生混斜杠路径。
2. **`antigravity/hooks.json`**：
   - Antigravity 生命周期 hook 在 Unix 走 `sh -c`、在 Windows 走 `cmd /c`。仓库模板统一写作：
     `"\"{{BUN_BIN}}\" \"{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs\" hook antigravity-cli <subcommand>"`
   - 渲染器同时遍历 `"claude-mem"` 下的两类结构：扁平事件数组（`SessionStart`、`PreInvocation`、`PostInvocation`、`Stop` 等数组元素直接含 `command`）与嵌套匹配组数组（`PreToolUse`、`PostToolUse` 等数组元素含 `matcher` 与 `hooks[]`）。
   - 对每条 `command` 中被引号包裹的路径 token（`{{BUN_BIN}}` 与 `{{HOME}}/....cjs`），替换占位符后整段调用目标平台规范化（`win32` 纯反斜杠、`darwin` 纯正斜杠）再以双引号包裹；命令结尾保持无引号子命令参数，避免 `cmd /c` 首尾引号剥离及正斜杠被误判为命令开关。
3. **`antigravity/sidecars/claude-mem-personal-distill/sidecar.json`**：
   - 渲染覆盖全部 `args[]` 字符串元素与 `agent_permissions.access_grants[]` 字符串元素，所有路径统一使用正斜杠规范化。
   - 在 `args[]` 文本的命令片段（`--stage` 与 `--commit` 两处）中，若渲染后的 `nodeBin` 或 `scriptPath` 含空格则自动为其加双引号，无空格保持无引号简洁形式；在 `agent_permissions.access_grants` 中按 Antigravity `command(<nodeBin> <scriptPath>)` 语法保持无引号（Windows 含空格 `node.exe` 路径下的 `access_grants` 匹配语义列入第 12 节 Windows 实机 Pending 验收）。

### 4.2 反向脱敏顺序与结构化提取契约

1. **严格顺序（防前缀吞噬）**：本机 `nodeBin`（如 `<homeDir>/.volta/bin/node`）和 `bunBin`（如 `<homeDir>/.bun/bin/bun`）常位于 `homeDir` 内部。因此 `hooks.json`、`mcp_config.json`、`sidecar.json` 反向脱敏必须严格执行 **先脱敏 `{{NODE_BIN}}` / `{{BUN_BIN}}`，再脱敏 `{{HOME}}`**，防止被抢先改写为 `{{HOME}}/.volta/bin/node` 破坏零 diff 往返。
2. **`mcp_config.json` 脱敏**：提取 `mcpServers["claude-mem"]`，将其 `command` 直接设为 `"{{NODE_BIN}}"`，再对 `args[]` 每个字符串执行 `homeDir -> {{HOME}}` 并统一为正斜杠。
3. **`hooks.json` 脱敏**：遍历 `"claude-mem"` 下全部扁平 handler 与 `matcher.hooks[]` 嵌套 handler。解析 `command` 时同时兼容带双引号与无引号旧本机写法：以已知脚本相对后缀 `/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs`（兼容正/反斜杠、Windows 大小写、可选双引号）为锚点切分命令：
   - 锚点左侧的前导部分（去首尾空白与可选双引号）整体脱敏为 `{{BUN_BIN}}`（天然兼容含空格的 `bun.exe` 路径）；
   - 脚本路径本身脱敏为 `{{HOME}}/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs`；
   - 锚点右侧子命令参数原样保留；
   - 统一规范化输出为带双引号模板形式 `"\"{{BUN_BIN}}\" \"{{HOME}}/...\" <rest>"`，保证从无引号旧本机首次拉取后自动升级为 Windows 安全格式且后续往返零 diff；若无法匹配已知脚本锚点，则退回提取首个命令 token（支持双引号包裹）替换为 `{{BUN_BIN}}` 后再脱敏 `{{HOME}}`。
4. **`sidecar.json` 脱敏**：覆盖 `args[]` 全部字符串与 `agent_permissions.access_grants[]` 全部字符串：
   - 先从 `access_grants` 中匹配 `command(<nodePath> <scriptPath>)`（以已知脚本后缀 `.claude-mem/scripts/collect-personal-distill.mjs` 锚定，兼容正/反斜杠、大小写与可选双引号）提取 `<nodePath>`；同样在 `args[]` 中按同一脚本后缀锚定提取命令前导 `<nodePath>`；并将探测到的当前 `nodeBin` 统一正斜杠作为兜底候选集合（按长度降序去重）；
   - 将命中候选（含可选成对双引号包裹的命令行写法）替换为 `{{NODE_BIN}}`（同时移除因含空格在 `args[]` 渲染期临时添加的路径双引号），再将剩余全部 `homeDir` 替换为 `{{HOME}}` 并规范化路径分隔符为 `/`。
5. **`home-text` 目录级边界与精确边界匹配**：
   - 目录条目（`codex/agents/`、`codex-migrated/rules/`、`codex-migrated/agents/`、`shared/skills/*/`）标记 `placeholderMode: 'home-text'` 时，仅对 `.md`、`.toml`、`.yaml`、`.yml`、`.json`、`.txt` 执行正向渲染与反向脱敏，跳过 `.mjs`/`.js` 代码及二进制文件，目录同步时忽略 `.DS_Store`、`Thumbs.db`、`desktop.ini`。
   - 替换 `homeDir` 时使用边界匹配（前缀不得紧接字母/数字/下划线或路径字符，后缀须紧接 `/`、`\`、引号、空白、`)`、`,`、`;`、`>`、行尾等分隔符），避免 `/Users/li` 误伤 `/Users/liuzhuo`。

## 5. 受控 JSON 合并、损坏保护与隔离备份

### 5.1 统一状态机（`restore`）

`src/json-merge.mjs` 提供路径白名单合并、子键合并与 `skills.json` 数组去重合并三种纯函数原语，共用状态机如下：

| 目标文件状态 | `--no-overwrite` | 计划动作与结果 |
| --- | --- | --- |
| 不存在（新机） | 任意 | `write` 渲染后的模板 JSON（2 空格缩进 + 尾换行），无备份 |
| 已存在 | `true` | `skip (reason: 'target-exists')`，不读取、不改动 |
| 已存在，JSON 语法非法、顶层非 plain object，或受管父节点类型冲突（如预期 object 却为数组/基础类型） | `false` | **Fail-fast 抛出 `ConfigMergeError`（退出码 `3`）**：在计划阶段中止，零备份、零写入，输出文件路径与冲突原因 |
| 已存在，合法 JSON，合并结果与原文件在所有受管键上语义等价 | `false` | `skip (reason: 'unchanged')`，不生成冗余 `.before-restore-*` 备份 |
| 已存在，合法 JSON，且至少 1 个受管键有新增或变化 | `false` | `backup` 原文件为 `<target>.before-restore-<ts>-<seq>`，随后 `write` 预计算好的合并 JSON；计划节点携带 `changedKeys` 供 `--dry-run` 展示（不打印非受管本机字段值） |

### 5.2 `--pull-from-home` 侧 JSON 异常与诊断语义

- 读取本机 `hooks.json`、`mcp_config.json`、`sidecar.json` 时：
  - 目标文件不存在 → `skip (source-missing)`；
  - 文件存在但 JSON 语法非法、顶层非 plain object，或预期容器（如 `mcp_config.json` 的 `mcpServers`）存在且非 plain object → **fail-fast 抛出 `ConfigMergeError`（退出码 `3`），零写入**；
  - `hooks.json` 缺少顶层 `"claude-mem"` 键，或 `mcp_config.json` 缺少 `mcpServers["claude-mem"]` 键 → `skip (source-missing)`。
- `--pull-from-home` 含 `antigravity` 时，对 `~/.gemini/config/config.json` 和 `~/.claude-mem/settings.json` **均不自动覆写仓库模板**，但执行只读漂移诊断：
  - 若文件不存在则跳过诊断；
  - 若文件存在但 JSON 损坏或顶层非 plain object → 同样 **fail-fast 抛出 `ConfigMergeError`（退出码 `3`）**，不静默吞错；
  - 合法时仅输出受管键差异键名或未归类新增键名，不打印非受管或敏感字段值。

### 5.3 五个受控合并文件明细

1. **`~/.gemini/config/config.json`**（15 个叶路径白名单覆盖，不自动 pull）：
   - `plugins.codex-migrated.enabled`（`true`）
   - `plugins.swarm.enabled`（`true`）
   - `userSettings.{agentSoundVolume, autoExecutionPolicy, contextUsageIndicatorEnabled, conversationWidth, enableSoundsForSpecialEvents, enableTerminalSandbox, nonWorkspaceFileAccessPolicy, orchestratorExecutorModel, orchestratorModel, permissionPreset, themeMode, useAiCredits, verboseConversationSteps}`
   - 完整保留 `plugins.gdrive`、`plugins.superpowers`、`plugins.engram-memory`、`sidecars`（含 `projectId` 与 `resolvedPermissions`）、`userSettings.remoteControlEnabled`、`userSettings.remoteControlHostname`、`userSettings.permissionGrantsV2Migrated`、`userSettings.sandboxEnabledAtV2Migration` 及任何未知键。
2. **`~/.claude-mem/settings.json`**（30 个纯行为键白名单覆盖，不自动 pull）：
   - `CLAUDE_MEM_PROVIDER`、`CLAUDE_MEM_GEMINI_MODEL`、`CLAUDE_MEM_GEMINI_RATE_LIMITING_ENABLED`、`CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED`、`CLAUDE_MEM_FOLDER_USE_LOCAL_MD`、`CLAUDE_MEM_REDACT_ENABLED`、`CLAUDE_MEM_REDACT_GENERIC_ENABLED`、`CLAUDE_MEM_REDACT_LOG_MATCHES`、`CLAUDE_MEM_WELCOME_HINT_ENABLED`、`CLAUDE_MEM_CODEX_TRANSCRIPT_INGESTION`、`CLAUDE_MEM_CODEX_SUBAGENT_INGESTION`、`CLAUDE_MEM_CONTEXT_MAIN_AGENT_ONLY`、`CLAUDE_MEM_RUNTIME`、`CLAUDE_MEM_WORKER_HOST`、`CLAUDE_MEM_WORKER_PORT`、`CLAUDE_MEM_MODE`、`CLAUDE_MEM_PROJECT_NAME_SOURCE`、`CLAUDE_MEM_TRANSCRIPTS_ENABLED`、`CLAUDE_MEM_MEMORY_WATCH_ROOTS`、`CLAUDE_MEM_AUTO_UPDATE`、`CLAUDE_MEM_CLOUD_SYNC_WS`、`CLAUDE_MEM_CLOUD_SYNC_KEEP_PULLING`、`CLAUDE_MEM_WORK_VIEW_AUTO_REFRESH`、`CLAUDE_MEM_TELEGRAM_ENABLED`、`CLAUDE_MEM_TELEGRAM_WRAPUPS_ENABLED`、`CLAUDE_MEM_GROK_BOT_INJECT_ENABLED`、`CLAUDE_MEM_NOTION_ENABLED`、`CLAUDE_MEM_SESSION_START_INCLUDE_ALL_SOURCES`、`CLAUDE_MEM_SKIP_SUBAGENT_OBSERVATIONS`、`CLAUDE_MEM_SKIP_TOOLS`。
   - 完整保留本机 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID`、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 及任何未知键。单测锁定模板键集与白名单精确相等，且不含任何 `KEY` / `TOKEN` / `SECRET` / `PASSWORD` / `DEVICE_ID` / `PROJECT_ENVIRONMENTS` 键。
3. **`~/.gemini/config/mcp_config.json`**（仅管理 `mcpServers["claude-mem"]`）：保留 `peekaboo` 等其他 MCP；pull 仅提取 `mcpServers["claude-mem"]`。
4. **`~/.gemini/config/hooks.json`**（仅管理顶层 `"claude-mem"`）：保留用户其他全局 hook 组；pull 仅提取顶层 `"claude-mem"`。
5. **`~/.gemini/config/skills.json`**（`entries` 数组幂等确保，不自动 pull）：
   - 仓库模板 `antigravity/skills.json` 精确结构（不含 `inherits`）：
     ```json
     {
       "entries": [
         {
           "path": "{{HOME}}/.agents/skills"
         }
       ]
     }
     ```
   - 结构校验：顶层须为 plain object；若存在 `entries` 须为数组，且每个元素须为含非空字符串 `path` 字段的 plain object，否则抛 `ConfigMergeError`（退出码 `3`）；若缺 `entries` 则初始化为 `[]`。
   - 等价判定与去重：将每个条目的 `path` 归一化（展开 `~/` 为 `<homeDir>/`、去尾斜杠、统一正斜杠、`win32` 大小写不敏感）与 `desiredPath = "<homeDir>/.agents/skills"` 比较：
     - 恰好 1 条命中且 `entry.path === desiredPath` → `skip (reason: 'unchanged')`；
     - 恰好 1 条命中但写法不同（如 `~/.agents/skills`、反斜杠或尾斜杠）→ 原地改写为 `desiredPath`，保留该条目其他字段（`exclude`、`include_only` 等）；
     - 命中多条等价项：若仅首条含过滤属性或其余重复项与首条完全等价（无互异过滤属性），保留首条规范化为 `desiredPath` 并移除冗余重复项；若多条含互异 `exclude`/`include_only` 规则，抛 `ConfigMergeError`（退出码 `3`）交人工合并，不静默丢弃过滤规则；
     - 0 条命中 → 追加 `{ "path": desiredPath }`，完整保留其他 `entries` 与 `inherits`。

### 5.4 共用 Skill 目录的扫描目录外备份（防重复加载）

`~/.agents/skills/` 是 Codex 与 Antigravity 共同扫描的根目录；若沿用同级 `.before-restore-*` 备份，备份子目录内的 `SKILL.md` 会被两端一起加载造成同名 skill 重复。为此为目录条目引入 `backupMode: 'out-of-band'`（应用于 `shared/skills/*`）：

- `restore` 计划阶段先对渲染后的源目录与目标目录执行文件树逐文件对比（忽略 `.DS_Store`、`Thumbs.db`、`desktop.ini`）：
  - 内容完全一致 → `skip (reason: 'unchanged')`，不备份、不覆写；
  - 目标存在且有差异（且未传 `--no-overwrite`）→ 将旧目录移至扫描目录之外：`<homeDir>/.agents/.restore-backups/skills/<name>.before-restore-<ts>-<seq>`，随后写入新目录。
- `~/.agents/skills/` 内任何情况下均不会生成 `.before-restore-*` 子目录。

## 6. 遗留软链安全清理机制

为避免老机 `~/.gemini/config/plugins/codex-migrated/skills/` 历史软链与 `~/.gemini/config/skills.json` 造成重复加载，`antigravity` 目标的 `restore` 引入专用动作 `prune-legacy-symlinks`。`collectFileState` 严格执行**单层 `fs.lstatSync` 检查**（不递归、不跟随软链）：

1. 对 `skillsPath = <homeDir>/.gemini/config/plugins/codex-migrated/skills` 执行 `lstatSync`：
   - 不存在（`ENOENT`）→ 无动作；
   - 存在且 `--no-overwrite` 为 `true` → 计划 `skip (reason: 'no-overwrite')`，日志提示可能与 `skills.json` 重复加载；
   - `skillsPath` 本身是符号链接（symlink / junction）→ 用 `readlinkSync` 读取链接目标，按下方路径判定规则核验是否等价于 `<homeDir>/.agents/skills`：是则计划 `prune-legacy-symlinks` 删除该软链；否则抛 `LegacyMigrationError`（退出码 `3`）；
   - `skillsPath` 本身是普通文件 → 抛 `LegacyMigrationError`（退出码 `3`）；
   - `skillsPath` 是真实目录 → `readdirSync(skillsPath)` 检查直接子项：
     - 除去系统杂物（`.DS_Store`、`Thumbs.db`、`desktop.ini`）为空目录 → 计划 `prune-legacy-symlinks` 删除空目录；
     - 任意非杂物直接子项的 `lstatSync` 不是符号链接（即普通文件或真实子目录）→ **fail-fast 抛 `LegacyMigrationError`（退出码 `3`）**；
     - 每个符号链接直接用 `readlinkSync` 解析（不依赖 `realpathSync`，悬空软链也能安全判定）：剥离 Windows `\\?\` 扩展前缀和尾随 `/` / `\`，相对目标按 `skillsPath` 解析为绝对路径，再用平台感知的 `path.relative(expectedSkillsRoot, resolvedTarget)`（`win32` 大小写不敏感）验证其严格位于 `<homeDir>/.agents/skills` 下方（`relative !== '' && !relative.startsWith('..') && !pathApi.isAbsolute(relative)`，防 `.agents/skills-backup` 前缀误判）；任一不满足即抛 `LegacyMigrationError`（退出码 `3`）并列出冲突路径，零写入。

## 7. 共用 Skills 分层与独立外部安装器

1. **自维护 3 项直接入库**：`shared/skills/{requesting-code-review, cocos-editor-devtools, cocos-preview-polyfills-recovery}`，在 `all` / `codex` / `antigravity` 任一目标下均参与 `restore`、`--pull-from-home` 与 `--status`，写入 `~/.agents/skills/<name>`（采用 5.4 节目录外备份），不向 `~/.codex/skills/` 或 `codex-migrated/skills/` 写入。
2. **第三方 11 项声明式清单（`shared/external-skills.json`）**：
   - 收录 5 个来源共 11 个 skill：`vercel-labs/skills`（`find-skills`）、`leonardnju/code-humanizer`（`code-humanizer`）、`chambersxdu/enhance-comment`（`remove-ai-comments`）、`MrGeDiao/shuorenhua`（`shuorenhua`）、`mattpocock/skills`（`codebase-design`、`domain-modeling`、`grill-with-docs`、`grilling`、`improve-codebase-architecture`、`setup-matt-pocock-skills`、`writing-for-agents`，保留 `ref: 3cca18b368ae95cdbdebbff572ccafa662551015` 作为审计元数据）。
   - 取代此前 `src/install.mjs` 硬编码的 `shuorenhua` 单条提示。
   - 按来源分组生成 `npx` 参数：`['-y', 'skills', 'add', source, '--skill', ...skillNames, '--global', '--agent', 'codex', '-y']`。由于 Antigravity 已通过 `~/.gemini/config/skills.json` 直挂 `~/.agents/skills`，无需向插件目录创建软链。
3. **离线边界与独立脚本（`scripts/install-external-skills.mjs`，映射 `npm run skills:install`）**：
   - `install.mjs` 永不发起网络请求或子进程安装；`restore`（含 `--dry-run`）末尾扫描 `~/.agents/skills/`，仅对缺失项输出汇总与 `npm run skills:install` 指引（全部就位时显示 `11/11 已就位`）。
   - `scripts/install-external-skills.mjs` 支持 `--dry-run`（仅打印分组命令计划，零网络，纳入双平台 CI）、`--only <name1,name2>` 与 `--force`（默认跳过已存在目录）；清单内所有 `source` 与 `skill` 名称先通过严格字符白名单校验（`^[A-Za-z0-9._/@-]+$`），执行时在 `darwin` 直接 `spawnSync('npx', args, { stdio: 'inherit' })`，在 `win32` 通过 `spawnSync('npx.cmd', args, { shell: true, stdio: 'inherit' })` 避免 Windows 批处理 `ENOENT` 及 Node 22+ `EINVAL`；单组失败记录并继续其余组，最终存在失败返回非零退出码。

## 8. `--creatorframework-path` 统一写入与跨平台 Hook 修复

1. **统一写入单一事实源**：传入 `--creatorframework-path <abs>` 时，按目标平台规范化绝对路径，统一写入 `~/.agents/creatorframework.json`（`{ "root": "<normalized>" }\n`），任意 `--target` 行为一致，不再写入 `~/.codex/creatorframework.json`；省略时不创建、不删除、不修改已有文件。
2. **两端 Hook 三级读取回退**：`codex/hooks/creatorframework-root.mjs` 与 `antigravity/plugins/codex-migrated/hooks/lib/hook-utils.mjs` 统一按以下优先级解析：
   1. `process.env.CREATOR_FRAMEWORK_ROOT?.trim()`
   2. `~/.agents/creatorframework.json` 的 `root`
   3. `~/.codex/creatorframework.json` 的 `root`（兼容旧机器过渡期）
   4. 均不存在时返回 `''`（静默关闭 CreatorFramework 专属检测，不影响其他仓库的 `AGENTS.local.md` 提醒）
3. **Antigravity 与 Codex Hook 及测试跨平台修复**：
   - `antigravity/plugins/codex-migrated/hooks/lib/hook-utils.mjs`：
     - 删除硬编码 `DEFAULT_CREATOR_FRAMEWORK_ROOT`；
     - `getGitInfo()` 在 `cfRoot === ''` 时跳过 `cfCommonDir` 计算与 `isPathInside` 判断，修复 `path.join('', '.git')` 误匹配当前目录的 bug；`result.commonDir` 与 `cfCommonDir` 改用跨平台规范化等价比较（`win32` 大小写不敏感）；
     - `isPathInside()` 对齐 `codex/hooks/creatorframework-root.mjs` 的 `path.relative` + `win32` 大小写不敏感与盘符根处理；
     - 导出跨平台 `isDirectExecution(importMetaUrl)`（经 `realpathSync` 与 `win32` 大小写无关比较），将 6 个 Antigravity hook 入口脚本的 `process.argv[1] === fileURLToPath(import.meta.url)` 全部替换为该函数；
     - 新增 `antigravity/plugins/codex-migrated/hooks/hook-utils.test.mjs`，覆盖三级读取回退、空根静默、Windows 大小写/盘符根与 `isDirectExecution`。
   - `antigravity/plugins/codex-migrated/hooks/prefer-node-script.test.mjs`：将 `execFileSync('mkdir', ['-p', ...])` 替换为跨平台的 `fs.mkdirSync(..., { recursive: true })`。
   - `codex/hooks/superpowers-document-review-reminder.test.mjs`：仅在 `process.platform !== 'win32'` 时断言 `logStat.mode & 0o777 === 0o600`，并将匹配 `codex/config.toml` 的正则换行符改为 `\r?\n` 以兼容 Windows CRLF 检出；将 Codex 侧全部 3 个 hook 测试文件接入 `package.json` 的 `npm test`。

## 9. CLI 参数矩阵、只读 `--status` 诊断与错误码

```text
node install.mjs [--target all|codex|antigravity] [--creatorframework-path <abs>] [--node-bin <abs>] [--bun-bin <abs>] [--no-overwrite] [--dry-run]
node install.mjs --pull-from-home [--target all|codex|antigravity] [--no-overwrite] [--dry-run]
node install.mjs --status [--target all|codex|antigravity] [--node-bin <abs>] [--bun-bin <abs>]
node install.mjs --help | -h
node scripts/install-external-skills.mjs [--only <a,b>] [--force] [--dry-run]
```

### 9.1 参数与退出码契约
- `--target`：限定 `all` | `codex` | `antigravity`，**默认 `all`**。
- `--node-bin` / `--bun-bin`：可选绝对路径覆盖，按目标平台绝对路径规则校验；与 `--pull-from-home` 互斥；当 `--target codex` 时传入报错（退出码 `2`）。
- `--status`：只读差异诊断模式，与 `--pull-from-home`、`--dry-run`、`--no-overwrite`、`--creatorframework-path` 互斥；零写入、零备份、零网络。
- 退出码约定：
  - `0`：执行成功（含 `--help`、`--dry-run`、`--status`）
  - `2`：`CliUsageError`（参数缺失、重复、非法值、互斥组合、非 `darwin`/`win32` 平台），零写入
  - `3`：`ConfigMergeError` 或 `LegacyMigrationError`（目标或本机 JSON 损坏/结构冲突、或遗留 `codex-migrated/skills/` 混入真实文件/非法软链），写入前中止，零写入
- `install.sh` / `install.ps1` 保持纯参数透传不变。
- `package.json` 快捷脚本：`restore`、`restore:codex`、`restore:antigravity`、`pull`、`pull:codex`、`pull:antigravity`、`status`、`skills:install`，并扩展 `test` 与 `check` 覆盖全部源码、测试与两端全部 hook 单测。

### 9.2 `--status` 只读差异诊断行为
`node install.mjs --status` 用于同步前一眼判断各受管条目的更新方向，防止旧文件倒灌覆盖新文件：
- **内容比对**：
  - 普通文件、目录与双向占位符条目：将仓库内容按当前机渲染后与本机文件树逐文件比对（忽略 `.DS_Store`/`Thumbs.db`/`desktop.ini`）；
  - 5 个受控合并型 JSON（`config.json`、`claude-mem/settings.json`、`mcp_config.json`、`hooks.json`、`skills.json`）：仅比对**受管白名单/子键/条目投影**，不把本机密钥、`peekaboo`、市场 provenance 或 sidecar UUID 误报为差异；
- **逐项输出**：打印条目状态（`in-sync` | `repo-only` | `home-only` | `diff`；受控合并 JSON 的 `diff` 仅列变动受管键名，不打印非受管本机值），同时附带**仓库侧时间**（优先 `git log -1 --format=%cI -- <repoPath>`，非 git 环境降级为仓库文件最新 mtime，分别标 `git:` 与 `file:`）及**本机侧最新 mtime**；
- **附加状态**：输出遗留 `codex-migrated/skills/` 软链检测状态、11 个外部开源 skill 的就位计数（`x/11`）以及 `bun` / `thedotmack` / `CLAUDE_MEM_GEMINI_API_KEY` 就位提醒。

## 10. 验证体系与双平台 CI

### 10.1 `scripts/verify-restore.mjs` 契约
环境变量与模式约定：
- `VERIFY_TARGET`：`all` | `codex` | `antigravity`。未设 `VERIFY_TARGET` 且传了 `CODEX_HOME` 时默认 `codex`（兼容旧用法）；二者均缺时退出码 `2`。
- `VERIFY_TARGET=all` 或 `antigravity`：`VERIFY_HOME` 必填（绝对路径）；`ANTIGRAVITY_HOME` 默认 `<VERIFY_HOME>/.gemini/config`，`CLAUDE_MEM_HOME` 默认 `<VERIFY_HOME>/.claude-mem`，`CODEX_HOME`（仅 `all` 使用）默认 `<VERIFY_HOME>/.codex`。`antigravity` 模式下 `CODEX_HOME` 可选且不要求存在。
- `VERIFY_TARGET=codex`：`CODEX_HOME` 必填（或由 `VERIFY_HOME` 推导 `<VERIFY_HOME>/.codex`）；`VERIFY_HOME` 可选，但若传入 `VERIFY_CREATORFRAMEWORK_ROOT` 则必须同时提供 `VERIFY_HOME`（否则退出码 `2`，不猜测 `path.dirname(CODEX_HOME)`）。

分域断言：
- **Shared 断言**（传入 `VERIFY_HOME` 时）：
  - `~/.agents/skills/` 下 3 个自维护 skill 核心文件齐全、无未渲染 `{{HOME}}`，且 `~/.agents/skills/` 内不存在任何 `.before-restore-*` 目录；
  - `~/.agents/creatorframework.json` 与 `VERIFY_CREATORFRAMEWORK_ROOT` 一致（未设时断言不存在，设置时断言 `root` 精确相等）；
  - 若 `VERIFY_EXPECT_BACKUP=1` 且存在共用 skill 备份测试，验证备份位于 `~/.agents/.restore-backups/skills/` 而非 `~/.agents/skills/` 内。
- **Codex 断言**（`all` | `codex`）：
  - `CODEX_HOME` 顶层严格匹配 4 项 `['AGENTS.md', 'agents', 'config.toml', 'hooks']`（忽略 `.before-restore-*` 与系统杂物），正向断言 `CODEX_HOME/creatorframework.json` 与 `CODEX_HOME/skills` 均不存在；
  - `config.toml` 无残留 `{{CODEX_HOME}}` 且含渲染后 hook 前缀；`AGENTS.md` 与 `agents/`（4 项）无残留 `{{HOME}}`；`hooks/` 非测试脚本精确匹配 **8 项**基线；`VERIFY_EXPECT_BACKUP=1` 断言存在 `.before-restore-*`。
- **Antigravity 断言**（`all` | `antigravity`）：
  - `~/.gemini/GEMINI.md`、`~/.agents/rules/claude-mem-context.md` 存在且无残留占位符；
  - `config.json`、`skills.json`、`hooks.json`、`mcp_config.json`、`sidecar.json`、`~/.claude-mem/settings.json` 均为合法 JSON 且无残留 `{{HOME}}` / `{{NODE_BIN}}` / `{{BUN_BIN}}`；
  - `config.json` 全部 15 个白名单受管键匹配模板，`~/.claude-mem/settings.json` 全部 30 个受管键匹配模板，`skills.json` 的 `entries` 含渲染后 `<VERIFY_HOME>/.agents/skills`；
  - `VERIFY_EXPECT_PRESERVED_CONFIG=1` 时正向断言预置的 `superpowers.installedFrom`、`gdrive`、`sidecars`、`remoteControlHostname`、`peekaboo`、其他全局 hook、以及 `~/.claude-mem/settings.json` 中的假 `CLAUDE_MEM_GEMINI_API_KEY` / `CLAUDE_MEM_CLOUD_SYNC_DEVICE_ID` / `CLAUDE_MEM_PROJECT_ENVIRONMENTS` 全部保留；
  - `plugins/codex-migrated/`：空机场景（未设 `VERIFY_EXPECT_PRESERVED_CONFIG=1`）顶层精确匹配 6 项 `['agents', 'hooks', 'hooks.json', 'mcp_config.json', 'plugin.json', 'rules']`（忽略 `.before-restore-*` 与杂物）；保留升级场景（`VERIFY_EXPECT_PRESERVED_CONFIG=1`）允许已有非受管目录（如 `agent-tools/`）完好存在，同时断言 6 个受管子项完整、不存在 `skills/` 与 `net-guard-commit.mjs`、`hooks.json` 引用的 6 个活动脚本均存在、`hooks/` 非测试脚本精确匹配基线；
  - `VERIFY_EXPECT_BACKUP=1` 断言 Antigravity 与 Codex 对应备份存在。

### 10.2 单元测试与静态可移植性门禁
1. 修复既有 `test/verify-restore.test.mjs` 子进程继承宿主 `CODEX_HOME` 等环境变量污染问题（显式清理 `CODEX_HOME`、`VERIFY_*`、`ANTIGRAVITY_HOME`、`CLAUDE_MEM_HOME`）。
2. 全量单测覆盖：`install.test.mjs`、`placeholders.test.mjs`（含 `win32` 含空格路径、纯反斜杠、混斜杠禁止、先 `NODE_BIN/BUN_BIN` 后 `HOME` 脱敏顺序、`hooks.json` 扁平/嵌套与无引号升级、往返零 diff）、`json-merge.test.mjs`（合并/跳过/损坏与结构冲突退出码 3、`skills.json` 去重与冲突保护）、`antigravity.test.mjs`（选端隔离、目录外 skill 备份、单层 `prune-legacy-symlinks` 各类安全/拒删场景、`--status` 差异诊断与非 git 降级）、`external-skills.test.mjs`（11 项清单、字符白名单、`--dry-run`、Windows `npx.cmd`）、`verify-restore.test.mjs`，并接入 Codex 全部 3 个 hook 测试与 Antigravity 全部 5 个 hook 测试。
3. **全仓库静态可移植性门禁**：递归扫描 `codex/`、`antigravity/`、`shared/`，断言不存在 `/Users/`、`liuzhuo`、`/opt/homebrew`、`/Applications/`、`ben-macbook`、Windows 盘符绝对路径及 `engram-memory`；断言全部 JSON 模板可解析、白名单键集与模板精确对齐且不含密钥/设备 UUID 键。

### 10.3 双平台 CI（`restore-macos.yml` & `restore-windows.yml`）
两个 workflow 对称覆盖 5 个场景：
1. `npm run check`（语法检查 + 全部单测 + 两端全部 8 个 hook 测试文件 + 静态可移植性门禁）；
2. 空 HOME 全量默认恢复 `node install.mjs` → `verify-restore.mjs`（`VERIFY_TARGET=all`）→ `node install.mjs --status` 断言全部受管项 `in-sync`；
3. 老机升级与保护恢复：预置旧 `.codex`、旧 `~/.agents/skills/requesting-code-review`、带市场插件/sidecar/主机名的 `config.json`、带 `peekaboo` 的 `mcp_config.json`、带自定义组的 `hooks.json`、带本机假 API Key/项目映射的 `~/.claude-mem/settings.json`、遗留 `codex-migrated/skills/` 软链（Windows 用 directory junction）及 `agent-tools/keep.txt` → 运行 `node install.mjs --creatorframework-path <abs>` → 跑 `verify-restore.mjs`（`VERIFY_TARGET=all` + `VERIFY_EXPECT_BACKUP=1` + `VERIFY_EXPECT_PRESERVED_CONFIG=1` + `VERIFY_CREATORFRAMEWORK_ROOT`），验证本机态完整保留、软链已清、`agent-tools/keep.txt` 未受损、共用 skill 备份在 `~/.agents/.restore-backups/skills/` 内且 `~/.agents/skills/` 无备份目录；
4. 单端隔离恢复：`--target codex` 不创建 `.gemini` 或 `.claude-mem`；`--target antigravity` 不创建 `.codex`；
5. `--pull-from-home --dry-run`、`--status` 与 `scripts/install-external-skills.mjs --dry-run`，断言输出符合预期且 `git status --porcelain` 为空。

## 11. 文档更新范围

- **`README.md`**：更新定位为 Codex + Antigravity 跨平台全局配置备份与恢复器；列出三层恢复范围、快速开始（含 `--target`、`--status` 与 `npm run skills:install`）、市场插件（`superpowers`、`gdrive`）与 `claude-mem` 前置依赖提示（`bun`、`thedotmack`、API Key）以及双端验收状态。
- **`docs/RESTORE.md`**：完整双平台恢复手册——选端参数、受控 JSON 合并与回滚（含 `~/.agents/.restore-backups/skills/` 说明）、双向占位符（含 `--node-bin` / `--bun-bin`）、遗留软链迁移、11 个外部 skill 一键安装、`superpowers` / `gdrive` 市场安装、`claude-mem` 新机补全步骤（含 `CLAUDE_MEM_GEMINI_API_KEY`、`CLAUDE_MEM_PROJECT_ENVIRONMENTS` 示例、Sidecar 首次授权、以及上游安装器可能再写 `~/.gemini/antigravity/mcp_config.json` 的提醒）、`--status` 差异检查与 `--pull-from-home` 手工模板同步指南、以及 Windows 实机 Pending 验收清单。
- **`AGENTS.md`**：更新仓库级 AI 同步规范，明确写入**双向同步防倒灌规则**：
  1. 任何“同步配置”请求前必须先跑 `node install.mjs --status` 检查双边差异，严禁盲跑单向覆盖；
  2. 不单靠文件 mtime 判方向——结合内容 diff、仓库 git 提交时间与本机 mtime 逐项决策：仅本机新则 `--pull-from-home`，仅仓库新则 `restore`，**双边均有独立改动则先语义合并并确认 diff 再双边落地**；
  3. 列出三层「脚本自动 vs 人工/AI 审查」表与 `config.toml`、`antigravity/config.template.json`、`antigravity/claude-mem/settings.template.json`、`shared/external-skills.json` 的判定边界及同步后四步验证流程。

## 12. 风险、边界与验收标准

### 主要风险与缓解
1. **新机未装 `bun` 或 `thedotmack/claude-mem` 时，默认恢复 `antigravity` 会写入指向它们的 hooks/MCP**：
   - 缓解：restore 结束时主动检查 `bun`、`~/.claude/plugins/marketplaces/thedotmack`、`~/.claude-mem/settings.json` 中的 API Key 是否就位，缺失时打印清晰补装指引（不中断恢复）。
2. **`thedotmack` 上游更新或重新安装时可能再次写入 `~/.gemini/antigravity/mcp_config.json`**：
   - 缓解：本仓库只维护 `~/.gemini/config/mcp_config.json`，并在 `docs/RESTORE.md` 提醒排查重复定义。
3. **本机首次迁移需保证仓库与本机双向同步一致**：
   - 缓解：实施完成后，务必使用新恢复器（带 `--creatorframework-path`）将改造后的 `codex-migrated`、`skills.json`、`~/.agents/creatorframework.json`、双端规则与 3 个共用 skills 实际同步回本机并完成实机验收。

### 验收标准
1. `npm run check` 在 macOS 全绿（包含 `placeholders`、`json-merge`、`antigravity`、`external-skills`、`install`、`verify-restore`、两端全部 8 个 hook 测试文件与全仓库静态可移植性门禁）。
2. 静态检查证明 `codex/`、`antigravity/`、`shared/` 内零硬编码本机路径、零密钥/设备 UUID、零 `engram-memory` 残留，且 `restore -> --pull-from-home` 往返零 diff、`restore -> --status` 全项 `in-sync`。
3. 本机 macOS 实机迁移验收：使用新恢复器带 `--creatorframework-path` 同步回本机后，遗留 `codex-migrated/skills/` 12 条软链自动安全清理，`~/.agents/skills/` 内无 `.before-restore-*` 目录，`skills.json` 正常加载全部 14 个共用 skills 且无重复；`config.json` 保留 `gdrive`/`superpowers`/`sidecars`/主机名，`mcp_config.json` 保留 `peekaboo`，`~/.claude-mem/settings.json` 保留本机 API Key 与项目映射；改造后的 `codex-migrated/hooks/lib/hook-utils.mjs` 读取 `~/.agents/creatorframework.json` 正常；重启 Antigravity 验证规则、hooks（含 `claude-mem` 双引号 `hooks.json` 与 `codex-migrated` 6 个 hook）、MCP 正常工作。
4. 推送后 GitHub Actions `restore-macos` 与 `restore-windows` 两条 CI 全绿。
5. **Windows 实机验收（显式 Pending，不得以模拟测试代替）**：在 Windows 实机执行恢复后，实测 Antigravity `skills.json` 加载、`hooks.json` 通过 `cmd /c` 调用 `bun.exe`、`mcp_config.json` 启动、`sidecar.json` 在含空格 `node.exe` 路径下的 `access_grants` 权限匹配、`npm run skills:install` 与 CreatorFramework worktree hook 触发；完成前在文档中明确标记为 Pending。
