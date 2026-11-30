import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunQueue, QUEUE_KEY, tapStatePosts } from '../src/queue.mjs';
import { UNATTENDED_RULE, normalizeItem, queueSummary } from '../src/queueitem.mjs';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const MIN = 60_000;
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function fakeStorage() {
  const map = new Map();
  return { map, get: async (key) => clone(map.get(key)), set: async (key, value) => { map.set(key, clone(value)); }, delete: async (key) => { map.delete(key); } };
}
const node = (id, extra = {}) => ({ id, title: id, status: 'pending', agent: 'claude', reviewer: 'codex', ...extra });
function fakeNeon() {
  const runs = new Map();
  const calls = [];
  const get = (runId) => {
    const run = runs.get(runId);
    if (!run) throw Object.assign(new Error('실행을 찾을 수 없습니다.'), { code: 'invalid_params' });
    return run;
  };
  const handlers = {
    'runs.create': async (input) => {
      calls.push(['create', input]);
      const existing = [...runs.values()].find((run) => run.requestId === 'req:' + input.requestId);
      if (existing) return clone(existing);
      const run = { id: 'run-' + (runs.size + 1), requestId: 'req:' + input.requestId, goal: input.goal, status: 'ready', started: false, autonomous: true,
        nodes: [node('build', { model: 'claude-opus-5-5' }), node('test')], jobs: [], workspacePath: '/w/run-' + (runs.size + 1) };
      runs.set(run.id, run);
      return clone(run);
    },
    'runs.get': async ({ runId }) => clone(get(runId)),
    'runs.updateAssignments': async ({ runId, assignments }) => {
      calls.push(['assign', runId, assignments]);
      const run = get(runId);
      for (const [nodeId, change] of Object.entries(assignments)) {
        const target = run.nodes.find((item) => item.id === nodeId);
        for (const [key, value] of Object.entries(change)) { if (value === '') delete target[key]; else target[key] = value; }
      }
      return clone(run);
    },
    'runs.setAutonomous': async ({ runId, enabled }) => { calls.push(['autonomous', runId, enabled]); get(runId).autonomous = enabled; return clone(get(runId)); },
    'runs.start': async ({ runId }) => { calls.push(['start', runId]); Object.assign(get(runId), { started: true, status: 'running' }); return clone(get(runId)); },
    'runs.pause': async ({ runId }) => { calls.push(['pause', runId]); return clone(get(runId)); },
    'nodes.retry': async ({ runId, nodeId, stopPrevious }) => {
      calls.push(['retry', runId, nodeId, stopPrevious]);
      const run = get(runId);
      Object.assign(run.nodes.find((item) => item.id === nodeId), { status: 'pending' });
      run.status = 'running';
      return clone(run);
    }
  };
  const set = (runId, patch) => Object.assign(get(runId), patch);
  const finish = (runId) => set(runId, { status: 'completed', nodes: get(runId).nodes.map((item) => ({ ...item, status: 'passed', report: { summary: item.id + ' 완료', notVerified: [] } })) });
  return { runs, calls, handlers, set, finish, count: (kind) => calls.filter((entry) => entry[0] === kind).length };
}
function fakeMerger() {
  const calls = [];
  const plan = { open: { ok: true, merge: { branch: 'neon-run', prUrl: 'https://github.com/example/app/pull/7', mode: 'auto', version: { versionName: '1.2.0', versionCode: 120 } } },
    check: { state: 'merged', commit: 'a'.repeat(40) }, handoff: { ok: true, messageId: 'msg-1' } };
  return {
    calls, plan,
    open: async () => { calls.push('open'); return clone(plan.open); },
    check: async () => { calls.push('check'); return clone(plan.check); },
    handoff: async (input) => { calls.push('handoff'); plan.lastHandoff = input; return clone(plan.handoff); },
    disarm: async () => { calls.push('disarm'); return { ok: true }; }
  };
}
function setup({ storage = fakeStorage(), neon = fakeNeon(), merger = fakeMerger(), clock = { now: T0 }, settings = {} } = {}) {
  const posts = [];
  const queue = createRunQueue({ storage, handlers: neon.handlers, merger, now: () => clock.now, timers: false,
    settings: { get: async (key) => settings[key] }, post: (name, payload) => posts.push([name, payload]), log: () => {},
    listProjects: async () => [{ id: 'p1', name: 'Example App' }] });
  return { storage, neon, merger, clock, queue, posts, h: queue.handlers };
}
const item = (extra = {}) => ({ projectId: 'p1', goal: '첫 화면을 다듬는다', after: { merge: 'none', deploy: 'none' }, ...extra });

test('a queue item carries the unattended rule in the goal it sends to Neon', async () => {
  // Arrange
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  // Act
  await h['queue.start']({});
  await queue.tick();
  // Assert
  const [, input] = neon.calls.find((entry) => entry[0] === 'create');
  assert.ok(input.goal.startsWith('첫 화면을 다듬는다'));
  assert.ok(input.goal.includes(UNATTENDED_RULE));
  assert.match(UNATTENDED_RULE, /notVerified/);
  assert.match(UNATTENDED_RULE, /TalkBack/);
  assert.match(UNATTENDED_RULE, /Play Console/);
  assert.equal(input.template, 'improve');
  assert.equal(input.autonomous, true);
  assert.match(input.requestId, /^queue\./);
  assert.equal(neon.count('start'), 1);
});

test('items run in order, one at a time: the next starts only after the previous one finished', async () => {
  // Arrange
  const { queue, neon, h } = setup();
  await queue.initialize();
  const first = await h['queue.add'](item({ goal: '하나' }));
  await h['queue.add'](item({ goal: '둘' }));
  await h['queue.start']({});
  // Act
  await queue.tick();
  await queue.tick();
  // Assert
  assert.equal(neon.count('create'), 1);
  const runId = (await h['queue.get']()).items[0].runId;
  neon.finish(runId);
  await queue.tick(); // first: done
  await queue.tick(); // second starts
  const view = await h['queue.get']();
  assert.equal(first.item.id, view.items[0].id);
  assert.equal(view.items[0].state, 'done');
  assert.equal(view.items[1].state, 'running');
  assert.equal(neon.count('create'), 2);
  assert.ok(neon.calls.filter((entry) => entry[0] === 'create')[1][1].goal.startsWith('둘'));
});

test('a long stage is never paused or skipped, even past the deadline', async () => {
  // Arrange
  const { queue, neon, h, clock } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.add'](item({ goal: '다음' }));
  await h['queue.start']({ hours: 2 });
  await queue.tick();
  // Act: a build that takes far longer than the window
  clock.now += 5 * 60 * MIN;
  await queue.tick();
  // Assert
  assert.equal(neon.count('pause'), 0);
  const view = await h['queue.get']();
  assert.equal(view.items[0].state, 'running');
  assert.equal(view.items[1].state, 'waiting');
  assert.equal(neon.count('create'), 1);
});

test('no new item starts with less than the minimum time left; the window then ends', async () => {
  // Arrange
  const { queue, neon, h, clock } = setup();
  await queue.initialize();
  await h['queue.add'](item({ goal: '하나' }));
  await h['queue.add'](item({ goal: '둘' }));
  await h['queue.add'](item({ goal: '셋' }));
  await h['queue.start']({ hours: 2, minLeftMinutes: 90 });
  await queue.tick();
  const runId = (await h['queue.get']()).items[0].runId;
  // Act: 31 minutes later the first item finishes; 89 minutes are left
  clock.now += 31 * MIN;
  neon.finish(runId);
  await queue.tick();
  await queue.tick();
  // Assert
  const view = await h['queue.get']();
  assert.equal(view.items[0].state, 'done');
  assert.deepEqual(view.items.slice(1).map((entry) => entry.state), ['skipped', 'skipped']);
  assert.match(view.items[1].reason, /89분/);
  assert.match(view.items[1].reason, /90분/);
  assert.equal(view.window.status, 'ended');
  assert.equal(neon.count('create'), 1);
});

test('the window bounds are validated', async () => {
  const { queue, h } = setup();
  await queue.initialize();
  await assert.rejects(h['queue.start']({ hours: 0 }), { code: 'invalid_params' });
  await assert.rejects(h['queue.start']({ hours: 7, minLeftMinutes: -1 }), { code: 'invalid_params' });
  await h['queue.start']({ hours: 7 });
  await assert.rejects(h['queue.start']({ hours: 7 }), { code: 'conflict' });
});

test('a stage waiting on a person is reported on the item, not treated as stalled', async () => {
  // Arrange
  const { queue, neon, h, clock } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.start']({});
  await queue.tick();
  const runId = (await h['queue.get']()).items[0].runId;
  neon.set(runId, { nodes: [node('build', { status: 'awaiting-approval', humanApproval: true, title: '구현' }), node('test')] });
  // Act
  clock.now += 3 * 60 * MIN;
  await queue.tick();
  // Assert
  const [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'running');
  assert.match(entry.waitingOn, /구현/);
  assert.equal(neon.count('pause'), 0);
});

test('a blocked autonomous run the supervisor will still retry keeps the item running', async () => {
  // Arrange
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.start']({});
  await queue.tick();
  const runId = (await h['queue.get']()).items[0].runId;
  // Act: a stage just failed; autonomy has retries left
  neon.set(runId, { status: 'blocked', autonomous: true, maxAttempts: 3, nodes: [node('build', { status: 'failed', attempts: 1, failureReason: '테스트 실패' }), node('test')] });
  await queue.tick();
  // Assert
  assert.equal((await h['queue.get']()).items[0].state, 'running');
  // Act: autonomy used up its retries for the stage
  neon.set(runId, { autonomy: { retries: { build: 3 }, total: 3, stopped: { at: 'x', reason: '세 번 실패' } } });
  await queue.tick();
  // Assert
  const [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'needs-person');
  assert.match(entry.reason, /테스트 실패|세 번 실패/);
});

test('a cancelled run fails the item and the queue moves on', async () => {
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.add'](item({ goal: '다음' }));
  await h['queue.start']({});
  await queue.tick();
  neon.set((await h['queue.get']()).items[0].runId, { status: 'cancelled' });
  await queue.tick();
  await queue.tick();
  const view = await h['queue.get']();
  assert.equal(view.items[0].state, 'failed');
  assert.equal(view.items[1].state, 'running');
});

test('a Claude stage stopped by a start dialog moves to codex once and retries, recording it', async () => {
  // Arrange
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.start']({});
  await queue.tick();
  const runId = (await h['queue.get']()).items[0].runId;
  const blockedRun = (build) => ({ status: 'blocked', autonomous: true, autonomy: { stopped: { at: 'x', reason: '한도' }, retries: { build: 3 }, total: 3 },
    nodes: [node('build', { status: 'blocked', failureReason: 'Code Mode 안내에서 멈춤', ...build }), node('test')],
    jobs: [{ nonce: 'j1', nodeId: 'build', phase: 'work', agent: 'claude', blocker: { kind: 'start-dialog', dialog: 'code-mode', agent: 'claude' } }] });
  neon.set(runId, blockedRun({ model: 'claude-opus-5-5' }));
  // Act
  await queue.tick();
  // Assert
  const assign = neon.calls.find((entry) => entry[0] === 'assign' && entry[2].build?.agent === 'codex');
  assert.ok(assign, 'stage moved to codex');
  assert.equal(assign[2].build.model, '', 'a Claude model id is not handed to codex');
  assert.deepEqual(neon.calls.find((entry) => entry[0] === 'retry').slice(2), ['build', true]);
  let [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'running');
  assert.equal(entry.fallbacks, 1);
  assert.match(entry.events.at(-1).text, /codex/);
  // Act: the same stage stops on a start dialog again: no second fallback
  neon.set(runId, blockedRun({ agent: 'claude' }));
  await queue.tick();
  // Assert
  [entry] = (await h['queue.get']()).items;
  assert.equal(neon.count('retry'), 1);
  assert.equal(entry.state, 'needs-person');
});

test('restart recovery: a new worker continues the saved queue without creating the run again', async () => {
  // Arrange
  const first = setup();
  await first.queue.initialize();
  await first.h['queue.add'](item({ after: { merge: 'pr', deploy: 'none' } }));
  await first.h['queue.add'](item({ goal: '다음' }));
  await first.h['queue.start']({});
  await first.queue.tick();
  const runId = (await first.h['queue.get']()).items[0].runId;
  first.queue.dispose();
  // Act: a new worker on the same storage and Neon state
  const second = setup({ storage: first.storage, neon: first.neon, clock: first.clock });
  await second.queue.initialize();
  await second.queue.tick();
  // Assert
  assert.equal(first.neon.count('create'), 1);
  assert.equal((await second.h['queue.get']()).items[0].runId, runId);
  // A merge in progress also resumes from its saved PR
  first.neon.finish(runId);
  second.merger.plan.check = { state: 'open' };
  await second.queue.tick();
  assert.equal((await second.h['queue.get']()).items[0].state, 'merging');
  second.queue.dispose();
  const third = setup({ storage: first.storage, neon: first.neon, clock: first.clock });
  await third.queue.initialize();
  first.clock.now += 2 * MIN;
  await third.queue.tick();
  assert.deepEqual(third.merger.calls, ['check'], 'the saved PR is checked, not opened again');
  const [entry] = (await third.h['queue.get']()).items;
  assert.equal(entry.state, 'done');
  assert.equal(entry.mergeCommit, 'a'.repeat(40));
});

test('a worker stopped between creating the run and saving its id finds the same run again', async () => {
  const first = setup();
  await first.queue.initialize();
  await first.h['queue.add'](item());
  await first.h['queue.start']({});
  // The run exists in Neon, but the queue never saved its id (crash after runs.create)
  const saved = structuredClone(first.storage.map.get(QUEUE_KEY));
  await first.queue.tick();
  first.storage.map.set(QUEUE_KEY, { ...saved, items: saved.items.map((entry) => ({ ...entry, state: 'running' })) });
  const second = setup({ storage: first.storage, neon: first.neon, clock: first.clock });
  await second.queue.initialize();
  await second.queue.tick();
  assert.equal(first.neon.runs.size, 1, 'the same requestId returns the run already made');
  assert.equal((await second.h['queue.get']()).items[0].runId, 'run-1');
});

test('merge + deploy: the handoff is sent only after a verified merge', async () => {
  // Arrange
  const { queue, neon, merger, h, clock } = setup({ settings: { deployBot: 'release crew' } });
  await queue.initialize();
  await h['queue.add'](item({ packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' } }));
  await h['queue.start']({});
  await queue.tick();
  neon.finish((await h['queue.get']()).items[0].runId);
  merger.plan.check = { state: 'open' };
  // Act
  await queue.tick();
  // Assert: the PR is open; its checks are first read one interval later, when CI has registered them
  assert.deepEqual(merger.calls, ['open']);
  assert.equal((await h['queue.get']()).items[0].state, 'merging');
  clock.now += 2 * MIN;
  await queue.tick();
  assert.deepEqual(merger.calls, ['open', 'check']);
  // Act: polled again too soon: no gh call
  await queue.tick();
  assert.deepEqual(merger.calls, ['open', 'check']);
  // Act: merged
  merger.plan.check = { state: 'merged', commit: 'b'.repeat(40) };
  clock.now += 2 * MIN;
  await queue.tick();
  // Assert
  assert.deepEqual(merger.calls, ['open', 'check', 'check', 'handoff']);
  assert.equal(merger.plan.lastHandoff.deployBot, 'release crew');
  assert.equal(merger.plan.lastHandoff.merge.commit, 'b'.repeat(40));
  const [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'deploy-requested');
  assert.equal(entry.handoff.messageId, 'msg-1');
  assert.equal(entry.prUrl, 'https://github.com/example/app/pull/7');
});

test('a merge that needs a person, a closed PR or a 60-minute wait never reaches the deploy bot', async () => {
  for (const [label, patch, minutes, pattern] of [
    ['conflict', { open: { ok: false, reason: '충돌: lib/a.dart' } }, 0, /충돌/],
    ['closed', { check: { state: 'closed' } }, 2, /닫혔/],
    ['stuck', { check: { state: 'stuck', reason: '필수 검사 실패: build' } }, 2, /필수 검사/],
    ['timeout', { check: { state: 'open' } }, 61, /60분/]
  ]) {
    const { queue, neon, merger, h, clock } = setup();
    Object.assign(merger.plan, patch);
    await queue.initialize();
    await h['queue.add'](item({ packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' } }));
    await h['queue.start']({});
    await queue.tick();
    neon.finish((await h['queue.get']()).items[0].runId);
    await queue.tick();
    clock.now += minutes * MIN;
    await queue.tick();
    const [entry] = (await h['queue.get']()).items;
    assert.equal(entry.state, 'needs-person', label);
    assert.match(entry.reason, pattern, label);
    assert.ok(!merger.calls.includes('handoff'), label);
    if (label === 'timeout') assert.ok(merger.calls.includes('disarm'), 'auto-merge is turned off when the queue gives up');
  }
});

test('a failed handoff after a merge needs a person and keeps the merge commit', async () => {
  const { queue, neon, merger, h, clock } = setup();
  merger.plan.handoff = { ok: false, reason: 'orca: not found' };
  await queue.initialize();
  await h['queue.add'](item({ packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' } }));
  await h['queue.start']({});
  await queue.tick();
  neon.finish((await h['queue.get']()).items[0].runId);
  await queue.tick();
  clock.now += 2 * MIN;
  await queue.tick();
  const [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'needs-person');
  assert.equal(entry.mergeCommit, 'a'.repeat(40));
  assert.match(entry.reason, /배포 봇/);
});

/** An item that has merged and is about to be handed off (setup + one run through open and check). */
async function mergedItem(options = {}) {
  const ctx = setup(options);
  await ctx.queue.initialize();
  await ctx.h['queue.add'](item({ packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' } }));
  await ctx.h['queue.start']({});
  await ctx.queue.tick();
  ctx.neon.finish((await ctx.h['queue.get']()).items[0].runId);
  await ctx.queue.tick();
  ctx.clock.now += 2 * MIN;
  return ctx;
}

test('a worker stopped while sending the handoff never sends it twice', async () => {
  // Arrange: the send never returns (the worker stops mid-send)
  const first = await mergedItem();
  first.merger.handoff = () => new Promise(() => {});
  void first.queue.tick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  first.queue.dispose();
  // Act: a new worker on the saved state
  const second = setup({ storage: first.storage, neon: first.neon, clock: first.clock });
  await second.queue.initialize();
  await second.queue.tick();
  // Assert
  assert.ok(!second.merger.calls.includes('handoff'));
  const [entry] = (await second.h['queue.get']()).items;
  assert.equal(entry.state, 'needs-person');
  assert.match(entry.reason, /중복 배포/);
});

test('an unreadable or unsafe deploy bot setting stops the start, and stops a handoff', async () => {
  const bad = setup({ settings: { deployBot: '--to=all' } });
  await bad.queue.initialize();
  await assert.rejects(bad.h['queue.start']({}), { code: 'invalid_params' });
  // The setting breaks after the window started: the merged item is not sent to a guessed recipient
  const ctx = await mergedItem();
  ctx.queue.dispose();
  const settingsGet = async () => { throw new Error('settings offline'); };
  const broken = createRunQueue({ storage: ctx.storage, handlers: ctx.neon.handlers, merger: ctx.merger, now: () => ctx.clock.now, timers: false, settings: { get: settingsGet }, log: () => {} });
  await broken.initialize();
  await broken.tick();
  const [entry] = (await broken.handlers['queue.get']()).items;
  assert.equal(entry.state, 'needs-person');
  assert.match(entry.reason, /deployBot/);
  assert.ok(!ctx.merger.calls.includes('handoff'));
});

test('a step that keeps throwing hands the item to a person after three tries', async () => {
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.start']({});
  await queue.tick();
  neon.handlers['runs.get'] = async () => { throw Object.assign(new Error('worker busy'), { code: 'action_failed' }); };
  await queue.tick();
  await queue.tick();
  assert.equal((await h['queue.get']()).items[0].state, 'running');
  await queue.tick();
  const [entry] = (await h['queue.get']()).items;
  assert.equal(entry.state, 'needs-person');
  assert.match(entry.reason, /3번/);
});

test('a storage write that fails is reported to the caller and shown in the summary', async () => {
  const storage = fakeStorage();
  const { queue, h } = setup({ storage });
  await queue.initialize();
  storage.set = async () => { throw new Error('quota'); };
  await assert.rejects(h['queue.add'](item()), /quota/);
  assert.match((await h['queue.get']()).saveError, /quota/);
});

test('a Neon push during a step does not start a second step', async () => {
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item({ goal: 'A' }));
  await h['queue.add'](item({ goal: 'B' }));
  const create = neon.handlers['runs.create'];
  neon.handlers['runs.create'] = (input) => { queue.poke(); queue.poke(); return create(input); }; // the runtime posts state.changed synchronously
  await h['queue.start']({});
  await queue.tick();
  assert.equal(neon.count('create'), 1);
});

test('remove takes waiting items only; move reorders waiting items', async () => {
  const { queue, h } = setup();
  await queue.initialize();
  const a = (await h['queue.add'](item({ goal: 'A' }))).item;
  const b = (await h['queue.add'](item({ goal: 'B' }))).item;
  const c = (await h['queue.add'](item({ goal: 'C' }))).item;
  await h['queue.move']({ id: c.id, to: 0 });
  assert.deepEqual((await h['queue.get']()).items.map((entry) => entry.title), ['C', 'A', 'B']);
  await h['queue.remove']({ id: a.id });
  assert.deepEqual((await h['queue.get']()).items.map((entry) => entry.title), ['C', 'B']);
  await h['queue.start']({});
  await queue.tick();
  await assert.rejects(h['queue.remove']({ id: c.id }), { code: 'conflict' });
  await assert.rejects(h['queue.move']({ id: b.id, to: 0 }), { code: 'conflict' }, 'nothing moves ahead of a started item');
});

test('pause stops new starts without touching the running item; resume continues', async () => {
  const { queue, neon, h } = setup();
  await queue.initialize();
  await h['queue.add'](item({ goal: 'A' }));
  await h['queue.add'](item({ goal: 'B' }));
  await h['queue.start']({});
  await queue.tick();
  await h['queue.pause']({});
  neon.finish((await h['queue.get']()).items[0].runId);
  await queue.tick();
  await queue.tick();
  assert.equal(neon.count('create'), 1);
  assert.equal(neon.count('pause'), 0);
  assert.equal((await h['queue.get']()).items[0].state, 'done');
  await h['queue.resume']({});
  await queue.tick();
  assert.equal(neon.count('create'), 2);
});

test('item input is validated before it can reach Neon, git or gh', () => {
  const ok = normalizeItem(item({ baseBranch: 'develop', packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' }, assignments: { agent: 'codex', reviewer: 'claude' } }), { id: 'q1', at: 'now' });
  assert.equal(ok.baseBranch, 'develop');
  for (const bad of [
    { baseBranch: '-x' }, { baseBranch: 'a..b' }, { baseBranch: 'a b' },
    { packageName: 'App' }, { after: { merge: 'none', deploy: 'bot' }, packageName: 'com.example.app' },
    { after: { merge: 'pr', deploy: 'bot' } }, { assignments: { agent: '--exec' } }, { appDir: '../x' }, { appDir: '/abs' },
    { goal: 'x'.repeat(6000) }, { projectId: '' }, { kind: 'nope' }, { template: 'shell' }
  ]) assert.throws(() => normalizeItem(item(bad), { id: 'q', at: 'now' }), { code: 'invalid_params' }, JSON.stringify(bad).slice(0, 80));
});

test('the panel summary stays compact: titles, states and links, never whole goals or reports', async () => {
  const { queue, h, posts } = setup();
  await queue.initialize();
  for (let index = 0; index < 20; index++) await h['queue.add'](item({ goal: '목표 ' + index + '\n' + '세부 설명 '.repeat(400) }));
  const summary = queueSummary(queue.state(), T0);
  const bytes = Buffer.byteLength(JSON.stringify(summary));
  assert.ok(bytes < 16_384, 'summary bytes ' + bytes);
  assert.ok(!JSON.stringify(summary).includes('세부 설명'));
  assert.ok(posts.length > 0 && posts.every(([name]) => name === 'queue.changed'), 'the queue posts its own small message, not into state.changed');
});

test('the queue state is saved in plugin storage under its own key', async () => {
  const { queue, h, storage } = setup();
  await queue.initialize();
  await h['queue.add'](item());
  assert.equal(storage.map.get(QUEUE_KEY).items.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(storage.map.get(QUEUE_KEY))) < 262_144);
});

test('a window started before any item stays open: items added later still start', async () => {
  const { queue, neon, h, clock } = setup();
  await queue.initialize();
  await h['queue.start']({ hours: 3 });
  await queue.tick();
  assert.equal((await h['queue.get']()).window.status, 'running');
  clock.now += 30 * MIN;
  await h['queue.add'](item());
  await queue.tick();
  assert.equal(neon.count('create'), 1);
  // With nothing left to start and too little time, the window ends
  neon.finish((await h['queue.get']()).items[0].runId);
  clock.now += 100 * MIN;
  await queue.tick();
  assert.equal((await h['queue.get']()).window.status, 'ended');
});

test('a queue that cannot be read stays off and is never overwritten; Neon handlers are untouched', async () => {
  const storage = fakeStorage();
  storage.map.set(QUEUE_KEY, { version: 99, items: 'not-a-list' });
  const { queue, h, neon } = setup({ storage });
  await queue.initialize();
  await assert.rejects(h['queue.add'](item()), { code: 'action_failed' });
  await assert.rejects(h['queue.get'](), /형식/);
  assert.equal(storage.map.get(QUEUE_KEY).version, 99);
  assert.equal(neon.calls.length, 0);
  const failing = setup({ storage: { get: async () => { throw new Error('disk gone'); }, set: async () => { throw new Error('should not write'); } } });
  await failing.queue.initialize();
  await assert.rejects(failing.h['queue.start']({}), /disk gone/);
});

test('ticks caused by Neon state pushes do not rewrite storage when nothing changed', async () => {
  const { queue, h, storage } = setup();
  let writes = 0;
  const set = storage.set;
  storage.set = async (key, value) => { writes++; return set(key, value); };
  await queue.initialize();
  await h['queue.add'](item());
  await h['queue.start']({});
  await queue.tick();
  const before = writes;
  for (let index = 0; index < 5; index++) await queue.tick();
  assert.equal(writes, before);
});

test('the worker tap pokes the queue on Neon state pushes and leaves the payload and host untouched', () => {
  const posted = [];
  const orca = Object.freeze({ host: { call: () => 'host' }, storage: {}, log: () => {}, panels: Object.freeze({ post: (name, payload) => { posted.push([name, payload]); return 'ok'; }, handle: () => 'handled' }) });
  let pokes = 0;
  const tapped = tapStatePosts(orca, () => { pokes++; });
  const payload = { runs: [] };
  assert.equal(tapped.panels.post('state.changed', payload), 'ok');
  tapped.panels.post('workspace.agents.changed', {});
  assert.equal(pokes, 1);
  assert.equal(posted[0][1], payload, 'the same object, nothing added');
  assert.equal(tapped.host.call(), 'host');
  assert.equal(tapped.storage, orca.storage);
  assert.equal(tapped.panels.handle(), 'handled');
  const throwing = tapStatePosts(orca, () => { throw new Error('queue broke'); });
  assert.equal(throwing.panels.post('state.changed', payload), 'ok', 'a queue failure never breaks Neon\'s own push');
  assert.equal(tapStatePosts({ host: {} }, () => {}).host !== undefined, true);
});
