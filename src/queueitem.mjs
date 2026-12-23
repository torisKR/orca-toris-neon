/**
 * Run queue items (src/queue.mjs): what a person may put in the queue, the rule every queued goal
 * carries, and the small summary the panel gets. Every value that later reaches Neon, git, gh or
 * orca is checked here, once, when the item is added.
 */
import { KIND_LABELS } from './improve.mjs';

export const ITEM_STATES = Object.freeze(['waiting', 'running', 'merging', 'deploy-requested', 'done', 'needs-person', 'failed', 'skipped']);
export const IN_FLIGHT = new Set(['running', 'merging']);
export const FINISHED = new Set(['deploy-requested', 'done', 'needs-person', 'failed', 'skipped']);
export const DEFAULT_DEPLOY_BOT = 'deploy bots';
export const MAX_ITEMS = 30;
const MAX_GOAL = 6000; // runs.create's limit for the whole goal (src/flows.mjs)
const MAX_EVENTS = 12;

/** Appended to every queued goal: nobody answers questions during a queued run. */
export const UNATTENDED_RULE = [
  '## 무인 진행 규칙 (실행 큐)',
  '- 이 실행은 사람 없이 큐에서 돈다. 실제 결제, 실기기 TalkBack 제스처, Play Console·계정 권한처럼 사람이나 외부 계정이 필요한 확인은 notVerified에 이유와 함께 적고, 그것만으로 blocked로 멈추지 않는다.',
  '- 자동으로 확인할 수 있는 수용 조건이 모두 통과하면 passed로 보고한다. 코드 결함은 고치고, 정말로 진행할 수 없는 외부 조건(빌드 도구 없음 등)만 external로 보고한다.',
  '- 출시 서명·업로드·스토어 제출은 하지 않는다. 병합과 배포는 큐가 따로 진행한다.'
].join('\n');

const PROFILES = new Set(['fast', 'balanced', 'saver']);
const TEMPLATES = new Set(['improve', 'new-app']);
export const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]{1,128}$/;
export const PACKAGE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const AGENT = /^[a-z][a-z0-9-]{0,39}$/;
const APP_DIR = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*)(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

export const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const invalid = (message) => fail('invalid_params', message);
const text = (value, label, max) => {
  if (typeof value !== 'string' || !value.trim()) invalid(label + '이(가) 필요합니다.');
  if (value.length > max) invalid(label + '은(는) ' + max + '자 이하여야 합니다.');
  return value.trim();
};
const choice = (value, allowed, fallback, label) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (!allowed.has(value)) invalid(label + ' 값이 올바르지 않습니다: ' + String(value).slice(0, 40));
  return value;
};
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

/** The first meaningful line of a goal, for lists. */
export function titleOf(goal) {
  const line = String(goal ?? '').split(/\r?\n/).map((part) => part.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? '이름 없는 항목';
  return line.length > 80 ? line.slice(0, 79) + '…' : line;
}

function normalizeAssignments(value) {
  if (value === undefined || value === null) return null;
  if (!object(value)) invalid('assignments는 {agent, reviewer} 객체여야 합니다.');
  const out = {};
  for (const key of ['agent', 'reviewer']) {
    if (value[key] === undefined || value[key] === '') continue;
    if (typeof value[key] !== 'string' || !AGENT.test(value[key])) invalid('잘못된 에이전트 ID입니다: ' + String(value[key]).slice(0, 40));
    out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}

function normalizeAfter(value) {
  const after = object(value) ? value : {};
  const merge = choice(after.merge, new Set(['pr', 'none']), 'pr', '병합 방식');
  const deploy = choice(after.deploy, new Set(['bot', 'none']), 'none', '배포 방식');
  if (deploy === 'bot' && merge !== 'pr') invalid('배포 봇에는 PR로 병합한 커밋만 넘깁니다. 병합을 켜세요.');
  return { merge, deploy };
}

/** A validated, stored queue item; throws invalid_params for anything unsafe. */
export function normalizeItem(input, { id, at }) {
  if (!object(input)) invalid('큐 항목은 객체여야 합니다.');
  const template = choice(input.template, TEMPLATES, 'improve', '흐름');
  const goal = text(input.goal, '목표', MAX_GOAL - UNATTENDED_RULE.length - 2);
  const item = {
    id, createdAt: at, state: 'waiting', title: titleOf(goal),
    projectId: text(input.projectId, '프로젝트', 256), template, goal,
    kind: template === 'improve' ? choice(input.kind, new Set(Object.keys(KIND_LABELS)), 'feature', '개선 종류') : null,
    options: { design: input.options?.design === true, payments: input.options?.payments === true },
    baseBranch: input.baseBranch === undefined || input.baseBranch === '' ? 'main' : text(input.baseBranch, '기준 브랜치', 128),
    profile: choice(input.profile, PROFILES, null, '프로필'),
    assignments: normalizeAssignments(input.assignments),
    after: normalizeAfter(input.after),
    versionCI: input.versionCI === true,
    events: []
  };
  if (!BRANCH.test(item.baseBranch)) invalid('기준 브랜치 이름이 올바르지 않습니다.');
  if (input.packageName !== undefined && input.packageName !== '') {
    if (typeof input.packageName !== 'string' || !PACKAGE.test(input.packageName) || input.packageName.length > 200) invalid('패키지 이름은 com.example.app 형식이어야 합니다.');
    item.packageName = input.packageName;
  }
  if (input.appDir !== undefined && input.appDir !== '') {
    if (typeof input.appDir !== 'string' || input.appDir.length > 200 || !APP_DIR.test(input.appDir) || input.appDir.split('/').includes('..')) invalid('앱 폴더는 저장소 안의 상대 경로여야 합니다(예: apps/mobile).');
    item.appDir = input.appDir;
  }
  if (item.after.deploy === 'bot' && item.kind === 'ios') invalid('iOS 출시는 Play 배포 봇에 넘기지 않습니다. 배포를 끄세요.');
  if (item.after.deploy === 'bot' && !item.packageName) invalid('배포 봇에 넘기려면 패키지 이름이 필요합니다.');
  return item;
}

/** What runs.create receives for an item. */
export function runInput(item) {
  return {
    template: item.template, projectId: item.projectId, goal: item.goal + '\n\n' + UNATTENDED_RULE, baseBranch: item.baseBranch,
    ...(item.kind ? { kind: item.kind, options: item.options } : {}), ...(item.profile ? { profile: item.profile } : {}),
    autonomous: true, requestId: 'queue.' + item.id
  };
}

/** Appends a dated line to an item's short log. */
export function note(item, at, text) {
  item.events = [...(item.events ?? []), { at, text: String(text).slice(0, 400) }].slice(-MAX_EVENTS);
  item.updatedAt = at;
}

/** Moves an item to a state with an optional reason, logging it. */
export function settle(item, at, state, reason) {
  item.state = state;
  if (reason) item.reason = String(reason).slice(0, 900); else delete item.reason;
  if (FINISHED.has(state)) item.finishedAt = at;
  delete item.waitingOn;
  note(item, at, state + (reason ? ': ' + reason : ''));
}

const compactItem = (item) => ({
  id: item.id, title: item.title, projectId: item.projectId, state: item.state, kind: item.kind, baseBranch: item.baseBranch,
  after: item.after, ...(item.packageName ? { packageName: item.packageName } : {}), ...(item.versionCI ? { versionCI: true } : {}),
  ...(item.reason ? { reason: item.reason } : {}), ...(item.waitingOn ? { waitingOn: item.waitingOn } : {}),
  ...(item.runId ? { runId: item.runId } : {}), ...(item.progress ? { progress: item.progress } : {}),
  ...(item.merge?.prUrl ? { prUrl: item.merge.prUrl } : {}), ...(item.merge?.commit ? { mergeCommit: item.merge.commit } : {}),
  ...(item.merge?.version ? { version: item.merge.version } : {}),
  ...(item.handoff && !item.handoff.sending ? { handoff: { messageId: item.handoff.messageId ?? null, at: item.handoff.at, to: item.handoff.to } } : {}),
  fallbacks: item.fallbacks?.length ?? 0, events: (item.events ?? []).slice(-3),
  startedAt: item.startedAt ?? null, finishedAt: item.finishedAt ?? null
});

/** The panel's view: window, deploy bot and items in order, without goals or reports. */
export function queueSummary(state, now) {
  const window = state.window ? { ...state.window, minutesLeft: Math.max(0, Math.floor((state.window.deadlineAt - now) / 60_000)) } : null;
  return { version: 1, at: now, window, deployBot: state.deployBot ?? DEFAULT_DEPLOY_BOT, items: state.items.map(compactItem) };
}
