#!/usr/bin/env node
/**
 * 增量采集 claude-mem.db 中的跨会话用户提问、摘要与关键观察，
 * 供 Antigravity 定时自动化任务提炼跨项目通用偏好写入 personal。
 *
 * 用法：
 *   node collect-personal-distill.mjs --stage [--dry-run]
 *   node collect-personal-distill.mjs --commit
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HOME = os.homedir();
const DATA_DIR = path.join(HOME, '.claude-mem');
const DB_PATH = path.join(DATA_DIR, 'claude-mem.db');
const STATE_DIR = path.join(DATA_DIR, 'state');
const CURSOR_PATH = path.join(STATE_DIR, 'personal-distill-cursor.json');
const STAGING_PATH = path.join(STATE_DIR, 'personal-distill-batch.json');
const CONTEXT_CACHE_DIR = path.join(STATE_DIR, 'context-cache');

const SELF_MARKERS = ['[CLAUDE_MEM_PERSONAL_DISTILL]', '[ENGRAM_AUTO_CONSOLIDATE]'];
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_NEW_PROMPTS = 100;
const MAX_LOOKBACK_PROMPTS = 120;
const MAX_NEW_SUMMARIES = 25;
const MAX_NEW_OBS = 35;
const MAX_TEXT_CHARS = 360;

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  }
}

function clip(text, max = MAX_TEXT_CHARS) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function isSelfNoise(text) {
  if (!text) return true;
  const s = String(text);
  return SELF_MARKERS.some((m) => s.includes(m));
}

function loadCursor() {
  const raw = readJson(CURSOR_PATH, null);
  return {
    lastPromptId: Number(raw?.lastPromptId) || 0,
    lastSummaryId: Number(raw?.lastSummaryId) || 0,
    lastObservationId: Number(raw?.lastObservationId) || 0,
    lastPersonalObservationId: Number(raw?.lastPersonalObservationId) || 0,
    promotedHistory: Array.isArray(raw?.promotedHistory) ? raw.promotedHistory : [],
    deletedTombstones: Array.isArray(raw?.deletedTombstones) ? raw.deletedTombstones : [],
    pendingStage: raw?.pendingStage ?? null,
    updatedAt: raw?.updatedAt ?? null,
  };
}

function openReadOnlyDb() {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`claude-mem database not found: ${DB_PATH}`);
  }
  return new DatabaseSync(DB_PATH, { readOnly: true });
}

function runStage(dryRun) {
  const cursor = loadCursor();
  const db = openReadOnlyDb();

  try {
    const maxIds = {
      promptId: db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM user_prompts').get().m,
      summaryId: db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM session_summaries').get().m,
      observationId: db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM observations').get().m,
      personalId: db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM observations WHERE project = 'personal'").get().m,
    };

    const existingPersonal = db
      .prepare(
        "SELECT id, title, narrative, created_at FROM observations WHERE project = 'personal' ORDER BY id DESC"
      )
      .all()
      .map((r) => ({
        id: r.id,
        title: clip(r.title, 120),
        narrative: clip(r.narrative, 360),
        createdAt: r.created_at,
      }));

    const existingPersonalIdSet = new Set(existingPersonal.map((r) => r.id));
    const tombstoneMap = new Map(cursor.deletedTombstones.map((t) => [t.id, t]));
    for (const item of cursor.promotedHistory) {
      if (!existingPersonalIdSet.has(item.id) && !tombstoneMap.has(item.id)) {
        tombstoneMap.set(item.id, {
          id: item.id,
          title: item.title,
          detectedDeletedAt: new Date().toISOString(),
        });
      }
    }
    const deletedTombstones = [...tombstoneMap.values()].slice(-50);

    const rawNewPrompts = db
      .prepare(
        `SELECT p.id, p.content_session_id, p.prompt_number, p.prompt_text, p.created_at, p.created_at_epoch,
                COALESCE(s.project, 'unknown') AS project
         FROM user_prompts p
         LEFT JOIN sdk_sessions s ON s.id = p.session_db_id
         WHERE p.id > ?
         ORDER BY p.id ASC
         LIMIT ?`
      )
      .all(cursor.lastPromptId, MAX_NEW_PROMPTS);

    const newPrompts = rawNewPrompts
      .filter((r) => !isSelfNoise(r.prompt_text))
      .map((r) => ({
        id: r.id,
        sessionId: r.content_session_id,
        project: r.project,
        promptNumber: r.prompt_number,
        text: clip(r.prompt_text, MAX_TEXT_CHARS),
        createdAt: r.created_at,
      }));

    const rawNewSummaries = db
      .prepare(
        `SELECT id, memory_session_id, project, request, learned, completed, notes, created_at
         FROM session_summaries
         WHERE id > ? AND project != 'personal'
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(cursor.lastSummaryId, MAX_NEW_SUMMARIES);

    const newSummaries = rawNewSummaries
      .filter((r) => !isSelfNoise(r.request))
      .map((r) => ({
        id: r.id,
        memorySessionId: r.memory_session_id,
        project: r.project,
        request: clip(r.request, 200),
        learned: clip(r.learned, 300),
        notes: clip(r.notes, 240),
        createdAt: r.created_at,
      }));

    const rawNewObs = db
      .prepare(
        `SELECT id, memory_session_id, project, type, title, narrative, created_at
         FROM observations
         WHERE id > ? AND project != 'personal' AND type IN ('decision', 'discovery', 'bugfix', 'change')
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(cursor.lastObservationId, MAX_NEW_OBS);

    const newObservations = rawNewObs
      .reverse()
      .filter((r) => !isSelfNoise(r.title) && !isSelfNoise(r.narrative))
      .map((r) => ({
        id: r.id,
        memorySessionId: r.memory_session_id,
        project: r.project,
        type: r.type,
        title: clip(r.title, 100),
        narrative: clip(r.narrative, 140),
        createdAt: r.created_at,
      }));

    const lookbackEpoch = Date.now() - LOOKBACK_MS;
    const rawLookbackPrompts = db
      .prepare(
        `SELECT p.id, p.content_session_id, p.prompt_text, p.created_at,
                COALESCE(s.project, 'unknown') AS project
         FROM user_prompts p
         LEFT JOIN sdk_sessions s ON s.id = p.session_db_id
         WHERE p.created_at_epoch >= ?
         ORDER BY p.id DESC
         LIMIT ?`
      )
      .all(lookbackEpoch, MAX_LOOKBACK_PROMPTS);

    const lookbackPrompts = rawLookbackPrompts
      .reverse()
      .filter((r) => !isSelfNoise(r.prompt_text))
      .map((r) => ({
        id: r.id,
        sessionId: r.content_session_id,
        project: r.project,
        text: clip(r.prompt_text, 300),
        createdAt: r.created_at,
      }));

    const hasChanges =
      newPrompts.length > 0 || newSummaries.length > 0 || newObservations.length > 0;

    const batch = {
      generatedAt: new Date().toISOString(),
      hasChanges,
      counts: {
        newPrompts: newPrompts.length,
        newSummaries: newSummaries.length,
        newObservations: newObservations.length,
        lookbackPrompts: lookbackPrompts.length,
        existingPersonal: existingPersonal.length,
        deletedTombstones: deletedTombstones.length,
      },
      existingPersonal,
      deletedTombstones,
      newPrompts,
      newSummaries,
      newObservations,
      lookbackPrompts14d: lookbackPrompts,
    };

    if (!dryRun) {
      writeJson(STAGING_PATH, batch);
      cursor.deletedTombstones = deletedTombstones;
      cursor.pendingStage = {
        stagedAt: batch.generatedAt,
        nextPromptId: maxIds.promptId,
        nextSummaryId: maxIds.summaryId,
        nextObservationId: maxIds.observationId,
        personalIdBeforeRun: maxIds.personalId,
      };
      writeJson(CURSOR_PATH, cursor);
    }

    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          dryRun,
          hasChanges,
          stagingFile: STAGING_PATH,
          counts: batch.counts,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    db.close();
  }
}

function clearContextCacheIfNeeded() {
  if (!fs.existsSync(CONTEXT_CACHE_DIR)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(CONTEXT_CACHE_DIR)) {
    if (/^[0-9a-f]{64}\.json$/.test(name)) {
      try {
        fs.unlinkSync(path.join(CONTEXT_CACHE_DIR, name));
        removed++;
      } catch {
        // ignore race
      }
    }
  }
  return removed;
}

function runCommit() {
  const cursor = loadCursor();
  const pending = cursor.pendingStage;
  if (!pending) {
    process.stdout.write(JSON.stringify({ ok: true, committed: false, reason: 'no_pending_stage' }) + '\n');
    return;
  }

  const db = openReadOnlyDb();
  let newlyPromoted = [];
  let maxPersonalId = pending.personalIdBeforeRun || cursor.lastPersonalObservationId || 0;
  try {
    newlyPromoted = db
      .prepare(
        "SELECT id, title, created_at FROM observations WHERE project = 'personal' AND id > ? ORDER BY id ASC"
      )
      .all(maxPersonalId)
      .map((r) => ({ id: r.id, title: clip(r.title, 120), promotedAt: r.created_at }));
    maxPersonalId = db
      .prepare("SELECT COALESCE(MAX(id), 0) AS m FROM observations WHERE project = 'personal'")
      .get().m;
  } finally {
    db.close();
  }

  const historyMap = new Map(cursor.promotedHistory.map((h) => [h.id, h]));
  for (const item of newlyPromoted) {
    historyMap.set(item.id, item);
  }

  let cacheCleared = 0;
  if (newlyPromoted.length > 0) {
    cacheCleared = clearContextCacheIfNeeded();
  }

  const nextCursor = {
    lastPromptId: pending.nextPromptId,
    lastSummaryId: pending.nextSummaryId,
    lastObservationId: pending.nextObservationId,
    lastPersonalObservationId: maxPersonalId,
    promotedHistory: [...historyMap.values()].slice(-200),
    deletedTombstones: cursor.deletedTombstones,
    pendingStage: null,
    updatedAt: new Date().toISOString(),
  };
  writeJson(CURSOR_PATH, nextCursor);

  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        committed: true,
        newlyPromotedCount: newlyPromoted.length,
        newlyPromoted,
        cacheCleared,
        cursor: {
          lastPromptId: nextCursor.lastPromptId,
          lastSummaryId: nextCursor.lastSummaryId,
          lastObservationId: nextCursor.lastObservationId,
        },
      },
      null,
      2
    ) + '\n'
  );
}

const args = new Set(process.argv.slice(2));
if (args.has('--stage')) {
  runStage(args.has('--dry-run'));
} else if (args.has('--commit')) {
  runCommit();
} else {
  process.stderr.write('Usage: collect-personal-distill.mjs --stage [--dry-run] | --commit\n');
  process.exit(1);
}
