#!/usr/bin/env node
import {
  buildConstraintPersistReminder,
  evaluateCompactionGuard,
  extractUserRequestText,
  sanitizeRecordedUserPrompts,
} from './lib/compaction-guard.mjs';
import {
  getConversationId,
  getCreatorFrameworkRoot,
  getGitInfo,
  isDirectExecution,
  normalizeFsPath,
  readConversationState,
  readStdinJson,
  resolveCandidateCwds,
  sha256,
  updateConversationState,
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

function buildChromeDevtoolsTimeoutText(reminder) {
  if (!reminder || typeof reminder !== 'object') return '';
  const serverName = String(reminder.serverName ?? 'chrome-devtools').trim() || 'chrome-devtools';
  const toolName = String(reminder.toolName ?? '').trim();
  const targetLabel = toolName ? `${serverName}（${toolName}）` : serverName;
  return [
    '[Chrome 远程调试超时提醒]',
    `检测到 ${targetLabel} 连接浏览器超时。若当前会话具备可用的计算机使用工具与对应系统辅助功能权限，可按以下护栏自动处理：`,
    '1. 先检查 Chrome 当前系统对话框，核验静态文本确为远程调试连接授权完整提示语（如「要允许远程调试吗？」或 Allow remote debugging），严禁操作无关弹窗；确认是滞留旧弹窗后，优先在后台不抢前台模式下点击「取消」/「拒绝」（Cancel / Deny）或关闭清理（无法区分来源时交由用户手动处理）；',
    '2. 紧接着再次调用 chrome-devtools（如 list_pages）；仅在宿主支持安全并行观察时同步轮询新弹窗（间隔约 1.5s，最多 8–10 次或总计 ≤ 15s），核验提示语匹配后优先在后台模式下点击「允许」（或 Allow），连接建立或超时即停止，不留后台任务；',
    '若无可用计算机使用工具、缺少辅助功能权限、Chrome 未开启 chrome://inspect/#remote-debugging、文案不匹配、不支持并行观察或超时失败，立即停止自动操作并提示用户在 Chrome 手动点击「允许」。',
  ].join('\n');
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

// 在锁外完成耗时只读探测（git、transcript 和约束文件读取），缩窄持锁临界区
function precomputePreInvocationData(input, prefetchedState) {
  const draftState =
    prefetchedState?.compactionGuard && typeof prefetchedState.compactionGuard === 'object'
      ? { compactionGuard: { ...prefetchedState.compactionGuard } }
      : {};
  const compaction = evaluateCompactionGuard(input, draftState);
  const compactionDraft = {
    message: compaction.message,
    dirty: compaction.dirty,
    nextGuard: draftState.compactionGuard ?? null,
  };

  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';
  const trimmedPrompt = lastUserInput.trim();
  const promptHash = trimmedPrompt ? sha256(trimmedPrompt) : '';
  const spReminder = trimmedPrompt ? buildSuperpowersReminder(trimmedPrompt) : '';
  const constraintReminder = trimmedPrompt
    ? buildConstraintPersistReminder(trimmedPrompt, input.artifactDirectoryPath)
    : '';

  let agentsCandidate = null;
  const candidateCwds = resolveCandidateCwds(input);
  for (const dir of candidateCwds) {
    const gitInfo = getGitInfo(dir);
    if (gitInfo.hasWorkspaceHooks) {
      break;
    }
    if (gitInfo.isCreatorFramework || gitInfo.hasLocalAgents) {
      const repoKey = gitInfo.worktreeRoot || normalizeFsPath(dir);
      if (repoKey) {
        agentsCandidate = {
          repoKey,
          text: buildAgentsReminderText(gitInfo),
        };
      }
      break;
    }
  }

  return {
    compactionDraft,
    promptHash,
    spReminder,
    constraintReminder,
    agentsCandidate,
  };
}

// 锁内仅做纯内存去重与状态合并，不运行子进程或大文件扫描
function mergePreInvocationState(state, precomputed) {
  const messages = [];
  sanitizeRecordedUserPrompts(state);

  // 0. 压缩感知与防失忆重要指令重注（核对同路径且未原地截断/重写后去重）
  const { compactionDraft } = precomputed;
  if (compactionDraft.nextGuard) {
    const currentGuard =
      state.compactionGuard && typeof state.compactionGuard === 'object' ? state.compactionGuard : null;
    const sameTranscript = Boolean(
      currentGuard?.transcriptPath && currentGuard.transcriptPath === compactionDraft.nextGuard.transcriptPath,
    );
    const sameUnresetFile =
      sameTranscript &&
      currentGuard.headHash === compactionDraft.nextGuard.headHash &&
      (currentGuard.lastSize ?? 0) <= (compactionDraft.nextGuard.lastSize ?? 0);
    const currentInjected = Number.isInteger(currentGuard?.lastInjectedCheckpointCount)
      ? currentGuard.lastInjectedCheckpointCount
      : 0;
    const nextInjected = Number.isInteger(compactionDraft.nextGuard.lastInjectedCheckpointCount)
      ? compactionDraft.nextGuard.lastInjectedCheckpointCount
      : 0;
    const alreadyInjected = sameUnresetFile && nextInjected > 0 && currentInjected >= nextInjected;

    if (!alreadyInjected) {
      if (compactionDraft.message) {
        messages.push(compactionDraft.message);
        state.compactionGuard = compactionDraft.nextGuard;
      } else if (
        compactionDraft.dirty &&
        (!sameUnresetFile || (currentGuard?.lastSize ?? -1) <= (compactionDraft.nextGuard.lastSize ?? 0))
      ) {
        state.compactionGuard = {
          ...compactionDraft.nextGuard,
          lastInjectedCheckpointCount: sameUnresetFile ? Math.max(currentInjected, nextInjected) : nextInjected,
        };
      }
    }
  }

  // 1. Superpowers 技能分流提醒与高信号会话约束持久化提醒（按 conversationId + promptHash 去重）
  if (precomputed.promptHash) {
    if (state.lastSuperpowersPromptHash !== precomputed.promptHash) {
      state.lastSuperpowersPromptHash = precomputed.promptHash;
      if (precomputed.spReminder) messages.push(precomputed.spReminder);
    }
    if (state.lastConstraintReminderPromptHash !== precomputed.promptHash) {
      state.lastConstraintReminderPromptHash = precomputed.promptHash;
      if (precomputed.constraintReminder) messages.push(precomputed.constraintReminder);
    }
  }

  // 2. 通用本地 AGENTS 提醒去重
  if (precomputed.agentsCandidate) {
    const remindedRoots = Array.isArray(state.remindedAgentRoots) ? state.remindedAgentRoots : [];
    if (!remindedRoots.includes(precomputed.agentsCandidate.repoKey)) {
      state.remindedAgentRoots = [...remindedRoots, precomputed.agentsCandidate.repoKey];
      messages.push(precomputed.agentsCandidate.text);
    }
  }

  // 3. 消费全局 PostToolUse 写入的待办提醒
  if (state.pendingReminders && typeof state.pendingReminders === 'object') {
    const pending = state.pendingReminders;

    if (pending.docReview) {
      const text = buildDocReviewText(pending.docReview);
      if (text) messages.push(text);
      delete pending.docReview;
    }

    if (pending.chromeDevtoolsTimeout) {
      const text = buildChromeDevtoolsTimeoutText(pending.chromeDevtoolsTimeout);
      if (text) messages.push(text);
      delete pending.chromeDevtoolsTimeout;
    }

    if ('preferNode' in pending) {
      delete pending.preferNode;
    }
  }

  return messages;
}

export function handlePreInvocation(input, options = {}) {
  if (!input || typeof input !== 'object') return {};

  const conversationId = getConversationId(input);
  const prefetchedState = readConversationState(conversationId);
  const precomputed = precomputePreInvocationData(input, prefetchedState);

  let computedMessages;
  const lockedMessages = updateConversationState(
    conversationId,
    (state) => {
      computedMessages = mergePreInvocationState(state, precomputed);
      return computedMessages;
    },
    options.lockOptions,
  );

  let messages = lockedMessages ?? computedMessages;
  if (!messages) {
    // 锁竞争未进入回调时，读取磁盘已有状态副本只读去重，绝不拿空状态重放历史提醒
    const fallbackState = readConversationState(conversationId);
    messages = mergePreInvocationState(fallbackState, precomputed);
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
