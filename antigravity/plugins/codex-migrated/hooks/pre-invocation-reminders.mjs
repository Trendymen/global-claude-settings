#!/usr/bin/env node
import {
  buildConstraintPersistReminder,
  evaluateCompactionGuard,
  extractUserRequestText,
} from './lib/compaction-guard.mjs';
import {
  getCreatorFrameworkRoot,
  getGitInfo,
  isDirectExecution,
  normalizeFsPath,
  readConversationState,
  readStdinJson,
  resolveCandidateCwds,
  sha256,
  writeConversationState,
  writeJson,
} from './lib/hook-utils.mjs';

const EXCLUDED_PROMPT_RE =
  /^(?:(?:请|帮我)\s*)?(?:解释|介绍|比较|对比|什么是|为什么|如何使用|怎么用|停止|取消|暂停|不用|不要|别|what\b|why\b|explain\b|compare\b)/i;

const SUPERPOWERS_ROUTES = [
  [
    /AGENTS\.md|CLAUDE\.md|全局规则|(?:codex|全局|现有|入口).{0,16}\bhooks?\b|\bhooks?\b.{0,12}(?:提醒|配置|规则)|writing-for-agents/i,
    '规则与 Agent 文档参考 writing-for-agents，并做 shuorenhua minimal 自查；分工与约束以全局规则为准。',
  ],
  [
    /executing-plans|subagent-driven-development|writing-plans/i,
    '沿用已选 Superpowers 流程、已批准设计和当前计划；复用已确认信息，正式审查走用户级 requesting-code-review。',
  ],
  [
    /grill-with-docs|\bgrilling\b|domain-modeling|领域模型|领域术语|术语表/i,
    '领域梳理参考 domain-modeling；深入访谈、文档写入和 setup 按用户已选工作流执行，复用已确认信息。',
  ],
  [
    /排查|调试|报错|故障|修复|\bbug\b|debug/i,
    '技术故障先用 Superpowers systematic-debugging 查因，再按项目规则修复与验证。',
  ],
  [
    /codebase-design|improve-codebase-architecture|屎山|重构|架构|职责|耦合|refactor|architecture/i,
    '架构与职责设计参考 codebase-design；完整扫描使用用户点名的 improve-codebase-architecture。先核对证据，修改仍走既有设计批准流程。',
  ],
  [
    /审查|复审|\breview\b/i,
    '正式审查使用用户级 requesting-code-review，沿用现有 reviewer contract，不重复启动插件内审查流程。',
  ],
  [
    /新增|增加|添加|开发|实现|修改|调整|完善|加(?:一个|个).*?(?:功能|组件|按钮|开关|入口)|\b(?:implement|build|add)\b/i,
    '若涉及功能、组件或行为变更，按 Superpowers brainstorming 判断范围并复用已有批准；纯说明和只读工作不进入实施流程。',
  ],
];

export function buildSuperpowersReminder(rawPrompt) {
  const prompt = extractUserRequestText(rawPrompt);
  if (!prompt) return '';
  const withoutQuotes = prompt.replace(/\[引用:[^\]]*\]/g, ' ').trim();
  const checkTarget = withoutQuotes || prompt;
  if (EXCLUDED_PROMPT_RE.test(checkTarget)) return '';
  const route = SUPERPOWERS_ROUTES.find(([pattern]) => pattern.test(checkTarget));
  return route ? `[技能分流提醒] ${route[1]}` : '';
}

function buildAgentsReminderText(gitInfo) {
  const cfRoot = getCreatorFrameworkRoot();
  const parts = [
    gitInfo.isCreatorFramework ? '[CreatorFramework AGENTS 兜底提醒]' : '[项目 AGENTS 提醒]',
    gitInfo.hasLocalAgents
      ? `当前 worktree 根为 ${gitInfo.worktreeRoot}；动手前先读取 <当前 worktree 根>/AGENTS.local.md，再读取 <当前 worktree 根>/AGENTS.md。`
      : `当前目录属于 ${cfRoot} 项目（未挂载 .agents/hooks.json）；动手前先读取 <当前 worktree 根>/AGENTS.local.md（如存在），再读取 <当前 worktree 根>/AGENTS.md。`,
    'AGENTS.local.md 优先级高于 AGENTS.md；冲突时以 AGENTS.local.md 为准。',
  ];

  if (gitInfo.isCreatorFramework) {
    parts.push('改代码或审查前必读：docs/ai/rules/{project,coding,resource-paths}.md。');
  }

  parts.push(
    '修改或审查文件前，沿当前 worktree 根到目标文件所在目录逐级查找并读取尚未加载的 AGENTS.md；审查包必须列出覆盖全部待审查文件的适用规则路径。收到提醒不能代替实际读取。',
  );

  return parts.join(' ');
}

function buildDocReviewText(docReview) {
  const modes = Array.isArray(docReview?.modes) ? docReview.modes : [];
  if (modes.length === 0) return '';
  const paths = Array.isArray(docReview?.paths) ? docReview.paths : [];
  const lines = [
    '[Superpowers 文档审查提醒]',
    '检测到 docs/superpowers 下的 Spec 或 Plan 编辑。写入后必须派只读 reviewer 子代理审查；修复 Critical/Important 后复用同一 reviewer 做 RE_REVIEW。',
    ...modes.map((mode) => `REVIEW_MODE: ${mode}`),
  ];
  if (paths.length > 0) {
    lines.push(`涉及文档: ${paths.join(', ')}`);
  }
  lines.push('派发只携带文档路径、所需关联 Spec/Plan 与约束；不要传主会话历史或预判结论。');
  return lines.join('\n');
}

function buildPreferNodeText(preferNode) {
  const reason = typeof preferNode?.reason === 'string' ? preferNode.reason : '';
  if (!reason) return '';
  return `[脚本语言优先级] ${reason}。按全局规则，CLI 内联脚本与落盘脚本默认优先 Node ESM JS（node --input-type=module、.mjs 或 type=module 的 .js）；必要时升级为 npm 工程。例外仅限：用户明确指定 Python、当前是在成熟 Python 项目内扩展、或任务强依赖 Python 生态。若例外不成立，请改用 Node；若坚持 Python，请在回复中简述命中的例外。`;
}

export function handlePreInvocation(input) {
  if (!input || typeof input !== 'object') return {};

  const conversationId = input.conversationId ?? 'default';
  const state = readConversationState(conversationId);
  let dirty = false;
  const messages = [];

  // 0. 压缩感知与防失忆原文重注（每次新 CHECKPOINT 仅注入 1 次）
  const compaction = evaluateCompactionGuard(input, state);
  if (compaction.dirty) dirty = true;
  if (compaction.message) messages.push(compaction.message);

  // 1. Superpowers 技能分流提醒与高信号会话约束持久化提醒（按 conversationId + hash(lastUserInput) 去重）
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';
  const trimmedPrompt = lastUserInput.trim();
  if (trimmedPrompt) {
    const promptHash = sha256(trimmedPrompt);
    if (state.lastSuperpowersPromptHash !== promptHash) {
      state.lastSuperpowersPromptHash = promptHash;
      dirty = true;
      const spReminder = buildSuperpowersReminder(trimmedPrompt);
      if (spReminder) messages.push(spReminder);
    }
    if (state.lastConstraintReminderPromptHash !== promptHash) {
      state.lastConstraintReminderPromptHash = promptHash;
      dirty = true;
      const constraintReminder = buildConstraintPersistReminder(
        trimmedPrompt,
        input.artifactDirectoryPath,
      );
      if (constraintReminder) messages.push(constraintReminder);
    }
  }

  // 2. 通用本地 AGENTS 提醒（项目已有 .agents/hooks.json 时由项目原生钩子负责，全局跳过避免重复）
  const candidateCwds = resolveCandidateCwds(input);
  for (const dir of candidateCwds) {
    const gitInfo = getGitInfo(dir);
    if (gitInfo.hasWorkspaceHooks) {
      break;
    }
    if (gitInfo.isCreatorFramework || gitInfo.hasLocalAgents) {
      const repoKey = gitInfo.worktreeRoot || normalizeFsPath(dir);
      const remindedRoots = Array.isArray(state.remindedAgentRoots)
        ? state.remindedAgentRoots
        : [];
      if (repoKey && !remindedRoots.includes(repoKey)) {
        state.remindedAgentRoots = [...remindedRoots, repoKey];
        dirty = true;
        messages.push(buildAgentsReminderText(gitInfo));
      }
      break;
    }
  }

  // 3. 消费全局 PostToolUse / PreToolUse 写入的待办提醒
  if (state.pendingReminders && typeof state.pendingReminders === 'object') {
    const pending = state.pendingReminders;

    if (pending.docReview) {
      const text = buildDocReviewText(pending.docReview);
      if (text) messages.push(text);
      delete pending.docReview;
      dirty = true;
    }

    if (pending.preferNode) {
      const text = buildPreferNodeText(pending.preferNode);
      if (text) messages.push(text);
      delete pending.preferNode;
      dirty = true;
    }
  }

  if (dirty) {
    writeConversationState(conversationId, state);
  }

  if (messages.length === 0) return {};

  return {
    injectSteps: messages.map((systemMessage) => ({
      systemMessage: { systemMessage },
    })),
  };
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    writeJson(handlePreInvocation(input));
  } catch {
    writeJson({});
  }
}
