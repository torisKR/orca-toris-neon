/**
 * Auto App run queue: Neon runs one queued item at a time inside a time window, then merges each
 * passed run through a PR and hands the merge to the deploy bot (src/queuemerge.mjs). It drives Neon
 * only through the runtime's own handlers. A long stage is never paused or skipped; a stage that
 * waits on a person is reported on the item. The deadline only stops new starts. State lives in
 * plugin storage, so a worker restart continues where it was. Ticks come from Neon's own state
 * changes (poke) plus a one-minute fallback for the PR wait and the deadline.
 */
import { randomUUID } from 'node:crypto';
import { planAutonomy } from './autonomy.mjs';
import { modelFits } from './profile.mjs';
import { safeError } from './safeerror.mjs';
import { normalizeItem, runInput, note, settle, queueSummary, fail, IN_FLIGHT, FINISHED, MAX_ITEMS, DEFAULT_DEPLOY_BOT } from './queueitem.mjs';
import { createMerger } from './queuemerge.mjs';
import { terminalSends } from './botmail.mjs';

export const QUEUE_KEY = 'toris-neon.queue.v1';
const MIN = 60_000;
const PR_POLL_MS = MIN;
const PR_CAP_MS = 60 * MIN;
const TICK_MS = MIN;
const MAX_ERRORS = 3; // consecutive failures of one item's step before a person takes it
const DISPOSE_WAIT_MS = 5000;
const BOT = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;
const WINDOW_LIMITS = { hours: [0.25, 24], minLeftMinutes: [0, 600] };
const LIVE_RETRY = new Set(['retry', 'approve', 'restore']);
const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const titleOf = (node) => node?.title ?? node?.id ?? '단계';

/** A blocked run stays with Neon while its own autonomy will still retry, approve or restore something. */
export function settledBlock(run) {
  if (run.nodes.some((node) => node.active)) return false;
  if (!run.autonomous) return true;
  return !planAutonomy(run, { jobs: run.jobs ?? [] }).some((action) => LIVE_RETRY.has(action.type));
}

/** What a running item waits on a person for, or null. Reported only; the queue never gives up on it. */
export function waitingOnPerson(run) {
  const parts = run.nodes.filter((node) => node.status === 'awaiting-approval' && !node.approval && (node.humanApproval || !run.autonomous)).map((node) => titleOf(node) + ' 승인 대기');
  for (const job of run.jobs ?? []) {
    if (job.agentState === 'blocked' && ['running', 'awaiting-report'].includes(job.state)) parts.push(titleOf(run.nodes.find((node) => node.id === job.nodeId)) + ' 에이전트가 권한·확인 화면에서 기다립니다');
  }
  if (run.status === 'paused') parts.push('실행이 일시 중지됨: 재개해야 진행합니다');
  return parts.length ? parts.join(' · ') : null;
}

export function blockedReason(run) {
  const stages = run.nodes.filter((node) => ['blocked', 'failed'].includes(node.status)).map((node) => titleOf(node) + ': ' + clip(node.failureReason ?? node.runtimeMessage ?? '원인 기록 없음', 300));
  return ['실행이 멈췄습니다.', ...stages, run.autonomy?.stopped?.reason ? '자율 진행: ' + clip(run.autonomy.stopped.reason, 300) : '', clip(run.runtimeMessage, 300)].filter(Boolean).join(' ');
}

/** Stages a Claude start-up dialog stopped (src/agentscreen.mjs): which field to move to codex. */
function startDialogStages(run) {
  return run.nodes.filter((node) => ['blocked', 'failed'].includes(node.status) && !node.active).flatMap((node) => {
    const job = [...(run.jobs ?? [])].reverse().find((entry) => entry.nodeId === node.id);
    if (job?.blocker?.kind !== 'start-dialog' || job.blocker.agent !== 'claude') return [];
    const field = job.phase === 'review' ? 'reviewer' : 'agent';
    return node[field] === 'claude' ? [{ node, field, dialog: job.blocker.dialog ?? null }] : [];
  });
}

export function createRunQueue({ storage, handlers, merger, settings, now = Date.now, log = () => {}, post = () => {},
  listProjects = async () => [], timers = true, id = randomUUID }) {
  let state = { version: 1, window: null, items: [] };
  let saving = Promise.resolve(), ticking = null, again = false, disposed = false, timer = null, unavailable = null, saveError = null;
  const iso = () => new Date(now()).toISOString();
  const call = (name, input) => handlers[name](input);
  const summary = () => ({ ...queueSummary(state, now()), ...(saveError ? { saveError } : {}) });
  const find = (itemId) => state.items.find((item) => item.id === itemId) ?? fail('invalid_params', '큐 항목을 찾을 수 없습니다.');

  /** Writes in order; resolves false (and shows the failure in the panel) when storage refused. */
  const save = () => {
    const snapshot = structuredClone(state);
    const written = saving.then(() => storage.set(QUEUE_KEY, snapshot)).then(() => { saveError = null; return true; },
      (error) => { saveError = '큐 상태를 저장하지 못했습니다: ' + safeError(error).message; log('Toris Neon queue: ' + saveError); return false; });
    saving = written;
    void written.then(() => { try { post('queue.changed', summary()); } catch (error) { log('Toris Neon queue: 패널 알림 실패: ' + safeError(error).message); } });
    return written;
  };
  const saved = async () => { if (!(await save())) fail('action_failed', saveError); };
  const needs = (item, reason) => { settle(item, iso(), 'needs-person', reason); };
  /** The deploy recipient never falls back silently: an unreadable or unsafe setting stops the handoff. */
  const deployBot = async () => {
    let value;
    try { value = await settings?.get?.('deployBot'); } catch (error) { fail('action_failed', '배포 봇 설정(deployBot)을 읽지 못했습니다: ' + safeError(error).message); }
    const name = typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_DEPLOY_BOT;
    return BOT.test(name) ? name : fail('invalid_params', '배포 봇 이름(설정 deployBot)이 올바르지 않습니다.');
  };

  async function ensureStarted(item, run) {
    if (run.started) return;
    try {
      if (item.assignments && !item.assigned) {
        await call('runs.updateAssignments', { runId: run.id, assignments: Object.fromEntries(run.nodes.map((node) => [node.id, item.assignments])) });
        item.assigned = true;
      }
      if (!run.autonomous) await call('runs.setAutonomous', { runId: run.id, enabled: true });
      await call('runs.start', { runId: run.id });
      note(item, iso(), '실행 ' + run.id + '을(를) 시작했습니다.');
    } catch (error) { needs(item, '실행 ' + run.id + '을(를) 시작하지 못했습니다: ' + safeError(error).message); }
  }

  async function startItem(item) {
    if (item.state !== 'running') { item.state = 'running'; item.startedAt = iso(); note(item, iso(), '시작'); await save(); }
    let run;
    // requestId makes this safe to repeat after a restart: Neon returns the run it already made.
    try { run = await call('runs.create', runInput(item)); }
    catch (error) { settle(item, iso(), 'failed', '실행을 만들지 못했습니다: ' + safeError(error).message); return; }
    item.runId = run.id;
    await save();
    await ensureStarted(item, run);
  }

  async function codexFallback(item, run) {
    const done = new Set((item.fallbacks ?? []).map((entry) => entry.nodeId + ':' + entry.field));
    const stages = startDialogStages(run).filter((stage) => !done.has(stage.node.id + ':' + stage.field));
    if (!stages.length) return false;
    try {
      for (const { node, field, dialog } of stages) {
        const change = field === 'agent' ? { agent: 'codex', ...(node.model && !modelFits(node.model, 'codex') ? { model: '' } : {}) } : { reviewer: 'codex' };
        await call('runs.updateAssignments', { runId: run.id, assignments: { [node.id]: change } });
        await call('nodes.retry', { runId: run.id, nodeId: node.id, stopPrevious: true });
        item.fallbacks = [...(item.fallbacks ?? []), { nodeId: node.id, field, dialog, at: iso() }];
        note(item, iso(), titleOf(node) + (field === 'reviewer' ? ' 검토' : '') + ': Claude 시작 화면(' + (dialog ?? 'start-dialog') + ')에서 멈춰 codex로 옮겨 한 번 다시 시도합니다' + (change.model === '' ? ' (Claude 모델 지정 해제)' : '') + '.');
      }
      return true;
    } catch (error) { needs(item, 'codex로 옮겨 다시 시도하지 못했습니다: ' + safeError(error).message); return true; }
  }

  async function advanceRun(item) {
    if (!item.runId) return startItem(item);
    let run;
    try { run = await call('runs.get', { runId: item.runId }); }
    catch (error) {
      if (error?.code !== 'invalid_params') throw error; // counted by step(); a person takes it after MAX_ERRORS
      settle(item, iso(), 'failed', '실행 ' + item.runId + '을(를) 찾을 수 없습니다.');
      return;
    }
    if (!run.started && !['cancelled', 'completed'].includes(run.status)) await ensureStarted(item, run);
    item.progress = { status: run.status, passed: run.nodes.filter((node) => node.status === 'passed').length, total: run.nodes.length };
    if (item.state !== 'running') return; // ensureStarted handed it to a person
    if (run.status === 'completed') {
      if (!run.nodes.length || !run.nodes.every((node) => ['passed', 'skipped'].includes(node.status))) needs(item, '실행은 끝났지만 통과한 단계를 확인할 수 없습니다.');
      else if (item.after.merge === 'pr') { item.state = 'merging'; delete item.waitingOn; note(item, iso(), '모든 단계 통과: PR 병합을 시작합니다.'); }
      else settle(item, iso(), 'done');
    } else if (run.status === 'cancelled') settle(item, iso(), 'failed', '실행이 취소됐습니다.');
    else if (run.status === 'blocked' && settledBlock(run)) {
      if (!(await codexFallback(item, run))) needs(item, blockedReason(run));
    } else {
      const waiting = waitingOnPerson(run);
      if (waiting) item.waitingOn = waiting; else delete item.waitingOn;
    }
  }

  async function handOff(item) {
    let run;
    try { run = await call('runs.get', { runId: item.runId }); }
    catch (error) { needs(item, '병합은 끝났지만(커밋 ' + item.merge.commit + ') 배포 봇에 넘길 실행 기록을 읽지 못했습니다: ' + safeError(error).message); return; }
    let to;
    try { to = await deployBot(); } catch (error) { needs(item, '병합은 끝났지만(커밋 ' + item.merge.commit + ') ' + safeError(error).message); return; }
    state.deployBot = to;
    // Saved before sending: a worker stopped mid-send must not send a second production request.
    item.handoff = { sending: true, at: iso(), to };
    if (!(await save())) { delete item.handoff; needs(item, '병합은 끝났지만(커밋 ' + item.merge.commit + ') 큐 상태를 저장하지 못해 중복 배포 요청을 막으려고 보내지 않았습니다: ' + saveError); return; }
    const sent = await merger.handoff({ item, run, merge: item.merge, deployBot: to });
    if (!sent.ok) { delete item.handoff; needs(item, '병합은 끝났지만(커밋 ' + item.merge.commit + ') 배포 봇에 넘기지 못했습니다: ' + sent.reason); return; }
    item.handoff = { messageId: sent.messageId ?? null, at: iso(), to };
    settle(item, iso(), 'deploy-requested');
    note(item, iso(), '배포 봇(' + to + ')에 넘겼습니다' + (sent.messageId ? ' · 메시지 ' + sent.messageId : '') + '.');
  }

  async function advanceMerge(item) {
    if (item.handoff?.sending) {
      needs(item, '배포 봇에 보내는 도중 작업자가 멈췄습니다. 중복 배포를 막으려고 다시 보내지 않았습니다. 봇 대화에서 커밋 ' + item.merge?.commit + '의 요청이 도착했는지 확인하세요.');
      return;
    }
    if (!item.merge?.prUrl) {
      let run;
      try { run = await call('runs.get', { runId: item.runId }); }
      catch (error) { needs(item, 'PR을 열 실행 기록을 읽지 못했습니다: ' + safeError(error).message); return; }
      const opened = await merger.open({ item, run });
      if (!opened.ok) { needs(item, opened.reason); return; }
      item.merge = { ...opened.merge, requestedAt: now(), polledAt: now() }; // first check after one interval: CI registers its checks
      note(item, iso(), 'PR ' + opened.merge.prUrl + (opened.merge.mode === 'direct' ? ': 자동 병합을 쓸 수 없어, 필수 검사가 끝나고 병합 가능하면 직접 squash 병합합니다.' : ': squash 자동 병합을 요청했습니다.'));
      await save();
    }
    if (item.merge.polledAt && now() - item.merge.polledAt < PR_POLL_MS) return;
    item.merge.polledAt = now();
    const result = await merger.check({ item, merge: item.merge });
    if (result.state === 'merged') {
      item.merge.commit = result.commit;
      note(item, iso(), '병합 확인: ' + result.commit);
      if (item.after.deploy === 'bot') await handOff(item); else settle(item, iso(), 'done');
    } else if (result.state === 'closed') needs(item, '병합되지 않은 채 PR이 닫혔습니다: ' + item.merge.prUrl);
    else if (result.state === 'stuck') needs(item, result.reason + ' PR: ' + item.merge.prUrl);
    else if (now() - item.merge.requestedAt > PR_CAP_MS) {
      const off = await merger.disarm({ merge: item.merge }); // so it cannot land later without a handoff
      needs(item, 'PR이 60분 안에 병합되지 않았습니다(필수 검사 대기 또는 실패). PR: ' + item.merge.prUrl + (off.ok ? (item.merge.mode === 'auto' ? ' 자동 병합은 껐습니다.' : '') : ' ' + off.reason));
    }
    else item.waitingOn = result.note ?? 'PR 병합 대기(필수 검사)';
  }

  function endWindow(reason) {
    state.window = { ...state.window, status: 'ended', endedAt: iso(), endReason: reason };
  }

  async function step() {
    const window = state.window;
    if (!window) return;
    const current = state.items.find((item) => IN_FLIGHT.has(item.state));
    if (current) {
      const before = current.state, seen = JSON.stringify(current);
      try {
        if (current.state === 'running') await advanceRun(current);
        if (current.state === 'merging') await advanceMerge(current);
        delete current.errors;
      } catch (error) {
        const message = safeError(error).message;
        current.errors = (current.errors ?? 0) + 1;
        log('Toris Neon queue: ' + current.title + ': ' + message);
        if (current.errors >= MAX_ERRORS) needs(current, '같은 단계에서 오류가 ' + current.errors + '번 이어져 멈췄습니다: ' + message);
        else note(current, iso(), '오류, 다음 틱에 다시 시도합니다: ' + message);
      }
      if (JSON.stringify(current) !== seen) await save(); // Neon pushes state often; storage is written only on a change
      if (current.state !== before) again = true; // finished or moved on: the next step follows right away
      return;
    }
    if (window.status !== 'running') return;
    const next = state.items.find((item) => item.state === 'waiting');
    const left = Math.floor((window.deadlineAt - now()) / MIN);
    if (!next) { // stays open for items added later, until no item could start any more
      if (left < window.minLeftMinutes) { endWindow('시간 종료'); await save(); }
      return;
    }
    if (left < window.minLeftMinutes) {
      for (const item of state.items.filter((entry) => entry.state === 'waiting')) settle(item, iso(), 'skipped', '남은 시간 ' + Math.max(0, left) + '분이 시작 기준 ' + window.minLeftMinutes + '분보다 적어 시작하지 않았습니다.');
      endWindow('남은 시간 부족');
      await save();
      return;
    }
    await startItem(next);
    await save();
  }

  // Single flight: `ticking` is set before step() runs (a synchronous poke from a Neon push inside a
  // handler sees it) and cleared in the same turn the loop ends, so no poke is lost in between.
  const tick = () => {
    if (ticking) { again = true; return ticking; }
    let done;
    ticking = new Promise((resolve) => { done = resolve; });
    const current = ticking;
    void (async () => {
      try {
        do {
          again = false;
          try { await step(); } catch (error) { log('Toris Neon queue: ' + safeError(error).message); }
        } while (again && !disposed);
      } finally { ticking = null; done(); }
    })();
    return current;
  };
  const active = () => state.window && state.window.status !== 'ended' || state.items.some((item) => IN_FLIGHT.has(item.state));
  const poke = () => { if (!disposed && !unavailable && active()) void tick(); };

  const number = (value, [low, high], label, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < low || parsed > high) fail('invalid_params', label + '은(는) ' + low + '~' + high + ' 사이여야 합니다.');
    return parsed;
  };
  const view = async () => {
    let projects = [];
    try { projects = (await listProjects()).map((project) => ({ id: project.id, name: project.name ?? project.id })); }
    catch (error) { log('Toris Neon queue: 프로젝트 목록을 읽지 못했습니다: ' + safeError(error).message); }
    return { ...summary(), projects };
  };

  const queueHandlers = {
    'queue.get': () => view(),
    'queue.add': async (input) => {
      const item = normalizeItem(input, { id: id(), at: iso() });
      const finished = state.items.filter((entry) => FINISHED.has(entry.state));
      if (state.items.length >= MAX_ITEMS && !finished.length) fail('too_large', '큐에는 최대 ' + MAX_ITEMS + '개까지 둡니다.');
      const drop = state.items.length >= MAX_ITEMS ? finished[0].id : null; // the oldest finished item makes room
      state = { ...state, items: [...state.items.filter((entry) => entry.id !== drop), item] };
      await saved();
      return { item: summary().items.find((entry) => entry.id === item.id) };
    },
    'queue.remove': async (input) => {
      const item = find(input.id);
      if (item.state !== 'waiting') fail('conflict', '대기 중인 항목만 뺄 수 있습니다.');
      state = { ...state, items: state.items.filter((entry) => entry.id !== item.id) };
      await saved();
      return summary();
    },
    'queue.move': async (input) => {
      const item = find(input.id);
      if (item.state !== 'waiting') fail('conflict', '대기 중인 항목만 옮길 수 있습니다.');
      const rest = state.items.filter((entry) => entry.id !== item.id);
      const first = rest.findIndex((entry) => entry.state === 'waiting');
      const to = Number.isInteger(input.to) ? input.to : fail('invalid_params', '옮길 위치(to)가 필요합니다.');
      if (to < (first < 0 ? rest.length : first)) fail('conflict', '시작했거나 끝난 항목 앞으로는 옮길 수 없습니다.');
      state = { ...state, items: [...rest.slice(0, to), item, ...rest.slice(to)] };
      await saved();
      return summary();
    },
    'queue.start': async (input) => {
      const hours = number(input.hours, WINDOW_LIMITS.hours, '실행 시간(시간)', 7);
      const minLeftMinutes = number(input.minLeftMinutes, WINDOW_LIMITS.minLeftMinutes, '시작 기준 남은 시간(분)', 90);
      const busy = () => state.window && state.window.status !== 'ended' && fail('conflict', '이미 실행 중인 큐가 있습니다. 일시 중지·재개를 쓰세요.');
      busy();
      const bot = await deployBot(); // a bad setting stops here, not after a PR has merged
      busy(); // and a second start that arrived meanwhile does not win
      state = { ...state, deployBot: bot, window: { status: 'running', startedAt: iso(), deadlineAt: now() + hours * 60 * MIN, hours, minLeftMinutes } };
      await saved();
      poke();
      return summary();
    },
    'queue.pause': async () => {
      if (state.window?.status !== 'running') fail('conflict', '실행 중인 큐가 없습니다.');
      state = { ...state, window: { ...state.window, status: 'paused', pausedAt: iso() } };
      await saved();
      return summary();
    },
    'queue.resume': async () => {
      if (state.window?.status !== 'paused') fail('conflict', '일시 중지된 큐가 없습니다.');
      state = { ...state, window: { ...state.window, status: 'running' } };
      await saved();
      poke();
      return summary();
    }
  };

  return {
    handlers: Object.fromEntries(Object.entries(queueHandlers).map(([name, handler]) => [name, (input = {}) => unavailable ? Promise.reject(Object.assign(new Error(unavailable), { code: 'action_failed' })) : handler(input)])),
    /** A queue that cannot be read stays off (and is never overwritten); Neon itself keeps working. */
    async initialize() {
      let saved;
      try { saved = await storage.get(QUEUE_KEY); }
      catch (error) { unavailable = '저장된 실행 큐를 읽지 못해 큐를 멈춰 두었습니다: ' + safeError(error).message; }
      if (!unavailable && saved?.version === 1 && Array.isArray(saved.items)) state = saved;
      else if (!unavailable && saved !== undefined && saved !== null) unavailable = '저장된 실행 큐의 형식을 알 수 없어 덮어쓰지 않고 멈춰 두었습니다.';
      if (unavailable) { log('Toris Neon queue: ' + unavailable); return; }
      if (timers) { timer = setInterval(poke, TICK_MS); timer.unref?.(); }
      poke();
    },
    tick, poke, state: () => state, summary,
    /** Stops ticking; waits briefly for a step or write in flight so the last state reaches storage. */
    dispose() {
      disposed = true;
      clearInterval(timer);
      return Promise.race([Promise.all([ticking, saving]), new Promise((resolve) => setTimeout(resolve, DISPOSE_WAIT_MS).unref?.())]);
    }
  };
}

/**
 * Worker wiring (src/worker.mjs): the runtime gets an orca whose panels.post also pokes the queue
 * on every state.changed it pushes, so the queue follows Neon's own scheduler without a change to
 * src/runtime.mjs. The payload itself is untouched; the queue posts its own small queue.changed.
 */
export function tapStatePosts(orca, onState) {
  if (typeof orca?.panels?.post !== 'function') return orca;
  const post = (name, payload) => {
    const result = orca.panels.post(name, payload);
    if (name === 'state.changed') { try { onState(); } catch (error) { orca.log?.('Toris Neon queue: ' + safeError(error).message); } }
    return result;
  };
  return Object.create(orca, { panels: { value: Object.create(orca.panels, { post: { value: post } }) } });
}

/** The queue as the worker runs it: real git/gh/orca commands, Play observations, Orca projects. */
export function queueForWorker({ orca, handlers, readPlay }) {
  return createRunQueue({ storage: orca.storage, handlers, settings: orca.settings, merger: createMerger({ run: terminalSends(), readPlay }),
    post: (name, payload) => orca.panels?.post(name, payload), log: (line) => orca.log?.(line),
    listProjects: async () => (await orca.host.call('project.list', {}))?.projects ?? [] });
}
