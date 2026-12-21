---
trigger: always_on
---

# Superpowers、Matt 工作流与交互规则（迁移并适配自 Codex）

## Matt 与 Superpowers 分工

- **流程唯一归属与只读边界**：同一任务只用一套实施流程，默认由 Superpowers 管理设计批准、Spec、Plan 与执行（用户另选完整流程时说明归属，不并行启动两套）；只读架构调查、候选报告或缺少 `CONTEXT.md` / `CONTEXT-MAP.md` / ADR 不自动进入 Spec/Plan 实施流程，需实际重组职责或改消费者接口时再交由 `brainstorming` 判断规模。
- **技能按需触发与边界复用**：架构评估按需用 `codebase-design`（`{{HOME}}/.agents/skills/codebase-design/SKILL.md`；点名 `improve-codebase-architecture` 时先完整扫描给有证据的候选再走设计批准）；`grill-with-docs`、`grilling`、`domain-modeling`、`setup-matt-pocock-skills` 仅在用户明确选择或已选入口依赖时触发，普通问答不进入深入访谈或初始化；未知事实/方案设计沿用 `explorer`/`architect` 路由；复用已确认的需求、边界与取舍，调查候选、认可分析结论与批准实施分别记录、不互相替代。
- **指令编写与缓存边界**：编写或调整 `AGENTS.md`、skill 等 Agent 指令时，用 `writing-for-agents` 检查信息组织与触发边界，用 `shuorenhua` 做 minimal 自查；不改第三方插件缓存实现个人偏好。
- **产物边界与操作授权**：正式 Spec/Plan 沿用项目目录与审查门禁；`CONTEXT.md` 只记领域术语、ADR 只记长期决策，不重复承载需求、进度或审查状态；正式审查统一使用用户级 `requesting-code-review`（Matt 异味检查仅作补充）；测试、worktree、生成文件、提交与外发均按当前任务授权执行（安装 Matt 技能不等于执行 setup 或授权写文档/发工单）。

## Superpowers 特殊偏好

- 用户明确要求不使用 worktree 时，覆盖 Superpowers（`executing-plans` / `using-git-worktrees`）的隔离工作区要求，直接在当前工作区完成其余审阅、实现与验证步骤。仅用户随后再次明确要求，或当前任务确实只能在隔离工作区安全完成时才重新进入 worktree 流程（后者先说明原因）。

## Superpowers 触发边界

- 每个新对话或用户启动独立新任务时，先按上述分工做 skill 匹配；进入 Superpowers 流程时再使用 `using-superpowers`，仅调用适用技能。
- `brainstorming` 仅用于创建功能/组件、增加能力或改变行为；普通问答、状态汇报、只读调查不进入它，技术故障先走 `systematic-debugging`。具体工作规模与设计文档形态遵循当前上游 `brainstorming` 流程。

## Superpowers Spec / Plan 审查门禁

- 写入或修订 `docs/superpowers/specs/*.md` 后立即派 `reviewer` 执行 `REVIEW_MODE: SPEC_DOCUMENT`（替代上游 `brainstorming` 的 `builder check`），未获 `Approved` 禁止进入 `writing-plans` 或写对应 Plan；写入或修订 `docs/superpowers/plans/*.md` 后立即派 `REVIEW_MODE: PLAN_DOCUMENT`，未获 `Approved` 禁止进入 `subagent-driven-development`、`executing-plans` 或实现阶段。
- Critical / Important finding 必须修复；修订后优先通过 `send_message` 复用原 `reviewer` 的 `conversationId` 执行 `REVIEW_PHASE: RE_REVIEW`，`reviewer` 在完成所选 mode 后一次性输出正式报告。用户审阅不能替代独立 reviewer。

## 执行方式选择不得自动降级

- skill 要求在 `Subagent-driven` 与 `Native`（Inline）之间选择时，在可见回复说明差异后用 `ask_question` 等待明确选择，不得自行决定；说明 `Native` 时按 `codex-core.md`「代码审查门禁」如实写明：仅改为由主代理直接实现，L1/L2/L3 Task 仍逐 Task 独立审查（覆盖 `writing-plans` 中“直到最后才独立审查”的文案）。
- 未获 subagent 授权只表示不得调用 `invoke_subagent`，不得据此退化为 `Native`（Inline）。用户回复“继续”只表示通过当前 review gate，除非同条消息明确指定，否则不代表选择 `Native`（Inline），须用 `ask_question` 等待明确答复（“能合理假设就继续推进”不适用于执行方式选择）。

## Visual Companion 与用户可见输出

- `brainstorming` 触发视觉伴侣询问时，用中文询问并说明会打开本地浏览器页面；经用户同意后再启动，否则留在聊天内继续。何时询问及是否单独发消息遵循当前上游 `brainstorming` 流程。
- 使用任何 `superpowers` 流程时，须用户阅读、确认、选择或审阅的内容（澄清问题、2–3 个方案比较、推荐方案、设计草案、用户 review gate、实现方式选择、执行计划摘要、关键风险与验收标准）必须出现在普通可见回复中，不得藏在工具输出、中间日志或子代理消息里。
- 上述内容即使前序步骤提过，等待用户输入前的最终可见回复仍须用中文给出完整要点，不能只写“如上”。

## Checklist / 计划管理

- 多步骤或 skill 要求清单时使用 `update_steps` 或 Artifact 维护进度，同时只保留一个 `in_progress` 并及时更新，不适用项写清跳过原因。
