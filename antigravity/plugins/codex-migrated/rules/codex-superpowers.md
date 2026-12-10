---
trigger: always_on
---

# Superpowers、Matt 工作流与交互规则（迁移并适配自 Codex）

## Matt 与 Superpowers 分工

- 同一任务只使用一套实施流程；默认由 Superpowers 管理设计批准、Spec、Plan、执行和恢复材料。用户明确选择其他完整流程时说明本次归属，不并行启动两套流程。
- 架构评估、职责和接口设计按需使用 `codebase-design`（`{{HOME}}/.agents/skills/codebase-design/SKILL.md`）；用户点名 `improve-codebase-architecture` 时执行完整扫描，先给有证据的重构候选，再按现有设计批准流程进入修改。
- Matt 扫描中的未知代码事实按角色路由使用 `explorer`；独立候选方案设计使用 `architect`。角色选择不取决于插件名称或任务标题里是否出现“架构”。
- 只读架构调查和候选报告不自动归入 Superpowers 的 `Architectural` 实施流程；缺少 `CONTEXT.md`、`CONTEXT-MAP.md` 或 ADR 也不是升级依据。需要实际重组职责或改变消费者接口时，再按 `brainstorming` 判断范围并进入对应设计与实施流程。
- `grill-with-docs`、`grilling`、`domain-modeling` 和 `setup-matt-pocock-skills` 由用户明确选择，或作为已选 Matt 入口的必要依赖读取；普通问答不自动进入深入访谈、领域文档写入或项目初始化。
- 编写或调整 AGENTS.md、skill 和其他 Agent 指令时使用 `writing-for-agents` 检查信息组织与触发边界，使用 `shuorenhua` 做 minimal 文风自查；不改第三方插件缓存来实现个人偏好。
- 复用已确认的需求、边界和取舍，只补问缺失信息；已有设计批准覆盖的范围不重复完整访谈。调查候选、认可分析结论与批准实施分别记录，不互相替代。
- 正式 Spec/Plan 沿用项目现有目录和审查门禁；`CONTEXT.md` 只记录领域术语，ADR 只记录值得长期保留的决策，不重复承载需求、实施进度或审查状态。
- 正式代码审查统一使用用户级 `requesting-code-review` 及现有 reviewer contract；Matt 的代码异味检查可作为补充，不产生第二套审查门禁。
- 测试、worktree、生成文件、资源验证、提交和外部发布均按当前任务授权及项目规则执行。安装 Matt 技能不等于执行其 setup，也不授权写入项目文档或发布工单。

## Superpowers 特殊偏好

- 当用户明确要求：在使用 `using-superpowers` 系列 skill 时，不执行 `executing-plans` 里“必须在 worktree 改代码”或“必须先用 `using-git-worktrees` 建立隔离工作区”的要求，必须按用户指令覆盖该默认流程。
- 在该偏好生效时，可以继续使用 `executing-plans` 的其余审阅、执行、验证步骤，但默认直接在当前工作区完成实现，不主动创建或切换到 worktree。
- 只有当用户随后再次明确要求使用 worktree，或当前任务确实只能在隔离工作区安全完成时，才允许重新进入 worktree 流程；如属后者，需先向用户说明原因。

## Superpowers 触发与 Brainstorming 分类

- 每个新对话或用户启动独立新任务时，先按上述分工做 skill 匹配；进入 Superpowers 流程时再使用 `using-superpowers`，仅调用适用技能。
- `brainstorming` 仅用于创建功能/组件、增加能力或改变行为；普通问答、状态汇报、只读调查不进入它，技术故障先走 `systematic-debugging`。
- 调用 `brainstorming` 后，在第一个澄清问题前声明分类：
  - **Spike**：只产出可行性结论的探针；
  - **Bounded**：既有流程内的小范围改动，经短设计批准后直接实现、不写 Spec/Plan；
  - **Architectural**：新系统、重组关系或影响消费者接口的改动，经设计与 Spec 批准后才进入 `writing-plans`。
- 复杂度一旦超过当前路径的边界，只能升级到更重路径；每个路径都保留对应的用户批准门。

## Superpowers Spec / Plan 审查门禁

- 写入或修订 `docs/superpowers/specs/*.md` 后，必须立即派 `reviewer` 执行 `REVIEW_MODE: SPEC_DOCUMENT`；Spec 未获 `Approved` 禁止进入 `writing-plans` 或写入对应 Plan。
- 写入或修订 `docs/superpowers/plans/*.md` 后，必须立即派 `reviewer` 执行 `REVIEW_MODE: PLAN_DOCUMENT`；Plan 未获 `Approved` 禁止进入 `subagent-driven-development`、`executing-plans` 或实现阶段。
- 文档审查的 Critical / Important finding 必须修复；修订后通过 `send_message` 复用原 `reviewer` 的 `conversationId` 执行 `REVIEW_PHASE: RE_REVIEW`。用户审阅不能替代独立 reviewer。

## Architectural 任务的 SDD 恢复材料

- 所有经 `brainstorming` 判定为 **Architectural** 的任务，在 Spec 和 Plan 获批并进入实施后，无论用户选择 `Inline Execution` 还是 `subagent-driven-development`，都必须按 SDD 的恢复机制维护当前 Plan 专属的本地 workspace；Inline 只决定由主代理实现，不得作为省略 ledger 或过程材料的理由，也不得因为创建 SDD workspace 自动改成子代理执行。
- 第一次实施动作前，优先运行当前 `subagent-driven-development` skill 提供的 `scripts/sdd-workspace <PLAN_FILE>` 获取 workspace，禁止手写猜测目录；workspace 必须与 Plan 一一对应，其他 Plan 的目录和旧的 `.superpowers/sdd/progress.md` 不得复用。若接手的是已经开始但缺少 workspace 的 Architectural 任务，必须在下一次代码动作前补建，并只根据 Git、当前 Review 和真实验证证据回填；无法核实的内容明确标为未知，禁止伪造完成记录。
- workspace 至少维护以下本地过程材料：
  - `progress.md`：首行严格写为 `# SDD ledger — plan: <plan file path>`；持续记录每个 Task 的 `pending / in progress / fix round / complete`、提交 SHA、Review scope 与 patch hash、验证命令和结果、未关闭 finding、residual risk、暂停原因及恢复入口。只有提交与门禁证据真实存在时才能写 `complete`。
  - 每个 Task 的有界 brief：只包含该 Task 的需求、约束、文件范围、依赖和验收，不复制整段主会话或无关 Plan 内容。
  - implementation report：记录实际改动、偏离与原因、验证证据、未验证项和交接信息。
  - review package 与 reviewer verdict 摘要：记录审查模式、范围、基准、patch hash、findings、修复轮次和最终 Gate；不得用摘要替代 reviewer 的真实结论。
- 当前会话的任务清单（Artifact 或可见清单）与 SDD ledger（`progress.md`）必须保持同步；二者冲突时先依据 Git、Review 指纹和验证输出纠正状态，不能凭记忆覆盖 ledger。
- SDD workspace 默认必须 Git ignored、untracked、unstaged，不得混入生产提交；除非用户明确要求提交这些材料。维护进度、测试数量、patch hash 或修复轮次时只更新 workspace。

## 执行方式选择不得自动降级

- 当 skill 要求在 inline execution、subagent-driven 等执行方式之间让用户选择时，在普通可见回复中说明各方式差异后，统一通过 `ask_question` 弹出选项供用户点选并等待明确选择，不得自行决定。说明差异时按 `codex-core.md`「代码审查门禁」如实写明：`Inline Execution` 仅改为由主代理直接实现，L1/L2/L3 Task 仍逐 Task 独立审查，不照搬 `writing-plans` 中“直到最后才独立审查”的文案。
- “未获 subagent 授权”只表示不得直接调用 `invoke_subagent`，不表示用户已经授权 inline execution，也不得据此自动退化为当前线程执行。
- 用户回复“继续”只表示通过当前正在等待的 review gate；除非同一条消息明确指定执行方式，否则不能把“继续”解释为选择 inline。需要选择时按「用户提问」规则通过 `ask_question` 发起选择并等待明确答复。“能合理假设就继续推进”不适用于 skill 明确要求的执行方式选择。

## Visual Companion 与用户可见输出

- `brainstorming` 涉及 UI 界面布局、多套视觉方案对比或弹窗/抽屉交互流设计时，在进入方案决策前用中文主动询问是否开启视觉伴侣（说明会打开本地浏览器页面），不照搬英文原句；可随方案概览同轮询问或用 `ask_question` 确认，不必为此单独空发一轮。经用户同意后再启动，未同意则留在聊天内继续。
- 使用任何 `superpowers` 相关流程时，凡是需要用户阅读、确认、选择或审阅的内容，都必须出现在普通可见的助手回复里；不要只藏在工具输出、中间日志或子代理消息里。
- 这包括但不限于：澄清问题、2–3 个方案比较、推荐方案、设计草案、用户 review gate、实现方式选择、执行计划摘要、关键风险和验收标准。
- 若这些内容已在前序步骤提过，等待用户输入前的最终可见回复必须用中文给出完整要点，不能只写“如上”。

## Checklist / 计划管理

- 对 skill 中明确写有 checklist、step-by-step 或 “You MUST create a task for each” 的多步骤流程，使用 Artifact（如任务清单文档）或在可见回复中建立并持续更新清单。
- 清单一次只保留一个 `in_progress`，完成一项及时更新，不要只在最后批量标记。
- 不适用的步骤在说明里写清跳过原因。

## 用户提问

- 需要用户做多选项选择时（包括需求澄清、方案取舍、偏好选择，以及 `writing-plans` 等 skill 里的执行方式选择），一律使用 Antigravity 原生 `ask_question` 工具弹出选项供点选（把推荐项放第一位并标注 `(Recommended)`），即使原 skill 模板为纯文本；方案要点或差异说明仍先写在普通可见回复中。
- 仅简单的是非题或路径/URL/数字等开放问题直接用普通文本简短提问；不因 skill 模板为纯文本就退回纯文本多选，也不在普通文本里模拟多选按钮。
- 提问发出后，需要明确答案或批准的步骤必须等待用户答复，不能把预选选项或未明确同意当作批准。
- 问题保持简短、自包含，默认一次聚焦核心问题；能根据现有信息合理决定的低风险事项直接推进，不额外打扰。

## Brainstorming 多方案规则

- `brainstorming` / `writing-plans` 需要比较 2–3 条真实技术路径时，优先并行生成候选方案。
- 使用 `invoke_subagent` 并行派发多个独立 `architect` 子代理分别产出候选方案，再由主代理横向对比并给出推荐；方案明显只有一条合理路径、或用户已经指定方向时，不强行制造多个方案。
