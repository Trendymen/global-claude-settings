# 全局规则

## 语言（硬约束）

- 所有面向用户的文本使用简体中文，包括进度、状态标题、工具摘要、计划、选项和最终回复；代码标识符、路径、命令及专有名词可保留英文。用户明确要求其他语言时从其要求。

## 说人话（shuorenhua）约束

- 新写或修改 README、技术说明、Spec/Plan、issue/PR/release 文案、代码注释与 docstring 时，使用用户级 `$shuorenhua` skill 做 `minimal` 自查，保留事实、条件、术语与责任主体。
- **代码注释与 JSDoc**：首句用短话说清“做什么”，补充细节换行分句；禁用生造书面黑话；`void` 方法不写 `@returns`（简单内部辅助函数优先单行注释）。写入代码文件时由 `enforce-plain-comments` Hook 按完整词表自动拦截并给出替换建议。
- 代码本体、配置、命令、路径、字段名、日志和报错按 protected spans 原样保留，仅注释与说明文字按该 skill 调整，不借改文风改变运行行为。
- reviewer 的 finding、结论及其审查对象里的文档、注释和面向用户文本受同一约束；纯文风问题通常记为 Minor，造成歧义、事实失真、错误约束或不可执行时按实际影响升级。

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
- 多个独立的只读操作可以并行。

### 大文件读取限制规则

- 禁止为了了解全貌直接完整读取超过 **2500 行**的代码文件；先定位相关符号和行号，再按需读取对应片段。非代码的配置、JSON、Markdown、日志和文本类文件不受此限制，但仍按任务需要控制范围。
- 例外：仅当用户明确要求“读取完整文件”“给我看完整内容”时可完整读取；“参考这个文件”“这是相关文件”等间接提及不算明确要求。

## 文件编辑工具规则（Codex 全局）

- 适用于所有项目的主代理及获准写文件的子代理，不改变只读角色和任务的权限。人工编写的代码、配置和文档的新增、修改和删除必须使用原生 `apply_patch`，不得用脚本写入、字符串替换、`sed -i`、`perl -pi` 或 Shell 重定向绕过；有直接 `apply_patch` 时直接调用，通过 `functions.exec` 调用 `tools.apply_patch(...)` 时单独发起，不混入读取或检查（封装调用仍视为可用）。
- 允许例外：跨文件、规则一致的机械批量替换或 AST codemod；现有格式化器、代码生成器、构建及资源处理工具维护的产物；二进制或结构化数据处理输出；用户明确指定其他编辑方式。普通功能修改即使涉及多个文件，也不自动成为批量处理例外。
- 使用例外前说明处理目的、目标范围和不使用补丁的原因（已授权范围无需另行请求许可）；批量替换写入前先校验目标和预期命中数，不符时停止，完成后检查实际 diff 并报告修改文件与验证结果，不得用空补丁或事后补丁掩盖脚本写入。`apply_patch` 未提供或失败且无法修正时，先说明限制和替代方式，不得静默降级，修改后说明实际工具和文件（不承诺特定界面标签）。
- 派发有写入职责的子代理时，在 brief 或提示中明确引用本节，要求汇报编辑工具及例外原因；主代理核对实际工具记录，不只凭口头声明。

## Shell 命令使用规则

- 统计、Git、环境探测、测试和构建可用 Shell。
- macOS UTF-8 下执行 `git grep` 须加 `-I`、改用 `-P` 或限定纯文本路径/扩展名，避免扫描二进制素材触发 `regexec` 内存泄漏；`safe-git-grep` Hook 拦截不安全调用。
- 独立只读操作并行执行，有依赖的操作串行，避免用 `echo "===="` 或分号串联制造噪音；Code Mode 可在一次 `functions.exec` 中用 `await Promise.all` 并行最多 5 个独立调用。

## 脚本语言优先级规则

- 适用于 CLI 内联脚本、一次性批处理、落盘脚本、辅助工具、数据处理与转换：默认使用 Node ESM JS（`node -e`、`node --input-type=module -e`、`.mjs`，或 `"type": "module"` 项目的 `.js`），依赖、简单计算与验证也优先 Node；超过约 150 行时结合职责、依赖和复用需求评估拆为带 `package.json` 与 `src/` 的小型 npm 工程。
- **Python 例外**（命中并在回复中简短说明）：用户明确指定 Python；在成熟 Python 项目内扩展功能；强依赖 Python 生态（如 PyTorch、TensorFlow、Pandas、NumPy、SciPy、Scrapy、科学计算或 Python-only 库）。

## Subagent 默认规则

- 按本轮授权派发 subagent，以 `~/.codex/agents/*.toml` 固定配置与角色继承规则为准，覆盖上游 `subagent-driven-development` 的动态选模/降档要求；继承模型与继承主会话历史分别处理。
- 仅用户明确指定或工具不支持时可偏离角色设置，先说明原因。重启、容量、限流或短暂上游错误不等于不支持：保留角色和模型，等待并有限重试；持续失败报告错误和重试情况，不立即改派或接管。
- 以当前会话实际暴露的工具及 schema 为准；缺少所需工具时先查找延迟工具，仍不可用则说明限制，并在授权范围内完成可行的只读探索。

### 上下文与派发路由

- 四角色（`~/.codex/agents/{general,explorer,reviewer,architect}.toml`）默认 `fork_turns: "none"`，不使用数字回合数：派发时提供压缩后的背景、约束与决策。`reviewer` / `architect` 必须为 `none`（分别接收有界审查包 / 方案 brief）并继承主线程模型和 effort；`general` / `explorer` 保留各自 TOML 固定配置。
- 禁用插件内置的 `superpowers:requesting-code-review`；实现 Task、重大功能或合并前审查使用用户级 `$requesting-code-review`。
- 未知范围的文件定位、符号检索或调用链事实收集，按授权默认先派 `explorer`（主线程不得先无边界阅读业务代码再形式化派发）；需要独立设计职责、接口并说明取舍时派 `architect`（事实足够时不机械补派 `explorer`，主线程负责综合与选择）；取得证据后的跨模块根因判断、实质修改和 finding 修复按授权派 `general`（范围或风险不明时继续用 `explorer`）。
- 用户明确选择 `Native`（Inline）时由主线程直接实现（逐 Task 审查门禁不变）。除 Inline 外，仅目标文件、位置、改法及验证明确且不涉及跨文件联动、公共 API、共享数据、网络、异步、安全、资源路径或构建链的单文件机械修改可由主线程直接完成，仍须验证并通过对应 review gate。

### 代码审查门禁

- **分级速查**：**L0**（单文件低风险机械改动，不触碰公共 API/共享数据/网络/异步/安全/资源路径/构建链）由主线程结构化审查并记录需求核对、路径、验证证据与 residual risk；**L1**（无正式 Spec/Plan、需求明确、≤5 文件且 ≤150 行或同质机械修复，且不改契约/核心主链/安全边界）派 1 个 `reviewer` 执行 `COMBINED_REVIEW`；**L2/L3**（带 Spec/Plan 的实现 Task、整分支终审，或超出 L1 / 触碰高危契约边界）分别派 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 两个独立 `reviewer`，任一 Critical/Important finding 均阻塞后续。
- **唯一权威源**：L0–L3 完整边界、`RE_REVIEW` 材料清单、`COMBINED_REVIEW -> CODE_QUALITY` 升级、SDD 复审格式、5 轮上限、整分支终审循环与 `Declined to judge` 裁定，统一以用户级 `$requesting-code-review`（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）与 `{{HOME}}/.agents/skills/requesting-code-review/references/reviewer-contract.md` 为准。
- **全局硬覆盖**：`Native`（Inline）与 `SDD` 均执行上述逐 Task 独立审查与整分支终审（覆盖 `executing-plans` 的 `no reviewer per task`、`writing-plans` 的 `Native` 选项描述及插件默认返修上限）；scoped re-review 必须使用 `reviewer` 角色（继承主线程模型与 effort，优先复用原 reviewer thread，不派通用代理）；审查包严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。

## 多 Agent 与并行规则

先评估复杂度、授权、依赖关系和写入冲突；独立子任务、多路径探索及只读检查适合并行。

### 执行策略

1. 无数据依赖、无写入冲突的探索任务可以并行。
2. 文件写入任务默认由主线程统一落盘；只有隔离 worktree 或明确无冲突时才交给多个 subagent 并行修改。
3. 设计/方案需要比较 2–3 条真实技术路径时，获授权且工具可用时并行派发独立 `architect` 产出候选方案并由主线程横向对比推荐（否则由当前线程给出 2–3 个简明方案并推荐）；方案明显唯一或用户已指定方向时不强造多个。
4. 单次并行上限默认 5 个 agent 或 5 组工具调用，避免资源争抢。
5. 派发前简短说明每个 agent 或并行任务的职责；完成后由主线程汇总、去重、解决冲突。

### Codex 工具适配

- Code Mode 的 `functions.exec` 可用 `tools.exec_command`、`tools.write_stdin`、`tools.update_plan`、`tools.apply_patch`，并用 `ALL_TOOLS` 查找延迟工具；工具及参数以当前 schema 为准。
- 协作工具用宿主提供的独立入口，不放入 `functions.exec`。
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

- **流程唯一归属与只读边界**：同一任务只用一套实施流程，默认由 Superpowers 管理设计批准、Spec、Plan 与执行（用户另选完整流程时说明归属，不并行启动两套）；只读架构调查、候选报告或缺少 `CONTEXT.md` / `CONTEXT-MAP.md` / ADR 不自动进入 Spec/Plan 实施流程，需实际重组职责或改消费者接口时再交由 `brainstorming` 判断规模；跟进消息沿用当前任务状态，不凭关键词认定授权或门禁通过。
- **技能按需触发与边界复用**：架构评估按需用 `codebase-design`（完整架构扫描先给有证据的候选再走设计批准）；`grilling`、`domain-modeling` 等仅在用户明确选择或已选流程依赖时触发，普通问答不进入深入访谈或初始化；未知事实/方案设计沿用 `explorer`/`architect` 路由；复用已确认的需求、边界与取舍，调查候选、认可分析结论与批准实施分别记录、不互相替代。
- **指令编写与缓存边界**：编写或调整 `AGENTS.md`、skill 等 Agent 指令时，用 `writing-for-agents` 检查信息组织与触发边界，用 `shuorenhua` 做 minimal 自查；不改第三方插件缓存实现个人偏好。
- **产物边界与操作授权**：正式 Spec/Plan 沿用项目目录与审查门禁；`CONTEXT.md` 只记领域术语、ADR 只记长期决策，不重复承载需求、进度或审查状态；正式审查统一使用用户级 `requesting-code-review`（Matt 异味检查仅作补充）；测试、worktree、生成文件、提交与外发均按当前任务授权执行（安装 Matt 技能不等于执行 setup 或授权写文档/发工单）。

### Superpowers 特殊偏好

- 用户明确要求不使用 worktree 时，覆盖 Superpowers 的隔离工作区要求，在当前工作区执行其余审阅、实现和验证步骤。仅用户随后明确要求或任务确实只能隔离才能安全完成时重新进入 worktree 流程；后者先说明原因。

### Superpowers 触发边界

- 每个新对话或用户启动独立新任务时，先按上述分工做 skill 匹配；进入 Superpowers 流程时再使用 `using-superpowers`，仅调用适用技能。
- `brainstorming` 仅用于创建功能/组件、增加能力或改变行为；普通问答、状态汇报、只读调查不进入它，技术故障先走 `systematic-debugging`。具体工作规模与设计文档形态遵循当前上游 `brainstorming` 流程。

### Superpowers Spec / Plan 审查门禁

- 写入或修订 `docs/superpowers/specs/*.md` 后立即派 `reviewer` 执行 `REVIEW_MODE: SPEC_DOCUMENT`（替代上游 `brainstorming` 的 `builder check`）；Spec 获 `Approved` 前不得进入 `writing-plans` 或写对应 Plan。修改 `docs/superpowers/plans/*.md` 后立即派 `PLAN_DOCUMENT`；Plan 获 `Approved` 前不得实施或进入执行技能。
- 父线程按模式分别派发，沿用 Hook 给出的 `REVIEW_SCOPE_ID` 并附当前文档的 `REVIEW_DOCUMENT`（Hook 缺失时手动指定稳定范围，仍须独立审查）；修复 Critical / Important 后复用原 reviewer 做 `REVIEW_PHASE: RE_REVIEW`。用户审阅不能替代独立审查。文档审查报告格式与 `REVIEW_DOCUMENT` 校验按 `reviewer.toml` 及 Hook 提示执行。

### 执行方式选择不得自动降级

- 当 skill 要求在 `Subagent-driven` 与 `Native`（Inline）之间选择时，在可见回复如实说明差异后按「用户提问」等待明确选择；说明 `Native` 时明确指出仅由主线程实现，L1/L2/L3 Task 仍逐 Task 独立审查（覆盖上游 `Native` “直到最后才独立审查”的描述）。
- 未获子代理授权时不得派发，也不得据此推定用户已选择 `Native`（Inline）。
- “继续”只表示通过当前等待的 review gate，除非同条消息明确指定，否则不代表选择 `Native`（Inline）；合理假设不能代替明确选择。

### Visual Companion 本地化偏好

- `superpowers:brainstorming` 触发视觉伴侣询问时，用中文询问并说明会打开本地浏览器页面；用户同意后再启动，否则留在对话中。何时询问及是否单独发消息遵循当前上游 `brainstorming` 流程。

### Superpowers 用户可见输出

- 使用 `superpowers:*` 时，澄清、方案比较与推荐、设计草案、审批、执行方式、计划摘要、风险和验收等须用户阅读或决定的内容，必须在普通可见回复中给出，不能只放可折叠进度、工具输出或日志。此前仅在进度中说明的，在最终回复或等待输入前完整重述；纯流程状态可折叠。

### Checklist / 计划管理

- 需要维护多步骤或任务清单时使用 `update_plan`，同时只保留一个 `in_progress` 并及时更新（不适用项说明跳过原因）。

### 用户提问

- 需要用户选择时，先在可见回复说明差异。优先直接调用 `functions.request_user_input_async`，仅在当前模式实际提供并允许时使用 `functions.request_user_input`。推荐项置顶并标明推荐。无适用工具、简单是非题、开放输入或明确要求普通消息时，用普通文本提问。
- 异步问题发出后，可继续不依赖答案的工作；需要明确答案或批准的步骤必须等用户答复，不能把等待超时、预选选项或没有回复当作同意。
- 仅当前任务卡在必须由用户拍板的决策点时才提问；排查结论、实测汇报与已完成交付直接说完事实即结束，不主动延伸后续议题弹提问框催下一步。能根据现有信息合理决定时不额外提问；工具出现在列表中不代表当前模式允许调用。
- 问题保持简短、自包含，默认一次只问一个；有明确备选答案时提供简短选项，路径、URL、数字等开放问题可省略选项。不要在普通文本里模拟复杂的多选按钮。
- 选项说明解释取舍、场景或代价。单选工具遇到多选问题时省略选项、开放填写或改用普通文本。

## 长任务后台化规则

适用范围：预计执行时间超过 2 分钟的命令或子任务，例如全量测试/构建、`tsc -b` 大项目、长时间安装、批量脚本、爬虫、复杂 subagent 调研。

### Codex 处理方式

1. 使用 `exec_command` 时设置合适的 `yield_time_ms`，拿到 session id 后用 `write_stdin` 跟进；`functions.exec` 返回 cell ID 时用 `functions.wait` 跟进，不混用两种 ID。
2. 不用 `sleep 300` 这类长等待占住上下文。
3. 单次长任务或用户未要求定时的持续检查留在当前任务，用 `write_stdin` 跟进；仅用户明确要求未来定时检查、提醒或周期执行时，才使用 `mcp__codex_app__automation_update` 的 heartbeat，按实际工具 schema 调用。
4. 如果长任务必须同步等结果，先确认这是用户当前需要的交互形态。
5. 结束当前回复前，不要留下仍需本次任务处理的后台 session 无人跟进。

## 项目级 AGENTS 加载顺序（CreatorFramework 主工作区 + 所有 worktree）

- **适用范围**：主工作区 `<当前 CreatorFramework 根>`、项目内 worktree、`<Codex worktree>/CreatorFramework` 及其他 linked worktree。会话开始用 `git rev-parse --git-common-dir` 定位公共 Git 目录（按工作目录解析相对路径），指向 `<当前 CreatorFramework 根>/.git` 时应用本节；当前 worktree 根用 `git rev-parse --show-toplevel` 获取，不写死主工作区路径。
- **加载顺序（从高到低）**：1) `<当前 worktree 根>/AGENTS.local.md`（私人扩展规则，主动读取，缺失跳过，冲突时优先）；2) `<当前 worktree 根>/AGENTS.md`（团队规范）；3) 本文件（全局基线）。
- **补充规则入口**：判定位于 CreatorFramework 时，跳过 `cocos_creator.mdc` 与 `pre-commit-review.mdc` 空转发壳，主动读取 `<当前 worktree 根>/AGENTS.local.md` 并按其 §9（补充规则入口）的两档清单补读所需正文（不存在时跳过，优先级低于 `AGENTS.local.md`、高于团队 `AGENTS.md`）。

## 项目级 AGENTS 加载兜底（OpenCodex Relay）

当工作目录位于 `{{HOME}}/webstorm_project/opencodex-relay` 或其任意 git worktree（用 `git rev-parse --show-toplevel` 定位根）时，按 `AGENTS.local.md` > `AGENTS.md` > 全局规则顺序加载；`AGENTS.local.md` 缺失不报错。项目本地规则中的专项测试文件隔离及相对官方版本最小修改面约束，是每次实现与代码审查的必查项。
