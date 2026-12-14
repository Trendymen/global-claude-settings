#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { isDirectExecution } from './creatorframework-root.mjs';
import { getSessionId, readStdinJson, updateSessionState } from './lib/hook-utils.mjs';
import { absolutePath, sameCanonicalPath } from './superpowers-document-review-reminder.mjs';

function identity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.agent_type !== 'reviewer') return null;
  if (typeof input.session_id !== 'string' || !input.session_id.trim()) return null;
  if (typeof input.agent_id !== 'string' || !input.agent_id.trim()) return null;
  return { sessionId: getSessionId(input), agentId: input.agent_id.trim() };
}

function isAbsoluteDocumentPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath) return false;
  if (platform === 'win32') {
    return /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(filePath);
  }
  return path.posix.isAbsolute(filePath);
}

function parseReport(message, options = {}) {
  if (typeof message !== 'string') return null;
  const platform = options.platform ?? process.platform;
  const lines = message.trim().split(/\r?\n/);
  const first = /^## Verdict: (Approved|Issues Found)$/.exec(lines[0]);
  const last = /^## 审查结果: (Approved|Issues Found)$/.exec(lines.at(-1));
  if (!first || !last || first[1] !== last[1]) return null;
  const documents = [];
  for (const line of lines.slice(1, -1)) {
    if (!line.startsWith('REVIEW_DOCUMENT: ')) continue;
    try {
      const item = JSON.parse(line.slice('REVIEW_DOCUMENT: '.length));
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      if (!['SPEC_DOCUMENT', 'PLAN_DOCUMENT'].includes(item.mode)) return null;
      if (typeof item.scope !== 'string' || !/^doc-[a-f0-9]{32}$/.test(item.scope)) return null;
      if (!isAbsoluteDocumentPath(item.path, platform)) return null;
      if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) return null;
      if (typeof item.revision !== 'string' || !/^[a-f0-9]{32}$/.test(item.revision)) return null;
      documents.push({
        ...item,
        path: absolutePath(item.path, undefined, { platform, realpath: options.realpath }),
      });
    } catch {
      return null;
    }
  }
  if (!documents.length) return null;
  if (documents.some((item) => item.mode !== documents[0].mode || item.scope !== documents[0].scope)) return null;
  return { verdict: first[1], documents };
}

function sameDocument(left, right, platform = process.platform) {
  return sameCanonicalPath(left.path, right.path, platform) &&
    left.mode === right.mode &&
    left.scope === right.scope &&
    left.sha256 === right.sha256 &&
    left.revision === right.revision;
}

function currentHash(documentPath) {
  try {
    return createHash('sha256').update(readFileSync(documentPath)).digest('hex');
  } catch {
    return null;
  }
}

/** 记录 reviewer 启动时的文档版本。 */
export function handleSubagentStart(input) {
  const info = identity(input);
  if (!info) return null;
  updateSessionState(info.sessionId, (state) => {
    const reviewers = state.documentReviewAgents && typeof state.documentReviewAgents === 'object'
      ? state.documentReviewAgents : {};
    const previous = Object.hasOwn(reviewers, info.agentId) ? reviewers[info.agentId] : {};
    const documents = Array.isArray(state.pendingStopDocReview?.documents)
      ? state.pendingStopDocReview.documents : [];
    if (!documents.length) return;
    reviewers[info.agentId] = {
      ...previous,
      agentId: info.agentId,
      agentType: 'reviewer',
      startedAt: new Date().toISOString(),
      startedDocuments: documents.map((item) => ({ ...item })),
      scopes: Array.isArray(previous.scopes) ? previous.scopes : [],
      reportHashes: Array.isArray(previous.reportHashes) ? previous.reportHashes : [],
    };
    state.documentReviewAgents = reviewers;
  });
  return null;
}

/** 核对 reviewer 的最终报告并更新待审文档。 */
export function handleSubagentStop(input, options = {}) {
  const info = identity(input);
  if (!info) return null;
  const platform = options.platform ?? process.platform;
  const readHash = typeof options.readHash === 'function' ? options.readHash : currentHash;
  const report = parseReport(input?.last_assistant_message, {
    platform,
    realpath: options.realpath,
  });
  const firstLine = typeof input.last_assistant_message === 'string'
    ? input.last_assistant_message.trim().split(/\r?\n/, 1)[0] : '';
  const codeReview = /^## (?:Spec Compliance|Code Quality): (?:PASS|FAIL)$/.test(firstLine);
  if (!report && !codeReview) return null;
  const reportHash = report ? createHash('sha256').update(input.last_assistant_message).digest('hex') : '';
  updateSessionState(info.sessionId, (state) => {
    const reviewers = state.documentReviewAgents;
    if (!reviewers || !Object.hasOwn(reviewers, info.agentId)) return;
    const reviewer = reviewers[info.agentId];
    if (reviewer?.agentType !== 'reviewer') return;
    if (!report) {
      if (!Array.isArray(reviewer.scopes) || !reviewer.scopes.length) {
        delete reviewers[info.agentId];
        if (!Object.keys(reviewers).length) delete state.documentReviewAgents;
      }
      return;
    }
    const seen = Array.isArray(reviewer.reportHashes) ? reviewer.reportHashes : [];
    if (seen.includes(reportHash)) return;
    reviewer.reportHashes = [...seen, reportHash].slice(-100);
    const started = Array.isArray(reviewer.startedDocuments) ? reviewer.startedDocuments : [];
    const previousScopes = new Set(Array.isArray(reviewer.scopes) ? reviewer.scopes : []);
    const scopes = new Set(previousScopes);
    for (const item of report.documents) {
      if (started.some((original) => sameDocument(original, item, platform))) scopes.add(item.scope);
    }
    reviewer.scopes = [...scopes];
    const pending = state.pendingStopDocReview;
    if (report.verdict !== 'Approved' || !Array.isArray(pending?.documents)) return;
    const kept = pending.documents.filter((document) => {
      const item = report.documents.find((candidate) => sameDocument(document, candidate, platform));
      if (!item || !scopes.has(item.scope) || readHash(document.path) !== document.sha256) return true;
      if (previousScopes.has(item.scope)) return false;
      return !started.some((original) => sameDocument(original, item, platform));
    });
    pending.documents = kept;
    if (!kept.length && !(Array.isArray(pending.legacyPaths) && pending.legacyPaths.length)) {
      state.pendingStopDocReview = null;
    }
    const pendingScopes = new Set(kept.map((item) => item.scope));
    for (const [agentId, agent] of Object.entries(reviewers)) {
      agent.startedDocuments = (Array.isArray(agent.startedDocuments) ? agent.startedDocuments : [])
        .filter((item) => pendingScopes.has(item.scope));
      agent.scopes = (Array.isArray(agent.scopes) ? agent.scopes : [])
        .filter((scope) => pendingScopes.has(scope));
      if (!agent.startedDocuments.length && !agent.scopes.length) delete reviewers[agentId];
    }
    if (!Object.keys(reviewers).length) delete state.documentReviewAgents;
  });
  return null;
}

if (isDirectExecution(import.meta.url)) {
  try {
    const input = readStdinJson();
    if (input?.hook_event_name === 'SubagentStart') handleSubagentStart(input);
    else if (input?.hook_event_name === 'SubagentStop') handleSubagentStop(input);
  } catch {
    // 输入或状态异常时不阻断子代理。
  }
}
