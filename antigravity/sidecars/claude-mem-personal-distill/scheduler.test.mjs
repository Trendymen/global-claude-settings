import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  computeScheduleWindow,
  evaluateDispatchNeed,
  dispatchToConversation,
  resolveInitialConversationId,
  resolveAgentApiCommand,
  parseAgentApiOutput,
  parseGetConversationResponse,
  buildConversationServiceUrl,
  extractAgentApiError,
  validateSidecarEnv,
  readJsonFile,
  readJsonSafe,
  writeJsonAtomic,
  claimSchedulerOwnership,
  checkOwnership,
  runSchedulerTick,
} from './scheduler-lib.mjs';

import {
  createAgentApiAdapters,
  createSchedulerRunner,
  isSameModulePath,
  parseNonNegativeInt,
} from './scheduler.mjs';

const DEFAULT_SCHEDULE = { hour: 22, minute: 30, utcOffsetMinutes: 480 };

test('computeScheduleWindow: 当天 22:30 前应指向前一天槽位', () => {
  const nowMs = Date.parse('2026-12-06T12:45:00+08:00');
  const win = computeScheduleWindow(nowMs, DEFAULT_SCHEDULE);
  assert.equal(win.latestSlotKey, '2026-12-05');
  assert.equal(win.latestSlotMs, Date.parse('2026-12-05T22:30:00+08:00'));
  assert.equal(win.nextSlotKey, '2026-12-06');
  assert.equal(win.nextSlotMs, Date.parse('2026-12-06T22:30:00+08:00'));
});

test('computeScheduleWindow: 恰好到达 22:30 时切换到当天槽位', () => {
  const nowMs = Date.parse('2026-12-06T22:30:00+08:00');
  const win = computeScheduleWindow(nowMs, DEFAULT_SCHEDULE);
  assert.equal(win.latestSlotKey, '2026-12-06');
  assert.equal(win.latestSlotMs, Date.parse('2026-12-06T22:30:00+08:00'));
  assert.equal(win.nextSlotKey, '2026-12-07');
  assert.equal(win.nextSlotMs, Date.parse('2026-12-07T22:30:00+08:00'));
});

test('computeScheduleWindow: 跨年和闰年边界计算准确', () => {
  const newYear = computeScheduleWindow(Date.parse('2027-01-01T00:10:00+08:00'), DEFAULT_SCHEDULE);
  assert.equal(newYear.latestSlotKey, '2026-12-31');
  assert.equal(newYear.nextSlotKey, '2027-01-01');

  const leapDay = computeScheduleWindow(Date.parse('2028-03-01T08:00:00+08:00'), DEFAULT_SCHEDULE);
  assert.equal(leapDay.latestSlotKey, '2028-02-29');
  assert.equal(leapDay.nextSlotKey, '2028-03-01');
});

test('evaluateDispatchNeed: 游标已覆盖最近槽位时不触发', () => {
  const decision = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-06T12:45:00+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: {},
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.reason, 'cursor_already_covered');
  assert.equal(decision.latestSlotKey, '2026-12-05');
});

test('evaluateDispatchNeed: 错过当天 22:30 当晚或次日打开均立即补发', () => {
  const sameNight = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-06T23:15:00+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: { lastDispatchedSlot: '2026-12-05', lastAttemptStatus: 'ok' },
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(sameNight.shouldDispatch, true);
  assert.equal(sameNight.reason, 'catch_up_missed_slot');
  assert.equal(sameNight.latestSlotKey, '2026-12-06');

  const nextMorning = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-07T09:05:00+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: { lastDispatchedSlot: '2026-12-05', lastAttemptStatus: 'ok' },
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(nextMorning.shouldDispatch, true);
  assert.equal(nextMorning.reason, 'catch_up_missed_slot');
  assert.equal(nextMorning.latestSlotKey, '2026-12-06');
});

test('evaluateDispatchNeed: 准点窗口、已投递防重与失败退避跨槽位重置', () => {
  const onTime = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-06T22:30:12+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: {},
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(onTime.shouldDispatch, true);
  assert.equal(onTime.reason, 'scheduled_slot_due');

  const alreadyDispatched = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-06T23:16:00+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: { lastDispatchedSlot: '2026-12-06', lastAttemptStatus: 'ok' },
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(alreadyDispatched.shouldDispatch, false);
  assert.equal(alreadyDispatched.reason, 'slot_already_dispatched');

  const failedAt = '2026-12-06T15:15:00.000Z';
  const failedState = {
    lastAttemptSlot: '2026-12-06',
    lastAttemptAt: failedAt,
    lastAttemptStatus: 'failed',
    consecutiveFailures: 1,
  };

  const inBackoff = evaluateDispatchNeed({
    nowMs: Date.parse(failedAt) + 10_000,
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: failedState,
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(inBackoff.shouldDispatch, false);
  assert.equal(inBackoff.reason, 'retry_backoff');
  assert.equal(inBackoff.retryAfterMs, 20_000);

  const afterBackoff = evaluateDispatchNeed({
    nowMs: Date.parse(failedAt) + 35_000,
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: failedState,
    schedule: DEFAULT_SCHEDULE,
  });
  assert.equal(afterBackoff.shouldDispatch, true);
  assert.equal(afterBackoff.reason, 'retry_after_failure');

  const exhausted = evaluateDispatchNeed({
    nowMs: Date.parse(failedAt) + 3_600_000,
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: { ...failedState, consecutiveFailures: 5 },
    schedule: DEFAULT_SCHEDULE,
    maxRetries: 5,
  });
  assert.equal(exhausted.shouldDispatch, false);
  assert.equal(exhausted.reason, 'max_retries_exhausted');

  const nextDay = evaluateDispatchNeed({
    nowMs: Date.parse('2026-12-07T22:30:05+08:00'),
    cursorUpdatedAt: '2026-12-05T14:30:27.515Z',
    state: { ...failedState, consecutiveFailures: 5 },
    schedule: DEFAULT_SCHEDULE,
    maxRetries: 5,
  });
  assert.equal(nextDay.shouldDispatch, true);
  assert.equal(nextDay.latestSlotKey, '2026-12-07');
});

test('parseGetConversationResponse: 仅 Connect code=not_found 判不存在，其他 404 与非 JSON 200 均判 error', () => {
  // 真实不存在会话
  assert.deepEqual(
    parseGetConversationResponse(404, false, '{"code":"not_found","message":"conversation not found"}'),
    { status: 'not_found' }
  );
  // 路径错误返回纯文本 404 -> 必须判 error，绝不误判 not_found
  const plain404 = parseGetConversationResponse(404, false, '404 page not found\n');
  assert.equal(plain404.status, 'error');

  // Connect 方法未实现返回 404 + code=unimplemented -> 必须判 error
  const unimpl404 = parseGetConversationResponse(404, false, '{"code":"unimplemented","message":"unknown method"}');
  assert.equal(unimpl404.status, 'error');

  // HTTP 200 但响应体非有效 JSON 对象 -> 必须判 error
  assert.equal(parseGetConversationResponse(200, true, 'not-json').status, 'error');
  assert.equal(parseGetConversationResponse(200, true, '[]').status, 'error');
  assert.equal(parseGetConversationResponse(200, true, 'null').status, 'error');

  // 正常空闲 / 运行中 / 已归档
  assert.deepEqual(
    parseGetConversationResponse(
      200,
      true,
      JSON.stringify({ annotations: { archived: true }, state: { runState: 'RUN_STATE_IDLE' } })
    ),
    { status: 'ok', archived: true, runState: 'RUN_STATE_IDLE' }
  );
  assert.deepEqual(
    parseGetConversationResponse(
      200,
      true,
      JSON.stringify({ annotations: { title: 'x' }, state: { runState: 'RUN_STATE_RUNNING' } })
    ),
    { status: 'ok', archived: false, runState: 'RUN_STATE_RUNNING' }
  );
});

test('buildConversationServiceUrl & extractAgentApiError & validateSidecarEnv', () => {
  assert.equal(
    buildConversationServiceUrl('localhost:19118', 'GetConversation'),
    'http://localhost:19118/product.v1.ConversationService/GetConversation'
  );
  assert.equal(
    buildConversationServiceUrl('https://127.0.0.1:9000/', 'GetConversation'),
    'https://127.0.0.1:9000/product.v1.ConversationService/GetConversation'
  );

  // 即使 error 文案以 Unexpected 开头，也应准确提取
  assert.equal(
    extractAgentApiError({ stdout: '{"response":{},"error":"Unexpected token limit"}' }),
    'Unexpected token limit'
  );
  assert.equal(
    extractAgentApiError({ stdout: 'not json', stderr: '{"error":"sidecar auth failed"}' }),
    'sidecar auth failed'
  );
  assert.equal(
    extractAgentApiError({ stderr: 'plain failure', message: 'fallback' }),
    'plain failure'
  );

  assert.deepEqual(validateSidecarEnv({}), {
    ok: false,
    missing: ['ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
  });
  assert.deepEqual(
    validateSidecarEnv({ ANTIGRAVITY_LS_ADDRESS: 'localhost:1', ANTIGRAVITY_CSRF_TOKEN: 'tok' }),
    { ok: true, missing: [] }
  );
});

test('dispatchToConversation: 无会话首建、复用空闲、跳过运行中、归档重建、瞬态错误不新建、支持 not_found/NotFound 回退', async () => {
  // 0. 无初始会话 ID 时跳过 getConversation/sendMessage，直接首次新建会话
  let precheckCalls = 0;
  let sendCalls = 0;
  const firstCreate = await dispatchToConversation({
    conversationId: '',
    prompt: 'hello',
    model: 'gemini-4-neon-xhigh',
    title: 'Claude Mem 个人偏好提炼',
    getConversation: async () => {
      precheckCalls++;
      return { status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' };
    },
    sendMessage: async () => {
      sendCalls++;
    },
    createConversation: async () => ({ conversationId: 'conv-first' }),
  });
  assert.equal(firstCreate.status, 'dispatched');
  assert.equal(firstCreate.action, 'new_conversation');
  assert.equal(firstCreate.conversationId, 'conv-first');
  assert.equal(precheckCalls, 0);
  assert.equal(sendCalls, 0);

  const sent = [];
  const idle = await dispatchToConversation({
    conversationId: 'conv-1',
    prompt: 'hello',
    model: 'gemini-4-neon-xhigh',
    title: 'Claude Mem 个人偏好提炼',
    getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
    sendMessage: async (id, prompt, opts) => {
      sent.push({ id, prompt, opts });
    },
    createConversation: async () => {
      throw new Error('should not create');
    },
  });
  assert.equal(idle.status, 'dispatched');
  assert.equal(idle.action, 'send_message');
  assert.equal(sent.length, 1);

  const running = await dispatchToConversation({
    conversationId: 'conv-1',
    prompt: 'hello',
    model: 'gemini-4-neon-xhigh',
    title: 'Claude Mem 个人偏好提炼',
    getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_RUNNING' }),
    sendMessage: async () => {
      throw new Error('should not send');
    },
    createConversation: async () => {
      throw new Error('should not create');
    },
  });
  assert.equal(running.status, 'deferred');

  // 已归档会话直接新建会话而不向旧会话发送消息
  const archived = await dispatchToConversation({
    conversationId: 'conv-archived',
    prompt: 'hello',
    model: 'gemini-4-neon-xhigh',
    title: 'Claude Mem 个人偏好提炼',
    getConversation: async () => ({ status: 'ok', archived: true, runState: 'RUN_STATE_IDLE' }),
    sendMessage: async () => {
      throw new Error('should not send to archived conversation');
    },
    createConversation: async () => ({ conversationId: 'conv-recreated' }),
  });
  assert.equal(archived.status, 'dispatched');
  assert.equal(archived.action, 'new_conversation');
  assert.equal(archived.conversationId, 'conv-recreated');

  // 预检返回 error（含非 not_found 的 404）-> 先试 sendMessage，瞬态报错不新建会话
  let createdOnTransient = false;
  await assert.rejects(
    () =>
      dispatchToConversation({
        conversationId: 'conv-1',
        prompt: 'hello',
        model: 'gemini-4-neon-xhigh',
        title: 'Claude Mem 个人偏好提炼',
        getConversation: async () => ({ status: 'error', error: 'HTTP 404' }),
        sendMessage: async () => {
          throw new Error('connection refused');
        },
        createConversation: async () => {
          createdOnTransient = true;
          return { conversationId: 'conv-dup' };
        },
      }),
    /connection refused/
  );
  assert.equal(createdOnTransient, false);

  // sendMessage 报下划线 not_found 或驼峰 NotFound 时正确回退新建
  for (const errText of ['code=not_found', 'rpc error: NotFound']) {
    const res = await dispatchToConversation({
      conversationId: 'conv-gone',
      prompt: 'hello',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      getConversation: async () => ({ status: 'error', error: 'precheck down' }),
      sendMessage: async () => {
        throw new Error(errText);
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
    });
    assert.equal(res.status, 'dispatched');
    assert.equal(res.action, 'new_conversation');
    assert.equal(res.conversationId, 'conv-new');
  }
});

test('readJsonFile & writeJsonAtomic: 区分 missing/corrupt/io_error 并对 EPERM/EBUSY 退避重试', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-io-'));
  try {
    const missingPath = path.join(tmpDir, 'missing.json');
    assert.equal((await readJsonFile(missingPath)).status, 'missing');

    const corruptPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{bad', 'utf8');
    assert.equal((await readJsonFile(corruptPath)).status, 'corrupt');

    // 模拟前 2 次 EBUSY，第 3 次成功
    let readAttempts = 0;
    const retriedRead = await readJsonFile(missingPath, {
      retryDelaysMs: [1, 1],
      readFileFn: () => {
        readAttempts++;
        if (readAttempts < 3) {
          const e = new Error('busy');
          e.code = 'EBUSY';
          throw e;
        }
        return '{"ok":true}';
      },
    });
    assert.equal(retriedRead.status, 'ok');
    assert.deepEqual(retriedRead.value, { ok: true });
    assert.equal(readAttempts, 3);

    // 持续 EPERM 返回 io_error
    const permErr = await readJsonFile(missingPath, {
      retryDelaysMs: [1, 1],
      readFileFn: () => {
        const e = new Error('locked');
        e.code = 'EPERM';
        throw e;
      },
    });
    assert.equal(permErr.status, 'io_error');
    assert.equal(permErr.code, 'EPERM');

    // writeJsonAtomic 遇 2 次 EPERM 后退避重试成功
    const targetPath = path.join(tmpDir, 'out.json');
    let renameAttempts = 0;
    await writeJsonAtomic(
      targetPath,
      { saved: 1 },
      {
        retryDelaysMs: [1, 1, 1],
        renameFn: (src, dst) => {
          renameAttempts++;
          if (renameAttempts < 3) {
            const e = new Error('locked');
            e.code = 'EPERM';
            throw e;
          }
          fs.renameSync(src, dst);
        },
      }
    );
    assert.equal(renameAttempts, 3);
    assert.deepEqual(readJsonSafe(targetPath), { saved: 1 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSchedulerTick: 投递成功后落盘失败绝不反转为 failed，也不覆盖新会话 ID', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-savefail-'));
  try {
    const statePath = path.join(tmpDir, 'scheduler-state.json');
    const cursorPath = path.join(tmpDir, 'personal-distill-cursor.json');
    const lockPath = path.join(tmpDir, 'dispatch.lock');

    await writeJsonAtomic(statePath, {
      conversationId: 'conv-old',
      lastDispatchedSlot: '2026-12-05',
      lastAttemptStatus: 'ok',
    });
    await writeJsonAtomic(cursorPath, { updatedAt: '2026-12-05T14:30:27.515Z' });

    const res = await runSchedulerTick({
      nowMs: Date.parse('2026-12-07T09:00:00+08:00'),
      statePath,
      cursorPath,
      lockPath,
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-old',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: true, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        throw new Error('should create');
      },
      createConversation: async () => ({ conversationId: 'conv-brand-new' }),
      writeStateFn: async () => {
        const e = new Error('disk locked');
        e.code = 'EPERM';
        throw e;
      },
      logger: () => {},
    });

    assert.equal(res.outcome, 'dispatched');
    assert.equal(res.statePersisted, false);
    assert.equal(res.conversationId, 'conv-brand-new');
    assert.equal(res.dispatchedState.lastDispatchedSlot, '2026-12-06');
    assert.equal(res.dispatchedState.conversationId, 'conv-brand-new');

    // 磁盘原文件未被覆写为 failed
    const onDisk = readJsonSafe(statePath);
    assert.equal(onDisk.lastAttemptStatus, 'ok');
    assert.equal(onDisk.conversationId, 'conv-old');

    // 使用 memoryFallbackState 进行下一轮检查 -> 绝不重复发
    let extraCalls = 0;
    const nextTick = await runSchedulerTick({
      nowMs: Date.parse('2026-12-07T09:00:30+08:00'),
      statePath,
      cursorPath,
      lockPath,
      memoryFallbackState: res.dispatchedState,
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-old',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        extraCalls++;
      },
      createConversation: async () => {
        extraCalls++;
        return { conversationId: 'conv-dup' };
      },
      logger: () => {},
    });
    assert.equal(nextTick.outcome, 'skipped');
    assert.equal(nextTick.reason, 'slot_already_dispatched');
    assert.equal(extraCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSchedulerTick: state/cursor/owner 瞬态 IO 错误采用 fail-closed 跳过本轮', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-failclosed-'));
  try {
    const statePath = path.join(tmpDir, 'scheduler-state.json');
    const cursorPath = path.join(tmpDir, 'personal-distill-cursor.json');
    const lockPath = path.join(tmpDir, 'dispatch.lock');
    const ownerPath = path.join(tmpDir, 'scheduler-owner.json');

    let dispatched = 0;
    const makeEpermReader = (failPath) => async (p) => {
      if (p === failPath) {
        return { status: 'io_error', code: 'EPERM', error: new Error('locked') };
      }
      return readJsonFile(p);
    };

    const base = {
      nowMs: Date.parse('2026-12-07T09:00:00+08:00'),
      statePath,
      cursorPath,
      lockPath,
      ownerPath,
      instanceId: 'inst-1',
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-1',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        dispatched++;
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    };

    const rOwner = await runSchedulerTick({ ...base, readJsonFn: makeEpermReader(ownerPath) });
    assert.equal(rOwner.outcome, 'skipped');
    assert.equal(rOwner.reason, 'owner_io_error');

    const rState = await runSchedulerTick({ ...base, readJsonFn: makeEpermReader(statePath) });
    assert.equal(rState.outcome, 'skipped');
    assert.equal(rState.reason, 'state_io_error');

    const rCursor = await runSchedulerTick({ ...base, readJsonFn: makeEpermReader(cursorPath) });
    assert.equal(rCursor.outcome, 'skipped');
    assert.equal(rCursor.reason, 'cursor_io_error');

    assert.equal(dispatched, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSchedulerTick: 慢调用超时失败按失败结束时刻起算退避，且首次失败不固化回退 conversationId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-slowfail-'));
  try {
    const statePath = path.join(tmpDir, 'scheduler-state.json');
    const cursorPath = path.join(tmpDir, 'personal-distill-cursor.json');
    const lockPath = path.join(tmpDir, 'dispatch.lock');

    await writeJsonAtomic(cursorPath, { updatedAt: '2026-12-05T14:30:27.515Z' });

    let fakeClock = Date.parse('2026-12-07T09:00:00+08:00');
    const failRes = await runSchedulerTick({
      clock: () => fakeClock,
      statePath,
      cursorPath,
      lockPath,
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-fallback',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        // 模拟调用耗时 30 秒后超时失败
        fakeClock += 30_000;
        throw new Error('ETIMEDOUT');
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    });

    assert.equal(failRes.outcome, 'failed');
    const saved = readJsonSafe(statePath);
    // lastAttemptAt 应为 09:00:30 而非 09:00:00
    assert.equal(saved.lastAttemptAt, new Date(Date.parse('2026-12-07T09:00:30+08:00')).toISOString());
    // 首次失败不应固化 fallbackConversationId
    assert.equal(saved.conversationId, undefined);

    // 失败后 10 秒（09:00:40）必须仍在 30 秒退避期内
    fakeClock += 10_000;
    const backoffRes = await runSchedulerTick({
      clock: () => fakeClock,
      statePath,
      cursorPath,
      lockPath,
      envConversationId: 'conv-env-override',
      fallbackConversationId: 'conv-fallback',
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {},
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    });
    assert.equal(backoffRes.outcome, 'skipped');
    assert.equal(backoffRes.reason, 'retry_backoff');
    assert.equal(backoffRes.retryAfterMs, 20_000);

    // 退避期满后，envConversationId 生效且不被先前失败屏蔽
    fakeClock += 25_000;
    const sentTo = [];
    const retryRes = await runSchedulerTick({
      clock: () => fakeClock,
      statePath,
      cursorPath,
      lockPath,
      envConversationId: 'conv-env-override',
      fallbackConversationId: 'conv-fallback',
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async (id) => {
        sentTo.push(id);
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    });
    assert.equal(retryRes.outcome, 'dispatched');
    assert.deepEqual(sentTo, ['conv-env-override']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveInitialConversationId & resolveAgentApiCommand & parseAgentApiOutput', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-helpers-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, '20261205_015657_aaa.json'),
      JSON.stringify({ payload: { newConversation: { conversationId: 'conv-old' } } })
    );
    fs.writeFileSync(
      path.join(tmpDir, '20261205_223011_bbb.json'),
      JSON.stringify({ payload: { sendMessage: { recipientId: 'conv-latest' } } })
    );
    assert.equal(
      resolveInitialConversationId({
        stateConversationId: '',
        envConversationId: '',
        eventsDir: tmpDir,
        fallbackConversationId: 'conv-fallback',
      }),
      'conv-latest'
    );

    // 未设置 fallback 且无历史状态/事件时应返回空串
    assert.equal(
      resolveInitialConversationId({
        stateConversationId: '',
        envConversationId: '',
        eventsDir: path.join(tmpDir, 'missing-events'),
        fallbackConversationId: '',
      }),
      ''
    );

    const batPath = path.join(tmpDir, 'agentapi.bat');
    fs.writeFileSync(batPath, '@echo off\r\n"C:\\Real\\language_server.exe" agentapi %*\r\n');
    assert.deepEqual(resolveAgentApiCommand({}, { batPath, platform: 'win32' }), {
      file: 'C:\\Real\\language_server.exe',
      prefixArgs: ['agentapi'],
    });

    // 向后兼容：仅传 { batPath } 不传 platform 时仍走 .bat 解析
    assert.deepEqual(resolveAgentApiCommand({}, { batPath }), {
      file: 'C:\\Real\\language_server.exe',
      prefixArgs: ['agentapi'],
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // darwin 下未传 batPath 时优先命中 posixBinPath / appDataDir/bin/agentapi，缺失则回退 'agentapi'
  assert.deepEqual(
    resolveAgentApiCommand(
      {},
      {
        platform: 'darwin',
        posixBinPath: '/opt/antigravity/bin/agentapi',
        existsSync: (target) => target === '/opt/antigravity/bin/agentapi',
      }
    ),
    {
      file: '/opt/antigravity/bin/agentapi',
      prefixArgs: [],
    }
  );
  assert.deepEqual(
    resolveAgentApiCommand(
      { ANTIGRAVITY_APP_DATA_DIR: '/tmp/ag-data' },
      {
        platform: 'darwin',
        existsSync: (target) => target === '/tmp/ag-data/bin/agentapi',
      }
    ),
    {
      file: '/tmp/ag-data/bin/agentapi',
      prefixArgs: [],
    }
  );
  assert.deepEqual(
    resolveAgentApiCommand(
      { ANTIGRAVITY_APP_DATA_DIR: '/tmp/ag-data' },
      {
        platform: 'darwin',
        existsSync: () => false,
      }
    ),
    {
      file: 'agentapi',
      prefixArgs: [],
    }
  );

  assert.throws(
    () => parseAgentApiOutput('{"response":{},"error":"--as-user can only be used by a sidecar"}'),
    /--as-user can only be used by a sidecar/
  );
});

test('ownership fencing 与过期锁回收集成验证', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-owner-lock-'));
  try {
    const ownerPath = path.join(tmpDir, 'scheduler-owner.json');
    const statePath = path.join(tmpDir, 'scheduler-state.json');
    const cursorPath = path.join(tmpDir, 'personal-distill-cursor.json');
    const lockPath = path.join(tmpDir, 'dispatch.lock');

    await writeJsonAtomic(cursorPath, { updatedAt: '2026-12-05T14:30:27.515Z' });

    await claimSchedulerOwnership(ownerPath, 'inst-old', Date.parse('2026-12-07T08:00:00+08:00'));
    assert.equal(await checkOwnership(ownerPath, 'inst-old'), 'owner');

    await claimSchedulerOwnership(ownerPath, 'inst-new', Date.parse('2026-12-07T09:00:00+08:00'));
    assert.equal(await checkOwnership(ownerPath, 'inst-old'), 'superseded');
    assert.equal(await checkOwnership(ownerPath, 'inst-new'), 'owner');

    // 旧实例调用 runSchedulerTick 必须返回 superseded 且不投递
    let dispatched = 0;
    const oldRes = await runSchedulerTick({
      nowMs: Date.parse('2026-12-07T09:00:05+08:00'),
      statePath,
      cursorPath,
      lockPath,
      ownerPath,
      instanceId: 'inst-old',
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-1',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        dispatched++;
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    });
    assert.equal(oldRes.outcome, 'superseded');
    assert.equal(dispatched, 0);

    // 过期锁自动回收
    const nowMs = Date.parse('2026-12-07T09:00:05+08:00');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999, token: 'stale', acquiredAtMs: nowMs - 180_000 })
    );
    const newRes = await runSchedulerTick({
      nowMs,
      statePath,
      cursorPath,
      lockPath,
      ownerPath,
      instanceId: 'inst-new',
      prompt: 'test',
      model: 'gemini-4-neon-xhigh',
      title: 'Claude Mem 个人偏好提炼',
      fallbackConversationId: 'conv-1',
      schedule: DEFAULT_SCHEDULE,
      getConversation: async () => ({ status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' }),
      sendMessage: async () => {
        dispatched++;
      },
      createConversation: async () => ({ conversationId: 'conv-new' }),
      logger: () => {},
    });
    assert.equal(newRes.outcome, 'dispatched');
    assert.equal(dispatched, 1);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scheduler.mjs 适配层: createAgentApiAdapters 参数拼装、错误解析与 GetConversation 封装', async () => {
  const execCalls = [];
  const fetchCalls = [];

  const adapters = createAgentApiAdapters({
    env: {
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\app\\language_server.exe',
      ANTIGRAVITY_LS_ADDRESS: 'localhost:19118',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-tok',
    },
    execFileFn: async (file, args) => {
      execCalls.push({ file, args });
      if (args.includes('new-conversation')) {
        return { stdout: '{"response":{"newConversation":{"conversationId":"conv-created"}}}' };
      }
      return { stdout: '{"response":{"sendMessage":{"recipientId":"conv-1"}}}' };
    },
    fetchFn: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ annotations: { archived: false }, state: { runState: 'RUN_STATE_IDLE' } }),
      };
    },
  });

  const inspect = await adapters.getConversation('conv-1');
  assert.deepEqual(inspect, { status: 'ok', archived: false, runState: 'RUN_STATE_IDLE' });
  assert.equal(fetchCalls[0].url, 'http://localhost:19118/product.v1.ConversationService/GetConversation');
  assert.equal(fetchCalls[0].init.headers['x-antigravity-csrf-token'], 'secret-tok');

  await adapters.sendMessage('conv-1', '多行\n中文内容', { model: 'gemini-4-neon-xhigh' });
  assert.deepEqual(execCalls[0], {
    file: 'C:\\app\\language_server.exe',
    args: [
      'agentapi',
      'send-message',
      '--as-user',
      '--model=gemini-4-neon-xhigh',
      '--',
      'conv-1',
      '多行\n中文内容',
    ],
  });

  const created = await adapters.createConversation('prompt-body', {
    model: 'gemini-4-neon-xhigh',
    title: 'Claude Mem 个人偏好提炼',
  });
  assert.deepEqual(created, { conversationId: 'conv-created' });
  assert.deepEqual(execCalls[1].args, [
    'agentapi',
    'new-conversation',
    '--model=gemini-4-neon-xhigh',
    '--title=Claude Mem 个人偏好提炼',
    '--',
    'prompt-body',
  ]);
});

test('scheduler.mjs 入口运行器: superseded 触发退出、owner_io_error 暂缓、deferred 日志去重与内存状态补写', async () => {
  const logs = [];
  const exits = [];
  const persistAttempts = [];

  let ownerMode = 'io_error';
  let tickMode = 'deferred';

  const runner = createSchedulerRunner({
    instanceId: 'inst-a',
    checkOwnershipFn: async () => ownerMode,
    runTickFn: async ({ memoryFallbackState }) => {
      if (tickMode === 'deferred') {
        return { outcome: 'deferred', reason: 'conversation_running', slotKey: '2026-12-06', nextSlotMs: 0 };
      }
      if (tickMode === 'dispatched_unpersisted') {
        return {
          outcome: 'dispatched',
          statePersisted: false,
          dispatchedState: { lastDispatchedSlot: '2026-12-06', conversationId: 'conv-new' },
          slotKey: '2026-12-06',
          nextSlotMs: 0,
        };
      }
      return {
        outcome: 'skipped',
        reason: memoryFallbackState?.lastDispatchedSlot === '2026-12-06' ? 'slot_already_dispatched' : 'other',
        slotKey: '2026-12-06',
        nextSlotMs: 0,
      };
    },
    persistFallbackStateFn: async (s) => {
      persistAttempts.push(s);
    },
    logger: (m) => logs.push(m),
    onExit: (code, reason) => exits.push({ code, reason }),
  });

  // 1. owner_io_error -> 既不退出也不投递
  await runner.runStep();
  assert.equal(exits.length, 0);

  // 2. 连续两次 deferred -> 日志去重，只打一次
  ownerMode = 'owner';
  tickMode = 'deferred';
  await runner.runStep();
  await runner.runStep();
  const deferredLogs = logs.filter((l) => l.includes('conversation_running'));
  assert.equal(deferredLogs.length, 1);

  // 3. 投递成功但未落盘 -> 缓存 memoryFallbackState，下一轮自动补落盘
  tickMode = 'dispatched_unpersisted';
  await runner.runStep();
  tickMode = 'check_cached';
  await runner.runStep();
  assert.equal(persistAttempts.length, 1);
  assert.equal(persistAttempts[0].conversationId, 'conv-new');

  // 4. 被新实例接管 -> 调用 onExit(0)
  ownerMode = 'superseded';
  await runner.runStep();
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 0);

  assert.equal(parseNonNegativeInt('0', 5000), 0);
  assert.equal(parseNonNegativeInt('invalid', 5000), 5000);
  assert.equal(
    isSameModulePath(
      'c:\\users\\alice\\.gemini\\config\\sidecars\\claude-mem-personal-distill\\scheduler.mjs',
      'C:\\Users\\alice\\.gemini\\config\\sidecars\\claude-mem-personal-distill\\scheduler.mjs',
      'win32'
    ),
    true
  );
  assert.equal(
    isSameModulePath(
      'c:\\mock-home\\alice\\.gemini\\config\\sidecars\\claude-mem-personal-distill\\scheduler.mjs',
      'C:/mock-home/alice/.gemini/config/sidecars/claude-mem-personal-distill/scheduler.mjs',
      'win32'
    ),
    true
  );
  assert.equal(isSameModulePath('/tmp/Scheduler.mjs', '/tmp/scheduler.mjs', 'darwin'), false);
  assert.equal(isSameModulePath('/opt/sidecar/sub/../scheduler.mjs', '/opt/sidecar/scheduler.mjs', 'darwin'), true);
});
