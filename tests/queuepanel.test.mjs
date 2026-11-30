import test from 'node:test';
import assert from 'node:assert/strict';
import { queueBody, queueForm, addPayload, STATE_LABELS } from '../panel/queueview.mjs';

const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const NOW = Date.parse('2026-12-01T03:00:00.000Z');
const PR = 'https://github.com/example/app/pull/7';
const summary = (extra = {}) => ({
  version: 1, at: NOW, deployBot: 'deploy bots',
  window: { status: 'running', startedAt: '2026-12-01T00:00:00.000Z', deadlineAt: NOW + 4 * 3_600_000 + 12 * 60_000, hours: 7, minLeftMinutes: 90 },
  items: [
    { id: 'a', title: '결제 화면 정리', projectId: 'p1', state: 'deploy-requested', after: { merge: 'pr', deploy: 'bot' }, runId: 'run-1', prUrl: PR, mergeCommit: 'f'.repeat(40), handoff: { messageId: 'msg-1', to: 'deploy bots', at: 'x' }, version: { versionName: '1.2.0', versionCode: 120 }, fallbacks: 0, events: [] },
    { id: 'b', title: '첫 화면 개선', projectId: 'p1', state: 'running', after: { merge: 'pr', deploy: 'none' }, runId: 'run-2', progress: { status: 'running', passed: 2, total: 6 }, waitingOn: '구현 에이전트가 권한·확인 화면에서 기다립니다', fallbacks: 1, events: [] },
    { id: 'c', title: '버전 충돌 항목', projectId: 'p2', state: 'needs-person', after: { merge: 'pr', deploy: 'bot' }, reason: 'versionCode 충돌: 실행 브랜치 0.1.9 (213033840) ≤ Play에서 관측한 최대 213033840.', fallbacks: 0, events: [] },
    { id: 'd', title: '대기 1', projectId: 'p2', state: 'waiting', after: { merge: 'none', deploy: 'none' }, fallbacks: 0, events: [] },
    { id: 'e', title: '대기 2', projectId: 'p2', state: 'waiting', after: { merge: 'pr', deploy: 'none' }, fallbacks: 0, events: [] }
  ],
  ...extra
});
const projects = [{ id: 'p1', name: 'Example App' }, { id: 'p2', name: 'Sample Notes' }];

test('the window line shows the state and the time left', () => {
  const plain = text(queueBody(summary(), { now: NOW, projects }));
  assert.match(plain, /진행 중/);
  assert.match(plain, /4시간 12분 남음/);
  assert.match(plain, /90분 미만이면 새 항목을 시작하지 않습니다/);
  assert.match(text(queueBody(summary({ window: null }), { now: NOW, projects })), /시작 전/);
  assert.match(text(queueBody(summary({ window: { ...summary().window, status: 'paused' } }), { now: NOW, projects })), /일시 중지/);
});

test('items are listed in order with their state, run and PR links, deploy status and reasons', () => {
  const html = queueBody(summary(), { now: NOW, projects });
  const plain = text(html);
  const order = ['결제 화면 정리', '첫 화면 개선', '버전 충돌 항목', '대기 1', '대기 2'].map((title) => plain.indexOf(title));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  for (const label of [STATE_LABELS['deploy-requested'], STATE_LABELS.running, STATE_LABELS['needs-person'], STATE_LABELS.waiting]) assert.ok(plain.includes(label), label);
  assert.match(html, /data-action="open-run" data-run="run-1"/);
  assert.match(html, /data-action="external" data-url="https:\/\/github.com\/example\/app\/pull\/7"/);
  assert.match(plain, /deploy bots/);
  assert.match(plain, /msg-1/);
  assert.match(plain, /ffffffff/);
  assert.match(plain, /2\/6단계/);
  assert.match(plain, /권한·확인 화면/);
  assert.match(plain, /213033840/);
  assert.match(plain, /Example App/);
  assert.match(plain, /codex/);
});

test('only waiting items can move or be removed; the first waiting item cannot move up past started ones', () => {
  const html = queueBody(summary(), { now: NOW, projects });
  const controls = (id) => [...html.matchAll(new RegExp('data-queue-action="(\\w+)" data-id="' + id + '"[^>]*?(disabled)?>', 'g'))].map((match) => match[1] + (match[2] ? ':disabled' : ''));
  assert.deepEqual(controls('a'), []);
  assert.deepEqual(controls('b'), []);
  assert.deepEqual(controls('d'), ['up:disabled', 'down', 'remove']);
  assert.deepEqual(controls('e'), ['up', 'down:disabled', 'remove']);
});

test('start, pause and resume follow the window state', () => {
  assert.match(queueBody(summary({ window: null }), { now: NOW, projects }), /data-queue-action="start"/);
  assert.match(queueBody(summary(), { now: NOW, projects }), /data-queue-action="pause"/);
  assert.match(queueBody(summary({ window: { ...summary().window, status: 'paused' } }), { now: NOW, projects }), /data-queue-action="resume"/);
  assert.match(queueBody(summary({ window: { ...summary().window, status: 'ended' } }), { now: NOW, projects }), /data-queue-action="start"/);
});

test('values from the worker are escaped', () => {
  const html = queueBody(summary({ items: [{ id: 'x"><img>', title: '<script>alert(1)</script>', projectId: 'p1', state: 'needs-person', reason: '<b>x</b>', after: { merge: 'none', deploy: 'none' }, fallbacks: 0, events: [] }] }), { now: NOW, projects });
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<b>x</b>'));
  assert.ok(!html.includes('"><img>'));
});

test('the add form offers projects, kinds, goal, options, base branch and the merge/deploy toggles', () => {
  const html = queueForm(projects);
  for (const name of ['projectId', 'kind', 'goal', 'design', 'payments', 'baseBranch', 'merge', 'deploy', 'packageName', 'versionCI']) assert.match(html, new RegExp('name="' + name + '"'), name);
  assert.match(html, /Sample Notes/);
});

test('the add payload maps the form to the queue.add input', () => {
  assert.deepEqual(addPayload({ projectId: 'p1', kind: 'bugfix', goal: ' 고친다 ', design: 'on', baseBranch: '', merge: 'on', deploy: 'on', packageName: 'com.example.app', versionCI: 'on' }), {
    projectId: 'p1', template: 'improve', kind: 'bugfix', goal: '고친다', options: { design: true, payments: false }, baseBranch: 'main',
    after: { merge: 'pr', deploy: 'bot' }, packageName: 'com.example.app', versionCI: true
  });
  assert.deepEqual(addPayload({ projectId: 'p1', kind: 'feature', goal: 'x' }).after, { merge: 'none', deploy: 'none' });
});
