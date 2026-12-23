/**
 * Mounts the App Store tab (panel/appstoreview.mjs) in the slot panel/studio.mjs leaves for it. Studio
 * re-renders #app from scratch, so one root element is kept and put back; typing in the form survives.
 */
import { appStoreView, appList, countText } from './appstoreview.mjs';

const bridge = window.orca, app = document.querySelector('#app');
const root = document.createElement('div');
const view = { accounts: null, selected: null, form: null, filters: { query: '', status: 'all' }, loading: false, message: null };
let loaded = false, lastFocus = null;
const request = (name, input = {}) => bridge.plugin.request(name, input, { timeoutMs: 120000 });
const current = () => view.accounts?.find((item) => item.id === view.selected) ?? view.accounts?.[0];
const put = (account) => { view.accounts = (view.accounts ?? []).some((item) => item.id === account.id) ? view.accounts.map((item) => item.id === account.id ? account : item) : [...(view.accounts ?? []), account]; };

function render() {
  const open = new Set([...root.querySelectorAll('details[open][data-disclosure]')].map((item) => item.dataset.disclosure));
  root.innerHTML = appStoreView(view);
  for (const item of root.querySelectorAll('details[data-disclosure]')) item.open = open.has(item.dataset.disclosure);
}
async function run(work, done) {
  view.message = null;
  try { await work(); view.message = done ? { text: done } : null; }
  catch (error) { view.message = { text: error.message ?? String(error), error: true }; }
  finally { view.loading = false; }
}
async function check(accountId) {
  view.loading = true; render();
  await run(async () => put(await request('appstore.check', { accountId })));
  render();
}
function place() {
  const slot = app.querySelector('[data-appstore-slot]');
  if (!slot || slot.firstChild === root) return;
  slot.append(root);
  if (lastFocus && root.contains(lastFocus) && document.activeElement === document.body) lastFocus.focus({ preventScroll: true });
  if (loaded) return;
  loaded = true;
  render();
  void run(async () => { view.accounts = (await request('appstore.list')).accounts; }).then(() => { if (view.message?.error) loaded = false; render(); });
}

const actions = {
  new: () => { view.form = 'new'; view.message = null; }, close: () => { view.form = null; view.message = null; },
  edit: (id) => { view.form = id; view.message = null; }, select: (id) => { view.selected = id; view.message = null; }
};
root.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-as]');
  if (!target) return; // links use studio's own external action
  event.stopPropagation();
  const { as, account } = target.dataset;
  if (as === 'check') return check(account);
  if (as === 'remove') {
    if (target.dataset.confirm !== 'yes') { target.dataset.confirm = 'yes'; target.textContent = '다시 눌러 연결 해제'; return; }
    await run(async () => { await request('appstore.account.remove', { accountId: account }); view.accounts = view.accounts.filter((item) => item.id !== account); }, '연결과 보관한 키를 지웠습니다.');
  } else actions[as]?.(account);
  render();
  if (view.form) root.querySelector('#as-name')?.focus();
});
root.addEventListener('submit', async (event) => {
  event.preventDefault(); event.stopPropagation();
  const form = event.target, submit = form.querySelector('[type="submit"]'), values = Object.fromEntries(new FormData(form));
  submit.disabled = true;
  try {
    const account = await request('appstore.account.save', { ...values, ...(form.dataset.account ? { id: form.dataset.account } : {}) });
    put(account); view.selected = account.id; view.form = null;
    await check(account.id);
  } catch (error) { // keep what was typed; only the secret fields are cleared below
    form.querySelector('[data-as-error]')?.remove();
    const note = Object.assign(document.createElement('p'), { className: 'callout error', textContent: error.message ?? String(error) });
    note.dataset.asError = ''; note.setAttribute('role', 'alert'); form.append(note);
  } finally { form.querySelector('[name="keyText"]').value = ''; submit.disabled = false; }
});
for (const type of ['input', 'change', 'keydown']) root.addEventListener(type, (event) => event.stopPropagation()); // not studio's drafts
root.addEventListener('focusin', (event) => { lastFocus = event.target; });
root.addEventListener('input', (event) => {
  if (event.target.id === 'as-search') view.filters.query = event.target.value;
  else if (event.target.id === 'as-status') view.filters.status = event.target.value;
  else return;
  root.querySelector('[data-as-results]').innerHTML = appList(current().apps, view.filters);
  root.querySelector('[data-as-count]').textContent = countText(current().apps, view.filters);
});

if (bridge?.plugin && app) { new MutationObserver(place).observe(app, { childList: true }); place(); }
