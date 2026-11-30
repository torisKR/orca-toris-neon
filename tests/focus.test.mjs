import test from 'node:test';
import assert from 'node:assert/strict';
import { createFocus, FOCUS_KEY, FOCUS_MS } from '../src/focus.mjs';
import { createPreviewModel } from '../tools/preview.mjs';
import { ORCA_LIMITS } from '../src/store.mjs';

const START = Date.parse('2026-11-28T14:45:00Z'); // 23:45 in Seoul
function fixture() {
  let now = START, nextTimer = 0, stored, fail = false, writes = 0, reads = 0;
  const timers = new Map(), notifications = [], views = [];
  const create = () => createFocus({
    storage: {
      get(key) { assert.equal(key, FOCUS_KEY); reads++; return structuredClone(stored); },
      async set(key, value) {
        assert.equal(key, FOCUS_KEY);
        await Promise.resolve();
        if (fail) throw Error('store unavailable');
        stored = structuredClone(value);
        writes++;
      },
    },
    now: () => now,
    setTimer(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    publish: (view) => views.push(view),
    notify: (goal) => notifications.push(goal),
  });
  return {
    create, notifications, views, timers,
    advance(ms) { now += ms; },
    fail(value) { fail = value; },
    fire() {
      for (const [id, timer] of timers) {
        if (timer.at <= now) { timers.delete(id); timer.callback(); }
      }
    },
    counts: () => ({ writes, reads }),
    stored: () => stored,
  };
}
const update = (focus, action, view, input = {}) => focus.update({ action, id: view.session?.id, revision: view.revision, ...input });
const start = async (focus, input = {}) => update(focus, 'start', await focus.snapshot(), { goal: '오류 원인 하나 찾기', ...input });

test('starts one 30-minute deadline, expires once and records the result independently in Seoul', async () => {
  const env = fixture(), focus = env.create();
  await assert.rejects(start(focus, { goal: '   ' }), { code: 'invalid_params' });
  const initial = await start(focus);
  assert.equal(initial.day, '2026-11-28');
  assert.equal(initial.session.deadlineAt, START + FOCUS_MS);
  assert.equal(initial.session.link, null);
  assert.equal(env.timers.size, 1);
  env.advance(FOCUS_MS - 1);
  assert.equal((await focus.snapshot()).session.status, 'running');
  assert.deepEqual(env.counts(), { reads: 1, writes: 1 });
  env.advance(1);
  env.fire();
  const ended = await focus.snapshot();
  assert.equal(ended.session.status, 'review');
  assert.equal(ended.session.endedAt, START + FOCUS_MS);
  assert.equal(ended.session.reason, 'elapsed');
  assert.deepEqual(ended.history, []);
  assert.deepEqual(env.notifications, [initial.session.goal]);
  assert.equal(env.views.at(-1).revision, ended.revision);
  await assert.rejects(update(focus, 'start', ended, { goal: '다른 목표' }), { code: 'conflict' });
  const recorded = await update(focus, 'record', ended, { result: 'continue', note: '결제 로그 확인' });
  assert.equal(recorded.history.length, 1);
  assert.equal(recorded.history[0].day, '2026-11-29');
  assert.equal(recorded.history[0].elapsedMs, FOCUS_MS);
  assert.equal(recorded.history[0].result, 'continue');
  assert.equal(recorded.history[0].id, initial.session.id);
  await assert.rejects(update(focus, 'record', ended, { result: 'achieved' }), { code: 'conflict' });
  assert.deepEqual((await focus.snapshot()).history, recorded.history);
  assert.equal(env.notifications.length, 1);
  await focus.dispose();
});

test('pauses across restarts, resumes with the saved remainder and records only timer elapsed', async () => {
  const env = fixture();
  let focus = env.create();
  const active = await start(focus);
  env.advance(3 * 60_000);
  const paused = await update(focus, 'pause', active);
  assert.equal(paused.session.remainingMs, FOCUS_MS - 3 * 60_000);
  assert.equal(paused.session.deadlineAt, null);
  assert.equal(env.timers.size, 0);
  await focus.dispose();
  env.advance(3 * FOCUS_MS);
  focus = env.create();
  const restored = await focus.snapshot();
  assert.deepEqual(restored.session, paused.session);
  const resumed = await update(focus, 'resume', restored);
  assert.equal(resumed.session.deadlineAt, START + 4 * FOCUS_MS);
  env.advance(17_000);
  const ended = await update(focus, 'finish', resumed);
  assert.equal(ended.session.reason, 'manual');
  const saved = await update(focus, 'record', ended, { result: 'achieved', note: '원인 찾음' });
  assert.equal(saved.history[0].elapsedMs, 197_000);
  assert.equal(saved.history[0].result, 'achieved');
  assert.equal(env.notifications.length, 0);
  await focus.dispose();
});

test('restores a running deadline and recovers missed expiration without repeating it', async () => {
  const env = fixture();
  let focus = env.create();
  const active = await start(focus);
  await focus.dispose();
  assert.equal(env.timers.size, 0);
  env.advance(60_000);
  focus = env.create();
  assert.deepEqual((await focus.snapshot()).session, active.session);
  assert.equal([...env.timers.values()][0].at, START + FOCUS_MS);
  await focus.dispose();
  env.advance(2 * FOCUS_MS);
  focus = env.create();
  const [first, second] = await Promise.all([focus.snapshot(), focus.snapshot()]);
  assert.equal(first.session.endedAt, START + FOCUS_MS);
  assert.equal(first.session.status, 'review');
  assert.deepEqual(first, second);
  assert.equal(env.notifications.length, 1);
  await focus.dispose();
  focus = env.create();
  assert.deepEqual(await focus.snapshot(), first);
  assert.equal(env.notifications.length, 1);
  assert.equal(env.stored().revision, 2);
  await focus.dispose();
});

test('serializes simultaneous starts and finishes, preserving the preceding linked record when continued', async () => {
  const env = fixture(), focus = env.create();
  const initial = await focus.snapshot();
  const link = { kind: 'run', id: 'auto-app-1', label: 'Auto App 결과' };
  const both = await Promise.allSettled([update(focus, 'start', initial, { goal: '검토', link }), update(focus, 'start', initial, { goal: '중복 시작' })]);
  assert.deepEqual(both.map((x) => x.status), ['fulfilled', 'rejected']);
  const active = both[0].value;
  const finishes = await Promise.allSettled([update(focus, 'finish', active), update(focus, 'finish', active)]);
  assert.deepEqual(finishes.map((x) => x.status), ['fulfilled', 'rejected']);
  const saved = await update(focus, 'record', finishes[0].value, { result: 'continue', note: '수정 요청 보내기' });
  assert.equal(saved.session, null);
  const continued = await update(focus, 'continue', saved, { id: saved.continuation.id });
  assert.equal(continued.session.goal, active.session.goal);
  assert.equal(continued.session.carry, '수정 요청 보내기');
  assert.deepEqual(continued.session.link, link);
  assert.notEqual(continued.session.id, active.session.id);
  assert.deepEqual(continued.history, saved.history);
  await assert.rejects(update(focus, 'continue', saved, { id: saved.continuation.id }), { code: 'conflict' });
  await focus.dispose();
});

test('reports failed writes and retries expiration before notifying, while failed results can be saved again', async () => {
  const env = fixture(), focus = env.create();
  env.fail(true);
  await assert.rejects(start(focus), { code: 'storage_failed' });
  assert.equal((await focus.snapshot()).session, null);
  assert.equal(env.views.length, 0);
  env.fail(false);
  await start(focus);
  env.advance(FOCUS_MS);
  env.fail(true);
  env.fire();
  const unsaved = await focus.snapshot();
  assert.match(unsaved.warning, /저장하지 못했습니다/);
  assert.equal(unsaved.session.status, 'running');
  assert.equal(env.notifications.length, 0);
  env.fail(false);
  env.advance(5000);
  env.fire();
  const ended = await focus.snapshot();
  assert.equal(ended.session.status, 'review');
  assert.equal(ended.warning, null);
  assert.equal(env.notifications.length, 1);
  env.fail(true);
  await assert.rejects(update(focus, 'record', ended, { result: 'stopped' }), { code: 'storage_failed' });
  assert.deepEqual((await focus.snapshot()).history, []);
  env.fail(false);
  assert.equal((await update(focus, 'record', ended, { result: 'stopped' })).history.length, 1);
  assert.equal(env.notifications.length, 1);
  await focus.dispose();
});

test('bounded focus history fits in one Orca storage value', async () => {
  const env = fixture(), focus = env.create();
  for (let index = 0; index < 65; index++) {
    const active = await start(focus, { goal: '목'.repeat(160), link: { kind: 'project', id: '\u0000'.repeat(256), label: '연'.repeat(120) } });
    const ended = await update(focus, 'finish', active);
    await update(focus, 'record', ended, { result: 'stopped', note: '다'.repeat(200) });
  }
  assert.equal(env.stored().history.length, 64);
  assert.ok(Buffer.byteLength(JSON.stringify(env.stored())) < ORCA_LIMITS.valueBytes);
  await focus.dispose();
});

test('preview Focus requests leave Today and the linked Auto App at their prior state', async () => {
  let now = START;
  const preview = createPreviewModel({ focusNow: () => now });
  const today = await preview.rpc('today.snapshot');
  const appState = await preview.rpc('state.get', { view: 'summary' });
  const run = appState.runs[0];
  let view = await preview.rpc('focus.snapshot');
  view = await preview.rpc('focus.update', { action: 'start', revision: view.revision, goal: '결과를 읽기', link: { kind: 'run', id: run.id, label: '실행' } });
  now += FOCUS_MS;
  view = await preview.rpc('focus.snapshot');
  await preview.rpc('focus.update', { action: 'record', revision: view.revision, id: view.session.id, result: 'achieved' });
  assert.deepEqual(await preview.rpc('today.snapshot'), today);
  assert.deepEqual(await preview.rpc('state.get', { view: 'summary' }), appState);
  await preview.dispose();
});
