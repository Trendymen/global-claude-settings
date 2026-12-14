#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { isDirectExecution } from './creatorframework-root.mjs';
import { getSessionId, isFailedToolResponse, updateSessionState, writeJson } from './lib/hook-utils.mjs';

const DOC_PATTERN = /(?:^|\/)docs\/superpowers\/(specs|plans)\/.+\.md$/;
const MODE_ORDER = ['SPEC_DOCUMENT', 'PLAN_DOCUMENT'];
const nativeRealpath = realpathSync.native ?? realpathSync;

function documentMode(filePath) {
  const kind = DOC_PATTERN.exec(filePath.replaceAll('\\', '/'))?.[1];
  return kind === 'specs' ? 'SPEC_DOCUMENT' : kind === 'plans' ? 'PLAN_DOCUMENT' : '';
}

function sameCanonicalPath(left, right, platform = process.platform) {
  return platform === 'win32'
    ? String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase()
    : left === right;
}

/** 将文档路径转为规范绝对路径，缺目录时沿祖先展开。 */
export function absolutePath(filePath, cwd, { platform = process.platform, realpath } = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const base = typeof cwd === 'string' && pathApi.isAbsolute(cwd) ? cwd : process.cwd();
  const resolved = pathApi.resolve(base, filePath);
  const shouldResolveRealpath = typeof realpath === 'function' || platform === process.platform;
  if (!shouldResolveRealpath) return resolved;

  const realpathFn = typeof realpath === 'function' ? realpath : nativeRealpath;
  const tailSegments = [];
  let current = resolved;

  while (true) {
    try {
      const canonical = pathApi.resolve(realpathFn(current));
      return tailSegments.length > 0 ? pathApi.join(canonical, ...tailSegments.reverse()) : canonical;
    } catch {
      const parent = pathApi.dirname(current);
      if (parent === current) return resolved;
      tailSegments.push(pathApi.basename(current));
      current = parent;
    }
  }
}

function formatAuditRelativePath(cwd, targetPath, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const comparableCwd = platform === 'win32' ? cwd.toLowerCase() : cwd;
  const comparableTarget = platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const comparableRelative = pathApi.relative(comparableCwd, comparableTarget);
  if (
    comparableRelative === '..' ||
    comparableRelative.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(comparableRelative)
  ) {
    return '<external>';
  }
  if (platform === 'win32' && comparableRelative) {
    const expectedPrefix = comparableCwd.endsWith('\\') ? comparableCwd : `${comparableCwd}\\`;
    if (comparableTarget.startsWith(expectedPrefix)) {
      return targetPath.slice(expectedPrefix.length).split('\\').join('/');
    }
  }
  const relative = pathApi.relative(cwd, targetPath);
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) {
    return comparableRelative.split(pathApi.sep).join('/');
  }
  return relative.split(pathApi.sep).join('/');
}

function fileHash(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function fileIsMissing(filePath) {
  try {
    statSync(filePath);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function patchOperations(input) {
  if (input?.tool_name !== 'apply_patch' || typeof input?.tool_input?.command !== 'string') {
    return [];
  }
  if (isFailedToolResponse(input)) return [];
  const operations = [];
  for (const line of input.tool_input.command.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      operations.push({ kind: header[1], source: header[2].trim() });
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    const current = operations.at(-1);
    if (move && current?.kind === 'Update' && !current.target) current.target = move[1].trim();
  }
  return operations;
}

function inspectDocumentReview(input, pathOptions = {}) {
  const platform = pathOptions.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const baseCwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const writes = new Map();
  const removals = new Set();
  for (const operation of patchOperations(input)) {
    const source = absolutePath(operation.source, input.cwd, pathOptions);
    const sourceMode = documentMode(pathApi.resolve(baseCwd, operation.source));
    if ((operation.kind === 'Delete' || operation.target) && sourceMode) removals.add(source);
    if (operation.kind === 'Delete') continue;
    const destination = operation.target || operation.source;
    const mode = documentMode(pathApi.resolve(baseCwd, destination));
    if (!mode) continue;
    const resolved = absolutePath(destination, input.cwd, pathOptions);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    writes.set(key, { path: resolved, mode, sha256: fileHash(resolved) });
  }
  return { writes: [...writes.values()], removals: [...removals] };
}

function newToken() {
  return randomBytes(16).toString('hex');
}

function recordPendingStopDocReview(input, inspected) {
  if (!inspected.writes.length && !inspected.removals.length) return [];
  return updateSessionState(getSessionId(input), (state) => {
    const previous = state.pendingStopDocReview;
    const documents = Array.isArray(previous?.documents) ? [...previous.documents] : [];
    let legacyPaths = Array.isArray(previous?.legacyPaths) ? [...previous.legacyPaths] : [];
    if (!Array.isArray(previous?.documents) && Array.isArray(previous?.paths)) {
      legacyPaths.push(...previous.paths.map((item) => absolutePath(String(item), input.cwd)));
    }

    const removedList = inspected.removals.filter(fileIsMissing);
    const isRemoved = (targetPath) => removedList.some((removedPath) => sameCanonicalPath(removedPath, targetPath));
    let nextDocuments = documents.filter((item) => !isRemoved(item.path));
    legacyPaths = [...new Set(legacyPaths)].filter((item) => !isRemoved(item));

    for (const write of inspected.writes) {
      const old = nextDocuments.find((item) => sameCanonicalPath(item.path, write.path));
      const sameMode = nextDocuments.find((item) => item.mode === write.mode && item.scope);
      const scope = old?.mode === write.mode && old.scope ? old.scope : sameMode?.scope || `doc-${newToken()}`;
      nextDocuments = nextDocuments.filter((item) => !sameCanonicalPath(item.path, write.path));
      nextDocuments.push({ ...write, sha256: fileHash(write.path), scope, revision: newToken() });
      legacyPaths = legacyPaths.filter((item) => !sameCanonicalPath(item, write.path));
    }

    state.pendingStopDocReview = nextDocuments.length || legacyPaths.length
      ? { documents: nextDocuments, legacyPaths }
      : null;
    return nextDocuments;
  });
}

function reminderForDocuments(documents) {
  if (!documents.length) return '';
  const modes = MODE_ORDER.filter((mode) => documents.some((item) => item.mode === mode));
  const lines = [
    '[Superpowers 文档审查提醒]',
    '以下文档尚未通过独立 reviewer 审查。按模式分别派发，每次使用一个 REVIEW_MODE 和对应的 REVIEW_SCOPE_ID；修复后复用原 reviewer 复审。',
    ...modes.map((mode) => `REVIEW_MODE: ${mode}`),
    '要求 reviewer 独立读取每份文档并计算文件原始字节的 SHA256，不得抄用下方参考摘要。',
    '报告正文每份文档各写一行 REVIEW_DOCUMENT JSON，包含 mode、scope、path、独立计算的 sha256、revision。首行用 ## Verdict: Approved 或 ## Verdict: Issues Found，末行用相同结论的 ## 审查结果:。',
  ];
  for (const { mode, scope, path: documentPath, sha256, revision } of documents) {
    if (!sha256) {
      lines.push(`无法读取文档摘要，请检查文件后重新登记：${documentPath}`);
      continue;
    }
    lines.push(`待审版本: ${JSON.stringify({ mode, scope, path: documentPath, sha256, revision })}`);
  }
  return lines.join('\n');
}

function manualReminder(documents, missingSession) {
  const modes = MODE_ORDER.filter((mode) => documents.some((item) => item.mode === mode));
  return [
    '[Superpowers 文档审查提醒]',
    missingSession ? '缺少有效会话 ID，无法登记待审状态。' : '待审状态登记失败。',
    '请按模式手动派发独立 reviewer 审查，手动指定稳定的 REVIEW_SCOPE_ID；Hook 未登记本次版本，不能声称已由 Hook 确认。',
    '要求 reviewer 独立读取文档并计算文件原始字节的 SHA256，修复后复用原 reviewer 复审。',
    ...modes.map((mode) => `REVIEW_MODE: ${mode}`),
    ...documents.map(({ mode, path: documentPath }) => `待审文档: ${JSON.stringify({ mode, path: documentPath })}`),
  ].join('\n');
}

/** 构造文档审查提醒。 */
export function buildReminder(input) {
  const { writes } = inspectDocumentReview(input);
  if (!writes.length) return '';
  const modes = MODE_ORDER.filter((mode) => writes.some((item) => item.mode === mode));
  return ['[Superpowers 文档审查提醒]', ...modes.map((mode) => `REVIEW_MODE: ${mode}`)].join('\n');
}

/** 构造文档审查审计事件。 */
export function buildAuditEvent(input, pathOptions = {}) {
  const platform = pathOptions.platform ?? process.platform;
  const { writes } = inspectDocumentReview(input, pathOptions);
  const modes = MODE_ORDER.filter((mode) => writes.some((item) => item.mode === mode));
  const rawCwd = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd();
  const cwd = absolutePath('.', rawCwd, pathOptions);
  const event = {
    toolName: String(input?.tool_name ?? ''),
    paths: writes.map((item) => formatAuditRelativePath(cwd, item.path, platform)),
    modes,
    emitted: writes.length > 0,
  };
  if (input?.session_id) event.sessionId = String(input.session_id);
  return event;
}

function appendAuditEvent(event) {
  if (!event.emitted) return;
  try {
    const auditLogPath = process.env.CODEX_SUPERPOWERS_DOCUMENT_REVIEW_LOG ??
      path.join(homedir(), '.codex', 'logs', 'superpowers-document-review-hook.jsonl');
    mkdirSync(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(path.dirname(auditLogPath), 0o700);
    appendFileSync(auditLogPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
    if (process.platform !== 'win32') chmodSync(auditLogPath, 0o600);
  } catch {
    // 审计失败不阻断工具调用。
  }
}

/** 登记文档并返回审查提醒。 */
export function handleDocumentReviewPostTool(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const inspected = inspectDocumentReview(input);
  const missingSession = typeof input.session_id !== 'string' || !input.session_id.trim();
  const documents = missingSession ? undefined : recordPendingStopDocReview(input, inspected);
  if (!inspected.writes.length) return null;
  const registration = missingSession ? 'missing_session' : Array.isArray(documents) ? 'recorded' : 'failed';
  const additionalContext = registration === 'recorded'
    ? reminderForDocuments(documents) : manualReminder(inspected.writes, missingSession);
  const auditEvent = buildAuditEvent(input);
  auditEvent.registration = registration;
  auditEvent.emitted = Boolean(additionalContext);
  appendAuditEvent(auditEvent);
  return additionalContext
    ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }
    : null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const output = handleDocumentReviewPostTool(input);
    if (output) writeJson(output);
  } catch {
    // 输入异常时不阻断工具调用。
  }
}
