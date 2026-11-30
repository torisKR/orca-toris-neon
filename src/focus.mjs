import { randomUUID } from 'node:crypto';
import { dayKey } from './today.mjs';

export const FOCUS_KEY = 'toris-neon.focus.v1';
export const FOCUS_MS = 30 * 60 * 1000;
const HISTORY_LIMIT = 64;
const RESULTS = new Set(['achieved', 'continue', 'stopped']);
const fail = (code, message) => Object.assign(new Error(message), { code });
const line = (value, limit) => typeof value === 'string' ? value.replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, limit) : '';
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;

function readLink(value) {
  if (value == null) return null;
  const label = line(value.label, 120);
  if (!['project', 'run'].includes(value.kind) || !validId(value.id) || !label) {
    throw fail('invalid_params', '연결할 프로젝트나 Auto App 실행을 확인해 주세요.');
  }
  return { kind: value.kind, id: value.id, label };
}

function remaining(session, now) {
  return session.status === 'running'
    ? Math.min(session.remainingMs, Math.max(0, session.deadlineAt - now))
    : session.remainingMs;
}

function end(session, endedAt, reason, remainingMs) {
  return { ...session, status: 'review', endedAt, reason, remainingMs };
}

/** One persisted document makes the active slot and outcome history a single write. */
export function createFocus({ storage, publish = () => {}, notify = () => {}, log = () => {},
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let state, tail = Promise.resolve(), timer, disposed = false, warning = null;
  const view = () => {
    const day = dayKey(now());
    return {
      revision: state.revision, session: state.session, day, warning,
      history: state.history.filter((record) => record.day === day),
      continuation: state.history[0]?.result === 'continue' ? state.history[0] : null,
    };
  };
  const announce = () => {
    if (disposed) return;
    try { publish(view()); } catch (error) { log(error); }
  };
  const queue = (action) => {
    const result = tail.then(async () => {
      if (disposed) throw fail('unavailable', '30분 집중을 다시 열어 주세요.');
      if (!state) {
        const stored = await storage.get(FOCUS_KEY);
        if (stored != null && (stored.version !== 1 || !Number.isSafeInteger(stored.revision) || !Array.isArray(stored.history))) {
          throw fail('state_corrupt', '저장된 집중 기록 형식을 확인하지 못했습니다.');
        }
        state = stored ?? { version: 1, revision: 0, session: null, history: [] };
      }
      return action();
    });
    tail = result.catch(() => {});
    return result;
  };

  function schedule(retryMs) {
    if (timer != null) clearTimer(timer);
    timer = null;
    if (disposed || state.session?.status !== 'running') return;
    const delay = retryMs ?? Math.max(0, state.session.deadlineAt - now());
    timer = setTimer(() => {
      timer = null;
      void queue(reconcile).catch(log);
    }, delay);
    timer?.unref?.();
  }

  async function commit(session, history = state.history) {
    const next = { version: 1, revision: state.revision + 1, session, history };
    try {
      await storage.set(FOCUS_KEY, next);
    } catch (error) {
      log(error);
      throw fail('storage_failed', '집중 상태를 저장하지 못했습니다. 다시 시도해 주세요.');
    }
    state = next;
    warning = null;
    schedule();
    announce();
  }

  async function reconcile(stamp = now()) {
    const session = state.session;
    if (session?.status !== 'running') return;
    if (stamp < session.deadlineAt) {
      if (timer == null) schedule();
      return;
    }
    try {
      await commit(end(session, session.deadlineAt, 'elapsed', 0));
    } catch (error) {
      if (!warning) {
        warning = '시간이 끝났지만 종료 상태를 저장하지 못했습니다. 저장을 다시 시도하고 있습니다.';
        announce();
      }
      schedule(5000);
      return;
    }
    // Persist the transition before making the at-most-once notification attempt.
    if (!disposed) void Promise.resolve().then(() => notify(session.goal)).catch(log);
  }

  async function update(input) {
    const stamp = now();
    await reconcile(stamp);
    if (warning) throw fail('storage_failed', warning);
    if (input.revision !== state.revision) {
      throw fail('conflict', '집중 상태가 바뀌었습니다. 표시된 상태를 확인해 주세요.');
    }
    const session = state.session;
    if (input.action === 'start' || input.action === 'continue') {
      if (session) throw fail('conflict', '진행 중인 집중 세션의 결과를 먼저 기록해 주세요.');
      const prior = input.action === 'continue' ? state.history[0] : null;
      if (input.action === 'continue' && (prior?.result !== 'continue' || prior.id !== input.id)) {
        throw fail('conflict', '이어서 할 집중 기록을 확인해 주세요.');
      }
      const goal = prior?.goal ?? line(input.goal, 160);
      if (!goal) throw fail('invalid_params', '이번 30분에 할 일을 입력해 주세요.');
      await commit({ id: randomUUID(), goal, link: prior ? prior.link : readLink(input.link), carry: prior?.note ?? '',
        status: 'running', startedAt: stamp, deadlineAt: stamp + FOCUS_MS, remainingMs: FOCUS_MS });
    } else {
      if (!session || session.id !== input.id) throw fail('conflict', '현재 집중 세션을 확인해 주세요.');
      if (input.action === 'pause' && session.status === 'running') {
        await commit({ ...session, status: 'paused', deadlineAt: null, remainingMs: remaining(session, stamp) });
      } else if (input.action === 'resume' && session.status === 'paused') {
        await commit({ ...session, status: 'running', deadlineAt: stamp + session.remainingMs });
      } else if (input.action === 'finish' && session.status !== 'review') {
        await commit(end(session, stamp, 'manual', remaining(session, stamp)));
      } else if (input.action === 'record' && session.status === 'review' && RESULTS.has(input.result)) {
        const { id, goal, link, startedAt, endedAt, reason, remainingMs } = session;
        const record = { id, goal, link, startedAt, endedAt, reason, day: dayKey(endedAt),
          elapsedMs: FOCUS_MS - remainingMs, result: input.result, note: line(input.note, 200) };
        await commit(null, [record, ...state.history].slice(0, HISTORY_LIMIT));
      } else {
        throw fail('invalid_params', '현재 집중 상태에서 선택할 수 없는 동작입니다.');
      }
    }
    return view();
  }

  return {
    snapshot: () => queue(async () => { await reconcile(); return view(); }),
    update: (input) => queue(() => update(input)),
    async dispose() {
      disposed = true;
      if (timer != null) clearTimer(timer);
      timer = null;
      await tail;
    },
  };
}
