# 全局规则

## 语言（硬约束）

- 所有面向用户的文本使用简体中文，包括进度、状态标题、工具摘要、计划、选项和最终回复；代码标识符、路径、命令及专有名词可保留英文。用户明确要求其他语言时从其要求。

## 说人话（shuorenhua）约束

- 新写或修改 README、技术说明、Spec/Plan、issue/PR/release 文案、代码注释与 docstring 时，使用用户级 `$shuorenhua` skill 做 `minimal` 自查，保留事实、条件、术语与责任主体。
- **代码注释与 JSDoc 硬标准**（写入代码文件时由 `enforce-plain-comments` Hook 自动拦截）：
  - **首句说白话**：JSDoc 第一句只用一句短话说清“做什么”（单分句 ≤ 25 个汉字、整句 ≤ 35 个汉字），不把步骤、条件和回调全挤进一条长定语；补充细节换行分句。
  - **禁用生造黑话**：禁止在注释中使用 `在途`、`缩收`、`落位`、`收口`、`回写`、`回调逻辑层`、非特定语境 `透传`（Cocos 的“点击/触摸/事件/输入透传”除外）以及 `抓手`/`赋能`；改用“正在播的”“缩小”“定位”“统一处理”“写回”“通知上层”“直接传入”等直白动词。
  - **不写废话标签**：返回类型为 `void` 的方法禁止写 `@returns 无返回值` / `@returns void`；只为有实际返回值的方法写 `@returns`。简单内部辅助函数优先用简短单行注释，不强凑全套 JSDoc。
- 代码本体、配置、命令、路径、字段名、日志和报错不是风格改写对象；这些内容按 protected spans 原样保留。只有注释或说明文字可以按该 skill 调整，不能借改文风改变运行行为。
- reviewer 的 finding、结论及其审查对象里的文档、注释和其他面向用户文本都受同一约束。纯文风问题通常记为 Minor；只有造成歧义、事实失真、错误约束或不可执行时才按实际影响升级。

## 修改与审查前的目录规则检查

- 修改或审查前确定仓库 / worktree 根，沿目标路径逐级读取适用 `AGENTS.md`；同级 `AGENTS.override.md` 按 Codex 覆盖约定处理。非仓库文件检查其所在目录及适用上级规则，冲突按项目已有优先级处理。
- 扩大修改或审查范围、移动文件时补查新路径；已读规则未变化可复用，变化后重读。只检查相关路径。
- 审查包必须列出覆盖全部待审查文件的适用规则文件路径及关键约束，包含目录级规则，不能只列全局或仓库根规则。审查者先核对并补读遗漏规则，再判断实现是否符合要求。
- hook 只作补读提醒，不因未检测到读取记录而拒绝工具调用、阻断提交或要求额外审批；收到提醒不能代替实际读取。

## 会话级授权与边界持久化（防压缩丢失）

- 用户给出覆盖默认规则授权（如放行单测、禁用 worktree、特殊提交方式）、明确阶段/Git 提交边界或强约束纠偏时，当轮写入 `~/.codex/session-constraints/<session_id>.md`，不写入业务仓库。拿不到 `session_id`、任务全程只读或用户禁止写文件时不落盘，在回复中复述边界。
- 记录保持精简，固定包含：用户原话摘录、生效范围、覆盖的默认规则；撤销或调整时原位更新。
- 压缩后 `session-compaction-reinject` / `session-context-guard` Hook 重注边界与早期用户原话；恢复调查仅做只读操作，不写文件、安装、提交或调用有写入、外发副作用的工具。过滤敏感信息和凭据；核对仍有效的授权、边界与实际状态后，继续已授权工作。用户明确授权优先于默认静态规则。

## 主线程消息转发

- 用户明确要求转告主线程时，立即定位关联主任务，使用当前实际提供的 Codex `send_message_to_thread` 工具发送简洁、可执行的 follow-up，不重复确认。
- 侧会话不得操作或调度子 agent，但这不限制向主线程发送用户明确要求的消息。若主线程无法识别或消息工具不可用，先做一次只读定位；仍失败时一次性说明具体阻塞。
- 转发后必须明确告知用户已发送的目标任务和内容要点；不得声称已经修改主线程代码或完成主线程任务。

## 文件读取与搜索规则

- 当前会话提供专用的文件读取、内容搜索或文件查找工具时，优先按其实际名称和参数使用。界面上的操作分类不能证明相应工具可调用。
- 缺少对应工具时，通过 `exec_command` 执行只读命令。用 `rg -n`、`rg -l` 搜内容，用 `rg --files`、`fd` 找文件，用 `sed -n`、`bat --line-range` 按行读取。结构化数据、复杂过滤及脱敏读取优先用 Node ESM。
- 读取可能含凭据的配置、规则、日志时，先过滤再输出。优先返回必要的键名、计数、脱敏差异和行号。
- 多个独立的只读操作可以并行。缺少专用读取工具不放宽文件编辑规则，人工修改仍须使用 `apply_patch`。

### 大文件读取限制规则

禁止为了了解全貌而直接完整读取超过 **2500 行**的代码文件。非代码的配置、JSON、Markdown、日志和文本类文件不受此限制，但仍应按任务需要控制范围。

先定位相关符号和行号，再按需读取对应片段。

例外：用户明确要求“读取完整文件”“给我看完整内容”时可以完整读取；“参考这个文件”“这是相关文件”等间接提及不算明确要求。

## 文件编辑工具规则（Codex 全局）

- 适用于所有项目的主代理及获准写文件的子代理，不改变只读角色和任务的权限。
- 人工编写的代码、配置和文档的新增、修改和删除必须使用原生 `apply_patch`，不得用脚本写入、字符串替换、`sed -i`、`perl -pi` 或 Shell 重定向绕过。
- 有直接 `apply_patch` 时直接调用；通过 `functions.exec` 调用 `tools.apply_patch(...)` 时单独发起，不混入读取或检查。封装调用仍视为可用。
- 允许例外：跨文件、规则一致的机械批量替换或 AST codemod；现有格式化器、代码生成器、构建及资源处理工具维护的产物；二进制或结构化数据处理输出；用户明确指定其他编辑方式。普通功能修改即使涉及多个文件，也不自动成为批量处理例外。
- 使用例外前，简短说明处理目的、目标范围和不使用补丁的原因，无需为已授权范围另行请求许可。批量替换须在写入前校验目标和预期命中数，不符时停止；完成后检查实际 diff，并报告修改文件和验证结果。不得用空补丁或事后补丁掩盖脚本已完成的写入。
- `apply_patch` 未提供或实际调用失败且无法修正时，先说明限制和替代方式，不得静默降级；修改后说明实际工具和文件，不承诺特定界面标签。
- 向有写入职责的子代理派发任务时，在 brief 或提示中明确引用本节，要求其报告编辑工具及例外原因；主代理核对实际工具记录，不能只凭“已使用补丁”的口头声明。

## Shell 命令使用规则

- 统计、Git、环境探测、测试和构建可用 Shell。文件读取按上节执行。
- macOS UTF-8 下执行 `git grep` 须加 `-I`、改用 `-P` 或限定纯文本路径/扩展名，避免扫描二进制素材触发 `regexec` 内存泄漏；`safe-git-grep` Hook 拦截不安全调用。
- 独立只读操作并行执行，有依赖的操作串行；避免用 `echo "===="` 或分号串联制造噪音。当前 Code Mode 可在一次 `functions.exec` 中用 `await Promise.all` 并行最多 5 个独立调用。

## 脚本语言优先级规则

适用范围：CLI 内联脚本、一次性批处理、落盘脚本、辅助工具、数据处理、文件转换、批量操作等。

本节只决定需要脚本时使用的语言；普通文件编辑仍遵守「文件编辑工具规则」，不能因默认使用 Node 而改用脚本写回代码文件。

### 默认规则

1. 默认使用 Node ESM JS：`node -e`、`node --input-type=module -e`、`.mjs`，或已有 `"type": "module"` 项目里的 `.js`。
2. 脚本超过约 150 行时，结合职责、依赖数量和复用需求判断是否拆为带 `package.json` 与 `src/` 的小型 npm 工程。
3. 依赖优先选用 Node 生态。简单计算或验证也优先用 Node。

### Python 例外

只有以下情形优先使用 Python：

- 用户明确指定 Python。
- 当前任务是在成熟 Python 项目内扩展功能。
- 任务强依赖 Python 生态，例如 PyTorch、TensorFlow、Pandas、NumPy、SciPy、Scrapy、特定科学计算或 Python-only 库。

如果坚持使用 Python，应在回复中简短说明命中了哪条例外。

## Subagent 默认规则

- 按本轮授权派发 subagent，遵守角色定义的模型、推理强度和上下文路由；继承模型与继承主会话历史分别处理。
- 首轮 code review、复杂架构判断、跨模块调研等高风险任务应使用较高推理强度；首轮 review 后已修复、只做再次复核的任务，或简单只读探索，可以适当降低。
- 仅用户明确指定或工具不支持时可偏离角色设置，先说明原因。重启、容量、限流或短暂上游错误不等于不支持：保留角色和模型，等待并有限重试；持续失败报告错误和重试情况，不立即改派或接管。
- 以当前会话实际暴露的工具及 schema 为准；缺少所需工具时先查找延迟工具，仍不可用则说明限制，并在授权范围内完成可行的只读探索。

### 用户级角色路由

- `~/.codex/agents/general.toml`：执行、根因判断和修复。
- `~/.codex/agents/explorer.toml`：只读定位文件、符号和调用链。
- `~/.codex/agents/reviewer.toml`：只读审查，不覆写模型或 effort，继承主线程；派发时不得携带完整主会话历史。
- `~/.codex/agents/architect.toml`：独立候选方案设计；继承主线程模型和 effort，默认不实现功能、不写最终 Spec/Plan；只读任务禁止落盘。
- 规则禁用插件内置的 `superpowers:requesting-code-review`；实现 Task、重大功能或合并前审查使用用户级 `$requesting-code-review`。

### 子代理上下文路由

- 四角色默认 `fork_turns: "none"`，派发时提供必要背景、约束与决策，不使用数字回合数。`reviewer` / `architect` 必须为 `none`，分别接收有界审查包 / 方案 brief，继承主线程模型和 effort；`general` / `explorer` 保留各自 TOML 固定模型和 effort。

### 默认探索到实现路由

- 未知范围的文件定位、符号检索或调用链事实收集，按授权默认先派 `explorer`；主线程不得先无边界阅读业务代码再形式化派发。
- `explorer` 返回证据、绝对路径、影响范围与风险，不改文件或给实现补丁和审查结论；职责、接口及取舍交给 `architect`，可做有界验证。事实足够时不机械补派 `explorer`，主线程综合与选择。
- 已取得证据后，跨模块根因判断、实质修改和 finding 修复按授权派 `general`；范围或风险不明时继续用 `explorer`。用户明确选择 Inline 时由主线程实现，仍执行逐 Task 审查。
- 除 Inline 外，仅目标文件、位置、改法及验证明确且不涉及跨文件联动、公共 API、共享数据、网络、异步、安全、资源路径或构建链的单文件机械修改可由主线程直接完成；仍须验证并通过对应 review gate。

### 代码审查门禁

- **L0**：仅一文件、机械、低风险且不涉及公共 API、共享数据、网络、异步、安全、构建或资源路径的变更，可由主线程完成结构化审查，并记录需求核对、变更路径、验证证据与 residual risk。
- **L1**：不满足 L0，但无正式 Spec/Plan 且需求简洁明确、改动不超过 5 个文件且不超过 150 行（或跨多文件的同质机械修复，如批量补参数、统一样式/音效），且不改对外公共 API/契约、共享数据结构、网络协议、持久化、核心构建/发布主链或安全边界的任务（常规 UI 异步、单点工具脚本兼容修复等不改契约的小改动可留在 L1），派 1 个 `reviewer` 执行 `COMBINED_REVIEW`。
- **L2/L3**：带正式 Spec/Plan 的 Architectural Task、整分支终审，以及超出 L1 规模或触碰上述高危契约边界的其余实现 Task，分别派 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 两个独立 `reviewer`，任一 Critical/Important finding 均阻塞后续。
- **适用范围与硬禁令**：`Inline Execution` 与 `SDD` 均执行上述逐 Task 审查门禁与整分支终审（覆盖 `executing-plans` 的 `no reviewer per task`、`writing-plans` 的 `Native` 选项描述及插件默认返修上限）；SDD 及其他流程的 scoped re-review 必须使用 `reviewer` 角色（继承主线程模型与 effort，优先复用原 reviewer thread，不派通用代理）；审查包严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。
- **复审细则**：`RE_REVIEW` 材料清单、`COMBINED_REVIEW -> CODE_QUALITY` 升级、SDD 复审 header 与 Findings 格式、5 轮上限、整分支终审循环及 `Declined to judge` 裁定，统一遵循 `$requesting-code-review`（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）与 reviewer contract。

## 多 Agent 与并行规则

先评估复杂度、授权、依赖关系和写入冲突；独立子任务、多路径探索及只读检查适合并行。

### 执行策略

1. 无数据依赖、无写入冲突的探索任务可以并行。
2. 文件写入任务默认由主线程统一落盘；只有隔离 worktree 或明确无冲突时才交给多个 subagent 并行修改。
3. 设计/方案任务可并行产出候选方案，再由主线程横向对比并给推荐。
4. 单次并行上限默认 5 个 agent 或 5 组工具调用，避免资源争抢。
5. 派发前简短说明每个 agent 或并行任务的职责；完成后由主线程汇总、去重、解决冲突。

### Codex 工具适配

- Code Mode 的 `functions.exec` 可用 `tools.exec_command`、`tools.write_stdin`、`tools.update_plan`、`tools.apply_patch`，并用 `ALL_TOOLS` 查找延迟工具；工具及参数以当前 schema 为准。
- 协作工具用宿主提供的独立入口，不放入 `functions.exec`。提供 `collaboration-optimize` 时，用 `start_delegated_task` 派发，`deliver_delegated_message` 只投递，`continue_delegated_task` 可唤醒原代理，`wait_agent` 等待更新。
- 有依赖、写入冲突或审批要求的步骤串行。

## 浏览器工具选择

- 当前页面、已有标签、登录态、Cookie 或用户浏览器上下文，以及 Console SourceMap、Network 请求体、Performance Trace、堆快照，优先 `chrome-devtools`。
- 无需现有上下文的公开网页抓取、隔离会话、可重复自动化和批量回归，优先 `playwright`。两个工具都明显无法完成时才找其他方案；必须切换工具时先说明原因。
- CreatorFramework 按 `AGENTS.local.md` §4 和 §4.1 选择工具。Web 调试先读项目的 `cocos-web-debugging` 技能，优先用 `chrome-devtools`。操作编辑器前核对项目端口和 MCP 规则，涉及视觉变化再补读视觉核对规则。

### `chrome-devtools` 前台焦点约束

- 调用 `chrome-devtools` 时优先直接向目标工具传 `pageId`，非必要不调用 `select_page`。
- 确需调用 `select_page` 时必须显式传 `bringToFront: false`；调用 `new_page` 时必须显式传 `background: true`。
- 后台标签页出现 rAF 节流、动画停滞或截图卡顿时，告知用户手动切页，不得擅自将浏览器拉到前台抢占焦点（仅在用户本轮明确要求切到前台时例外；由 `no-chrome-bring-to-front` Hook 自动改参保护）。

## Superpowers 与交互工具适配

### Matt 与 Superpowers 分工

- 同一任务只使用一套实施流程；默认由 Superpowers 管理设计批准、Spec、Plan、执行和恢复材料。用户明确选择其他完整流程时说明本次归属，不并行启动两套流程。
- 架构评估、职责和接口设计按需使用 `codebase-design`。用户明确要求完整架构扫描时，先给有证据的重构候选，再按现有设计批准流程进入修改。
- Matt 的未知代码事实和独立方案分别按上述角色路由使用 `explorer`、`architect`，不因名称或标题选择角色。
- 只读架构调查和候选报告不自动归入 Superpowers 的 `Architectural` 实施流程；缺少 `CONTEXT.md`、`CONTEXT-MAP.md` 或 ADR 也不是升级依据。需要实际重组职责或改变消费者接口时，再按 `brainstorming` 判断范围并进入对应设计与实施流程。
- 仅用户明确选择或已选流程确实依赖时使用 `grilling`、`domain-modeling` 等已安装技能。普通问答不自动进入深入访谈、领域文档写入或项目初始化。
- 编写或调整 AGENTS.md、skill 和其他 Agent 指令时使用 `writing-for-agents` 检查信息组织与触发边界，使用 `shuorenhua` 做 minimal 文风自查；不改第三方插件缓存来实现个人偏好。
- 复用已确认的需求、边界和取舍，只补问缺失信息；已有设计批准覆盖的范围不重复完整访谈。调查候选、认可分析结论与批准实施分别记录，不互相替代。
- 正式 Spec/Plan 沿用项目现有目录和审查门禁；`CONTEXT.md` 只记录领域术语，ADR 只记录值得长期保留的决策，不重复承载需求、实施进度或审查状态。
- 正式代码审查使用用户级 `requesting-code-review` 与 reviewer contract；Matt 代码异味检查仅作补充。
- 测试、worktree、生成文件、资源验证、提交和外部发布均按当前任务授权及项目规则执行。安装 Matt 技能不等于执行其 setup，也不授权写入项目文档或发布工单。
- 跟进消息沿用当前任务状态，不重新启动流程。按本节与任务上下文选择技能，不能只凭关键词认定用户授权或门禁通过。

### Superpowers 特殊偏好

- 用户明确要求不使用 worktree 时，覆盖 Superpowers 的隔离工作区要求，在当前工作区执行其余审阅、实现和验证步骤。仅用户随后明确要求或任务确实只能隔离才能安全完成时重新进入 worktree 流程；后者先说明原因。

### Superpowers 触发与 Brainstorming 分类

- 每个新对话或用户启动独立新任务时，先按上述分工做 skill 匹配；进入 Superpowers 流程时再使用 `using-superpowers`，仅调用适用技能。
- `brainstorming` 仅用于创建功能/组件、增加能力或改变行为；普通问答、状态汇报、只读调查不进入它，技术故障先走 `systematic-debugging`。
- 调用 `brainstorming` 后，在第一个澄清问题前声明分类：Spike 是只产出可行性结论的探针；Bounded 是既有流程内的小范围改动，经短设计批准后直接实现、不写 Spec/Plan；Architectural 是新系统、重组关系或影响消费者接口的改动，经设计与 Spec 批准后才进入 `writing-plans`。
- 复杂度一旦超过当前路径的边界，只能升级到更重路径；每个路径都保留对应的用户批准门。

### Superpowers Spec / Plan 审查门禁

- 写入或修订 `docs/superpowers/specs/*.md` 后立即派 `reviewer` 执行 `REVIEW_MODE: SPEC_DOCUMENT`；Spec 获 `Approved` 前不得进入 `writing-plans` 或写对应 Plan。修改 `docs/superpowers/plans/*.md` 后立即派 `PLAN_DOCUMENT`；Plan 获 `Approved` 前不得实施或进入执行技能。
- 父线程按模式分别派发，沿用 Hook 给出的 `REVIEW_SCOPE_ID`，并附当前各文档的 `REVIEW_DOCUMENT`。Hook 缺失时手动指定稳定范围，仍须独立审查。修复 Critical / Important 后复用原 reviewer 做 `REVIEW_PHASE: RE_REVIEW`。用户审阅不能替代独立审查。
- 文档报告首行用 `## Verdict: Approved` 或 `## Verdict: Issues Found`，末行用对应的 `## 审查结果: Approved` 或 `## 审查结果: Issues Found`。每份文档在正文占一行 `REVIEW_DOCUMENT: {"mode":"SPEC_DOCUMENT","scope":"...","path":"...","revision":"...","sha256":"..."}`。填写实际模式、范围、绝对路径和本次版本标记，reviewer 独立计算所审文件原始字节的小写 SHA256。没有版本标记时不能声称 Hook 已确认。
- `superpowers-document-review-reminder` 登记并提醒；`subagent-review-tracker` 在 `SubagentStart` 仅登记，在 `SubagentStop` 核对结果，不把启动当批准。`stop-guard` 的 Stop 仅提醒文档与 TS 检查，不拦截问号或冒号；Hook 不会派发 reviewer。日志缺失不能单独否定触发，应结合 hook stderr 与运行时诊断。

### Architectural 任务的 SDD 恢复材料

- **Architectural** 的 Spec 和 Plan 获批进入实施后，Inline 和 SDD 都要维护当前 Plan 专属的本地 workspace；创建 workspace 不改变用户选择的执行方式。
- 首次实施前运行当前 `subagent-driven-development` skill 的 `scripts/sdd-workspace <PLAN_FILE>` 获取 workspace，不猜路径或复用其他 Plan、旧 `.superpowers/sdd/progress.md`。接手缺 workspace 的已开始任务时，在下一次代码动作前补建，仅凭 Git、当前 Review 和真实验证证据回填，无法核实的标为未知。
- workspace 至少维护以下本地过程材料：
  - `progress.md`：首行严格写为 `# SDD ledger — plan: <plan file path>`；持续记录每个 Task 的 `pending / in progress / fix round / complete`、提交 SHA、Review scope 与 patch hash、验证命令和结果、未关闭 finding、residual risk、暂停原因及恢复入口。只有提交与门禁证据真实存在时才能写 `complete`。
  - 每个 Task 的有界 brief：只包含该 Task 的需求、约束、文件范围、依赖和验收，不复制整段主会话或无关 Plan 内容。
  - implementation report：记录实际改动、偏离与原因、验证证据、未验证项和交接信息。
  - review package 与 reviewer verdict 摘要：记录审查模式、范围、基准、patch hash、findings、修复轮次和最终 Gate；不得用摘要替代 reviewer 的真实结论。
- `update_plan` 记录可见状态，`progress.md` 用于压缩、重启和跨会话恢复；两者须同步，冲突时按 Git、Review 指纹和验证输出纠正。workspace 默认 Git ignored、untracked、unstaged，除非用户明确要求提交；进度、测试数量、patch hash 和修复轮次只更新 workspace。

### 执行方式选择不得自动降级

- 当 skill 要求选择 inline execution 或 subagent-driven 时，优先采用用户已明确选择；尚未选择时在可见回复说明差异，并按「用户提问」等待明确选择。`Inline Execution` 仅由主线程实现，L1/L2/L3 Task 仍逐 Task 独立审查。
- 未获子代理授权时不得派发，也不得据此推定用户已选择 Inline Execution。
- “继续”只表示通过当前等待的 review gate，除非同条消息明确指定，否则不代表选择 inline。skill 要求普通可见消息时遵守；合理假设不能代替明确选择。

### Visual Companion 询问与可见性

- `superpowers:brainstorming` 涉及 UI 布局、视觉方案或弹窗/抽屉交互流时，方案决策前用中文在可见回复或提问工具中询问是否开启视觉伴侣，并说明会打开本地浏览器页面；遗漏时在下一条可见回复补问。用户同意后才启动，否则留在对话中。

### Superpowers 用户可见输出

- 使用 `superpowers:*` 时，澄清、方案比较与推荐、设计草案、审批、执行方式、计划摘要、风险和验收等须用户阅读或决定的内容，必须在普通可见回复中给出，不能只放可折叠进度、工具输出或日志。此前仅在进度中说明的，在最终回复或等待输入前完整重述；纯流程状态可折叠。

### Checklist / 计划管理

- Codex 任务清单使用 `update_plan`；skill 明确要求 checklist、step-by-step 或逐项建任务时建立清单。只保留一个 `in_progress`，及时更新，不适用项说明跳过原因。

### 用户提问

- 需要用户选择时，先在可见回复说明差异。优先直接调用 `functions.request_user_input_async`，仅在当前模式实际提供并允许时使用 `functions.request_user_input`。推荐项置顶并标明推荐。无适用工具、简单是非题、开放输入或明确要求普通消息时，用普通文本提问。
- 异步问题发出后，可继续不依赖答案的工作；需要明确答案或批准的步骤必须等用户答复，不能把等待超时、预选选项或没有回复当作同意。
- 仅当前任务卡在必须由用户拍板的决策点时才提问；排查结论、实测汇报与已完成交付直接说完事实即结束，不主动延伸后续议题弹提问框催下一步。能根据现有信息合理决定时不额外提问；工具出现在列表中不代表当前模式允许调用。
- 问题保持简短、自包含，默认一次只问一个；有明确备选答案时提供简短选项，路径、URL、数字等开放问题可省略选项。不要在普通文本里模拟复杂的多选按钮。
- 选项说明解释取舍、场景或代价。单选工具遇到多选问题时省略选项、开放填写或改用普通文本。

### Brainstorming 多方案规则

- `brainstorming` / `writing-plans` 需要比较 2-3 条真实技术路径时，优先并行生成候选方案。
- 获授权且工具可用时并行派发独立 `architect`；否则由当前线程给出 2-3 个简明方案，比较并推荐。
- 方案明显只有一条合理路径、或用户已经指定方向时，不强行制造多个方案。

## 长任务后台化规则

适用范围：预计执行时间超过 2 分钟的命令或子任务，例如全量测试/构建、`tsc -b` 大项目、长时间安装、批量脚本、爬虫、复杂 subagent 调研。

### Codex 处理方式

1. 使用 `exec_command` 时设置合适的 `yield_time_ms`，拿到 session id 后用 `write_stdin` 跟进；`functions.exec` 返回 cell ID 时用 `functions.wait` 跟进，不混用两种 ID。
2. 不用 `sleep 300` 这类长等待占住上下文。
3. 单次长任务或用户未要求定时的持续检查留在当前任务，用 `write_stdin` 跟进；仅用户明确要求未来定时检查、提醒或周期执行时，才使用 `mcp__codex_app__automation_update` 的 heartbeat，按实际工具 schema 调用。
4. 如果长任务必须同步等结果，先确认这是用户当前需要的交互形态。
5. 结束当前回复前，不要留下仍需本次任务处理的后台 session 无人跟进。

## Codex Hook 迁移规则

- Codex hook 与 Claude hook 的生命周期名称相近，但 payload 和输出字段不同；Claude hook 脚本不能直接复制使用。
- Codex hooks 默认可用；若配置中显式声明，使用 `[features].hooks = true`，不要再使用废弃的 `codex_hooks`。
- 优先把 hook 放在 `~/.codex/config.toml` 的 inline `[hooks]` 表，或放在 `~/.codex/hooks.json`；同一层不要两种形式混用。
- 界面警告用 `systemMessage`，给模型的提示用该事件支持的 `hookSpecificOutput.additionalContext`。按实际 Hook 事件名匹配，Shell 命令用 `Bash`，原生补丁用 `apply_patch`，不要从外层工具名推断。
- 避免在 `PreToolUse` 中返回 Codex 当前不支持的 `continue`、`stopReason`、`suppressOutput` 等字段。
- 新增或修改 hook 后，下一次 Codex 启动可能要求 review/trust；这是正常安全流程，不要绕过，除非用户明确要求一次性 `--dangerously-bypass-hook-trust` 验证。

## 项目级 AGENTS 加载顺序（CreatorFramework 主工作区 + 所有 worktree）

### 适用范围

适用于主工作区 `<当前 CreatorFramework 根>`、项目内 worktree、`<Codex worktree>/CreatorFramework` 和其他位置的 linked worktree。

在会话开始时用 `git rev-parse --git-common-dir` 定位公共 Git 目录，将相对路径按命令工作目录解析。它指向 `<当前 CreatorFramework 根>/.git` 时应用本节。

### 加载顺序（从高到低）

1. `<当前 worktree 根>/AGENTS.local.md`：用户私人扩展规则，必须主动读取，缺失时跳过；与团队规则冲突时以它为准。
2. `<当前 worktree 根>/AGENTS.md`：团队公共规范。
3. 本文件：全局基线。

当前 worktree 根通过 `git rev-parse --show-toplevel` 获取，不要写死主工作区路径。

### 主动 Read 清单（弥补 Codex 不解析 inline @import）

判定在 CreatorFramework 项目里时，显式跳过 `cocos_creator.mdc` 与 `pre-commit-review.mdc` 两个空转发壳，除读取 `AGENTS.local.md` 外按两档直读（路径均基于 `<当前 worktree 根>`）：

- **动手改代码或审查前必读**：`docs/ai/rules/{project,coding,resource-paths}.md` + 目标路径沿途局部 `AGENTS.md`。
- **按场景触发读取**：`docs/ai/rules/code-review.md`、`docs/ai/rules/workflow.md`、`.cursor/rules/mcp-use.mdc`、`.cursor/rules/cocos-visual-verification.mdc`、`docs/ai/agent-reference.md`、`docs/agents/domain.md`、`CONTEXT.md`。

文件不存在时跳过，不报错。优先级低于 `AGENTS.local.md`，高于团队 `AGENTS.md`。

## 项目级 AGENTS 加载兜底（OpenCodex Relay）

当工作目录位于 `{{HOME}}/webstorm_project/opencodex-relay` 或其任意 git worktree（用 `git rev-parse --show-toplevel` 定位根）时，按 `AGENTS.local.md` > `AGENTS.md` > 全局规则顺序加载；`AGENTS.local.md` 缺失不报错。项目本地规则中的专项测试文件隔离及相对官方版本最小修改面约束，是每次实现与代码审查的必查项。
