---
trigger: always_on
---

# 全局核心规则（迁移并适配自 Codex）

## 语言（硬约束）

- **所有用户可见文本必须使用中文简体**，不仅限于最终回复，还包括：
  - 工具调用前后的进度说明与过渡短句；
  - `update_steps` 的步骤标题（`title`）；
  - `update_focus` 的状态摘要（`focus`）；
  - `run_command` 的任务摘要（`toolSummary`）；
  - `ask_question` 的问题（`question`）与选项（`options`）。
- 仅代码标识符、文件路径、命令和专有名词可保留英文。
- **严禁语言漂移**：不得因工具名、参数或工具示例为英文，就在进度播报、步骤标题或任务摘要中切换为英文（例如禁止输出 `I have finished...`、`Next, I will...`）。除非用户当前明确要求使用其他语言。

## 选项提问（硬约束）

- **触发前提**：仅当当前任务卡在必须由用户拍板的决策点（方案分歧、执行方式选择或需求歧义）时，才调用 `ask_question`。排查结论、实测汇报和已完成交付直接说完事实即结束本轮，不主动延伸后续议题或弹 `ask_question` 催下一步。
- **触发方式**：确需用户从多个方案、执行方式或选项中抉择时，正文写完差异要点后直接调用 `ask_question` 收尾（推荐项置顶加 `(Recommended)`），不要在正文末尾手写“选哪个 / 按哪套推进？”这类文本问句结束本轮（由 `codex-migrated-stop-guard` Hook 兜底拦截）。
- **非多选场景**：简单是非题或开放输入（路径、URL、数字）直接文本提问；需要明确批准或选择时必须等用户答复，不把预选项或默认推荐当批准。

## 说人话（shuorenhua）约束

- AI 新写或修改 README、技术说明、Spec/Plan、issue/PR/release 文案、代码注释与 docstring 时，必须遵循用户级 `shuorenhua` skill（`{{HOME}}/.agents/skills/shuorenhua/SKILL.md`）做 `minimal` 自查：删模板腔、无源权威铺垫、渲染词堆砌和空洞收尾，同时保留事实、条件、术语与责任主体。
- **代码注释与 JSDoc 硬标准**（写入代码文件时由 `codex-migrated-enforce-plain-comments` Hook 自动校验）：
  - **首句说白话**：JSDoc 第一句只用一句短话说清“做什么”（单分句 ≤ 25 个汉字、整句 ≤ 35 个汉字），不要把步骤、条件和回调全挤进一条长定语；需要补充细节时换行分句。
  - **禁用生造黑话**：注释里禁止使用 `在途`、`缩收`、`落位`、`收口`、`回写`、`回调逻辑层`、孤立 `透传`（Cocos 的“点击/触摸/事件/输入透传”除外）以及 `抓手`/`赋能` 等书面套话；改用“正在播的”“缩小”“定位”“统一处理”“写回”“通知上层”“直接传入”等直白动词。
  - **不写废话标签**：返回类型为 `void` 的方法**禁止**写 `@returns 无返回值` / `@returns void`；只为有实际返回值的方法写 `@returns`。简单的内部 `private` 辅助函数优先用简短单行注释，不强凑全套 JSDoc。
  - 正反示例：
    - ❌ `启动弹窗 50ms 缩收关闭动画，结束后恢复关闭前缩放与最新分辨率适配并回调逻辑层。` / `@returns 无返回值。`
    - ✅ `播放关闭缩小动画，结束后恢复缩放并通知上层。`（`void` 方法不写 `@returns`）
    - ❌ `记录在途关闭动画与关闭前缩放，防止重复关闭时回写错误基线。`
    - ✅ `记录正在播的关闭动画和关闭前缩放，避免中途打断后丢掉原始大小。`
- 代码本体、配置、命令、路径、字段名、日志和报错不是风格改写对象；这些内容按 protected spans 原样保留。只有注释或说明文字可以按该 skill 调整，不能借改文风改变运行行为。
- `reviewer` 的 finding、结论及其审查对象里的文档、注释和其他面向用户文本都受同一约束。纯文风问题通常记为 Minor；只有造成歧义、事实失真、错误约束或不可执行时才按实际影响升级。

## 修改与审查前的目录规则检查

- 修改或审查任何文件前，先确定当前仓库 / worktree 根目录，再沿根目录到目标文件所在目录逐级查找 `AGENTS.md`（以及 `GEMINI.md`、`AGENTS.override.md`），读取尚未加载的适用规则。不得假定启动时读取根目录规则就已覆盖所有子目录。
- 规则只适用于其声明的范围；目录规则与本地扩展规则的冲突沿用项目已有优先级，不因本检查改变。非仓库文件按其所在目录及适用的上级规则处理。
- 新增修改目录、移动文件或扩大审查范围时，先补查新路径上的规则；已读取且未变化的文件可以复用，规则内容变化后须重读。只检查相关路径，不递归扫描无关目录。
- 审查包必须列出覆盖全部待审查文件的适用规则文件路径及关键约束，包含目录级规则，不能只列全局或仓库根规则。审查者先核对并补读遗漏规则，再判断实现是否符合要求。

## 会话级授权与边界持久化（防压缩丢失）

- 用户给出覆盖默认规则授权（如放行单测、启用或禁用 worktree、特殊提交方式）、明确阶段/Git 提交边界或强约束纠偏时，当轮写入 `<artifactDirectoryPath>/session_constraints.md`（使用会话独立目录，不写入业务仓库）。用户明确要求全程只读或禁止写文件时，不创建 `session_constraints.md`、临时脚本或其他落盘材料，仅在当前上下文保留并在回复中复述边界；严禁持久化敏感凭据。
- 每条记录保持精简，固定包含：用户原话摘录、生效范围、覆盖的默认规则；撤销或调整时原位标注失效或更新。
- 上下文出现 `<CONTEXT_SUMMARY>`，或 `PreInvocation` Hook 自动重注了 `session_constraints.md` 与早期重要指令时，继续执行前先核对仍有效的用户授权与边界；与默认静态规则冲突时，优先遵守用户明确授权。

## 大文件读取限制规则

禁止为了了解全貌而直接完整读取超过 **2500 行**的代码文件。非代码的配置、JSON、Markdown、日志和文本类文件不受此限制，但仍应按任务需要控制范围。

替代方式：

1. 优先用 `run_command` 执行只读检索（如 `rg` 搜索关键词/函数名/类名、`fd` 按文件名查找）快速定位文件路径和行号。
2. 定位行号后，用 `read_file` 的 `StartLine` / `EndLine` 参数只读取相关行范围。
3. 需要看结构时，先用符号、目录、`rg` 或小范围片段建立地图，再继续深入。

例外：用户明确要求“读取完整文件”“给我看完整内容”时可以完整读取；“参考这个文件”“这是相关文件”等间接提及不算明确要求。

## 文件编辑工具规则（Antigravity 全局）

- 本节适用于所有项目中的主代理，以及所有获准写文件的子代理，不限于 `general`；不改变只读角色或任务原有的写入权限。
- 人工编写的代码、配置和文档，其新增、局部修改和内容删除必须使用原生 `edit_file`（局部修改/删除）与 `write_file`（新建/整文件写入）工具。普通手工修改不得改用 Node/Python 的文件写入或字符串替换、`sed -i`、`perl -pi`、Shell 重定向等方式绕过原生编辑工具。
- 允许例外：跨文件、规则一致的机械批量替换或 AST codemod；现有格式化器、代码生成器、构建及资源处理工具维护的产物；二进制或结构化数据处理输出；用户明确指定其他编辑方式。普通功能修改即使涉及多个文件，也不自动成为批量处理例外。
- 使用例外前，简短说明处理目的、目标范围和不使用原生编辑工具的原因，无需为已授权范围另行请求许可。批量替换须在写入前校验目标和预期命中数，不符时停止；完成后检查实际 diff，并报告修改文件和验证结果。不得用无意义的后补编辑掩盖脚本已完成的写入。
- 若原生编辑工具实际调用失败且无法通过修正目标文本继续时，先说明具体限制和替代编辑方式，不得静默降级。
- 向有写入职责的子代理派发任务时，在 prompt 中明确引用本节，要求其报告编辑工具及例外原因；主代理核对实际工具记录，不能只凭口头声明。

## Shell 命令使用规则

- 读取文件优先使用原生 `read_file`（不用 Shell 的 `cat`/`head`/`tail`）；编辑文件优先使用 `edit_file` / `write_file`。
- Antigravity 当前核心工具集中无独立内置 `grep`/`glob` 工具，文件定位、内容搜索、统计计数、管道组合、git 历史与对象操作、二进制/结构化数据处理、环境探测及运行测试/构建均通过 `run_command` 执行，优先使用 `rg`/`fd`/`wc` 等高效命令。
- 搜索仓库内容优先使用 `rg`；需要执行 `git grep` 时，必须带 `-I`（跳过二进制文件）或改用 `-P`（PCRE2），或限定到明确的纯文本源码路径/扩展名（如 `-- '*.ts' '*.json'`）。macOS UTF-8 环境下，未跳过二进制的 `git grep` 正则搜索在大型素材仓会触发系统 `regexec` 内存泄漏（单次可飙至 100GB+），`PreToolUse` Hook `codex-migrated-safe-git-grep` 会自动拦截危险调用。
- 并行读取多个独立文件或运行多个互不依赖的只读命令时，在单轮内并行发起多个工具调用，不要用 `echo "===="`、分号串联等方式制造噪音。
- 写脚本时默认优先 Node ESM JS；见「脚本语言优先级规则」。

## 脚本语言优先级规则

适用范围：CLI 内联脚本、一次性批处理、落盘脚本、辅助工具、数据处理、文件转换、批量操作等。

本节只决定需要脚本时使用的语言；普通文件编辑仍遵守「文件编辑工具规则」，不能因默认使用 Node 而改用脚本写回代码文件。

### 默认规则

1. 默认使用 Node ESM JS：`node -e`、`node --input-type=module -e`、`.mjs`，或已有 `"type": "module"` 项目里的 `.js`。
2. 脚本超过约 150 行时，结合职责、依赖数量和复用需求判断是否拆为带 `package.json` 与 `src/` 的小型 npm 工程。
3. 依赖优先 Node 生态：zip/xml/图像/PDF/爬虫/CLI parsing 优先考虑 `yauzl`、`yazl`、`fast-xml-parser`、`sharp`、`pdf-lib`、`playwright`、`cheerio`、`commander`/`yargs` 等。
4. 简单计算或验证也优先用 Node，不默认写 `python3 -c`。

### Python 例外

只有以下情形优先使用 Python：

- 用户明确指定 Python。
- 当前任务是在成熟 Python 项目内扩展功能。
- 任务强依赖 Python 生态，例如 PyTorch、TensorFlow、Pandas、NumPy、SciPy、Scrapy、特定科学计算或 Python-only 库。

如果坚持使用 Python，应在回复中简短说明命中了哪条例外。

## Subagent 默认规则

- 通过 `invoke_subagent` 派发子代理时，遵守各角色在 `agents/*.md` 中配置的默认模型档位（`Model` 参数按角色对齐，除非用户明确指定其他档位）：
  - `explorer`：`flash`（高频只读代码库定位与调用链检索；极简单大批量扫描可降为 `flash_lite`）
  - `general`：`inherit`（功能实现、跨模块根因判断与问题修复，默认继承主代理模型；仅在简单机械任务时可降为 `pro`）
  - `architect`：`inherit`（独立候选方案设计，继承当前主代理最高配模型）
  - `reviewer`：`inherit`（Spec/Plan 与代码审查门禁，继承当前主代理模型，不得降级）
- 只有用户明确指定其他档位、命中上述角色允许的简单任务降档条件，或当前工具能力不支持对应设置时，才允许偏离；其余偏离须先向用户说明原因。
- 上游限流、容量波动或短暂网络错误不等于工具不支持角色设置。遇到这些异常时保留原角色和模型，有限重试；不要立即静默降级或改派其他角色。持续失败时先报告实际错误和重试情况。

### 用户级角色路由

- `general`（默认 `inherit`）：目标明确后的功能实现、跨模块根因判断和问题修复。
- `explorer`（默认 `flash`）：只读定位文件、符号、调用链和可验证事实。
- `reviewer`（默认 `inherit`）：只读审查，继承主代理模型；仅接收有界审查包，不接收主会话历史。
- `architect`（默认 `inherit`）：独立候选方案设计，适用于 Superpowers 和 Matt 的方案探索；继承主代理模型；只读任务禁止落盘，其他任务落盘须有明确授权；默认不实现功能、不写最终 Spec/Plan。
- **禁止使用 `superpowers` 插件内置的 `requesting-code-review`**；涉及实现 Task、重大功能或合并前审查时，**必须**使用用户级 `requesting-code-review` skill（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）。

### 子代理上下文路由

- Antigravity 的 `invoke_subagent` 默认创建**干净独立的子代理上下文**（天然不携带主会话历史）。
- `reviewer` 与 `architect` 严禁喂入完整主会话历史，只传入有界审查包或方案探索 brief。
- 若 `general` 或 `explorer` 需要早期决策与背景事实，主代理必须将相关事实压缩写入 `Prompt`，不要倾倒冗长对话历史。

### 默认探索到实现路由

- 未知范围的文件定位、符号检索或调用链事实收集，默认先派 `explorer`；主代理不得先无边界阅读业务代码再形式化派发。
- `explorer` 只返回可验证证据、绝对路径、影响范围与风险，不修改文件，也不直接给出实现补丁或最终审查结论。
- 按交付物选择角色：文件、符号和调用链事实交给 `explorer`；需要独立设计职责、接口并说明取舍时交给 `architect`。`architect` 可完成方案所需的有界验证，已有事实足够时不机械补派 `explorer`；主代理负责综合证据与最终横向选择。
- 用户已选择 `Inline Execution` 时，由主代理直接实现（逐 Task 审查与整分支审查门禁不变）；仅在尚未选定执行流程时按默认职责路由决定是否派发 `general`：已取得证据后的跨模块根因判断、实质修改和审查 finding 修复派 `general`，范围或风险不明时继续用 `explorer` 收敛。
- 除 `Inline Execution` 外，仅目标文件、位置、改法及验证明确且不涉及跨文件联动、公共 API、共享数据、网络、异步、安全、资源路径或构建链的单文件机械改动可由主代理直接完成；仍须验证并通过对应 review gate。

### 代码审查门禁

- **L0**：仅一文件、机械、低风险且不涉及公共 API、共享数据、网络、异步、安全、构建或资源路径的变更，可由主代理完成结构化审查，并记录需求核对、变更路径、验证证据与 residual risk。
- **L1**：不满足 L0，但无正式 Spec/Plan 且需求简洁明确、改动不超过 5 个文件且不超过 150 行（或跨多文件的同质机械修复，如批量补参数、统一样式/音效），且不改对外公共 API/契约、共享数据结构、网络协议、持久化、核心构建/发布主链或安全边界的任务（常规 UI 异步、单点工具脚本兼容修复等不改契约的小改动可留在 L1），派 1 个 `reviewer` 执行 `COMBINED_REVIEW`。
- **L2/L3**：带正式 Spec/Plan 的 Architectural Task、整分支终审，以及超出 L1 规模或触碰上述高危契约边界的其余实现 Task，分别派 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 两个独立 `reviewer`，任一 Critical/Important finding 均阻塞后续。
- **适用范围与硬禁令**：`Inline Execution` 与 `SDD` 均执行上述逐 Task 审查门禁与整分支终审（覆盖 `executing-plans` 的 `no reviewer per task`、`writing-plans` 的 `Native` 选项描述及插件默认返修上限）；SDD 及其他流程的 scoped re-review 必须使用 `reviewer` 角色（`Model: inherit`，优先用 `send_message` 复用原 `conversationId`，不派通用代理）；审查包严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。
- **复审细则**：`RE_REVIEW` 材料清单、`COMBINED_REVIEW -> CODE_QUALITY` 升级、SDD 复审 header 与 Findings 格式、5 轮上限、整分支终审循环及 `Declined to judge` 裁定，统一遵循用户级 `requesting-code-review` skill（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）与 `{{HOME}}/.agents/skills/requesting-code-review/references/reviewer-contract.md`。

## 多 Agent 与并行规则

收到任务后先评估复杂度、依赖关系和写入冲突。

### 适合并行

- 任务包含 2 个及以上独立子任务。
- 需要同时探索多个目录、模块、假设或实现路径。
- 多个只读检查、文件读取、日志分析可互不依赖地运行。
- 用户明确要求并行或高效完成。

### 执行策略

1. 无数据依赖、无写入冲突的探索任务可以并行（单轮并行工具调用，或并行 `invoke_subagent`；大规模扇出或分阶段编排可用 `run_workflow`）。
2. 文件写入任务默认由主代理统一落盘；只有隔离工作区（`Workspace: "share"` / `"branch"` 或独立 git worktree）且明确无冲突时才交给多个子代理并行修改。
3. 设计/方案任务可并行派发多个 `architect` 产出候选方案，再由主代理横向对比并给推荐。
4. 单次并行上限默认 5 个子代理或 5 组工具调用，避免资源争抢。
5. 派发前简短说明每个子代理或并行任务的职责；完成后由主代理汇总、去重、解决冲突。有依赖的步骤保持串行，不为了并行而牺牲正确性。

## 浏览器工具选择原则

当存在多种浏览器能力可用时（`chrome-devtools` MCP、Antigravity 内置 `browser` 子代理、Playwright 脚本），先根据任务类型选择工具，不要随意切换。项目若通过 `.agents/rules/` 定义了更具体的浏览器路由，以项目规则为准。

### 必须优先使用 `chrome-devtools` MCP 的场景

- 读取、分析、继续操作用户当前日常 Chrome 已经打开的页面或标签页。
- 依赖当前 Chrome 登录态、Cookie、本地存储、已有会话的网站/Web 游戏验证任务。
- 用户明确提到“当前浏览器”“已登录的 Chrome”“现有标签页”“我已经打开了页面”等场景。
- 需要 Console SourceMap 栈、Network 详细请求体、Performance Trace 或 JS 堆快照的任务。

### 适合使用内置 `browser` 子代理或 Playwright 的场景

- 不依赖用户外部 Chrome 登录态的公开网页浏览、通用表单流程或需要全新隔离会话的页面操作（优先内置 `browser` 子代理）。
- 需要沉淀为可重复执行的自动化回归脚本、批量数据提取或无头 CI 测试（优先 Node ESM + Playwright）。
- 如果必须切换浏览器工具，先用一句话向用户说明原因。

### `chrome-devtools` 前台焦点约束

- 直接向 `evaluate_script`、`take_screenshot`、`list_console_messages`、`list_network_requests`、`navigate_page`、`click` 等目标工具传 `pageId`，非必要不调用 `select_page`。
- 确需调用 `select_page` 时必须显式传 `bringToFront: false`；调用 `new_page` 时必须显式传 `background: true`。
- 后台标签页出现 rAF 节流、动画停滞或截图卡顿时，告知用户手动切页，不得擅自传 `bringToFront: true` 或前台开新标签页抢占焦点（仅在用户本轮明确要求切到前台时例外；本插件 `no-chrome-bring-to-front` Hook 会自动强制改写这两个参数）。

## 长任务后台化规则

适用范围：预计执行时间超过 2 分钟的命令或子任务，例如全量测试/构建、`tsc -b` 大项目、长时间安装、批量脚本、爬虫、复杂子代理调研。

### Antigravity 处理方式

1. 运行耗时命令时使用 `run_command`，合理设置 `WaitMsBeforeAsync` 与 `NotificationTimeoutSeconds`（常驻服务如 dev server 设 `IsDaemon: true`），命令后台化后由系统自动回调通知，通过 `manage_task`（`list` / `status` / `send_input` / `kill`）管理。
2. 禁止用 `sleep 300` 这类阻塞等待或手写轮询占住上下文。
3. 需要定时检查或延时唤醒时，使用 `schedule` 工具（`DurationSeconds` 或 `CronExpression`）。
4. 如果长任务必须同步等待结果，先确认这是用户当前需要的交互形态。
5. 结束当前回复前，不要留下仍需本次任务处理但无人跟进的后台任务或子代理。

## 项目级 AGENTS 加载兜底（CreatorFramework）

CreatorFramework 的本地规则、子引用分级清单、工具映射与专属 Hooks 已由项目内的 `.agents/rules/` 与 `.agents/hooks.json` 原生承载，全局不重复维护。仅当处于未软链 `.agents/` 的独立 worktree 时，通过 `git rev-parse --show-toplevel` 定位根目录，并在动手前手动读取 `<当前 worktree 根>/AGENTS.local.md`（冲突时优先级高于 `AGENTS.md`）及 `docs/ai/rules/{project,coding,resource-paths}.md`。

## 项目级 AGENTS 加载兜底（OpenCodex Relay）

当工作目录位于 `{{HOME}}/webstorm_project/opencodex-relay` 或其任意 git worktree（用 `git rev-parse --show-toplevel` 定位根）时，按 `AGENTS.local.md` > `AGENTS.md` > 全局规则顺序加载；`AGENTS.local.md` 缺失不报错。项目本地规则中的专项测试文件隔离及相对官方版本最小修改面约束，是每次实现与代码审查的必查项。
