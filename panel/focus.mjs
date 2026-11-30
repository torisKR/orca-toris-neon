import { button, e, goalTitle, localDate, options } from './kit.mjs';

const BLOCK_MS = 30 * 60 * 1000;
const outcomes = { achieved: '목표 달성', continue: '이어서 할 일 있음', stopped: '중단' };
const countdown = (ms, round = Math.ceil) => {
  const seconds = round(ms / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
};
const remaining = (session, now) => !session ? BLOCK_MS : session.status !== 'running' ? session.remainingMs
  : Math.min(session.remainingMs, Math.max(0, session.deadlineAt - now));
const linkKey = (link) => link ? link.kind + ':' + link.id : '';
const fields = (state) => [
  ...(state?.projects ?? []).map((project) => ({ kind: 'project', id: project.id, label: project.displayName ?? project.name ?? project.id })),
  ...[...(state?.runs ?? []), ...(state?.archivedRuns ?? [])].map((run) => ({ kind: 'run', id: run.id, label: goalTitle(run.goal) })),
];

function linkedTarget(link, catalog) {
  if (!link) return '';
  let action = '';
  if (link.kind === 'run') {
    const active = catalog?.runs?.some((run) => run.id === link.id);
    if (active || catalog?.archivedRuns?.some((run) => run.id === link.id)) {
      action = button('실행 보기', active ? 'open-run' : 'open-archive',
        'data-run="' + e(link.id) + '"' + (active ? '' : ' data-focus-archive="true"'), 'small');
    }
  } else {
    const workspaces = catalog?.workspaces?.filter((workspace) => workspace.projectId === link.id) ?? [];
    const project = catalog?.projects?.find((item) => item.id === link.id);
    const main = workspaces.find((workspace) => workspace.path === project?.path) ?? workspaces[0];
    if (main) action = button('작업 공간 열기', 'open-workspace', 'data-workspace="' + e(main.id) + '"', 'small');
  }
  return '<div class="focus-link"><span>' + (link.kind === 'run' ? 'Auto App · ' : '프로젝트 · ') + e(link.label) + '</span>' + action + '</div>';
}

function historyList(records, expanded, catalog) {
  if (!records.length) return '<p class="hint spacer">오늘 저장한 집중 기록이 없습니다.</p>';
  return '<details class="focus-history"' + (expanded ? ' open' : '') + '><summary>오늘의 집중 기록 · ' + records.length + '개</summary>' +
    '<ul>' + records.map((record) => '<li class="track"><strong>' + e(record.goal) + '</strong><p>타이머 경과 ' +
      countdown(record.elapsedMs, Math.floor) + ' · ' + (record.reason === 'elapsed' ? '30분 경과' : '직접 마침') +
      ' · ' + outcomes[record.result] + '</p>' + linkedTarget(record.link, catalog) +
      (record.note ? '<p>진행 내용 / 다음 할 일 · ' + e(record.note) + '</p>' : '') + '</li>').join('') + '</ul></details>';
}

/** Focus owns its small DOM subtree and never refreshes the Auto App or Today data. */
export function createFocusPanel({ app, request, catalog }) {
  let view, deadlineCheck, dayCheck, timer, loading, busy = false, message = '', expanded = false;
  let draft = {}, resultDraft = {};
  const card = () => app.querySelector('#focus-card');
  const header = () => app.querySelector('[data-focus-header]');
  const submit = (label) => '<button class="button primary" type="submit">' + label + '</button>';

  function rememberHistory() {
    expanded = card()?.querySelector('.focus-history')?.open ?? expanded;
  }

  function draw() {
    const root = card();
    if (root) {
      rememberHistory();
      const session = view?.session;
      let body;
      if (!view) {
        body = message ? button('다시 불러오기', 'focus-reload', '', 'small') : '<p class="hint" role="status">집중 상태를 불러오는 중입니다.</p>';
      } else if (!session) {
        const links = fields(catalog());
        const group = (kind, label) => '<optgroup label="' + label + '">' +
          options(links.filter((link) => link.kind === kind).map((link) => ({ value: linkKey(link), label: link.label })), draft.link) + '</optgroup>';
        body = '<form id="focus-start"><label class="label" for="focus-goal">이번 30분에 할 일</label>' +
          '<input class="field" id="focus-goal" name="goal" maxlength="160" required value="' + e(draft.goal) + '">' +
          '<label class="label" for="focus-link">프로젝트 또는 기존 실행 연결 (선택)</label>' +
          '<select class="field" id="focus-link" name="link"><option value="">연결 안 함</option>' +
          group('project', '프로젝트') + group('run', 'Auto App 실행') + '</select><div class="actions">' + submit('30분 집중 시작') + '</div></form>';
        if (view.continuation) {
          body += '<div class="focus-next"><strong>' + e(view.continuation.goal) + '</strong>' +
            (view.continuation.note ? '<p class="hint">다음 할 일 · ' + e(view.continuation.note) + '</p>' : '') +
            '<div class="actions">' + button('다음 30분으로 이어하기', 'focus-continue') + '</div></div>';
        }
      } else {
        const status = session.status;
        body = '<p class="focus-goal">' + e(session.goal) + '</p>' + linkedTarget(session.link, catalog()) +
          (session.carry ? '<p class="focus-note hint">다음 할 일 · ' + e(session.carry) + '</p>' : '');
        if (status === 'review') {
          body += '<p class="focus-finished" role="status">' + (session.reason === 'elapsed' ? '집중 시간이 끝났어요' : '집중을 마쳤어요') +
            ' · 타이머 경과 ' + countdown(BLOCK_MS - session.remainingMs, Math.floor) + '</p>' +
            '<form id="focus-record"><label class="label" for="focus-result">결과</label><select class="field" id="focus-result" name="result" required>' +
            '<option value="">결과 선택</option>' + options(Object.entries(outcomes).map(([value, label]) => ({ value, label })), resultDraft.result) + '</select>' +
            '<label class="label" for="focus-note">진행 내용 / 다음 할 일 (선택)</label>' +
            '<input class="field" id="focus-note" name="note" maxlength="200" value="' + e(resultDraft.note) + '">' +
            '<div class="actions">' + submit('결과 저장') + '</div></form>';
        } else {
          body += '<div class="focus-note hint">시작 ' + e(localDate(session.startedAt)) + ' · 예정 종료 ' +
            (status === 'paused' ? '재개 시 계산' : e(localDate(session.deadlineAt))) + '</div>' +
            '<progress class="focus-progress" max="' + BLOCK_MS + '" value="0" aria-label="타이머 경과"></progress>' +
            '<div class="actions">' + button(status === 'paused' ? '재개' : '일시정지', status === 'paused' ? 'focus-resume' : 'focus-pause', '', 'primary') +
            button('마치기', 'focus-finish') + '</div>';
        }
      }
      root.innerHTML = '<div class="card-head"><h2 id="focus-heading">30분 집중</h2>' +
        (view && session?.status !== 'review' ? '<span class="focus-clock mono" role="timer" aria-label="남은 시간" data-focus-clock></span>' : '') +
        '</div><p class="callout error" role="alert" data-focus-error hidden></p>' + body +
        (view ? historyList(view.history, expanded, catalog()) : '');
      feedback();
    }
    tick();
  }

  function feedback() {
    const root = card();
    const alert = root?.querySelector('[data-focus-error]');
    if (alert) {
      alert.textContent = message || view?.warning || '';
      alert.hidden = !alert.textContent;
    }
    for (const control of root?.querySelectorAll('[data-action^="focus-"], button[type="submit"]') ?? []) {
      control.disabled = busy || Boolean(view?.warning);
    }
  }

  function accept(next) {
    if (view && next.revision < view.revision) return;
    const changed = !view || next.revision !== view.revision || next.day !== view.day || next.warning !== view.warning;
    if (next.session?.id !== view?.session?.id) resultDraft = {};
    view = next;
    if (changed) draw();
  }

  function sync() {
    if (!loading) {
      loading = request('focus.snapshot').then((next) => {
        if (!view) message = '';
        accept(next);
      }).catch(() => {
        if (!view) {
          message = '집중 상태를 불러오지 못했습니다. 다시 시도해 주세요.';
          draw();
        }
      }).finally(() => { loading = null; });
    }
    return loading;
  }

  function stopClock() {
    clearTimeout(timer);
    timer = undefined;
  }

  function tick() {
    stopClock();
    const session = view?.session;
    const headerButton = header();
    if (headerButton) headerButton.hidden = !session;
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const ms = remaining(session, now);
    const paused = session?.status === 'paused';
    const ended = session?.status === 'review' || (session && !ms && !paused);
    const time = countdown(ms);
    if (headerButton && session) {
      const text = ended ? '집중 결과' : time + (paused ? ' 정지' : '');
      if (headerButton.textContent !== text) {
        headerButton.textContent = text;
        headerButton.setAttribute('aria-label', ended ? '집중 결과 입력' : '30분 집중 · 남은 시간 ' + time + (paused ? ' · 일시정지' : ''));
      }
    }
    const clock = card()?.querySelector('[data-focus-clock]');
    if (clock && clock.textContent !== time) clock.textContent = time;
    const progress = card()?.querySelector('.focus-progress');
    if (progress) progress.value = BLOCK_MS - ms;
    if (session?.status === 'running' && !ms && deadlineCheck !== view.revision) {
      deadlineCheck = view.revision;
      void sync();
    }
    const midnight = view ? Date.parse(view.day + 'T00:00:00+09:00') + 86_400_000 : null;
    if (midnight != null && midnight <= now && card() && dayCheck !== view.day) {
      dayCheck = view.day;
      void sync();
    }
    const delay = session?.status === 'running' && ms > 0 ? (ms % 1000 || 1000) : Infinity;
    const next = Math.min(delay, midnight > now && card() ? midnight - now : Infinity);
    if (Number.isFinite(next)) timer = setTimeout(tick, next);
  }

  async function change(action, input = {}) {
    if (busy || !view) return;
    busy = true;
    message = '';
    feedback();
    try {
      const next = await request('focus.update', { action, revision: view.revision, ...input });
      if (action === 'start' || action === 'continue') draft = {};
      accept(next);
      if (card()?.contains(document.activeElement) || document.activeElement === document.body) {
        card()?.focus({ preventScroll: true });
      }
    } catch (error) {
      message = error.message;
      await sync();
    } finally {
      busy = false;
      feedback();
    }
  }

  return {
    draw, accept, sync, stopClock, rememberHistory,
    dataChanged(target) {
      if (target.form?.id === 'focus-start') draft[target.name] = target.value;
      else if (target.form?.id === 'focus-record') resultDraft[target.name] = target.value;
      else return false;
      return true;
    },
    async submit(form) {
      const values = new FormData(form);
      if (form.id === 'focus-start') {
        const link = fields(catalog()).find((item) => linkKey(item) === values.get('link')) ?? null;
        await change('start', { goal: values.get('goal'), link });
      } else {
        await change('record', { id: view?.session?.id, result: values.get('result'), note: values.get('note') });
      }
    },
    command(action) {
      if (action === 'reload') return sync();
      return change(action, { id: action === 'continue' ? view?.continuation?.id : view?.session?.id });
    },
    resume() {
      if (document.visibilityState === 'hidden') stopClock();
      else { tick(); void sync(); }
    },
  };
}
