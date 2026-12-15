# Antigravity ↔ Codex 双端增量同步机制设计

## 1. 背景与目标

`global-claude-settings`（全局配置仓）与 `CreatorFramework-ai`（项目个人配置私仓）共同维护 Antigravity 与 Codex 两套 AI 客户端的规则、Hooks、子代理与配置模板。日常使用存在以下痛点：

1. **单端独立演进**：平时经常只调整 Antigravity 或 Codex 其中一端，不会立即迁移到另一端；AI 助手在单端任务中也不应越界修改未要求的一端。
2. **全量对比噪声大**：事后需要将某端改动同步到另一端时，直接对比两端全量文件会混入平台固有差异与以前明确不同步的历史内容，难以识别本次真正新增的语义改动。
3. **缺双向水位线与回声防护**：没有记录两端各自上次同步的源提交位置，且 A 端同步到 B 端产生的提交容易在下次反向同步时被误当成 B 端的新改动（双向乒乓）。

本次设计在两个仓库落地一套各自独立运行、契约完全一致的**基于 Git 水位线的双端增量同步机制**：
- 通过根目录入库账本 `parity-sync.json` 按领域轨道记录双向独立水位线（`watermarkCommit`）和暂缓队列（`deferred`）；
- 提供零外部依赖的只读增量切片与水位线推进 CLI（`npm run parity:diff`、`npm run parity:mark`、`npm run parity:check`），自动识别并折叠 `Sync-From` 回声提交、同轨双端同改提交与单端特化改动；
- 将协作纪律写入两仓根 `AGENTS.md`，将账本结构、路径与提交引用校验接入两仓现有 `audit` 与 `npm run check`，兼容 macOS 与 Windows。

### 1.1 非目标与约束边界

1. **不下发到本机或目标业务仓**：`parity-sync.json`、`src/parity-sync.mjs`、`scripts/parity-sync.mjs`、`test/parity-sync.test.mjs` 及同步操作规范只留在两个配置仓内，不加入 `install.mjs` 下发清单，不改动 `CreatorFramework-ai` 的 41 项 `MANAGED_ENTRIES`，也不影响 `verify-restore.mjs` / `smoke-restore.mjs`。
2. **不占用下发规则字节预算**：`global-claude-settings` 的 `antigravity/plugins/codex-migrated/rules/codex-core.md` 实测已达 `21,709 B`（距 `scripts/audit-rules.mjs` 的 `22,000 B` 告警线仅剩 `291 B`，距 Antigravity `24,000 B` 平台截断线剩 `2,291 B`）。双端同步规范仅写入两仓开发者向的根 `AGENTS.md`（及 `CreatorFramework-ai/docs/SYNC.md`），不写入 `codex-core.md` 或 `codex/AGENTS.md`。
3. **体检门禁绝不阻断日常单端提交**：接入 `audit-rules.mjs` / `audit-repo.mjs` 的校验只检查账本结构、路径映射有效性与 SHA 引用合法性；存在未同步增量提交或 `deferred` 队列非空属于常态，绝不报 `error` 或 `warn`。
4. **零外部依赖与跨平台兼容**：保持两仓纯 Node ESM（仅用 `node:*` 内置模块），零运行时跨仓依赖，兼容 macOS 与 Windows（含路径分隔符、`core.quotepath`、无 Shell 拼接子进程调用）；严禁在任何仓内文件写入本机真实用户名路径、Token 或密钥。
5. **不做自动代码移植**：CLI 只负责精准提取增量提交、补丁和元数据，跨端语义改写仍由人或 AI 结合目标端平台能力完成。
6. **保留私仓无 CI 约束**：`CreatorFramework-ai` 继续遵守无 `.github/workflows/` 约定，由本地 `npm run check` 把关；`global-claude-settings` 保持 macOS 与 Windows 双平台 GitHub Actions CI 全绿。

---

## 2. 备选方案对比与选型（Approaches）

直接排除「运行时跨仓 `import`」与「新建第三共享 npm 包」两类路径，因为它们违背两仓零外部依赖及 CI 独立检出运行的前提。以下为 3 套可落地候选架构：

### 方案 1（已选定）：单一自描述账本 + 两仓同构独立引擎
- **设计**：每仓新增根目录 `parity-sync.json`（同时承载 3 条轨道的路径映射与双向水位线/`deferred`）、数据驱动核心模块 `src/parity-sync.mjs`、单入口 CLI `scripts/parity-sync.mjs` 及单测 `test/parity-sync.test.mjs`。两仓引擎代码保持字节级同构，不做跨仓 SHA-256 锁定；`codex/config.toml` 单轨归属 `config-mcp`；通过路径槽位优先级、`globalIgnorePaths` 默认排除 `**/*.test.mjs` 与 `platformOnlyPaths` 折叠降噪解决两仓路径边界问题。
- **优点**：每仓只读一份 `parity-sync.json` 即可掌握轨道边界与当前水位线；延续两仓 `src/placeholders.mjs`、`src/json-merge.mjs` 独立同构维护习惯；无切仓中转摩擦，无为单文件维护专用 TOML 切片器的复杂度。
- **代价**：两仓引擎日后若调整逻辑需人工/AI 同步两份文件（可用 `diff -u` 核对）；仅改 `codex/config.toml` 的 `[[hooks.*]]` 会落在 `config-mcp` 轨而非 `hooks` 轨；轨道规则与动态水位线共处同一 JSON 文件。

### 方案 2（未采用）：动静分离 + 全局主本/副本 SHA-256 硬锁 + `codex/config.toml` 分段路由
- **设计**：静态轨道定义拆入 `scripts/parity-tracks.json`，根目录 `parity-sync.json` 只留版本号、水位线与 `deferred`；`global-claude-settings` 作为引擎主本，`CreatorFramework-ai` 作为副本在静态配置内记录 LF 规范化 SHA-256 并在 `npm run check` 强拦截私改，另提供 `parity:engine-sync --canonical <path>` 同步命令；引擎内置约 40 行 TOML 节头切片把 `codex/config.toml` 拆到 `hooks` 与 `config-mcp` 两轨。
- **未采用原因**：个人维护的两个配置仓低频改引擎，增加“静态配置层 + 主本/副本锁 + TOML 切片”后心智和调试摩擦明显上升（在 `CreatorFramework-ai` 发现小 bug 无法就地修复提交）。

### 方案 3（未采用）：动静分离 + 可选 `engine-sync`（不硬锁副本、不做 TOML 切片）
- **设计**：保留方案 2 的动静两文件拆分和按需同步命令，但去掉副本 SHA-256 硬锁与 TOML 切片。
- **未采用原因**：仍多出一层静态配置文件，相比方案 1 的单文件自描述收益有限。

---

## 3. 核心架构与账本 Schema

### 3.1 两仓文件位置（严格同构）

两仓新增与变更范围保持对称，引擎代码零仓库名、零轨道名硬编码：

| 仓库路径 | 职责 | 备注 |
| --- | --- | --- |
| `parity-sync.json` | 单一自描述账本 | 保存轨道路径规则、双向水位线与 `deferred` 队列；2 空格缩进 + LF 尾换行 |
| `src/parity-sync.mjs` | 核心逻辑与 Git 适配库 | 账本读写、Schema 校验、路径匹配、增量扫描、回声与双端同改判定、原子写回；IO 均支持 `fsImpl` / `runGit` 依赖注入 |
| `scripts/parity-sync.mjs` | 单入口薄壳 CLI | 解析 `diff` / `mark` / `check` 子命令与选项，格式化文本或 `--json` 输出 |
| `test/parity-sync.test.mjs` | 引擎与 CLI 完整单测 | 临时真实 `git init` 仓库夹具 + 真实仓库基线验收 |

两仓 `package.json` 统一增加 3 个脚本命令：
```json
"parity:diff": "node scripts/parity-sync.mjs diff",
"parity:mark": "node scripts/parity-sync.mjs mark",
"parity:check": "node scripts/parity-sync.mjs check"
```

### 3.2 `parity-sync.json` 数据契约

顶层结构：
```json
{
  "schemaVersion": 1,
  "repoId": "global-claude-settings",
  "trailerKey": "Sync-From",
  "globalIgnorePaths": ["**/*.test.mjs"],
  "tracks": [
    {
      "id": "hooks",
      "description": "轨道用途简述",
      "antigravityPaths": ["..."],
      "codexPaths": ["..."],
      "sharedWatchPaths": [],
      "platformOnlyPaths": {
        "antigravity": ["..."],
        "codex": ["..."]
      },
      "ignorePaths": [],
      "directions": {
        "antigravityToCodex": {
          "watermarkCommit": "<40位小写十六进制SHA>",
          "deferred": [
            { "sha": "<40位小写十六进制SHA>", "note": "暂缓原因" }
          ]
        },
        "codexToAntigravity": {
          "watermarkCommit": "<40位小写十六进制SHA>",
          "deferred": []
        }
      }
    }
  ]
}
```

#### 字段约束与路径槽位规则
1. **顶层与轨道字段必填/可选及未知键策略**：
   - 顶层与全部嵌套对象均采用**严格白名单，拒绝未知键**（防止拼写错误如 `waterMarkCommit` 被静默忽略）。
   - 顶层必填：`schemaVersion`（固定整数 `1`）、`repoId`（非空且仅允许 `[A-Za-z0-9._-]`）、`trailerKey`（非空且仅允许 `[A-Za-z0-9-]`，默认 `"Sync-From"`）、`tracks`（非空数组，每条轨道 `id` 唯一且满足 `^[a-z0-9][a-z0-9-]*$`）；顶层可选：`globalIgnorePaths`（默认 `[]`，两仓均配置为 `["**/*.test.mjs"]`，传入 `--include-tests` 时临时忽略其中的 `**/*.test.mjs` 规则）。
   - 轨道必填：`id`、`description`（非空字符串）、`antigravityPaths`、`codexPaths`、`directions`；轨道可选：`sharedWatchPaths`（默认 `[]`）、`platformOnlyPaths`（默认 `{ "antigravity": [], "codex": [] }`，内部 `antigravity` / `codex` 各自默认 `[]`）、`ignorePaths`（默认 `[]`）。
2. **路径表达式语法（POSIX 规范）**：
   - 所有路径条目必须为相对路径，使用 `/` 分隔，禁止 `\`、空路径段（如 `//`）、绝对路径、盘符前缀、`.` / `..` 路径段或真实用户名路径。
   - 支持 3 种形态：精确文件路径（如 `codex/AGENTS.md`）、以 `/` 结尾的目录前缀（如 `codex/hooks/`，匹配该目录下任意层普通文件）、分段 glob（如 `payload/skills/*/SKILL.md`、`**/agents/openai.yaml`）。
   - **glob 语法边界**：`**` 仅允许作为独立路径段出现（匹配 0 或多层目录），禁止段内双星（如 `a**b`）；`*` 仅匹配单个路径段内的 0 或多个非 `/` 字符（如 `*.test.mjs`）；不支持 `?`、`[...]`、`{...}` 扩展语法。
   - 路径匹配器采用纯分段递归/动态规划实现，不使用回溯正则，杜绝 ReDoS 风险，匹配前将待测路径中的 `\` 归一化为 `/`。
3. **4 类路径槽位与单文件归类优先级**：
   - 同一轨道内，单个改动文件的归类优先级严格为：
     `globalIgnorePaths` / `ignorePaths` > `antigravityPaths` / `codexPaths` > `sharedWatchPaths`。
   - `antigravityPaths` 与 `codexPaths` 在仓库现有文件集合上必须**零交集**（静态体检强校验），防止同一文件同时命中两端导致每次修改都被误判为双端同改。
   - `platformOnlyPaths.antigravity` 每个条目在仓库文件树上的匹配集合必须非空，且全部属于本轨 `antigravityPaths` 匹配集合的子集；`platformOnlyPaths.codex` 同理（由此自动保证不越界且与对侧零交集）。
   - `sharedWatchPaths` 用于记录双端物理共享、但改动后需核查双端适配层兼容性的文件（如 `SKILL.md`、`mcp.template.json`），不参与单端互搬债务计算，也不参与双端同改判定。
4. **方向与槽位联动**：
   - `directions` 允许的键集合为 `antigravityToCodex`、`codexToAntigravity`、`sharedWatch`。
   - 若 `antigravityPaths` 非空，必须声明 `directions.antigravityToCodex`；为空则禁止声明该方向。
   - 若 `codexPaths` 非空，必须声明 `directions.codexToAntigravity`；为空则禁止声明该方向。
   - 若 `sharedWatchPaths` 非空，必须声明 `directions.sharedWatch`；为空则禁止声明该方向。
   - 每个已启用方向包含：
     - `watermarkCommit`：完整 40 位小写十六进制提交 SHA；
     - `deferred`：数组，元素为 `{ "sha": "<40位小写hex>", "note": "<去首尾空白后非空>" }`，同一方向内 `sha` 不允许重复。

---

## 4. 两仓 3 轨精确映射与初始水位线基线

### 4.1 `global-claude-settings` 轨道与初始基线

排除范围：双端共享的 `shared/`，以及仅属 Antigravity / `claude-mem` 且明确不迁往 Codex 的 `antigravity/GEMINI.md`、`antigravity/agents-rules/`、`antigravity/claude-mem/`、`antigravity/sidecars/`、`antigravity/hooks.json`、`antigravity/mcp_config.json`、`antigravity/skills.json`。

| 轨道 ID | `antigravityPaths` | `codexPaths` | `sharedWatchPaths` | `platformOnlyPaths` | 初始 `watermarkCommit` |
| --- | --- | --- | --- | --- | --- |
| `rules-agents` | `antigravity/plugins/codex-migrated/rules/`<br>`antigravity/plugins/codex-migrated/agents/` | `codex/AGENTS.md`<br>`codex/agents/` | `[]` | `antigravity: []`<br>`codex: []` | 双向：`d8eda4a4c26a0ef25d897bf1dc18d28eb85468ba` |
| `hooks` | `antigravity/plugins/codex-migrated/hooks/`<br>`antigravity/plugins/codex-migrated/hooks.json` | `codex/hooks/` | `[]` | `antigravity:`<br>`- antigravity/plugins/codex-migrated/hooks/enforce-chinese-ui.mjs`<br>`codex:`<br>`- codex/hooks/subagent-review-tracker.mjs`<br>`- codex/hooks/creatorframework-root.mjs`<br>`- codex/hooks/lib/creatorframework-delegate.mjs` | `antigravityToCodex`：`91ba6cd863d916156ad636520d339d9e99531647`（保留 `d8eda4a` 待同步给 Codex）<br>`codexToAntigravity`：`d8eda4a4c26a0ef25d897bf1dc18d28eb85468ba` |
| `config-mcp` | `antigravity/config.template.json`<br>`antigravity/plugins/codex-migrated/mcp_config.json`<br>`antigravity/plugins/codex-migrated/plugin.json` | `codex/config.toml` | `[]` | `antigravity:`<br>`- antigravity/plugins/codex-migrated/plugin.json`<br>`codex: []` | 双向：`d8eda4a4c26a0ef25d897bf1dc18d28eb85468ba` |

> **说明**：`codex/config.toml` 同时包含 `[[hooks.*]]`、`[mcp_servers.*]` 和桌面开关，按方案 1 单轨归入 `config-mcp`，不拆分文件内容。

### 4.2 `CreatorFramework-ai` 轨道与初始基线

排除范围：冻结不维护的 `payload/rules/CLAUDE.local.md`、通用 Git 钩子 `payload/hooks/git-post-checkout.js`、非 Antigravity/Codex 模板（`payload/templates/claude-settings.local.template.json`、`payload/templates/cursor-mcp.template.json`、`payload/templates/git-exclude.managed.txt`）、双端共享工具脚本 `payload/tools/**`（除 `cf-codex-hook.mjs`）以及 skill 内双端共跑的 `payload/skills/*/scripts/**`。

| 轨道 ID | `antigravityPaths` | `codexPaths` | `sharedWatchPaths` | `platformOnlyPaths` | 初始 `watermarkCommit` |
| --- | --- | --- | --- | --- | --- |
| `rules` | `payload/rules/agents-rules/` | `payload/rules/AGENTS.local.md` | `payload/rules/cursor-rules/`<br>`payload/rules/docs/agent-reference.md` | `antigravity: []`<br>`codex: []` | `antigravityToCodex`、`codexToAntigravity`、`sharedWatch` 均为 `ba9f934c566fa60265d0f7f55d1cdbda3ba91312` |
| `hooks` | `payload/hooks/hooks.json`<br>`payload/hooks/scripts/` | `payload/tools/hooks/cf-codex-hook.mjs` | `[]` | `antigravity: []`<br>`codex: []` | `antigravityToCodex`、`codexToAntigravity` 均为 `ba9f934c566fa60265d0f7f55d1cdbda3ba91312` |
| `templates-skills` | `[]`（无 Antigravity 专属模板，不启用 `antigravityToCodex`） | `payload/templates/codex-environment.template.toml`<br>`payload/skills/*/agents/openai.yaml` | `payload/templates/mcp.template.json`<br>`payload/skills/*/SKILL.md` | `antigravity: []`<br>`codex:`<br>`- payload/skills/*/agents/openai.yaml` | `codexToAntigravity`、`sharedWatch` 均为 `ba9f934c566fa60265d0f7f55d1cdbda3ba91312` |

> **说明**：两仓初始 `watermarkCommit` 均引用落地本机制前的已有真实 40 位 SHA。由于本机制落地提交本身不触碰任何轨道受管路径，因此提交落地后 `global-claude-settings` 仅在 `hooks.antigravityToCodex` 检出 1 条真实待同步提交 `d8eda4a`（过滤 `post-tool-and-stop.test.mjs`，仅列出 `stop-guard.mjs`），`CreatorFramework-ai` 全部方向为 0 条待同步。

---

## 5. 增量切片、回声抑制与标记算法

### 5.1 Git 采集与跨平台调用规范

1. **禁止拼接 Shell 命令**：所有 Git 调用统一经 `spawnSync('git', argv, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: cleanGitEnv() })` 执行（清理继承的 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` / `GIT_COMMON_DIR` 等干扰变量）。
2. **禁止向 `git log` 传单侧 pathspec**：若在 `git log` 阶段只过滤源端路径，Git 会截断该提交在目标端的改动文件，导致无法识别双端同改提交。改为按去重后的 `watermarkCommit` 批量采集完整文件与增删行统计：
   ```text
   git -C <repoRoot> -c core.quotepath=false log \
     --format="%x1e%H%x1f%P%x1f%aI%x1f%s%x1f%B%x1d" \
     -m --first-parent --numstat --no-renames -z --reverse \
     <watermarkCommit>..HEAD
   ```
   - `-c core.quotepath=false` + `-z` + `--numstat`：单次调用同时获取完整文件路径与每文件增删行数，供默认 `parity:diff` 直接输出变更统计，无需逐笔补跑 `git show`。记录头 `%x1d` 后的文件块以 `\0\n` 开头，随后每条为 `<added>\t<deleted>\t<path>\0`（二进制文件增删列为 `-\t-\t<path>\0`，解析为 `binary: true`）；解析时仅剥离前导 `\0` 与单个 `\n`，每条仅按前两个 `\t` 切分，不对路径执行 `trim()`，完整保留中文与空格路径。
   - `--no-renames`：将重命名展开为旧路径与新路径两条记录，防止文件移入/移出受管目录时漏检一侧。
   - `-m --first-parent`：使合并提交相对第一父提交输出一次完整变更列表，既不遗漏合并冲突解决，也不重复展开已并入分支的子提交（输出时附加 `[merge]` 标记）。
3. **补丁精准切片（`--patch`）与源提交路径反查**：
   - 仅当传入 `--patch` / `-p` 时，对需展示补丁的提交执行（必须携带 `-m --first-parent`，避免合并提交退化为 `--cc` 丢失无冲突合入改动）：
     ```text
     git -C <repoRoot> -c core.quotepath=false show \
       -m --first-parent --patch --stat --no-renames <sha> -- <matchedSourceFiles...>
     ```
   - 评估省略 `(<trackId>)` 的 `Sync-From` trailer 反查源提交改动文件时，统一执行：
     ```text
     git -C <repoRoot> -c core.quotepath=false show \
       -m --first-parent --name-only --no-renames --format="" -z <sha>
     ```

### 5.2 `Sync-From` Trailer 语法与回声判定

1. **标准语法与段落解析规则**（位于 commit message 末尾 trailer 块，单次提交可写多行以对应多笔源提交）：
   ```text
   Sync-From: <sourceSide>@<7-40位hex> (<trackId>)   # 推荐标准格式
   Sync-From: <sourceSide>@<7-40位hex>               # 兼容简写格式
   ```
   - `<sourceSide>` 取值限定为 `antigravity` 或 `codex`（大小写不敏感归一化）。
   - **trailer 块解析边界**：先将 `%B` 的 `\r\n` 归一化为 `\n` 并移除末尾空行，再按空行（`\n[ \t]*\n`）切段。仅当总段数 ≥ 2（首段为标题，排除无空行的单段提交）且最后一个非空段落的**每一非空行**都符合 `^[A-Za-z][A-Za-z0-9-]*:\s*\S`（严格 Git trailer 块，避免正文中的普通冒号行被误判）时，才提取其中键名与账本 `trailerKey`（默认 `Sync-From`，大小写不敏感）匹配的全部行。
   - 每条匹配值按 `^(antigravity|codex)@([0-9a-fA-F]{7,40})(?:\s+\(([a-z0-9][a-z0-9-]*)\))?$`（大小写不敏感）解析。
   - 示例：将 Antigravity 提交 `d8eda4a` 移植到 Codex 后，Codex 侧提交末尾写入 `Sync-From: antigravity@d8eda4a (hooks)`。
2. **多 trailer 裁定与回声抑制条件**：评估轨道 `T`、方向 `D`（`antigravityToCodex` 或 `codexToAntigravity`，记其源端为 `srcSide`、目标端为 `dstSide`）的候选提交 `C` 时：
   - **前置隔离**：若 `C` 在轨道 `T` 上同时命中了 `srcSide` 与 `dstSide` 有效路径，先按双端同改归入 `bothSides`，不按回声静默吞掉。
   - **异常项识别与告警**：逐条检查 `C` 的全部 `Sync-From` 行：
     - 语法不合法或指定了账本中不存在的 `trackId`：记为异常并输出告警；
     - 归属当前 `(T, D)` 的条目（满足 `<sourceSide> === dstSide` 且 `trackId` 省略或等于 `T.id`）中，若 `<sha>` 无法在仓库解析为唯一合法 commit（不存在或前缀歧义），记为异常并输出告警；
     - 归属当前 `(T, D)` 且合法解析的条目，若省略了 `(<trackId>)`，则通过 §5.1 第 3 条的 `git show -m --first-parent --name-only -z` 反查源提交路径，验证其确实命中轨道 `T` 的 `dstSide` 有效路径（未命中则视为指向其他轨道，不计入本轨有效匹配）。
   - **最终抑制判定**：`C` 归入 `echoSuppressed` 必须**同时满足**：① 本 `(T, D)` 存在至少 1 条完全通过上述校验的有效匹配；② `C` 不存在任何语法错误、未知 `trackId` 或指向本 `(T, D)` 却 `<sha>` 无效/歧义的异常 `Sync-From` 行（只要存在任一此类异常，即**拒绝抑制**，保留在 `pending` 并展示告警，防止手误写错 SHA 悄悄吞掉增量）。
3. `sharedWatch` 方向不适用 `Sync-From` 自动抑制，共享文件改动均需人工/AI 核查后显式推进水位线。

### 5.3 提交分类与折叠展示规则

针对轨道 `T` 的每个已启用方向 `D`：

- **双向同步方向（`antigravityToCodex` / `codexToAntigravity`）** 将 `<watermarkCommit>..HEAD` 中命中轨道 `T` 源端有效路径（经 `globalIgnorePaths` / `ignorePaths` 过滤后仍有文件）的提交按以下优先级归入 4 个互斥桶：
  1. **`bothSides`（同轨双端同改）**：提交 `C` 在同一轨道 `T` 中同时命中 `antigravityPaths`（≥1 有效文件）和 `codexPaths`（≥1 有效文件）。默认折叠为单行摘要（`双端同改: N 笔，加 --show-both 展开`），展开时显示双端命中文件列表以便核对是否对称。跨轨分别改双端（如改 `hooks` 的 Antigravity 文件 + `rules` 的 Codex 文件）不算双端同改，两轨独立处理。
  2. **`echoSuppressed`（回声提交）**：满足 §5.2 回声条件的单端提交。默认折叠计数（加 `--show-echo` 展开并显示指向的源 SHA）。
  3. **`platformOnly`（纯单端特化改动）**：源端命中的全部有效文件均落入 `platformOnlyPaths.<srcSide>`。默认折叠计数（加 `--show-platform-only` 展开）。若同一提交同时改动了单端特化文件与普通跨端文件（如历史提交 `9f6a465`），仍进入 `pending`，并在文件旁标注 `[platform-only]`。
  4. **`pending`（待同步增量）**：其余源端增量提交。默认展开显示（7 位 SHA、日期、标题、命中文件及来自 `--numstat` 的增删行统计），并在底部打印建议的 `Sync-From: <srcSide>@<shortSha> (<trackId>)` 行。
- **共享观察方向（`sharedWatch`）**：
  - 将 `<watermarkCommit>..HEAD` 中命中 `sharedWatchPaths`（且未被更高优先级槽位接管或忽略）的提交统一归入 `pending`，提示核查双端适配层与工具调用映射兼容性；不归入 `bothSides` 或 `echoSuppressed`。
- **`deferred`（暂缓队列）**：
  - 与 `watermarkCommit` 独立展示。无论某条 `deferred` 提交位于当前水位线之前、等于水位线还是之后，只要未执行 `--resolve`，均在 `parity:diff` 中以独立区块列出（7 位 SHA、标题、`note` 及相对位置：`before-watermark` / `at-watermark` / `after-watermark`）。
  - 元信息补查规则：若 `deferred[].sha` 已在本次 `<watermarkCommit>..HEAD` 提交列表中，直接复用其标题并标记为 `after-watermark`；否则执行 `git show -s --format=%s <sha>` 获取标题，并依次按 `sha === watermarkCommit`（`at-watermark`）、`git merge-base --is-ancestor <sha> <watermarkCommit>`（`before-watermark`）、`git merge-base --is-ancestor <sha> HEAD`（`after-watermark`）判定相对位置（均不满足时标记 `non-ancestor`）。
  - 若某笔提交同时出现在当前 `pending` 区间且已登记在同一方向的 `deferred` 中，在 `pending` 列表中标注 `[deferred]`，避免重复催办。

---

## 6. CLI 契约

单入口脚本 `scripts/parity-sync.mjs` 统一退出码：`0` 成功、`1` 校验或运行错误、`2` 参数用法错误。

### 6.1 `npm run parity:diff`（严格只读）

```text
node scripts/parity-sync.mjs diff \
  [--track <all|id[,id...]>] \
  [--dir <a2c|c2a|shared|both|all>] \
  [--patch | -p] \
  [--show-both] [--show-echo] [--show-platform-only] [--all] \
  [--include-tests] \
  [--json] [--help]
```

- **参数与非对称轨道筛选规则**：
  - 方向别名归一化：`a2c` / `antigravityToCodex`、`c2a` / `codexToAntigravity`、`shared` / `sharedWatch`、`both`（目标轨已启用的双向方向）、`all`（默认，目标轨已启用的全部方向）。
  - `--track` 默认 `all`；可传 `all` 或逗号分隔的轨道 ID 列表（如 `rules,hooks`），存在未知轨道 ID 或空项返回退出码 `2`。
  - 当 `--track` 省略或为 `all` 时，按 `--dir` 自动跳过未启用该方向的轨道（例如在 `CreatorFramework-ai` 运行 `parity:diff --dir a2c` 会自动包含 `rules` 与 `hooks`、跳过无 `a2c` 的 `templates-skills`）；仅当全仓零条轨道启用所请求方向时返回退出码 `2` 并打印各轨可用方向。
  - 当显式指定具体 `--track <id[,id...]>` 时，若其中任一轨道未启用所请求的单一方向（`a2c`/`c2a`/`shared`），或启用方向集合与请求的 `both`/`all` 交集为空，返回退出码 `2` 并打印该轨可用方向列表。
  - `--all` 仅等价于同时开启 `--show-both --show-echo --show-platform-only`（展开全部折叠分类），**不包含** `--include-tests` 与 `--patch`。
- **退出码与异常仓库边界**：
  - **正常增量或 `deferred` 非空时，退出码仍为 `0`**。
  - **无 `.git` 条目（非 Git 目录）**：报错返回退出码 `1`（增量切片必须依赖 Git 历史）。
  - **账本静态校验失败**：报错返回退出码 `1`。
  - **任一待查方向 `watermarkCommit` 不可达或非 `HEAD` 祖先**：无论浅克隆还是完整仓库，均直接报错返回退出码 `1`（浅克隆时提示 `git fetch --unshallow`；完整仓库时提示检查分支或用 `parity:mark --force-rewind` 校正），绝不静默返回空增量。
  - **浅克隆下 `watermarkCommit` 可达但更早的 `deferred[].sha` 不可达**：不阻断本次 `diff`（退出码 `0`），在对应 `deferred` 条目旁以 `[shallow-unavailable]` 标注标题未知与相对位置 `unknown (shallow)` 并输出提示。
- 当某方向 `pending === 0` 但存在已折叠的 `bothSides` / `echoSuppressed` / `platformOnly` 提交时，末尾提示可执行 `npm run parity:mark -- --track <id> --dir <dir> --to HEAD` 顺推水位线。

### 6.2 `npm run parity:mark`（更新账本）

3 种主动作互斥，均支持 `--dry-run` 预演（零写入）与 `--json` 输出；读入账本时仅执行 §7.1 第 1–5 项静态结构/路径校验（**不因旧 `watermarkCommit` 非 `HEAD` 祖先而阻断**），保证 rebase 或切分支导致旧水位线失效后仍可用 `--force-rewind` 恢复：

1. **推进水位线**（默认主动作，省略 `--to` 时等价于 `--to HEAD`）：
   ```text
   node scripts/parity-sync.mjs mark \
     --track <all|id[,id...]> --dir <a2c|c2a|shared|both|all> \
     [--to <rev=HEAD>] [--force-rewind] [--require-clean] [--dry-run] [--json]
   ```
   - `--track` 与 `--dir` 的非对称轨道筛选规则与 §6.1 完全一致（`--track all` 自动跳过未启用该方向的轨道，显式指定未启用某单一方向的轨道返回退出码 `2`）。
   - 解析 `<rev>` 为完整 40 位小写 SHA，校验它存在且为 `HEAD` 祖先（`git merge-base --is-ancestor <newSha> HEAD`）。
   - 默认校验单调前进（`git merge-base --is-ancestor <oldSha> <newSha>`）；拒绝静默回退或跨分叉跳跃，除非显式传入 `--force-rewind`。
   - **多槽位全量预检 + 单次原子写回**：多轨道/多方向批量推进时，先对所有目标槽位完成 SHA 解析、祖先校验与脏区护栏检查，任一失败即零写入返回 `1`；全部通过后才执行单次原子写回。全部槽位 `oldSha === newSha` 时幂等无写入（退出码 `0`）。
   - **推进水位线不自动删除 `deferred` 记录**；被水位线越过的暂缓项继续保留，直到显式 `--resolve`。
2. **登记暂缓项**：
   ```text
   node scripts/parity-sync.mjs mark \
     --track <id> --dir <a2c|c2a|shared> \
     --defer <rev> --note "<原因>" [--dry-run] [--json]
   ```
   - `--track` 仅接受单个精确轨道 ID，`--dir` 仅接受单个明确方向（禁止 `all`、`both` 或逗号多值，违者退出码 `2`）。
   - 校验 `<rev>` 为仓库内合法 commit 且为 `HEAD` 祖先；`--note` 去首尾空白后必须非空（否则退出码 `2`）；按 40 位 `sha` 幂等 upsert 到对应方向的 `deferred` 数组，不移动 `watermarkCommit`。
3. **核销暂缓项**：
   ```text
   node scripts/parity-sync.mjs mark \
     --track <id> --dir <a2c|c2a|shared> \
     --resolve <shaPrefix> [--dry-run] [--json]
   ```
   - `--track` 与 `--dir` 同样仅接受单轨单向；`<shaPrefix>` 必须满足 `^[0-9a-fA-F]{7,40}$`（否则退出码 `2`）；未命中或前缀歧义时报错返回退出码 `1`。

#### 参数合法性、工作区安全护栏与原子写回
- **非法参数组合统一返回退出码 `2`**：包括 `--to` / `--defer` / `--resolve` 任两者混用、`--note` 未配 `--defer`、`--force-rewind` 或 `--require-clean` 搭配 `--defer` / `--resolve`、缺必填参数、未知或重复 flag。
- 允许常规未提交代码存在，以支持「完成目标端语义迁移 + 运行 `parity:mark` + 打包单次提交附 `Sync-From`」的紧凑工作流。
- **合并冲突硬拒绝**：执行实际写入前（非 `--dry-run`），检查 `git status --porcelain -z -- parity-sync.json`，命中合并冲突态（`U` / `AA` / `DD`）直接报错返回退出码 `1`。
- **源端未提交改动护栏（仅适用于推进水位线动作）**：执行 `git -C <repoRoot> -c core.quotepath=false status --porcelain -z -uall` 列出全部已修改、暂存与未追踪文件（含新目录内未追踪文件），按账本 `globalIgnorePaths` 与目标轨道 `ignorePaths` 过滤后，检查目标方向对应的源端受管路径（`antigravityToCodex` 查 `antigravityPaths`、`codexToAntigravity` 查 `codexPaths`、`sharedWatch` 查 `sharedWatchPaths`）：
  - 若解析后的 `newSha === headSha` 且源端受管路径存在未提交变动：默认打印醒目告警提醒“未提交改动不包含在 `HEAD` 中”；
  - 若显式传入 `--require-clean`：无论 `newSha` 是否等于 `HEAD`，只要目标方向源端受管路径存在未提交变动即直接报错阻断（退出码 `1`）。
- 写回前对即将落盘的对象执行完整 Schema 静态校验，以 2 空格缩进 + LF 尾换行写入同目录临时文件 `parity-sync.json.tmp.<pid>.<rand>`，随后 `fs.renameSync` 原子替换并在失败时清理临时文件。

### 6.3 `npm run parity:check`（静态与引用校验）

```text
node scripts/parity-sync.mjs check [--json] [--help]
```

调用核心函数 `auditParityLedger({ repoRoot, fsImpl, runGit })`，供命令行单独运行，也直接被两仓现有 `audit` 脚本复用。校验通过退出 `0`，存在 `error` 退出 `1`。

---

## 7. 体检门禁接入、CI 浅克隆与测试夹具适配

### 7.1 `auditParityLedger` 固定校验项（6 项）

1. **账本文件与顶层字段**：`parity-sync.json` 存在、合法 JSON、满足 §3.2 顶层与轨道级必填/可选与严格白名单（拒绝未知键），`schemaVersion === 1`、`repoId` 与 `trailerKey` 合法、`tracks` 非空且 `id` 唯一。
2. **路径规范、类型与磁盘存在性**：
   - 全部路径表达式（含 `globalIgnorePaths`、`ignorePaths`）均须满足 §3.2 POSIX 相对路径与 glob 语法边界（无 `\`、无空段 `//`、无绝对路径、无 `..`、无非独立 `**`、无真实用户名路径）。
   - **排除规则（`globalIgnorePaths`、`ignorePaths`）不做磁盘存在性或命中数要求**，避免预防性规则或不含单测的最小夹具误报。
   - **正向路径槽位（`antigravityPaths`、`codexPaths`、`sharedWatchPaths`、`platformOnlyPaths.{antigravity,codex}`）**严格校验磁盘存在性与文件类型：
     - 非 glob 且以 `/` 结尾：在磁盘上必须存在且为目录（`isDirectory()`）；
     - 非 glob 且不以 `/` 结尾：在磁盘上必须存在且为普通文件（`isFile()`）；
     - 含 glob：其静态目录前缀必须存在且为目录，且在仓库文件树上至少匹配 1 个普通文件。
   - 仓库文件树遍历固定跳过 `.git`、`node_modules` 及系统垃圾文件（`.DS_Store`、`Thumbs.db`、`desktop.ini`）。
3. **路径槽位互斥与严格子集约束**：同一轨道内 `antigravityPaths` 与 `codexPaths` 在仓库文件树上的匹配集合**零交集**；`platformOnlyPaths.<side>` 每个条目在仓库文件树上的匹配集合**非空且全部属于同侧 `<side>Paths` 匹配集合的子集**。
4. **方向与数据结构合法性**：`directions` 键集合与非空槽位严格一一对应；所有 `watermarkCommit` 与 `deferred[].sha` 均为 40 位小写 hex SHA；`deferred` 内 `sha` 无重复、`note` 非空。
5. **个人路径防泄漏**：账本中所有 `description`、`note` 及路径字符串禁止包含真实用户主目录路径（拦截 `/Users/<user>`、`/home/<user>` 与 `[A-Za-z]:[\\/]+Users[\\/]+<user>`，放行 `<...>` 与 `{{...}}` 占位形式）。
6. **Git 对象与祖先校验（按环境分级）**：通过 `fs.lstatSync(path.join(repoRoot, '.git'))` 检测 `.git` 条目是否存在（同时兼容普通仓库 `.git` 目录与 linked worktree `.git` 普通文件）：
   - **完整仓库（默认本地与配齐 `fetch-depth: 0` 的 CI）**：逐一执行 `git cat-file -e <sha>^{commit}` 与 `git merge-base --is-ancestor <sha> HEAD`，任一失败记 `error`。
   - **无 `.git` 条目且未注入自定义 `runGit`**（单测拷贝夹具、源码导出包）：完成 1–5 项静态检查后跳过第 6 项，仅记 1 条 `info`（`parity-git-skipped-no-repo`），0 error / 0 warn。
   - **浅克隆仓库**（`git rev-parse --is-shallow-repository` 返回 `true`）：若本地对象库含目标 SHA 则照常校验；对象缺失时降级记 1 条 `info`（`parity-git-skipped-shallow`，提示 `git fetch --unshallow`），不产生 `error` 或 `warn`，避免阻断 `--strict` 或浅克隆单机检查。

### 7.2 两仓集成与既有测试精确适配

1. **`global-claude-settings`**：
   - `.github/workflows/restore-macos.yml`（第 14 行）与 `.github/workflows/restore-windows.yml`（第 17 行）：为 `actions/checkout@v4` 补加 `with: { fetch-depth: 0 }`（全仓仅百余提交，开销极低），确保双平台 CI 执行完整第 6 项 Git 祖先校验，同时保持 `audit-rules --strict` 的 `warn === 0`。
   - `scripts/audit-rules.mjs`：`auditRepositoryRules(options)` 与 `runAuditRulesCli(options)` 同步增加可选 `runGit` 注入参数，新增第 8 项检查调用 `auditParityLedger`，将返回的 `errors`/`warnings`/`infos` 映射进现有 `findings` 结构（正常通过仅记 `info` 摘要，保持 `summary.warn === 0`）。
   - `package.json`：追加 `parity:diff` / `parity:mark` / `parity:check`；`check` 脚本追加 `node --check src/parity-sync.mjs && node --check scripts/parity-sync.mjs`；`test` 脚本追加 `test/parity-sync.test.mjs`。
   - `test/audit-rules.test.mjs`：`makeRepoFixture()` 补充复制根目录 `parity-sync.json`（夹具无 `.git`，自动走无仓库静默降级，`summary.warn === 0` 保持成立）；补充篡改账本报错用例。
   - `test/install.test.mjs`：`expectedCheckScripts` 从 52 项增至 54 项、`expectedTests` 从 29 项增至 30 项，并断言 3 个新增 `parity:*` 脚本条目。

2. **`CreatorFramework-ai`**：
   - `scripts/audit-repo.mjs`：`codeAndDocFiles` 补入 `'parity-sync.json'`（纳入个人路径防泄漏扫描）；`runAudit` 直接透传调用方的原始可选参数 `runGit`（不传 `gitRunner`）调用 `auditParityLedger({ repoRoot, fsImpl, runGit })`，确保默认路径下由 `auditParityLedger` 内部通过 `cleanGitEnv()` 隔离 `GIT_*` 环境变量并自行判定 `.git` 存在性，同时在单测传入 `makeHealthyRunGit` 时因 `cat-file -e` 与 `merge-base --is-ancestor` 仅以退出码 `0` 判定（且不要求非空 stdout）而保持完全兼容。`MANAGED_ENTRIES.length === 41` 保持不变，`scripts/verify-restore.mjs` 继续保持零 `../src/` 依赖。
   - `package.json`：追加 `parity:diff` / `parity:mark` / `parity:check`；`test` 脚本追加 `test/parity-sync.test.mjs`（11 → 12 项），并同步更新 `CreatorFramework-ai/AGENTS.md` 第 90 行的测试计数（11 → 12）。
   - **同构源码扫描约束**：`scripts/audit-repo.mjs` 会自动对 `src/`、`scripts/`、`test/` 执行 `node --check`，并对 `src/`、`scripts/` 与 `parity-sync.json` 执行 `allowWhitelists: false` 的个人路径与盘符路径扫描（`test/` 不在路径扫描范围内）。因此两仓字节同构的 `src/parity-sync.mjs` 与 `scripts/parity-sync.mjs`（含正则、提示文案与注释）禁止出现真实用户目录或盘符字面量（统一用正则字符类如 `[A-Za-z]:[\\/]+Users[\\/]+` 或 `<name>` 占位表达）。
   - `test/audit-repo.test.mjs`：`copyRepoFixture()` 的根文件清单补入 `'parity-sync.json'`，补充账本损坏拦截用例。

---

## 8. 协作规范落地（两仓根 `AGENTS.md` 与 `docs/SYNC.md`）

在 `global-claude-settings/AGENTS.md` 与 `CreatorFramework-ai/AGENTS.md` 各新增一节简明的「Antigravity ↔ Codex 双端增量同步规范」（并在 `CreatorFramework-ai/docs/SYNC.md` 补充 CLI 用法速查），明确 4 条约束：

1. **单端修改不越界**：平时仅修改 Antigravity 或 Codex 其中一端时，不顺手修改另一端，也不调用 `parity:mark` 推进水位线。
2. **明确同步时的标准 4 步流**：
   1. 运行 `npm run parity:diff -- --track <id> --dir <a2c|c2a> --patch` 查看上次水位线以来的增量补丁与 `deferred` 队列；
   2. 结合目标端平台能力完成语义迁移并运行 `npm run check` 验证；
   3. 目标端提交信息末尾附带 `Sync-From: <sourceSide>@<shortSha> (<trackId>)` trailer（一笔消化多条源提交则写多行）；
   4. 对本次暂缓但以后还要评估的提交运行 `parity:mark --defer`，对已消化的旧暂缓项运行 `parity:mark --resolve`，最后执行 `parity:mark --track <id> --dir <dir> --to <sourceSha>` 推进水位线。
3. **永久不同步项直接跳过**：确认某笔源端提交属于永久单端差异时，直接随水位线推进跳过，不写入 `deferred`。
4. **不下发边界**：`parity-sync.json` 与 `scripts/parity-sync.mjs` 不纳入 `install.mjs` 下发，也不把同步流程说明写入 `codex-core.md` 或 `codex/AGENTS.md`。

---

## 9. 验收标准与测试矩阵

### 9.1 真实基线冒烟验收
1. **`global-claude-settings`**：
   - `npm run parity:diff` 仅在 `hooks.antigravityToCodex` 检出 1 条 `pending`（`d8eda4a`，过滤 `post-tool-and-stop.test.mjs`，命中文件仅 `antigravity/plugins/codex-migrated/hooks/stop-guard.mjs`，并打印 `Sync-From: antigravity@d8eda4a (hooks)`）；其余 5 个方向均为 `0 pending`。
   - `npm run parity:diff -- --track hooks --dir a2c --include-tests` 同时展示 `stop-guard.mjs` 与 `post-tool-and-stop.test.mjs`。
   - `npm run check` 全绿，且 `node scripts/audit-rules.mjs --strict` 返回 `0`（`error=0, warn=0`）；临时目录全量 `restore` + `scripts/verify-restore.mjs` 确认 `parity-sync.json` 与 `scripts/parity-sync.mjs` 未下发；推送后双平台 CI（`restore-macos`、`restore-windows`）全绿。
2. **`CreatorFramework-ai`**：
   - `npm run parity:diff` 全部 3 条轨道的已启用方向（共 7 个方向槽：`rules` 3 向、`hooks` 2 向、`templates-skills` 2 向）均为 `0 pending`，且退出码 `0`。
   - `npm run check`（`audit-repo.mjs` + 12 个单测 + `smoke-restore.mjs`）全绿，确认 41 项受管清单与 `verify-restore.mjs` 零依赖约束未受破坏。
3. **双仓引擎字节同构验收**：
   - 比较两仓 `src/parity-sync.mjs` 与 `scripts/parity-sync.mjs` 内容完全一致（零差异）。

### 9.2 核心单测覆盖清单（`test/parity-sync.test.mjs`，跨 macOS / Windows）
- **路径匹配与槽位优先级**：精确文件、目录前缀、`*` / `**` glob 与非法语法拒绝、Windows 反斜杠路径归一、`globalIgnorePaths` 默认排除 `**/*.test.mjs` 与 `--include-tests` 展开、`platformOnlyPaths` 纯单端折叠 vs 混合提交保留在 `pending` 并标注、`sharedWatchPaths` 仅触发 `sharedWatch` 不制造双端债务。
- **增量采集与分类**：单端提交精准切片（含 `--numstat` 文本与二进制文件统计）、同轨双端同改折叠与 `--show-both`、跨轨双端改动保持独立互不误标、文件重命名（`--no-renames`）移入/移出受管目录、merge commit（`-m --first-parent` 在 `log` 与 `show --patch` 均不漏不重）、中文与含空格文件路径解析、非对称轨道 `--dir` 筛选与 `--all` 展开语义。
- **`Sync-From` 回声抑制**：标准带轨格式、省略轨格式通过 `show -m --first-parent` 自动反查源提交路径、严格末尾 trailer 段落边界、单提交多条 trailer（任一异常即整笔拒抑）、跨轨提交不误吞其他轨道、无效/歧义 SHA 或未知 `trackId` 拒绝抑制并告警、双端同改提交即使带 trailer 也不静默归回声。
- **`parity:mark` 行为与护栏**：推进水位线单调祖先校验与坏水位线下的 `--force-rewind` 恢复、多槽位全量预检单次原子写回、幂等推进、`--to` 推进后**保留** `deferred` 记录、`--defer` upsert 与空 note 拦截、`--resolve` 唯一匹配与非法/歧义/缺失报错、互斥/非法参数组合返回退出码 `2`、`--dry-run` 零落盘、冲突态 `parity-sync.json` 拒写、源端未提交改动（含未追踪子目录文件）告警与 `--require-clean` 拦截、原子写回。
- **审计与浅克隆兼容**：6 项静态与 Git 校验逐项报错用例（含未知键拒绝、排除规则豁免存在性、非 glob 文件/目录类型错配、`platformOnlyPaths` 严格子集、worktree `.git` 文件兼容）、无 `.git` 条目降级（0 error / 0 warn，而 `parity:diff` 退 `1`）、完整仓 `HEAD` 早于水位线报错退 `1`、真实 `git clone --depth=1` 浅克隆下 `parity:check` 0 error / 0 warn、`parity:diff` 对不可达水位线退 `1` 而对不可达旧 `deferred` 标注 `[shallow-unavailable]` 退 `0`。
