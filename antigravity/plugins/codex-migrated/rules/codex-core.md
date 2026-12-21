---
trigger: always_on
---

# 全局核心规则（迁移并适配自 Codex）

## 语言（硬约束）

- **所有用户可见文本必须使用简体中文**，涵盖最终回复、工具调用前后的进度说明与过渡短句、`update_steps` 步骤标题（`title`）、`update_focus` 状态摘要（`focus`）、`run_command` 任务摘要（`toolSummary`）以及 `ask_question` 问题（`question`）与选项（`options`）；仅代码标识符、路径、命令与专有名词可保留英文。
- **严禁语言漂移**：不得因工具名、参数或示例为英文就在进度播报、步骤标题或任务摘要中切回英文（禁止 `I have finished...`、`Next, I will...` 等），除非用户当前明确要求其他语言。

## 选项提问（硬约束）

- **触发前提**：仅当当前任务卡在必须由用户拍板的决策点（方案分歧、执行方式选择或需求歧义）时，才调用 `ask_question`。排查结论、实测汇报和已完成交付直接说完事实即结束本轮，不主动延伸后续议题或弹 `ask_question` 催下一步。
- **触发方式**：确需用户从多个方案、执行方式或选项中抉择时，正文写完差异要点后直接调用 `ask_question` 收尾（推荐项置顶加 `(Recommended)`），不要在正文末尾手写“选哪个 / 按哪套推进？”这类文本问句结束本轮（由 `codex-migrated-stop-guard` Hook 兜底拦截）。
- **非多选场景**：简单是非题或开放输入（路径、URL、数字）直接文本提问；需要明确批准或选择时必须等用户答复，不把预选项或默认推荐当批准。

## 说人话（shuorenhua）约束

- 新写或修改 README、技术说明、Spec/Plan、issue/PR/release 文案、代码注释与 docstring 时，遵循用户级 `shuorenhua` skill（`{{HOME}}/.agents/skills/shuorenhua/SKILL.md`）做 `minimal` 自查：删模板腔、无源权威铺垫、渲染词堆砌与空洞收尾，保留事实、条件、术语与责任主体。
- **代码注释与 JSDoc**：首句用短话说清“做什么”，补充细节换行分句；禁用生造书面黑话；`void` 方法不写 `@returns`（简单 `private` 辅助函数优先单行注释）。写入代码文件时由 `codex-migrated-enforce-plain-comments` Hook 按完整词表自动拦截并给出替换建议。
- 代码本体、配置、命令、路径、字段名、日志和报错按 protected spans 原样保留，仅注释与说明文字按该 skill 调整，不借改文风改变运行行为。
- `reviewer` 的 finding、结论及审查对象中的文档、注释和面向用户文本受同一约束；纯文风问题通常记为 Minor，造成歧义、事实失真、错误约束或不可执行时按实际影响升级。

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

- 禁止为了了解全貌直接完整读取超过 **2500 行**的代码文件；先用 `run_command`（`rg`/`fd`）定位符号与行号，再用 `read_file` 的 `StartLine` / `EndLine` 读取所需片段。非代码的配置、JSON、Markdown、日志和文本类文件不受此限制，但仍按任务需要控制范围。
- 例外：仅当用户明确要求“读取完整文件”“给我看完整内容”时可完整读取；“参考这个文件”“这是相关文件”等间接提及不算明确要求。

## 文件编辑工具规则（Antigravity 全局）

- 适用于所有项目的主代理及获准写文件的子代理（不限于 `general`），不改变只读角色或任务的权限。人工编写的代码、配置和文档的新增、局部修改与删除必须使用原生 `edit_file` / `write_file`，不得改用 Node/Python 写回或替换、`sed -i`、`perl -pi`、Shell 重定向绕过。
- 允许例外：跨文件、规则一致的机械批量替换或 AST codemod；现有格式化器、代码生成器、构建及资源处理工具维护的产物；二进制或结构化数据处理输出；用户明确指定其他编辑方式。普通功能修改即使涉及多个文件，也不自动成为批量处理例外。
- 使用例外前说明处理目的、目标范围与原因（已授权范围无需另行请求许可）；批量替换写入前先校验目标与预期命中数，不符时停止，完成后检查实际 diff 并报告修改文件与验证结果，不得用无意义的后补编辑掩盖脚本写入。原生编辑工具失败且无法通过修正目标文本继续时，先说明限制与替代方式，不得静默降级。
- 向有写入职责的子代理派发任务时，在 prompt 中明确引用本节，要求汇报编辑工具及例外原因；主代理核对实际工具记录，不只凭口头声明。

## Shell 命令使用规则

- 读取文件优先使用原生 `read_file`（不用 Shell 的 `cat`/`head`/`tail`）。Antigravity 无独立内置 `grep`/`glob` 工具，文件定位、内容搜索、统计计数、管道、Git、结构化处理、环境探测与测试/构建均通过 `run_command` 执行，优先用 `rg`/`fd`/`wc`。
- 搜仓库内容优先 `rg`；必须执行 `git grep` 时须带 `-I`、改用 `-P` 或限定纯文本路径/扩展名，避免 macOS UTF-8 扫描二进制素材触发 `regexec` 内存泄漏（`PreToolUse` Hook `codex-migrated-safe-git-grep` 会自动拦截不安全调用）。
- 多个互不依赖的只读读取或命令在单轮内并行发起，不用 `echo "===="` 或分号串联制造噪音。

## 脚本语言优先级规则

- 适用于 CLI 内联脚本、一次性批处理、落盘脚本、辅助工具、数据处理与转换：默认使用 Node ESM JS（`node -e`、`node --input-type=module -e`、`.mjs`，或 `"type": "module"` 项目的 `.js`），依赖、简单计算与验证也优先 Node（不默认写 `python3 -c`）；超过约 150 行时结合职责、依赖和复用需求评估拆为带 `package.json` 与 `src/` 的小型 npm 工程。
- **Python 例外**（命中并在回复中简短说明）：用户明确指定 Python；在成熟 Python 项目内扩展功能；强依赖 Python 生态（如 PyTorch、TensorFlow、Pandas、NumPy、SciPy、Scrapy、科学计算或 Python-only 库）。

## Subagent 默认规则

- 通过 `invoke_subagent` 派发子代理时，以 `agents/*.md` 默认模型档位为准（覆盖上游 `subagent-driven-development` 的动态选模要求，`Model` 按角色对齐，除非用户另行指定）：`explorer` 用 `flash`（极简单大批量扫描可降 `flash_lite`）；`general` 用 `inherit`（简单机械任务可降 `pro`）；`architect` 用 `inherit`；`reviewer` 用 `inherit`（不得降级）。
- 仅用户明确指定、命中上述允许降档条件或工具不支持时才可偏离，其余偏离先说明原因。上游限流、容量波动或短暂网络错误不等于不支持：保留原角色与模型有限重试，不立即静默降级或改派；持续失败报告实际错误与重试情况。

### 上下文与派发路由

- `invoke_subagent` 默认创建独立上下文：`reviewer` 与 `architect` 严禁喂入完整主会话历史（只传有界审查包或方案 brief）；`general` 与 `explorer` 需要早期决策与背景时由主代理压缩写入 `Prompt`，不倾倒冗长历史。
- **禁止使用 `superpowers` 插件内置的 `requesting-code-review`**；实现 Task、重大功能或合并前审查必须使用用户级 `requesting-code-review` skill（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）。
- 未知范围的文件定位、符号检索或调用链事实收集，默认先派 `explorer`（主代理不得先无边界阅读业务代码再形式化派发）；需要独立设计职责、接口并说明取舍时派 `architect`（事实足够时不机械补派 `explorer`，主代理综合证据并做最终横向选择）；取得证据后的跨模块根因判断、实质修改和审查 finding 修复派 `general`（范围或风险不明时继续用 `explorer` 收敛）。
- 用户已选 `Native`（Inline）时由主代理直接实现（逐 Task 审查与整分支终审门禁不变）。除 Inline 外，仅目标文件、位置、改法及验证明确且不涉及跨文件联动、公共 API、共享数据、网络、异步、安全、资源路径或构建链的单文件机械改动可由主代理直接完成，仍须验证并通过对应 review gate。

### 代码审查门禁

- **分级速查**：**L0**（单文件低风险机械改动，不触碰公共 API/共享数据/网络/异步/安全/资源路径/构建链）由主代理结构化审查并记录需求核对、路径、验证证据与 residual risk；**L1**（无正式 Spec/Plan、需求明确、≤5 文件且 ≤150 行或同质机械修复，且不改契约/核心主链/安全边界）派 1 个 `reviewer` 执行 `COMBINED_REVIEW`；**L2/L3**（带 Spec/Plan 的实现 Task、整分支终审，或超出 L1 / 触碰高危契约边界）分别派 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 两个独立 `reviewer`，任一 Critical/Important finding 均阻塞后续。
- **唯一权威源**：L0–L3 完整边界、`RE_REVIEW` 材料清单、`COMBINED_REVIEW -> CODE_QUALITY` 升级、SDD 复审格式、5 轮上限、整分支终审循环与 `Declined to judge` 裁定，统一以用户级 `requesting-code-review` skill（`{{HOME}}/.agents/skills/requesting-code-review/SKILL.md`）与 `{{HOME}}/.agents/skills/requesting-code-review/references/reviewer-contract.md` 为准。
- **全局硬覆盖**：`Native`（Inline）与 `SDD` 均执行上述逐 Task 独立审查与整分支终审（覆盖 `executing-plans` 的 `no reviewer per task`、`writing-plans` 的 `Native` 选项描述及插件默认返修上限）；scoped re-review 必须使用 `reviewer` 角色（`Model: inherit`，优先用 `send_message` 复用原 `conversationId`，不派通用代理）；审查包严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。

## 多 Agent 与并行规则

收到任务后先评估复杂度、依赖关系与写入冲突；独立子任务、多路径探索及互不依赖的只读检查适合并行：

1. 无数据依赖、无写入冲突的探索任务可以并行（单轮并行工具调用或并行 `invoke_subagent`；大规模扇出或分阶段编排可用 `run_workflow`）。
2. 文件写入任务默认由主代理统一落盘；只有隔离工作区（`Workspace: "share"` / `"branch"` 或独立 git worktree）且明确无冲突时才交给多个子代理并行修改。
3. 设计/方案需要比较 2–3 条真实技术路径时，并行派发独立 `architect` 产出候选方案并由主代理横向对比推荐；方案明显唯一或用户已指定方向时不强造多个。
4. 单次并行上限默认 5 个子代理或 5 组工具调用，避免资源争抢。
5. 派发前简短说明每个子代理或并行任务的职责；完成后由主代理汇总、去重、解决冲突。有依赖的步骤保持串行，不为了并行而牺牲正确性。

## 浏览器工具选择原则

项目若在 `.agents/rules/` 定义了更具体的浏览器路由，以项目规则为准；否则按场景选定工具，必须切换时先用一句话说明原因：

- **优先 `chrome-devtools` MCP**：操作用户当前 Chrome 已打开页面/标签页、依赖现有登录态/Cookie/本地存储的 Web 或游戏验证，或需要 Console SourceMap 栈、Network 请求体、Performance Trace、JS 堆快照。
- **优先内置 `browser` 子代理或 Playwright**：公开网页浏览、通用表单或需全新隔离会话时用内置 `browser`；需沉淀可重复回归脚本、批量提取或无头 CI 测试时用 Node ESM + Playwright。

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
