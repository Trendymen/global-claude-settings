#!/usr/bin/env node
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { isDirectExecution, isSamePath, normalizeFsPath } from './creatorframework-root.mjs';
import { getSessionId, updateSessionState, writeJson } from './lib/hook-utils.mjs';

const docPattern = /(?:^|\/)docs\/superpowers\/(specs|plans)\/.+\.md$/i;
const MODE_ORDER = ['SPEC_DOCUMENT', 'PLAN_DOCUMENT'];

function getAuditLogPath() {
  return (
    process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG ??
    path.join(homedir(), '.codex', 'logs', 'superpowers-document-review-hook.jsonl')
  );
}

function collectPaths(value, key = '', paths = []) {
  if (typeof value === 'string') {
    if (/(?:file|path|target|destination)/i.test(key)) paths.push(value);

    const patchPathPatterns = [
      /(?:^|\r?\n|\\n)\*\*\* (?:Add|Update|Delete) File:\s*(.+?)(?=\r?\n|\\n|$)/gm,
      /(?:^|\r?\n|\\n)\*\*\* Move to:\s*(.+?)(?=\r?\n|\\n|$)/gm,
    ];
    for (const pattern of patchPathPatterns) {
      let match;
      while ((match = pattern.exec(value)) !== null) paths.push(match[1]);
    }
    return paths;
  }

  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, key, paths);
  } else if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectPaths(childValue, childKey, paths);
    }
  }
  return paths;
}

function normalizePath(value) {
  return String(value).replace(/^\.\//, '').replaceAll('\\', '/');
}

function inspectDocumentReview(input) {
  const toolInput = input?.tool_input ?? input?.toolInput ?? {};
  const paths = collectPaths(toolInput).map(normalizePath);
  const documents = new Map();
  for (const filePath of paths) {
    const kind = docPattern.exec(filePath)?.[1];
    if (kind) documents.set(filePath, kind);
  }
  const modes = [];
  if ([...documents.values()].includes('specs')) modes.push('SPEC_DOCUMENT');
  if ([...documents.values()].includes('plans')) modes.push('PLAN_DOCUMENT');
  return { paths: [...documents.keys()], modes };
}

function readTranscriptFileMeta(input) {
  const raw = input?.transcript_path ?? input?.transcriptPath;
  if (typeof raw !== 'string' || !raw.trim()) {
    return { provided: false, transcriptPath: '', offset: 0 };
  }
  const normalizedPath = normalizeFsPath(raw);
  if (!normalizedPath) {
    return { provided: true, transcriptPath: '', offset: 0 };
  }
  try {
    const fileStat = statSync(normalizedPath);
    return {
      provided: true,
      transcriptPath: normalizedPath,
      offset: fileStat.isFile() && Number.isSafeInteger(fileStat.size) ? fileStat.size : 0,
    };
  } catch {
    return { provided: true, transcriptPath: normalizedPath, offset: 0 };
  }
}

// 合并去重待审文档列表并更新日志偏移，防止连续编辑覆盖先前的待审记录
function recordPendingStopDocReview(input, { paths, modes }) {
  if (modes.length === 0) return;
  const sessionId = getSessionId(input);
  const txMeta = readTranscriptFileMeta(input);

  updateSessionState(sessionId, (state) => {
    const prev =
      state.pendingStopDocReview && typeof state.pendingStopDocReview === 'object'
        ? state.pendingStopDocReview
        : null;
    const prevPaths = Array.isArray(prev?.paths) ? prev.paths : [];
    const prevModes = Array.isArray(prev?.modes) ? prev.modes : [];

    const mergedPaths = [...new Set([...prevPaths, ...paths])];
    const modeSet = new Set([...prevModes, ...modes]);
    const mergedModes = MODE_ORDER.filter((mode) => modeSet.has(mode));

    const prevTranscriptPath = typeof prev?.transcriptPath === 'string' ? prev.transcriptPath : '';
    const prevTopOffset =
      Number.isSafeInteger(prev?.transcriptOffsetAtWrite) && prev.transcriptOffsetAtWrite >= 0
        ? prev.transcriptOffsetAtWrite
        : 0;
    const prevModeOffsets =
      prev?.modeOffsets && typeof prev.modeOffsets === 'object' ? prev.modeOffsets : null;

    const transcriptOffsetAtWrite = txMeta.provided ? txMeta.offset : prevTopOffset;
    const transcriptPath = txMeta.provided ? txMeta.transcriptPath : prevTranscriptPath;
    const pathChanged = Boolean(
      txMeta.provided &&
        prevTranscriptPath &&
        txMeta.transcriptPath &&
        !isSamePath(prevTranscriptPath, txMeta.transcriptPath),
    );

    const nextModeOffsets = {};
    for (const mode of prevModes) {
      if (!MODE_ORDER.includes(mode)) continue;
      if (pathChanged) {
        nextModeOffsets[mode] = 0;
        continue;
      }
      const rawPrev = prevModeOffsets ? prevModeOffsets[mode] : prevTopOffset;
      const safePrev = Number.isSafeInteger(rawPrev) && rawPrev >= 0 ? rawPrev : 0;
      nextModeOffsets[mode] = txMeta.provided && safePrev > txMeta.offset ? 0 : safePrev;
    }

    for (const mode of modes) {
      if (!MODE_ORDER.includes(mode)) continue;
      nextModeOffsets[mode] = txMeta.provided
        ? txMeta.offset
        : nextModeOffsets[mode] ?? transcriptOffsetAtWrite;
    }

    state.pendingStopDocReview = {
      paths: mergedPaths,
      modes: mergedModes,
      updatedAt: new Date().toISOString(),
      transcriptOffsetAtWrite,
      transcriptPath,
      modeOffsets: nextModeOffsets,
    };
  });
}

/** 构造 Spec 或 Plan 编辑后的文档审查提醒文案。 */
export function buildReminder(input) {
  const { modes } = inspectDocumentReview(input);

  if (modes.length === 0) return '';

  const reviewModes = modes.map((mode) => `REVIEW_MODE: ${mode}`);

  return [
    '[Superpowers 文档审查提醒]',
    '检测到 docs/superpowers 下的 Spec 或 Plan 编辑。写入后必须派只读 reviewer 子代理审查；修复 Critical/Important 后复用同一 reviewer 做 RE_REVIEW。',
    ...reviewModes,
    '派发只携带文档路径、所需的关联 Spec/Plan 与约束；不要传主会话历史或预判结论。',
  ].join('\n');
}

/** 构造文档审查审计事件元数据。 */
export function buildAuditEvent(input) {
  const { paths, modes } = inspectDocumentReview(input);
  const event = {
    toolName: String(input?.tool_name ?? input?.toolName ?? ''),
    paths,
    modes,
    emitted: modes.length > 0,
  };
  const sessionId = input?.session_id ?? input?.sessionId ?? input?.thread_id ?? input?.threadId;
  if (sessionId) event.sessionId = String(sessionId);
  return event;
}

function appendAuditEvent(event) {
  if (!event.emitted) return;
  try {
    const auditLogPath = getAuditLogPath();
    mkdirSync(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(path.dirname(auditLogPath), 0o700);
    appendFileSync(auditLogPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
    if (process.platform !== 'win32') chmodSync(auditLogPath, 0o600);
  } catch {
    // 审计失败不能阻断正常工具调用
  }
}

/** 处理 PostToolUse 事件，登记待审状态、写审计日志并返回提醒。 */
export function handleDocumentReviewPostTool(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const inspected = inspectDocumentReview(input);
  if (inspected.modes.length === 0) return null;

  recordPendingStopDocReview(input, inspected);
  appendAuditEvent(buildAuditEvent(input));

  const systemMessage = buildReminder(input);
  return systemMessage ? { systemMessage } : null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const output = handleDocumentReviewPostTool(input);
    if (output) writeJson(output);
  } catch {
    // Hook 输入异常时静默退出，不能阻断正常工具调用
  }
}
