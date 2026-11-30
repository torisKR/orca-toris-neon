/**
 * Mounts the 실행 큐 section (panel/queueview.mjs) under the Auto App heading. panel/studio.mjs
 * re-renders #app from scratch, so this module keeps one section element and puts it back after
 * every render; its own events stop at the section, so studio's form tracking never sees them.
 * The add form lives in a <dialog> outside #app: a studio re-render never interrupts typing (or an
 * IME composition) there. "실행 열기" and "PR 열기" use studio's own open-run and external actions.
 */
import { queueBody, queueForm, addPayload } from './queueview.mjs';

const bridge = window.orca;
const app = document.querySelector('#app');
const root = document.createElement('section');
root.id = 'run-queue';
root.className = 'card rq';
root.setAttribute('aria-labelledby', 'rq-title');
root.innerHTML = '<div class="rq-heading"><h2 id="rq-title">실행 큐</h2><p class="hint">Auto App 작업을 순서대로 하나씩 돌리고, 통과하면 PR로 병합한 뒤 배포 봇에 넘깁니다.</p></div>' +
  '<div data-rq="body" aria-live="polite"></div><p class="rq-status" data-rq="status" role="status"></p>' +
  '<div class="actions"><button type="button" class="button small" data-queue-action="open-add" data-id="add" aria-haspopup="dialog">+ 항목 추가</button></div>';
const dialog = document.createElement('dialog');
dialog.className = 'rq-dialog';
dialog.setAttribute('aria-labelledby', 'rq-dialog-title');
dialog.innerHTML = '<div class="rq-dialog-head"><h2 id="rq-dialog-title">실행 큐에 항목 추가</h2><button type="button" class="icon-button" data-rq-close aria-label="닫기">×</button></div><div data-rq="form"></div><p class="rq-status" data-rq="dialog-status" role="status"></p>';
const body = root.querySelector('[data-rq="body"]');
const status = root.querySelector('[data-rq="status"]');
const formSlot = dialog.querySelector('[data-rq="form"]');
const dialogStatus = dialog.querySelector('[data-rq="dialog-status"]');
const start = { hours: 7, minLeftMinutes: 90 }; // the start inputs keep what was typed across re-renders
let summary = null, projects = [], formKey = null, lastFocus = null;

const request = (name, input = {}) => bridge.plugin.request(name, input, { timeoutMs: 120000 });
const say = (target, text, error = false) => { target.textContent = text; target.classList.toggle('error', error); };
const clearError = () => { if (status.classList.contains('error')) say(status, ''); };

function render() {
  const focused = body.contains(document.activeElement) ? document.activeElement : null;
  body.innerHTML = queueBody(summary, { now: Date.now(), projects, start });
  if (focused?.dataset?.queueAction) body.querySelector('[data-queue-action="' + CSS.escape(focused.dataset.queueAction) + '"][data-id="' + CSS.escape(focused.dataset.id ?? '') + '"]')?.focus({ preventScroll: true });
  else if (focused?.id) body.querySelector('#' + CSS.escape(focused.id))?.focus({ preventScroll: true });
  const key = JSON.stringify(projects.map((project) => project.id));
  if (key !== formKey && !dialog.open) { formSlot.innerHTML = queueForm(projects); formKey = key; } // never while the dialog is open
}
// Only the Auto App heading (the Agents tab reuses the same hero classes).
const autoAppHero = () => [...app.querySelectorAll('.hero.flow-tab')].find((hero) => hero.querySelector('h1')?.textContent.trim() === 'Auto App');
function place() {
  const hero = autoAppHero();
  if (!hero) return;
  if (hero.nextElementSibling === root) return;
  hero.after(root);
  if (lastFocus && root.contains(lastFocus) && (document.activeElement === document.body || !document.activeElement)) lastFocus.focus({ preventScroll: true });
}
async function load() {
  try {
    const view = await request('queue.get');
    projects = view.projects ?? [];
    summary = view;
    render();
    clearError();
  } catch (error) { say(status, '실행 큐를 불러오지 못했습니다: ' + (error.message ?? error), true); }
}

function plan(action, id) {
  const index = (summary?.items ?? []).findIndex((item) => item.id === id);
  if (action === 'start') return ['queue.start', { ...start }, '큐를 시작했습니다. 맨 위 대기 항목부터 하나씩 실행합니다.'];
  if (action === 'pause') return ['queue.pause', {}, '큐를 일시 중지했습니다. 진행 중인 항목은 계속합니다.'];
  if (action === 'resume') return ['queue.resume', {}, '큐를 재개했습니다.'];
  if (action === 'remove') return ['queue.remove', { id }, '큐에서 뺐습니다.'];
  if (action === 'up') return ['queue.move', { id, to: index - 1 }, '한 칸 위로 옮겼습니다.'];
  if (action === 'down') return ['queue.move', { id, to: index + 1 }, '한 칸 아래로 옮겼습니다.'];
  return null;
}

// The section's own events end here; studio's open-run and external buttons still reach #app.
for (const type of ['input', 'change', 'keydown']) root.addEventListener(type, (event) => event.stopPropagation());
root.addEventListener('input', (event) => {
  if (event.target.id === 'rq-hours') start.hours = event.target.value;
  if (event.target.id === 'rq-minleft') start.minLeftMinutes = event.target.value;
});
root.addEventListener('focusin', (event) => { lastFocus = event.target; });
root.addEventListener('focusout', (event) => { if (event.relatedTarget && !root.contains(event.relatedTarget)) lastFocus = null; });
root.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-queue-action]');
  if (!target) return;
  event.stopPropagation();
  if (target.disabled) return;
  if (target.dataset.queueAction === 'open-add') { say(dialogStatus, ''); dialog.showModal(); dialog.querySelector('#rq-project')?.focus(); return; }
  const planned = plan(target.dataset.queueAction, target.dataset.id);
  if (!planned) return;
  const [name, input, done] = planned;
  target.disabled = true;
  try { summary = { ...summary, ...(await request(name, input)) }; render(); say(status, done); }
  catch (error) { say(status, error.message ?? String(error), true); }
  finally { target.disabled = false; }
});
dialog.addEventListener('click', (event) => { if (event.target === dialog || event.target.closest('[data-rq-close]')) dialog.close(); });
dialog.addEventListener('close', () => root.querySelector('[data-queue-action="open-add"]')?.focus());
dialog.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    await request('queue.add', addPayload(Object.fromEntries(new FormData(form))));
    form.querySelector('[name="goal"]').value = '';
    dialog.close();
    say(status, '큐에 추가했습니다.');
    await load();
  } catch (error) { say(dialogStatus, error.message ?? String(error), true); }
  finally { submit.disabled = false; }
});

if (bridge?.plugin && app) {
  document.body.append(dialog);
  new MutationObserver(place).observe(app, { childList: true });
  bridge.plugin.on('queue.changed', (next) => { summary = { ...next, projects }; render(); clearError(); });
  setInterval(() => { if (root.isConnected && summary?.window?.status === 'running' && !body.contains(document.activeElement)) render(); }, 30_000); // the time-left line
  place();
  load();
}
