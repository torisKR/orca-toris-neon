import { fileURLToPath } from 'node:url';
import { readBuildInfo } from './buildinfo.mjs';
import { createRuntime } from './runtime.mjs';
import { createPlayService } from './play.mjs';
import { createAppStoreService, appStoreHandlers } from './appstore.mjs';
import { createTodayService } from './today.mjs';
import { createFocus } from './focus.mjs';
import { createEccAdvisor } from './ecc.mjs';
import { createVisualAdvisor, createLaunchOverrides } from './visual.mjs';
import { createPreflight, preflightHandlers } from './preflight.mjs';
import { createPlayLinks } from './playlinks.mjs';
import { playLinkHandlers } from './playactions.mjs';
import { createRemoteControl } from './remote.mjs';
import { diskHandlers } from './disk.mjs';
import { createHistoryExport } from './historyexport.mjs';
import { queueForWorker, tapStatePosts } from './queue.mjs';
import { createBotNews } from './botnews.mjs';

let activeRuntime, runQueue, activeFocus, botNews;
const subscriptions = [];
const inputObject = (input) => {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('요청 입력은 객체여야 합니다.'), { code: 'invalid_params' });
  }
  return input;
};

/** Native Orca worker. All external actions stay behind Orca's granted host APIs. */
export default async function activate(orca) {
  const secrets = {
    get: async (key) => (await orca.host.call('secrets.get', { key })).value,
    set: (key, value) => orca.host.call('secrets.set', { key, value }),
    delete: (key) => orca.host.call('secrets.delete', { key }),
    protection: () => orca.host.call('secrets.protection', {})
  };
  const play = createPlayService({ storage: orca.storage, secrets });
  const appStore = createAppStoreService({ storage: orca.storage, secrets });
  // An approved submission names its store (src/approval.mjs); each store checks its own account and app.
  const submissionAccount = (target, options) => (target.store === 'appstore' ? appStore : play).submissionAccount(target, options);
  const launchOverrides = createLaunchOverrides({ log: (line) => orca.log?.('Toris Neon ' + line) });
  // Runs only when orca-plugin.json lists the hook; otherwise launches record "not applied".
  try { subscriptions.push(orca.hooks?.on?.('agent.launch.before', (event, next) => launchOverrides.handle(event, next))); }
  catch (error) { orca.log?.('Toris Neon: agent.launch.before hook unavailable: ' + String(error?.message ?? error)); }
  // Which code is running: version, commit, dev folder or installed release (src/buildinfo.mjs).
  const buildInfo = await readBuildInfo({ root: fileURLToPath(new URL('..', import.meta.url)) });
  if (buildInfo.error) orca.log?.('Toris Neon build info: ' + buildInfo.error);
  const runtime = createRuntime({
    orca: tapStatePosts(orca, () => runQueue?.poke()), buildInfo, resolvePlayAccount: submissionAccount, readPlayApp: (input) => play.appSnapshot(input), readAppStoreApp: appStore.appSnapshot, eccAdvisor: createEccAdvisor(),
    visualAdvisor: createVisualAdvisor(), launchOverrides
  });
  activeRuntime = runtime;
  await runtime.initialize();
  const today = createTodayService({ orca, getState: runtime.getState });
  const focus = activeFocus = createFocus({
    storage: orca.storage,
    publish: (state) => orca.panels.post('focus.changed', state),
    notify: async (goal) => {
      if (await orca.settings?.get('notifications') !== false) {
        await orca.host.call('notifications.show', { title: '집중 시간이 끝났어요', body: goal });
      }
    },
    log: (error) => orca.log?.('Toris Neon 30분 집중: ' + String(error?.message ?? error))
  });
  // Restore the deadline even when the panel is closed.
  void focus.snapshot().catch((error) => orca.log?.('Toris Neon 30분 집중: ' + error.message));
  // Which stages can run (src/preflight.mjs): on the run card, and fresh before every start. Reports only.
  const preflight = createPreflight({
    getRun: (runId) => runtime.handlers['runs.get']({ runId }),
    call: (method, params) => orca.host.call(method, params),
    submissionAccounts: () => play.listSubmissionAccounts(), appStoreApps: () => appStore.releaseApps()
  });
  // Play Store tab: a Play app linked to a project, and what it can start (src/playlinks.mjs, src/playactions.mjs).
  const links = createPlayLinks({ storage: orca.storage, listAccounts: () => play.list(), call: (method, params) => orca.host.call(method, params) });
  const allRuns = () => { const state = runtime.getState(); return [...state.runs, ...state.archivedRuns]; };
  // 다른 PC용 기록 내보내기 (src/historyexport.mjs): only when the person presses export.
  const history = createHistoryExport({ getRuns: allRuns, settings: orca.settings, receiptRoot: runtime.receiptRoot, readPlay: () => play.list() });
  const neonHandlers = {
    ...runtime.handlers,
    ...preflightHandlers({ preflight, start: runtime.handlers['runs.start'], log: (line) => orca.log?.(line) }),
    ...playLinkHandlers({ play, links, getRuns: allRuns, createRun: runtime.handlers['runs.create'] }),
    ...diskHandlers({ getRuns: allRuns, receiptRoot: runtime.receiptRoot }), // per-run disk use and cleanup preview (src/disk.mjs), on request only
    'history.export': (input) => history.export(input),
    'play.submissionAccounts': () => play.listSubmissionAccounts(),
    'play.account.save': (input) => play.saveAccount(input),
    'play.account.remove': (input) => play.removeAccount(input),
    'play.check': (input) => play.check(input),
    ...appStoreHandlers(appStore), // App Store tab, read-only (src/appstore.mjs)
    'focus.snapshot': focus.snapshot,
    'focus.update': focus.update,
    'today.snapshot': (input) => today.snapshot(input),
    'today.save': (input) => today.save(input),
    'today.resume': (input) => today.resume(input)
  };
  runQueue = queueForWorker({ orca, handlers: neonHandlers, readPlay: () => play.list() }); // 실행 큐 (src/queue.mjs): starts runs like the panel does
  await runQueue.initialize();
  Object.assign(neonHandlers, runQueue.handlers);
  // 봇이 맡긴 일의 결과를 그 봇에게 알림 (src/botnews.mjs)
  botNews = createBotNews({ getRuns: () => runtime.getState().runs, getItems: () => runQueue.summary().items, storage: orca.storage, settings: orca.settings, log: (line) => orca.log?.(line) });
  await botNews.initialize();
  // Bots and other callers (src/remote.mjs): the same contract as the command neon.remote; docs/ROADMAP.md lists the paths.
  const remote = createRemoteControl({ getRuns: () => [...allRuns(), ...runtime.prunedRequests()], createRun: neonHandlers['runs.create'], startRun: neonHandlers['runs.start'], resumeRun: neonHandlers['runs.resume'] });
  const handlers = { ...neonHandlers, 'remote.request': (input) => remote.request(input) };
  for (const [name, handler] of Object.entries(handlers)) {
    subscriptions.push(orca.panels.handle(name, (input) => handler(inputObject(input))));
  }
  subscriptions.push(
    orca.commands.register('neon.today', async () => {
      const summary = await today.snapshot({});
      return JSON.stringify(summary, null, 2);
    }),
    orca.commands.register('neon.graph', () => {
      const state = runtime.getState();
      return state.runs.length
        ? state.runs.map((run) => run.goal + ' · ' + run.status + ' · ' + run.nodes.filter((node) => node.status === 'passed').length + '/' + run.nodes.length).join('\n')
        : '오른쪽 사이드바의 TORIS NEON 패널에서 Auto App 실행 계획을 만드세요.';
    }),
    orca.commands.register('neon.remote', (args) => remote.request(args)),
    orca.commands.register('neon.play', async () => {
      const { accounts } = await play.list();
      return accounts.length
        ? accounts.map((account) => account.name + ' · ' + (account.hasCredential ? '연결됨' : '계정 설정 확인')).join('\n')
        : '오른쪽 TORIS NEON → Play Store에서 읽기 전용 서비스 계정을 연결하세요.';
    })
  );
  orca.log?.('TORIS NEON worker ready. Saved runs reconciled; no previous task was launched twice.');
}

export async function deactivate() {
  await botNews?.dispose();
  await runQueue?.dispose(); // before the runtime: an in-flight queue step still calls its handlers
  activeRuntime?.dispose();
  for (const subscription of subscriptions.splice(0)) subscription?.dispose?.();
  await activeFocus?.dispose();
  activeFocus = undefined;
  await activeRuntime?.flush();
  activeRuntime = undefined;
}
