---
name: requesting-code-review
description: 实现任务、重大功能或合并候选需要有界代码审查、修复后复审，或需要留下书面审查结论时使用。
---

# 请求代码审查（Requesting Code Review）

用本地的审查策略，不走内置插件的审查副本。审查证据必须限定范围；主会话历史永远不作为 reviewer 的输入。

本次上游同步基线：`obra/superpowers v7.0.2 @22f0b463e7a5e579904dd6211a520321035526f7`。

## 选择审查门禁

1. **L0**——单文件、机械、低风险的改动，不涉及公共 API、共享数据、网络、异步、安全、构建或资源路径：由主线程完成结构化审查。
2. **L1**——达不到 L0，但同时满足以下条件的低风险任务：无正式 Spec/Plan 且需求简洁明确；改动不超过 5 个文件且不超过 150 行（或跨多文件的同质机械修复，如批量补参数、统一样式/音效）；不改动对外公共 API/契约、共享数据结构、网络协议、持久化、核心构建/发布主链或安全边界（常规 UI 异步、单点工具脚本兼容修复等不改契约的小改动归入 L1）。派一个 `reviewer`，用 `COMBINED_REVIEW`。
3. **L2/L3**——带正式 Spec/Plan 的 Architectural Task、整分支终审，以及超出 L1 规模或触碰上述高危契约边界的其余实现任务：分别派独立的 `SPEC_COMPLIANCE` 和 `CODE_QUALITY` 两个 reviewer。

上述逐 Task 门禁同时适用于 Inline Execution 与 SDD，覆盖 `executing-plans` 的 `no reviewer per task` 与 `writing-plans` 的 `Native` 选项描述；选择 Inline Execution 仅代表由主线程直接实现，不跳过 L1/L2/L3 的逐 Task 独立审查。

L1/L2/L3 先读 [code-reviewer.md](code-reviewer.md) 和 [reviewer contract](references/reviewer-contract.md)。`INITIAL` 审查派全新的独立只读 `reviewer`，`RE_REVIEW` 复用原 reviewer 会话；两端的具体派发与复用方式见 code-reviewer.md「Mode 选择」。审查包只能包含当前 Task 的 brief、绑定约束、scoped diff/review package、必要实现报告与验证证据；严禁传入主会话历史、无关 Task、完整 Plan 或预判 verdict。

## 修复循环

先修完所有 Critical 和 Important finding 再继续。L1/L2/L3 的修复发回原 reviewer 会话，mode 不变，带上 `REVIEW_PHASE: RE_REVIEW`、完整的 `PRIOR_FINDINGS`、限定范围的 `FIX_DIFF` 和真实 `VERIFICATION_EVIDENCE`。只允许 `COMBINED_REVIEW -> CODE_QUALITY` 这一种升级，升级时另派一个 `SPEC_COMPLIANCE` reviewer。

SDD（subagent-driven-development）及其他插件流程的 scoped re-review 同样受本门禁与 reviewer contract 约束：不派通用代理，改用 `reviewer` 角色并优先复用原 reviewer 会话（原会话不可达时才新派 `reviewer` 并在审查包注明 `RE_REVIEW`）；忽略 `re-review-prompt.md` 的 model 选择要求，模型与 reasoning effort 继承主线程。派发保留 findings 清单、`fix diff`、`fix report`，并补齐 contract 三件套 header（`REVIEW_MODE` 不变、`REVIEW_PHASE: RE_REVIEW`、`REVIEW_SCOPE_ID` 不变）；每条 finding 的 `ADDRESSED | NOT ADDRESSED` 裁定并入 Findings 正文，`fix diff` 的新破坏记为新 finding，最终输出保持 contract 的 `PASS | FAIL` 与「审查结果」双位置格式。主线程从 Findings 中提取逐条处理状态维护 SDD ledger；5 轮上限与 break 规则适用于单个实现 Task。

标有 `plan-mandated` 或与 Plan 正文要求冲突的 finding，由主线程以 Spec 为准先作裁定并记入账本，再决定修复或保留；不得因 Plan 明文要求而直接忽略，也不得无裁定记录就派发违背 Plan 的修改。

整分支终审的修复循环适用于 Inline Execution 和 SDD，覆盖插件的默认返修上限。每轮修复全部待修 finding 并运行相关验证，再按原 `REVIEW_MODE` 将本节要求的复审材料交回对应的原 reviewer 会话，执行有界 `RE_REVIEW`。复审仍有 Critical 或 Important finding 时，保留 `FAIL` 并继续下一轮，同时处理复审中新发现的阻塞问题。所有必需的终审均为 `PASS` 后才可合并。已有审查账本时，逐轮记录 finding 的处理结论、验证结果和复审结果。

L0 在主线程审查里记下需求核对、改动路径、验证证据和 residual risk，再继续。

## 排除项裁定

主线程在继续当前 Task 或合并前，必须逐项裁定 reviewer 的 `Declined to judge`：纳入当前 Task、另行处理，或接受排除，并记录理由与必要验证。纳入当前 Task 后更新有界审查包，把该项并入 `PRIOR_FINDINGS`，按原 `REVIEW_MODE` 交原 reviewer 会话复审；复审材料与 mode 升级限制沿用「修复循环」。
