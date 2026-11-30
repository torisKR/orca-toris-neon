/**
 * 실행 큐 section of the Auto App tab: renderers only (panel/queue.mjs mounts and wires them).
 * Shows the queue window, every item in order with its state, run and PR links, the deploy
 * handoff and why an item needs a person. Every worker value is escaped with e().
 */
import { e, localDate } from './kit.mjs';
import { KINDS, KIND_NAMES } from './newflow.mjs';

export const STATE_LABELS = Object.freeze({
  waiting: '대기', running: '실행 중', merging: '병합 중', 'deploy-requested': '배포 요청됨',
  done: '완료', 'needs-person': '사람 확인 필요', failed: '실패', skipped: '건너뜀'
});
const BADGE = { waiting: 'pending', running: 'running', merging: 'review', 'deploy-requested': 'passed', done: 'completed', 'needs-person': 'blocked', failed: 'failed', skipped: 'skipped' };
const GOAL_MAX = 5400; // runs.create's 6000 minus the unattended rule the worker appends (src/queueitem.mjs)

const duration = (minutes) => (minutes >= 60 ? Math.floor(minutes / 60) + '시간 ' : '') + (minutes % 60) + '분';
const qbutton = (label, action, id, { disabled = false, aria = '', primary = false } = {}) =>
  '<button type="button" class="button small' + (primary ? ' primary' : '') + '" data-queue-action="' + action + '" data-id="' + e(id) + '"' + (aria ? ' aria-label="' + e(aria) + '"' : '') + (disabled ? ' disabled' : '') + '>' + label + '</button>';

function windowLine(window, now) {
  if (!window) return '<p class="rq-window"><span class="badge pending">시작 전</span> 큐를 시작하면 위에서부터 하나씩 실행합니다. 앞 항목이 끝나야 다음 항목을 시작합니다.</p>';
  const left = Math.max(0, Math.floor((window.deadlineAt - now) / 60_000));
  const rule = '남은 시간이 ' + window.minLeftMinutes + '분 미만이면 새 항목을 시작하지 않습니다. 진행 중인 항목은 끝까지 갑니다.';
  if (window.status === 'ended') return '<p class="rq-window"><span class="badge completed">끝남</span> ' + e(localDate(window.endedAt)) + (window.endReason ? ' · ' + e(window.endReason) : '') + '</p>';
  const state = window.status === 'paused' ? '<span class="badge paused">일시 중지</span> 새 항목은 시작하지 않습니다 · ' : '<span class="badge running">진행 중</span> ';
  return '<p class="rq-window">' + state + '<strong>' + duration(left) + ' 남음</strong> (마감 ' + e(localDate(window.deadlineAt, true)) + ') · ' + rule + '</p>';
}

function windowControls(window, start) {
  if (window?.status === 'running') return '<div class="actions">' + qbutton('일시 중지', 'pause', 'window') + '</div>';
  if (window?.status === 'paused') return '<div class="actions">' + qbutton('재개', 'resume', 'window', { primary: true }) + '</div>';
  return '<div class="rq-start"><div><label class="label" for="rq-hours">실행 시간(시간)</label><input class="field" id="rq-hours" type="number" min="0.25" max="24" step="0.25" value="' + e(start.hours) + '"></div>' +
    '<div><label class="label" for="rq-minleft">시작 기준 남은 시간(분)</label><input class="field" id="rq-minleft" type="number" min="0" max="600" step="5" value="' + e(start.minLeftMinutes) + '"></div>' +
    qbutton('큐 시작', 'start', 'window', { primary: true }) + '</div>';
}

function afterLine(after) {
  if (after?.merge !== 'pr') return '병합 안 함';
  return 'PR 병합(squash)' + (after.deploy === 'bot' ? ' → 배포 봇' : '');
}

function links(item, deployBot) {
  const parts = [];
  if (item.runId) parts.push('<button type="button" class="button small" data-action="open-run" data-run="' + e(item.runId) + '">실행 열기</button>');
  if (item.prUrl) parts.push('<button type="button" class="button small" data-action="external" data-url="' + e(item.prUrl) + '">PR 열기</button>');
  if (item.mergeCommit) parts.push('<span class="mono">병합 ' + e(item.mergeCommit.slice(0, 8)) + '</span>');
  if (item.version?.versionCode) parts.push('<span class="mono">' + e((item.version.versionName ?? '') + ' (' + item.version.versionCode + ')') + '</span>');
  if (item.versionCI) parts.push('<span class="mono">versionCI</span>');
  if (item.handoff) parts.push('<span class="rq-deploy">배포: ' + e(item.handoff.to ?? deployBot) + '에 요청함' + (item.handoff.messageId ? ' · 메시지 ' + e(item.handoff.messageId) : '') + '</span>');
  else if (item.after?.deploy === 'bot' && !['needs-person', 'failed', 'skipped'].includes(item.state)) parts.push('<span class="rq-deploy subtle">배포: 병합 확인 후 ' + e(deployBot) + '에 넘김</span>');
  return parts.length ? '<div class="rq-links">' + parts.join('') + '</div>' : '';
}

function itemRow(item, index, { projects, firstWaiting, lastWaiting, deployBot }) {
  const project = projects.find((entry) => entry.id === item.projectId)?.name ?? item.projectId;
  const meta = [project, KIND_NAMES[item.kind] ?? item.kind, afterLine(item.after), item.progress ? item.progress.passed + '/' + item.progress.total + '단계' : ''].filter(Boolean);
  const waiting = item.state === 'waiting';
  return '<li class="rq-item" data-state="' + e(item.state) + '">' +
    '<div class="rq-head"><span class="rq-index">' + (index + 1) + '</span><strong class="rq-title">' + e(item.title) + '</strong><span class="badge ' + (Object.hasOwn(BADGE, item.state) ? BADGE[item.state] : 'pending') + '">' + e(Object.hasOwn(STATE_LABELS, item.state) ? STATE_LABELS[item.state] : item.state) + '</span></div>' +
    '<p class="rq-meta">' + meta.map(e).join(' · ') + '</p>' +
    (item.waitingOn ? '<p class="rq-note warn">기다리는 것: ' + e(item.waitingOn) + '</p>' : '') +
    (item.reason ? '<p class="rq-note' + (['needs-person', 'failed'].includes(item.state) ? ' error' : '') + '">' + e(item.reason) + '</p>' : '') +
    (item.fallbacks ? '<p class="rq-meta">시작 화면 때문에 codex로 옮긴 단계 ' + item.fallbacks + '개</p>' : '') +
    links(item, deployBot) +
    (waiting ? '<div class="rq-controls">' + qbutton('↑', 'up', item.id, { aria: item.title + ' 위로', disabled: item.id === firstWaiting }) +
      qbutton('↓', 'down', item.id, { aria: item.title + ' 아래로', disabled: item.id === lastWaiting }) + qbutton('빼기', 'remove', item.id, { aria: item.title + ' 큐에서 빼기' }) + '</div>' : '') +
    '</li>';
}

/** Window, controls and items; re-rendered on every queue.changed. */
export function queueBody(summary, { now = Date.now(), projects = [], start = { hours: 7, minLeftMinutes: 90 } } = {}) {
  const items = summary?.items ?? [];
  const waiting = items.filter((item) => item.state === 'waiting');
  const ctx = { projects, firstWaiting: waiting[0]?.id, lastWaiting: waiting.at(-1)?.id, deployBot: summary?.deployBot ?? 'deploy bots' };
  return (summary?.saveError ? '<p class="rq-note error" role="alert">' + e(summary.saveError) + '</p>' : '') + windowLine(summary?.window, now) + windowControls(summary?.window, start) +
    (items.length ? '<ol class="rq-list">' + items.map((item, index) => itemRow(item, index, ctx)).join('') + '</ol>'
      : '<p class="hint">큐가 비어 있습니다. 아래에서 프로젝트별 작업을 추가하세요.</p>');
}

/** The add-item form; rendered once per project list so typing is never interrupted. */
export function queueForm(projects = []) {
  const projectOptions = '<option value="">프로젝트를 선택하세요</option>' + projects.map((project) => '<option value="' + e(project.id) + '">' + e(project.name) + '</option>').join('');
  const kindOptions = KINDS.map(([id, label]) => '<option value="' + e(id) + '"' + (id === 'feature' ? ' selected' : '') + '>' + e(label) + '</option>').join('');
  const check = (name, label, checked = false) => '<label class="checkbox"><input type="checkbox" name="' + name + '"' + (checked ? ' checked' : '') + '> ' + label + '</label>';
  return '<form class="rq-form" data-rq-form>' +
    '<div class="field-grid"><div><label class="label" for="rq-project">프로젝트</label><select class="field" id="rq-project" name="projectId" required>' + projectOptions + '</select></div>' +
    '<div><label class="label" for="rq-kind">개선 종류</label><select class="field" id="rq-kind" name="kind">' + kindOptions + '</select></div></div>' +
    '<label class="label" for="rq-goal">목표</label><textarea class="field" id="rq-goal" name="goal" maxlength="' + GOAL_MAX + '" required placeholder="무엇을 어디까지 바꿀지 적어 주세요. 무인 진행 규칙은 자동으로 붙습니다."></textarea>' +
    '<div class="rq-checks">' + check('design', '디자인·에셋 단계 포함') + check('payments', '결제·광고 단계 포함') + '</div>' +
    '<div class="field-grid"><div><label class="label" for="rq-base">기준 브랜치</label><input class="field" id="rq-base" name="baseBranch" placeholder="main" maxlength="128"></div>' +
    '<div><label class="label" for="rq-package">패키지 (배포 시 필요)</label><input class="field" id="rq-package" name="packageName" placeholder="com.example.app" maxlength="200"></div></div>' +
    '<div class="rq-checks">' + check('merge', '통과하면 PR로 병합(squash)', true) + check('deploy', '병합 후 배포 봇에 넘기기') + check('versionCI', 'versionCode는 CI가 매김 (버전 확인 건너뜀)') + '</div>' +
    '<div class="actions"><button type="submit" class="button primary small">큐에 추가</button></div></form>';
}

/** The form's values (FormData entries) as the queue.add input. */
export function addPayload(values) {
  const on = (name) => values[name] === 'on' || values[name] === true;
  return {
    projectId: String(values.projectId ?? ''), template: 'improve', kind: String(values.kind || 'feature'), goal: String(values.goal ?? '').trim(),
    options: { design: on('design'), payments: on('payments') }, baseBranch: String(values.baseBranch ?? '').trim() || 'main',
    after: { merge: on('merge') ? 'pr' : 'none', deploy: on('deploy') ? 'bot' : 'none' },
    ...(String(values.packageName ?? '').trim() ? { packageName: String(values.packageName).trim() } : {}),
    ...(on('versionCI') ? { versionCI: true } : {})
  };
}
