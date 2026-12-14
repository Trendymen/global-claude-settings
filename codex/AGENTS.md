# 全局规则

## 语言（硬约束）

- 所有面向用户的可见文本必须使用中文简体，不仅限于最终回复，还包括工具调用前后的进度说明、过渡短句、计划步骤标题与提问选项。
- 仅代码标识符、文件路径、命令和专有名词可保留英文。
- 严禁因工具名、参数或示例为英文而在进度播报或步骤标题中切换为英文，除非用户当前明确要求使用其他语言。

## 说人话（shuorenhua）约束

- AI 新写或修改 README、技术说明、Spec/Plan、issue/PR/release 文案、代码注释与 docstring 时，必须使用用户级 `$shuorenhua:shuorenhua` skill 做 `minimal` 自查：删模板腔、无源权威铺垫、渲染词堆砌和空洞收尾，同时保留事实、条件、术语与责任主体。
- **代码注释与 JSDoc 硬标准**（写入代码文件时由 `enforce-plain-comments` Hook 自动拦截）：
  - **首句说白话**：JSDoc 第一句只用一句短话说清“做什么”（单分句 ≤ 25 个汉字、整句 ≤ 35 个汉字），不把步骤、条件和回调全挤进一条长定语；补充细节换行分句。
  - **禁用生造黑话**：禁止在注释中使用 `在途`、`缩收`、`落位`、`收口`、`回写`、`回调逻辑层`、非特定语境 `透传`（Cocos 的“点击/触摸/事件/输入透传”除外）以及 `抓手`/`赋能`；改用“正在播的”“缩小”“定位”“统一处理”“写回”“通知上层”“直接传入”等直白动词。
  - **不写废话标签**：返回类型为 `void` 的方法禁止写 `@returns 无返回值` / `@returns void`；只为有实际返回值的方法写 `@returns`。简单内部辅助函数优先用简短单行注释，不强凑全套 JSDoc。
  - 正反例：❌ `启动弹窗 50ms 缩收关闭动画，结束后恢复关闭前缩放与最新分辨率适配并回调逻辑层。` / `@returns 无返回值。` → ✅ `播放关闭缩小动画，结束后恢复缩放并通知上层。`（`void` 方法不写 `@returns`）
- 代码本体、配置、命令、路径、字段名、日志和报错不是风格改写对象；这些内容按 protected spans 原样保留。只有注释或说明文字可以按该 skill 调整，不能借改文风改变运行行为。
- reviewer 的 finding、结论及其审查对象里的文档、注释和其他面向用户文本都受同一约束。纯文风问题通常记为 Minor；只有造成歧义、事实失真、错误约束或不可执行时才按实际影响升级。

## 修改与审查前的目录规则检查

- 修改或审查任何文件前，先确定当前仓库 / worktree 根目录，再沿根目录到目标文件所在目录逐级查找 `AGENTS.md`，读取尚未加载的适用规则；存在 `AGENTS.override.md` 时按 Codex 的同级覆盖约定处理。不得假定启动时读取根目录规则就已覆盖所有子目录。
- 规则只适用于其声明的范围；目录规则与本地扩展规则的冲突沿用项目已有优先级，不因本检查改变。非仓库文件按其所在目录及适用的上级规则处理。
- 新增修改目录、移动文件或扩大审查范围时，先补查新路径上的规则；已读取且未变化的文件可以复用，规则内容变化后须重读。只检查相关路径，不递归扫描无关目录。
- 审查包必须列出覆盖全部待审查文件的适用规则文件路径及关键约束，包含目录级规则，不能只列全局或仓库根规则。审查者先核对并补读遗漏规则，再判断实现是否符合要求。
- hook 只作补读提醒，不因未检测到读取记录而拒绝工具调用、阻断提交或要求额外审批；收到提醒不能代替实际读取。

## 会话级授权与边界持久化（防压缩丢失）

- 用户给出覆盖默认规则授权（如放行单测、禁用 worktree、特殊提交方式）、明确阶段/Git 提交边界或强约束纠偏时，当轮写入 `~/.codex/session-constraints/<session_id>.md`（不写入业务仓库；拿不到 `session_id` 时跳过落盘并在回复中复述边界）。
- 记录保持精简，固定包含：用户原话摘录、生效范围、覆盖的默认规则；撤销或调整时原位更新。
- 压缩后 `session-compaction-reinject` / `session-context-guard` Hook 自动重注该文件与被挤出窗口的早期用户原话，继续执行前须核对仍有效的用户授权与边界；与默认静态规则冲突时，优先遵守用户明确授权。

## 主线程消息转发

- 用户明确说“发消息给主线程”“转告主线程”或同义表达时，立即定位当前关联主任务，并使用 Codex 的 thread message 工具发送简洁、可执行的 follow-up；不得要求用户重复确认。
- 侧会话不得操作或调度子 agent，但这不限制向主线程发送用户明确要求的消息。若主线程无法识别或消息工具不可用，先做一次只读定位；仍失败时一次性说明具体阻塞。
- 转发后必须明确告知用户已发送的目标任务和内容要点；不得声称已经修改主线程代码或完成主线程任务。

## 大文件读取限制规则

禁止为了了解全貌而直接完整读取超过 **2500 行**的代码文件。非代码的配置、JSON、Markdown、日志和文本类文件不受此限制，但仍应按任务需要控制范围。

替代方式：

1. 优先用内置 `grep` 工具搜索关键词、函数名、类名，用内置 `glob` 工具按文件名查找；不默认用 Bash 的 `rg`/`find`。
2. 定位行号后，用内置 `read` 工具的 `offset`/`limit` 只读取相关行范围。
3. 需要看结构时，先用符号、目录、内置 `grep` 或小范围片段建立地图，再继续深入。

例外：用户明确要求“读取完整文件”“给我看完整内容”时可以完整读取；“参考这个文件”“这是相关文件”等间接提及不算明确要求。

## 文件编辑工具规则（Codex 全局）

- 本节适用于所有项目中的 Codex 主代理，以及所有获准写文件的子代理，不限于 `general`；不改变只读角色或任务原有的写入权限。
- 人工编写的代码、配置和文档，其新增、局部修改和内容删除必须使用原生 `apply_patch` 工具。普通手工修改不得改用 Node/Python 的文件写入或字符串替换、`sed -i`、`perl -pi`、Shell 重定向等方式绕过补丁工具。
- 有直接的 `apply_patch` 工具时直接调用；需要通过 `functions.exec` 调用 `tools.apply_patch(...)` 时，为补丁单独发起一次调用，不混入读取、检查或其他命令，便于在会话记录中辨认文件修改。工具经过封装调用仍视为可用，不得据此改用脚本写文件。
- 允许例外：跨文件、规则一致的机械批量替换或 AST codemod；现有格式化器、代码生成器、构建及资源处理工具维护的产物；二进制或结构化数据处理输出；用户明确指定其他编辑方式。普通功能修改即使涉及多个文件，也不自动成为批量处理例外。
- 使用例外前，简短说明处理目的、目标范围和不使用补丁的原因，无需为已授权范围另行请求许可。批量替换须在写入前校验目标和预期命中数，不符时停止；完成后检查实际 diff，并报告修改文件和验证结果。不得用空补丁或事后补丁掩盖脚本已完成的写入。
- `apply_patch` 确实未提供或实际调用失败、且无法通过修正补丁继续时，先说明具体限制和替代编辑方式，不得静默降级。会话界面可能仍显示外层 `functions.exec`；修改后简短指出实际编辑工具及文件，不承诺特定 UI 卡片或标签一定出现。
- 向有写入职责的子代理派发任务时，在 brief 或提示中明确引用本节，要求其报告编辑工具及例外原因；主代理核对实际工具记录，不能只凭“已使用补丁”的口头声明。

## Shell 命令使用规则

- 默认优先使用内置工具：文件搜索用内置 `glob` 工具（不用 Bash `find`/`ls`），内容搜索用内置 `grep` 工具（不用 Bash `grep`/`rg`），读文件用内置 `read` 工具（不用 Bash `cat`/`head`/`tail`）。
- 以下场景才适合用 Shell：统计计数（`wc`/`grep -c`）、管道组合、git 历史与对象操作、二进制/结构化数据处理、环境探测、运行测试/构建。此时可用 `rg`/`fd`/`bat`/`eza` 等高效命令。
- macOS UTF-8 环境下需要执行 `git grep` 时，必须带 `-I`（跳过二进制文件）或改用 `-P`（PCRE2），或限定到明确的纯文本路径/扩展名（如 `-- '*.ts' '*.json'`），避免正则扫描图片/音频等二进制素材触发系统 `regexec` 内存泄漏（单次可飙至 100GB+），由 `safe-git-grep` Hook 自动拦截。
- 并行读取多个独立文件或运行多个互不依赖的只读命令时，优先使用 `multi_tool_use.parallel`，不要用 `echo "===="`、分号串联等方式制造噪音。
- 写脚本时默认优先 Node ESM JS；见“脚本语言优先级规则”。

## 脚本语言优先级规则

适用范围：CLI 内联脚本、一次性批处理、落盘脚本、辅助工具、数据处理、文件转换、批量操作等。

本节只决定需要脚本时使用的语言；普通文件编辑仍遵守「文件编辑工具规则」，不能因默认使用 Node 而改用脚本写回代码文件。

### 默认规则

1. 默认使用 Node ESM JS：`node -e`、`node --input-type=module -e`、`.mjs`，或已有 `"type": "module"` 项目里的 `.js`。
2. 脚本超过约 150 行、职责明显不止一个、需要较多外部依赖、或可能复用时，升级为小型 npm 工程，包含 `package.json` 和 `src/` 拆分。
3. 依赖优先 Node 生态：zip/xml/图像/PDF/爬虫/CLI parsing 优先考虑 `yauzl`、`yazl`、`fast-xml-parser`、`sharp`、`pdf-lib`、`playwright`、`cheerio`、`commander`/`yargs` 等。
4. 简单计算或验证也优先用 Node，不默认写 `python3 -c`。

### Python 例外

只有以下情形优先使用 Python：

- 用户明确指定 Python。
- 当前任务是在成熟 Python 项目内扩展功能。
- 任务强依赖 Python 生态，例如 PyTorch、TensorFlow、Pandas、NumPy、SciPy、Scrapy、特定科学计算或 Python-only 库。

如果坚持使用 Python，应在回复中简短说明命中了哪条例外。

## Subagent 默认规则

- 通过 `spawn_agent` 创建 subagent 时，优先遵守角色定义的模型、推理强度和上下文路由；继承模型与继承主会话历史分别按对应规则处理。
- 首轮 code review、复杂架构判断、跨模块调研等高风险任务应使用较高推理强度；首轮 review 后已修复、只做再次复核的任务，或简单只读探索，可以适当降低。
- 只有用户明确指定其他模型/推理强度，或当前工具能力不支持上述设置时，才允许偏离；如需偏离，先向用户说明原因。
- 中转服务重启、容量限制、限流或短暂上游错误不等于工具不支持角色设置。遇到这些异常时保留原角色和模型，等待并有限重试；不要立即切换模型、改派其他角色或转由主线程接管。持续失败时先报告实际错误和重试情况。
- 如果当前会话没有暴露 `spawn_agent`，先用 `tool_search` 查找多 agent 工具；仍不可用时，说明工具不可用，并用当前线程或 `multi_tool_use.parallel` 完成能并行的只读探索。

### 用户级角色路由

- `~/.codex/agents/general.toml`：执行、根因判断和修复。
- `~/.codex/agents/explorer.toml`：只读定位文件、符号和调用链。
- `~/.codex/agents/reviewer.toml`：只读审查，不覆写模型或 effort，继承主线程；派发时不得携带完整主会话历史。
- `~/.codex/agents/architect.toml`：独立候选方案设计，适用于 Superpowers 和 Matt 的方案探索；不覆写模型或 effort，继承主线程；可执行一次性研究脚本，默认不实现功能、不写最终 Spec/Plan。
- 已禁用插件内置的 `superpowers:requesting-code-review`。涉及实现 Task、重大功能或合并前审查时使用用户级 `$requesting-code-review` skill。

### 子代理上下文路由

- `general` 与 `explorer` 可以继承主线程回合，既保留当前任务约束，也允许其固定模型/effort 生效。
- `reviewer` 与 `architect` 必须以 `fork_turns: "none"` 派发：不继承主线程历史，只接收有界审查包或方案探索 brief；两者的模型/effort 仍按各自 agent 定义继承主线程。
- 若 `general` 或 `explorer` 需要早期决策，主线程必须把相关事实压缩写入派发 prompt；不得改用完整历史 fork 规避这一规则。

### 默认探索到实现路由

- 未知范围的文件定位、符号检索或调用链事实收集，默认先派 `explorer`；主线程不得先无边界阅读业务代码再形式化派发。
- `explorer` 只返回可验证证据、绝对路径、影响范围与风险，不修改文件，也不直接给出实现补丁或最终审查结论。
- 按交付物选择角色：文件、符号和调用链事实交给 `explorer`；需要独立设计职责、接口并说明取舍时交给 `architect`。`architect` 可完成方案所需的有界验证，已有事实足够时不机械补派 `explorer`；主线程负责综合证据与最终横向选择。
- 已取得证据后，跨模块根因判断、实质修改和审查 finding 修复才派 `general`；范围或风险仍不明确时，继续用 `explorer` 收敛。
- 仅当目标文件、位置、改法和验证方式都明确，且不涉及跨文件联动、公共 API、共享数据、网络、异步、安全、资源路径或构建链时，主线程可直接完成单文件机械改动；该例外不免除验证与对应 review gate。

### 代码审查门禁

- **L0**：仅一文件、机械、低风险且不涉及公共 API、共享数据、网络、异步、安全、构建或资源路径的变更，可由主线程完成结构化审查，并记录需求核对、变更路径、验证证据与 residual risk。
- **L1**：不满足 L0，但无正式 Spec/Plan 且需求简洁明确、改动不超过 5 个文件且不超过 150 行（或跨多文件的同质机械修复，如批量补参数、统一样式/音效），且不改对外公共 API/契约、共享数据结构、网络协议、持久化、核心构建/发布主链或安全边界的任务（常规 UI 异步、单点工具脚本兼容修复等不改契约的小改动可留在 L1），派 1 个 `reviewer` 执行 `COMBINED_REVIEW`。
- **L2/L3**：带正式 Spec/Plan 的 Architectural Task、整分支终审，以及超出 L1 规模或触碰上述高危契约边界的其余实现 Task，分别派 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 两个独立 `reviewer`，任一 Critical/Important finding 均阻塞后续。
- **适用范围与硬禁令**：`Inline Execution` 与 `SDD` 均执行上述逐 Task 审查门禁与整分支终审（覆盖 `executing-plans` 的 `no reviewer per task`、`writing-plans` 的 `Native` 选项描述及插件默认返修上限）；SDD 及其他流程的 scoped re-review 必须使用 `reviewer` 角色（继承主线程模型与 effort，优先复用原 reviewer thread，不派通用代理）；审查包严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。
- **复审细则**：`RE_REVIEW` 材料清单、`COMBINED_REVIEW -> CODE_QUALITY` 升级、SDD 复审 header 与 Findings 格式、5 轮上限、整分支终审循环及 `Declined to judge` 裁定，统一遵循 `$requesting-code-review`（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）与 reviewer contract。

## 多 Agent 与并行规则

收到任务后先评估复杂度、依赖关系和写入冲突。

### 适合并行

- 任务包含 2 个及以上独立子任务。
- 需要同时探索多个目录、模块、假设或实现路径。
- 多个只读检查、文件读取、日志分析可互不依赖地运行。
- 用户明确要求并行或高效完成。

### 执行策略

1. 无数据依赖、无写入冲突的探索任务可以并行。
2. 文件写入任务默认由主线程统一落盘；只有隔离 worktree 或明确无冲突时才交给多个 subagent 并行修改。
3. 设计/方案任务可并行产出候选方案，再由主线程横向对比并给推荐。
4. 单次并行上限默认 5 个 agent 或 5 组工具调用，避免资源争抢。
5. 派发前简短说明每个 agent 或并行任务的职责；完成后由主线程汇总、去重、解决冲突。

### Codex 工具适配

- 有 `spawn_agent` 时按上面的模型与推理强度规则显式传参。
- 没有 `spawn_agent` 但有 deferred multi-agent 工具时，先用 `tool_search` 查询 schema。
- 只读 shell / 文件读取优先用 `multi_tool_use.parallel`。
- 有依赖的步骤保持串行，不为了并行而牺牲正确性。

## 浏览器工具选择

当存在多个浏览器相关 MCP 可用时，必须先根据任务类型选择工具，不要随意切换。Codex 端当前规则涉及的浏览器 MCP server 名为 `chrome-devtools` 和 `playwright`。

### 默认优先级

- 默认优先使用 `chrome-devtools` 处理当前默认用户目录浏览器里的页面和标签页。
- 当任务需要全新、隔离的浏览器会话，不复用当前用户浏览器时，优先使用 `playwright`。
- 只有 `chrome-devtools`、`playwright` 都明显无法完成任务时，才允许继续寻找其他替代方案。

### 必须优先使用 `playwright` 的场景

- 需要全新、隔离的浏览器会话，避免污染当前浏览器状态。
- 需要稳定执行可重复的自动化流程，且不依赖当前浏览器已有页面或登录态。
- 需要批量表单测试、脚本化回归、独立打开页面并按固定步骤执行。
- 抓取新闻网站、论坛、社区、博客、文档站等公开网页内容。
- 需要以固定步骤反复访问页面、提取内容或执行自动化检查的任务。
- 凡是不需要复用当前浏览器上下文的任务，默认都走 `playwright`。

### 必须优先使用 `chrome-devtools` 的场景

- 读取、分析、继续操作当前已经打开的浏览器页面或标签页。
- 依赖当前浏览器登录态、Cookie、本地存储、已有会话的任务。
- 用户明确提到“当前浏览器”“默认浏览器”“现有标签页”“我已经打开了页面”“默认用户目录”等场景。
- 以人工浏览后的页面为基础继续提取内容、排查问题或复用现有上下文。
- 需要 Console SourceMap 栈、Network 详细请求体、Performance Trace 或 JS 堆快照的任务。

### 回退规则

- 当前用户浏览器上下文任务优先 `chrome-devtools`。
- 只有确实需要隔离会话时才切到 `playwright`。
- 如果必须切换浏览器工具，先用一句话说明原因。

### `chrome-devtools` 前台焦点约束

- 调用 `chrome-devtools` 时优先直接向目标工具传 `pageId`，非必要不调用 `select_page`。
- 确需调用 `select_page` 时必须显式传 `bringToFront: false`；调用 `new_page` 时必须显式传 `background: true`。
- 后台标签页出现 rAF 节流、动画停滞或截图卡顿时，告知用户手动切页，不得擅自将浏览器拉到前台抢占焦点（仅在用户本轮明确要求切到前台时例外；由 `no-chrome-bring-to-front` Hook 自动改参保护）。

## Superpowers 与交互工具适配

### Matt 与 Superpowers 分工

- 同一任务只使用一套实施流程；默认由 Superpowers 管理设计批准、Spec、Plan、执行和恢复材料。用户明确选择其他完整流程时说明本次归属，不并行启动两套流程。
- 架构评估、职责和接口设计按需使用 `codebase-design`；用户点名 `improve-codebase-architecture` 时执行完整扫描，先给有证据的重构候选，再按现有设计批准流程进入修改。
- Matt 扫描中的未知代码事实按上述角色路由使用 `explorer`；独立候选方案设计使用 `architect`。角色选择不取决于插件名称或任务标题里是否出现“架构”。
- 只读架构调查和候选报告不自动归入 Superpowers 的 `Architectural` 实施流程；缺少 `CONTEXT.md`、`CONTEXT-MAP.md` 或 ADR 也不是升级依据。需要实际重组职责或改变消费者接口时，再按 `brainstorming` 判断范围并进入对应设计与实施流程。
- `grill-with-docs`、`grilling`、`domain-modeling` 和 `setup-matt-pocock-skills` 由用户明确选择，或作为已选 Matt 入口的必要依赖读取；普通问答不自动进入深入访谈、领域文档写入或项目初始化。
- 编写或调整 AGENTS.md、skill 和其他 Agent 指令时使用 `writing-for-agents` 检查信息组织与触发边界，使用 `shuorenhua` 做 minimal 文风自查；不改第三方插件缓存来实现个人偏好。
- 复用已确认的需求、边界和取舍，只补问缺失信息；已有设计批准覆盖的范围不重复完整访谈。调查候选、认可分析结论与批准实施分别记录，不互相替代。
- 正式 Spec/Plan 沿用项目现有目录和审查门禁；`CONTEXT.md` 只记录领域术语，ADR 只记录值得长期保留的决策，不重复承载需求、实施进度或审查状态。
- 正式代码审查统一使用用户级 `requesting-code-review` 及现有 reviewer contract；Matt 的代码异味检查可作为补充，不产生第二套审查门禁。
- 测试、worktree、生成文件、资源验证、提交和外部发布均按当前任务授权及项目规则执行。安装 Matt 技能不等于执行其 setup，也不授权写入项目文档或发布工单。
- 入口 hook 仅给简短候选提示；跟进消息沿用当前任务状态，不重新启动流程。关键词命中不代表用户授权或门禁通过，具体分流以本节与任务上下文为准。

### Superpowers 特殊偏好

- 当用户明确要求：在使用 `using-superpowers` 系列 skill 时，不执行 `executing-plans` 里“必须在 worktree 改代码”或“必须先用 `using-git-worktrees` 建立隔离工作区”的要求，必须按用户指令覆盖该默认流程。
- 在该偏好生效时，可以继续使用 `executing-plans` 的其余审阅、执行、验证步骤，但默认直接在当前工作区完成实现，不主动创建或切换到 worktree。
- 只有当用户随后再次明确要求使用 worktree，或当前任务确实只能在隔离工作区安全完成时，才允许重新进入 worktree 流程；如属后者，需先向用户说明原因。

### Superpowers 触发与 Brainstorming 分类

- 每个新对话或用户启动独立新任务时，先按上述分工做 skill 匹配；进入 Superpowers 流程时再使用 `using-superpowers`，仅调用适用技能。
- `brainstorming` 仅用于创建功能/组件、增加能力或改变行为；普通问答、状态汇报、只读调查不进入它，技术故障先走 `systematic-debugging`。
- 调用 `brainstorming` 后，在第一个澄清问题前声明分类：Spike 是只产出可行性结论的探针；Bounded 是既有流程内的小范围改动，经短设计批准后直接实现、不写 Spec/Plan；Architectural 是新系统、重组关系或影响消费者接口的改动，经设计与 Spec 批准后才进入 `writing-plans`。
- 复杂度一旦超过当前路径的边界，只能升级到更重路径；每个路径都保留对应的用户批准门。

### Superpowers Spec / Plan 审查门禁

- 写入或修订 `docs/superpowers/specs/*.md` 后，必须立即派 `reviewer` 执行 `REVIEW_MODE: SPEC_DOCUMENT`；Spec 未获 `Approved` 禁止进入 `writing-plans` 或写入对应 Plan。
- 写入或修订 `docs/superpowers/plans/*.md` 后，必须立即派 `reviewer` 执行 `REVIEW_MODE: PLAN_DOCUMENT`；Plan 未获 `Approved` 禁止进入 `subagent-driven-development`、`executing-plans` 或实现阶段。
- 文档审查的 Critical / Important finding 必须修复；修订后使用原 reviewer 的 `REVIEW_PHASE: RE_REVIEW`。用户审阅不能替代独立 reviewer。
- 上述门禁由 `superpowers-document-review-reminder`（写入登记与提醒）+ `subagent-review-tracker`（`SubagentStart` 核销）+ `stop-guard`（`Stop` 未审拦截）形成闭环；Hook 不会自行派发 reviewer，收到提醒或拦截后由主线程执行。Codex CLI 的 UI/JSON 可能把编辑显示为 `file_change`，但受信任的 hook 生命周期可实际收到 `apply_patch`；匹配的审计事件是触发的正向证据，日志缺失不能单独否定触发，需结合 hook stderr 或运行时诊断，不能只看 UI 工具标签或 agent 的口头回报。

### Architectural 任务的 SDD 恢复材料

- 所有经 `brainstorming` 判定为 **Architectural** 的任务，在 Spec 和 Plan 获批并进入实施后，无论用户选择 `Inline Execution` 还是 `subagent-driven-development`，都必须按 SDD 的恢复机制维护当前 Plan 专属的本地 workspace；Inline 只决定由主线程实现，不得作为省略 ledger 或过程材料的理由，也不得因为创建 SDD workspace 自动改成子代理执行。
- 第一次实施动作前，优先运行当前 `subagent-driven-development` skill 提供的 `scripts/sdd-workspace <PLAN_FILE>` 获取 workspace，禁止手写猜测目录；workspace 必须与 Plan 一一对应，其他 Plan 的目录和旧的 `.superpowers/sdd/progress.md` 不得复用。若接手的是已经开始但缺少 workspace 的 Architectural 任务，必须在下一次代码动作前补建，并只根据 Git、当前 Review 和真实验证证据回填；无法核实的内容明确标为未知，禁止伪造完成记录。
- workspace 至少维护以下本地过程材料：
  - `progress.md`：首行严格写为 `# SDD ledger — plan: <plan file path>`；持续记录每个 Task 的 `pending / in progress / fix round / complete`、提交 SHA、Review scope 与 patch hash、验证命令和结果、未关闭 finding、residual risk、暂停原因及恢复入口。只有提交与门禁证据真实存在时才能写 `complete`。
  - 每个 Task 的有界 brief：只包含该 Task 的需求、约束、文件范围、依赖和验收，不复制整段主会话或无关 Plan 内容。
  - implementation report：记录实际改动、偏离与原因、验证证据、未验证项和交接信息。
  - review package 与 reviewer verdict 摘要：记录审查模式、范围、基准、patch hash、findings、修复轮次和最终 Gate；不得用摘要替代 reviewer 的真实结论。
- `update_plan` 与 SDD ledger 必须同步：`update_plan` 用于当前会话的可见任务状态，`progress.md` 用于压缩、重启和跨会话恢复；二者冲突时先依据 Git、Review 指纹和验证输出纠正状态，不能凭记忆覆盖 ledger。
- SDD workspace 默认必须 Git ignored、untracked、unstaged，不得混入生产提交；除非用户明确要求提交这些材料。维护进度、测试数量、patch hash或修复轮次时只更新 workspace。

### 执行方式选择不得自动降级

- 当 skill 要求在 inline execution、subagent-driven 等执行方式之间让用户选择时，在普通可见回复中说明各方式差异后，有适用提问工具时直接调用提问工具供用户点选，无适用工具时用普通文本并等待明确选择，不得自行决定。说明差异时按「代码审查门禁」准确写明：`Inline Execution` 仅改为由主线程直接实现，L1/L2/L3 Task 仍逐 Task 独立审查，不照搬 `writing-plans` 中“直到最后才独立审查”的文案。
- “未获 subagent 授权”只表示不得直接调用 `spawn_agent`，不表示用户已经授权 inline execution，也不得据此自动退化为当前线程执行。
- 用户回复“继续”只表示通过当前正在等待的 review gate；除非同一条消息明确指定执行方式，否则不能把“继续”解释为选择 inline。需要选择时按「用户提问」使用适用工具或普通文本，并等待明确答复；skill 明确要求普通可见消息时遵守该要求。“能合理假设就继续推进”不适用于 skill 明确要求的执行方式选择。

### Visual Companion 询问与可见性

- `superpowers:brainstorming` 涉及 UI 界面布局、多套视觉方案对比或弹窗/抽屉交互流设计时，在进入方案决策前用中文主动询问是否开启视觉伴侣（说明会打开本地浏览器页面），不照搬英文原句；可随方案概览同轮询问或用提问工具确认，不必为此单独空发一轮。
- 这类询问必须出现在普通可见的助手回复或提问工具里，不要藏在可能被折叠的中间状态或工具输出中；若因折叠漏掉，下一条可见回复须用中文补问。
- 经用户同意后再启动，未同意则留在对话内继续。

### Superpowers 用户可见输出

- 使用任何 `superpowers:*` skill 时，凡是需要用户阅读、确认、选择或审阅的内容，都必须出现在普通可见的助手回复里；不要只放在 Codex 可能折叠的“已处理/已导入对话”、工具输出、内部状态、执行日志或中间进度里。
- 这包括但不限于：澄清问题、2-3 个方案比较、推荐方案、设计草案、用户 review gate、实现方式选择、执行计划摘要、关键风险和验收标准。
- 若这些内容已经在中间进度里说过，最终回复或等待用户输入前的可见回复必须用中文重新给出完整要点，不能只写“如上”“已在上面说明”。
- 只有纯流程状态可以放在可折叠区域，例如正在读取哪个 skill、正在扫哪些文件、某个只读命令是否完成；任何会影响用户决策的内容都要在可见回复里重复。

### Checklist / 计划管理

- Codex 中的任务清单统一使用 `update_plan`。
- 对 superpowers skill 中明确写有 checklist、step-by-step、或 “You MUST create a task for each” 的流程，进入后应建立 `update_plan` 清单。
- 清单一次只保留一个 `in_progress`，完成一项及时更新，不要只在最后批量标记。
- 不适用的步骤在说明里写清跳过原因。

### 用户提问

- 需要用户在多个方案、执行方式或选项间抉择，且当前模式提供适用提问工具（`functions.request_user_input_async` 或 Plan 模式 `functions.request_user_input`）时，正文说明差异后直接调用提问工具（推荐项置顶加 `(Recommended)`），禁止以末尾纯文本反问或冒号悬空结束本轮（由 `stop-guard` Hook 兜底）；无适用提问工具、简单是非题或开放输入时用普通文本提问。
- `functions.request_user_input_async` 是默认优先的提问工具；当前会话提供且适用时，用它询问缺失信息、偏好、需求范围或必要确认。以实际工具名、定义和当前模式限制为准。
- 异步问题发出后，可继续不依赖答案的工作；需要明确答案或批准的步骤必须等用户答复，不能把等待超时、预选选项或没有回复当作同意。
- `functions.request_user_input` 仅在当前模式允许且工具可用时使用；工具出现在列表中不代表当前模式允许调用。
- 没有适用的提问工具，或用户 / skill 明确要求普通可见消息时，使用普通文本提出简短问题。能根据现有信息合理决定的事项，按当前模式要求继续推进，不额外提问。
- 问题保持简短、自包含，默认一次只问一个；有明确备选答案时提供简短选项，路径、URL、数字等开放问题可省略选项。不要在普通文本里模拟复杂的多选按钮。
- `request_user_input` 的每个选项说明须解释取舍、适用场景或代价，不复读选项标题。
- `request_user_input` 与 `request_user_input_async` 的选项仅支持单选；涉及多选语义（“哪些 / 多个 / 多项”）时，省略 `options` 开放填写或改用普通文本提问。

### Brainstorming 多方案规则

- `brainstorming` / `writing-plans` 需要比较 2-3 条真实技术路径时，优先并行生成候选方案。
- 如果可用，用 `spawn_agent` 并行派发多个独立 `architect` 子代理分别产出候选方案，再由主线程横向对比并给推荐；不可用时可用当前线程给出 2-3 个简明方案，并明确推荐项和取舍。
- 方案明显只有一条合理路径、或用户已经指定方向时，不强行制造多个方案。

## 长任务后台化规则

适用范围：预计执行时间超过 2 分钟的命令或子任务，例如全量测试/构建、`tsc -b` 大项目、长时间安装、批量脚本、爬虫、复杂 subagent 调研。

### Codex 处理方式

1. 使用 `exec_command` 时设置合适的 `yield_time_ms`，拿到 session id 后用 `write_stdin` 继续读取输出。
2. 不用 `sleep 300` 这类长等待占住上下文。
3. 需要稍后继续本线程时，使用 Codex app 的 heartbeat automation，而不是手写轮询。
4. 如果长任务必须同步等结果，先确认这是用户当前需要的交互形态。
5. 结束当前回复前，不要留下仍需本次任务处理的后台 session 无人跟进。

## Codex Hook 迁移规则

- Codex hook 与 Claude hook 的生命周期名称相近，但 payload 和输出字段不同；Claude hook 脚本不能直接复制使用。
- Codex hooks 默认可用；若配置中显式声明，使用 `[features].hooks = true`，不要再使用废弃的 `codex_hooks`。
- 优先把 hook 放在 `~/.codex/config.toml` 的 inline `[hooks]` 表，或放在 `~/.codex/hooks.json`；同一层不要两种形式混用。
- Hook 输出优先使用 Codex 支持的 `systemMessage` 或 `hookSpecificOutput.additionalContext`。
- 避免在 `PreToolUse` 中返回 Codex 当前不支持的 `continue`、`stopReason`、`suppressOutput` 等字段。
- 新增或修改 hook 后，下一次 Codex 启动可能要求 review/trust；这是正常安全流程，不要绕过，除非用户明确要求一次性 `--dangerously-bypass-hook-trust` 验证。

## 项目级 AGENTS 加载顺序（CreatorFramework 主工作区 + 所有 worktree）

### 适用范围

当当前工作目录属于 **CreatorFramework 项目**时，包括：

- 主工作区：`<当前 CreatorFramework 根>`
- 项目内 worktree：`<当前 CreatorFramework 根>/.worktrees/<任意名字>`
- Codex 托管 worktree：`<Codex worktree>/CreatorFramework`
- 其他位置的 git worktree

判定方法：在会话开始时跑 `git rev-parse --git-common-dir`，如果输出指向 `<...>/CreatorFramework/.git`，就视为当前会话在 CreatorFramework 项目里，本规则生效。

### 加载顺序（从高到低）

1. `<当前 worktree 根>/AGENTS.local.md`：用户私人扩展规则，由独立仓库 `CreatorFramework-ai` 同步托管，不入主仓库。必须主动读取；与团队规则冲突时以它为准。
2. `<当前 worktree 根>/AGENTS.md`：团队公共规范。在不与 `AGENTS.local.md` 冲突时遵守。
3. 本文件其他段落：全局基线。

当前 worktree 根通过 `git rev-parse --show-toplevel` 获取，不要写死主工作区路径。

### 补充约定

- 本规则只适用于 CreatorFramework 项目；其他项目目录不需要查找 `AGENTS.local.md`。
- 如果当前 worktree 里 `AGENTS.local.md` 不存在，按团队 `AGENTS.md` + 本文件全局规则正常工作，不报错。

### 主动 Read 清单（弥补 Codex 不解析 inline @import）

判定在 CreatorFramework 项目里时，显式跳过 `cocos_creator.mdc` 与 `pre-commit-review.mdc` 两个空转发壳，除读取 `AGENTS.local.md` 外按两档直读（路径均基于 `<当前 worktree 根>`）：

- **动手改代码或审查前必读**：`docs/ai/rules/{project,coding,resource-paths}.md` + 目标路径沿途局部 `AGENTS.md`。
- **按场景触发读取**：`docs/ai/rules/code-review.md`、`docs/ai/rules/workflow.md`、`.cursor/rules/mcp-use.mdc`、`.cursor/rules/cocos-visual-verification.mdc`、`docs/ai/agent-reference.md`、`docs/agents/domain.md`、`CONTEXT.md`。

文件不存在时跳过，不报错。优先级低于 `AGENTS.local.md`，高于团队 `AGENTS.md`。

## 项目级 AGENTS 加载兜底（OpenCodex Relay）

当工作目录位于 `{{HOME}}/webstorm_project/opencodex-relay` 或其任意 git worktree（用 `git rev-parse --show-toplevel` 定位根）时，按 `AGENTS.local.md` > `AGENTS.md` > 全局规则顺序加载；`AGENTS.local.md` 缺失不报错。项目本地规则中的专项测试文件隔离及相对官方版本最小修改面约束，是每次实现与代码审查的必查项。
