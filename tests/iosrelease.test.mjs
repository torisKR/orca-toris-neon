import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createRun, claimNode, applyReport, templateGraph } from '../src/engine.mjs';
import { compareVersions, IOS_BRIEFS } from '../src/iosrelease.mjs';
import { approvalScope } from '../src/approval.mjs';
import { buildNodePrompt } from '../src/prompt.mjs';
import { kindFieldsOf } from '../src/kinds.mjs';
import { prepareImprovement } from '../src/improve.mjs';
import { planRunInput } from '../src/flows.mjs';
import { recordReleaseBinary } from '../src/releaselink.mjs';
import { readBuildIdentity } from '../src/buildid.mjs';
import { classifyStages } from '../src/preflight.mjs';
import { normalizeItem } from '../src/queueitem.mjs';
import { plistStrings } from '../src/plist.mjs';
import { stageApprovalForm } from '../panel/approval.mjs';
import { newRunPayload, improveFields } from '../panel/newflow.mjs';
import { loadIosApps, iosSubmission } from '../panel/iosrelease.mjs';
import { completionLabel, runResult } from '../panel/result.mjs';
import { title } from '../panel/kit.mjs';
import { zip } from './fixtures/release.mjs';

const NOW = '2026-12-23T01:00:00.000Z', BUNDLE = 'com.example.moon-habit';
// Written by Apple's plutil: version 1.2.0, build 12, a nested CFBundleVersion 99, a UTF-16 name and more than 14 keys.
const INFO = Buffer.from('YnBsaXN0MDDfEBEBAgMEBQYHCAkKCwwNDg8QERITFBUWFxkaGxwdHh8gISMkUkE1XxASQ0ZCdW5kbGVJZGVudGlmaWVyUkExXxAPQ0ZCdW5kbGVWZXJzaW9uUkE2Vk5lc3RlZFJBMl8QE0NGQnVuZGxlRGlzcGxheU5hbWVfEBBNaW5pbXVtT1NWZXJzaW9uUkE3UkEzUkE4UkE0VEZsYWdeVUlEZXZpY2VGYW1pbHlSQTlfEBpDRkJ1bmRsZVNob3J0VmVyc2lvblN0cmluZ1E1XxAWY29tLmV4YW1wbGUubW9vbi1oYWJpdFExUjEyUTbRBBhSOTlRMmWy7L5bACDCta0AVDE2LjBRN1EzUThRNAmhIhABUTlVMS4yLjAACAAtADAARQBIAFoAXQBkAGcAfQCQAJMAlgCZAJwAoQCwALMA0ADSAOsA7QDwAPIA9QD4APoBBQEKAQwBDgEQARIBEwEVARcBGQAAAAAAAAIBAAAAAAAAACUAAAAAAAAAAAAAAAAAAAEf', 'base64');
const link = { accountId: 'a1', accountName: 'Toris', bundleId: BUNDLE, appId: '1', appName: '달빛 습관', releaseKind: 'update', liveVersion: '1.1.0', current: null, observedAt: NOW };
function iosRun(extra = {}) {
  const run = createRun({ id: 'r1', goal: 'iOS 버전을 출시합니다.', now: NOW, nodes: templateGraph('improve', { kind: 'ios' }) });
  return { ...run, template: 'improve', improvement: { kind: 'ios', options: {}, projectName: 'moon_habit', playLink: null, appStoreLink: link, ...extra }, workspacePath: '/w', jobs: [] };
}
const node = (run, id) => run.nodes.find((item) => item.id === id);
const job = (id, phase = 'work') => ({ runId: 'r1', nodeId: id, nonce: 'n', phase, attempt: 1, agent: 'claude', receiptDirectory: '/r/' + id, receiptPath: '/r/' + id + '/result.json' });
const target = (extra = {}) => ({ store: 'appstore', accountId: 'a1', packageName: BUNDLE, track: 'testflight', versionName: '1.2.0', versionCode: '12', ...extra });
const approve = (nodeId, submission, run = iosRun()) => approvalScope(run, { nodeId, note: '달빛 습관 1.2.0 (12) 업로드 승인', submission },
  { resolvePlayAccount: async () => ({ accountId: 'a1', accountName: 'Toris', appId: '1', appName: '달빛 습관', releaseKind: 'update', liveVersion: '1.1.0' }), fingerprint: async () => 'source' });
const releaseLink = (extra = {}) => ({ commit: 'a1b2c3d4e5f6', artifact: 'build/app.ipa', packageName: BUNDLE, track: 'testflight', versionName: '1.2.0', versionCode: '12', ...extra });

test('an iOS release keeps the two approval gates and names Apple\'s steps; a web project gets none', () => {
  const nodes = templateGraph('improve', { kind: 'ios' });
  assert.deepEqual(nodes.map((item) => item.id), ['identity', 'test', 'policy', 'listing', 'internal', 'release']);
  assert.deepEqual(nodes.filter((item) => item.requiresApproval).map(title), ['TestFlight 업로드', 'App Store 심사 제출']);
  assert.throws(() => templateGraph('improve', { kind: 'ios', web: true }), { code: 'invalid_input' });
  for (const item of nodes) assert.ok(IOS_BRIEFS[item.id].length > 40, item.id);
});

test('versions compare by number, not by text', () => {
  assert.deepEqual([compareVersions('1.10.0', '1.9.0'), compareVersions('1.2', '1.2.0'), compareVersions('1.0.9', '1.1')], [1, 0, -1]);
});

test('every stage is told whether this is a first release or an update, and nothing about Play or an APK', () => {
  for (const item of iosRun().nodes) {
    const text = buildNodePrompt(iosRun(), item, job(item.id));
    assert.match(text, /업데이트\(현재 출시 버전 1\.1\.0/, item.id);
    assert.doesNotMatch(text, /Play 연결|이미 출시된 기존 앱/, item.id);
  }
  assert.match(buildNodePrompt(iosRun({ appStoreLink: { ...link, releaseKind: 'new', liveVersion: null } }), node(iosRun(), 'test'), job('test')), /신규 출시\(아직/);
});

test('an approval names one app, version and build for its own step, and the prompt allows only that', async () => {
  const run = iosRun(), scope = await approve('internal', target());
  assert.deepEqual([scope.submission.track, scope.submission.releaseKind, scope.submission.liveVersion, scope.sourceFingerprint], ['testflight', 'update', '1.1.0', 'source']);
  node(run, 'internal').approval = scope;
  const work = buildNodePrompt(run, node(run, 'internal'), job('internal'));
  assert.match(work, /업데이트 1\.1\.0 → 1\.2\.0, 빌드 12/);
  assert.match(work, /App Store 심사 제출은 하지 마세요/);
  assert.match(buildNodePrompt(run, node(run, 'internal'), job('internal', 'review')), /실제 앱 스토어 제출\/배포는 하지 마세요/);
  assert.match(buildNodePrompt(iosRun(), node(iosRun(), 'release'), job('release')), /실제 앱 스토어 제출\/배포는 하지 마세요/, 'no approval, no submission');
});

test('refused: another step\'s track, a loose version, a Play target on an iOS run, an App Store target on a Play run', async () => {
  await assert.rejects(approve('internal', target({ track: 'appstore' })), { code: 'invalid_params' });
  await assert.rejects(approve('release', target()), { code: 'invalid_params' });
  await assert.rejects(approve('internal', target({ versionName: '1.2.0-beta' })), /버전/);
  await assert.rejects(approve('internal', { accountId: 'a', developerId: '1', packageName: 'com.example.app', track: 'internal', versionCode: 3 }), { code: 'invalid_params' });
  const play = { ...iosRun(), improvement: { kind: 'release' } };
  await assert.rejects(approve('internal', target(), play), { code: 'invalid_params' });
});

test('a submission stage passes only with a link to its IPA and its own track', () => {
  const work = (extra) => {
    const run = structuredClone(iosRun());
    for (const item of run.nodes) { if (item.id === 'internal') break; Object.assign(item, { status: 'passed', report: { outcome: 'passed', summary: item.id, evidence: [] } }); }
    const claimed = claimNode({ ...run, nodes: run.nodes.map((item) => item.id === 'internal' ? { ...item, status: 'pending', requiresApproval: false } : item) }, 'internal', { nonce: 'n', now: NOW });
    return applyReport(claimed, 'internal', { runId: 'r1', nodeId: 'internal', phase: 'work', nonce: 'n', attempt: 1, outcome: 'passed', summary: '완료', evidence: [{ kind: 'artifact', path: '/r/a.md' }], ...extra }, { now: NOW });
  };
  assert.throws(() => work({}), /releaseLink/);
  assert.throws(() => work({ releaseLink: releaseLink({ track: 'appstore' }) }), /testflight/);
  assert.equal(node(work({ releaseLink: releaseLink() }), 'internal').report.releaseLink.versionName, '1.2.0');
  assert.throws(() => kindFieldsOf({ outcome: 'passed', releaseLink: releaseLink({ versionName: undefined }) }), /versionName/);
});

test('Neon reads the bundle id, version and build number from the IPA itself and blocks a different one', async (t) => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'neon-ipa-')), file = path.join(dir, 'app.ipa');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(file, zip([{ name: 'Payload/Moon.app/PlugIns/W.appex/Info.plist', data: Buffer.from('x') }, { name: 'Payload/Moon.app/Info.plist', data: INFO, deflate: true }]));
  const identity = await readBuildIdentity(file);
  assert.deepEqual([identity.format, identity.packageName, identity.versionName, identity.versionCode], ['ipa', BUNDLE, '1.2.0', '12']);
  const run = iosRun(), stage = { ...node(run, 'internal'), approval: { submission: target() } };
  const record = (extra) => recordReleaseBinary(run, stage, { outcome: 'passed', releaseLink: releaseLink(extra) }, { read: async () => identity, at: NOW });
  assert.equal((await record()).versionName, '1.2.0');
  await assert.rejects(record({ versionName: '1.3.0' }), /버전이 1\.3\.0인데 실제 파일은 1\.2\.0/);
});

test('Info.plist: XML is read too; a cut or foreign file is refused, never half read', () => {
  assert.equal(plistStrings(INFO).CFBundleDisplayName, '달빛 습관');
  assert.equal(plistStrings(Buffer.from('<plist><dict><key>CFBundleVersion</key><string>7</string><key>N</key><string>A &amp; B</string></dict></plist>')).N, 'A & B');
  for (const bad of [INFO.subarray(0, 60), Buffer.concat([Buffer.from('bplist00'), Buffer.alloc(40, 255)]), Buffer.from('hello')]) assert.throws(() => plistStrings(bad), { code: 'invalid_release_file' });
});

test('starting a run keeps the picked app, and an iOS check never stands in for an Android one', async () => {
  const deps = { call: async () => ({ projects: [{ id: 'p', path: '/p', name: 'moon' }] }), inspectRepository: async () => ({ hasCommit: true }), detectPlatform: async () => 'app', readAppStoreApp: async () => link };
  const input = { template: 'improve', kind: 'ios', projectId: 'p', goal: 'iOS 출시', appStoreLink: { accountId: 'a1', bundleId: BUNDLE } };
  assert.deepEqual((await prepareImprovement(input, deps)).improvement.appStoreLink, link);
  await assert.rejects(prepareImprovement({ ...input, appStoreLink: { accountId: 'a1', bundleId: 'x y' } }, deps), { code: 'invalid_params' });
  const android = { id: 'old', projectId: 'p', template: 'improve', improvement: { kind: 'bugfix' }, jobs: [{ nonce: 'v', sourceCommit: 'abcdef1234567' }], nodes: [{ id: 'test', status: 'passed', completedAt: NOW, review: { nonce: 'v' } }] };
  const last = async (kind) => (await planRunInput({ ...input, kind }, { ...deps, runs: [android] })).extra.improvement.lastVerified;
  assert.equal(await last('ios'), undefined);
  assert.equal((await last('release'))?.runId, 'old');
});

test('readiness asks for Xcode and an App Store app, never for the Android SDK or a Play account', () => {
  const run = iosRun(), stack = { stacks: ['flutter'], label: 'Flutter/Dart', source: 'files' };
  const check = (tools, appStore) => classifyStages(run, { repository: { state: 'ok' }, stack, tools: { conclusive: true, flutter: '/f', ...tools }, project: { signing: 'debug' }, appStore });
  assert.equal(check({ xcode: '/Applications/Xcode.app', fastlane: '/f' }, { linked: true, apps: null }).overall, 'ready');
  const missing = check({}, { linked: false, apps: 0 }), text = JSON.stringify(missing);
  assert.match(text, /Xcode/); assert.match(text, /App Store 탭/); assert.doesNotMatch(text, /Android|JDK|Play/);
  assert.equal(missing.counts.blocked, 0);
});

test('an iOS release is never handed to the Play deploy bot', () => {
  assert.throws(() => normalizeItem({ kind: 'ios', projectId: 'p', goal: 'iOS 출시', packageName: 'com.example.app', after: { merge: 'pr', deploy: 'bot' } }, { id: 'q', at: NOW }), { code: 'invalid_params' });
});

test('the forms offer the checked apps with first release or update, and send one exact target', async () => {
  await loadIosApps(async () => [{ accountId: 'a1', accountName: 'Toris', bundleId: BUNDLE, name: '달빛 <습관>', releaseKind: 'update', liveVersion: '1.1.0' }, { accountId: 'a1', accountName: 'Toris', bundleId: 'com.example.new', name: '새 앱', releaseKind: 'new', liveVersion: null }]);
  const draft = (_form, name, fallback = '') => name === 'actualSubmission' ? true : fallback;
  const run = iosRun(), upload = stageApprovalForm(run, node(run, 'internal'), { accounts: [], draft });
  assert.match(upload, /실제 TestFlight 업로드까지 승인/);
  assert.match(upload, /업데이트 · 현재 1\.1\.0/); assert.match(upload, /신규 출시/); assert.doesNotMatch(upload, /<습관>|Play/);
  assert.match(upload, new RegExp('value="a1\\|' + BUNDLE + '" selected'), 'the linked app is preselected');
  Object.assign(node(run, 'internal'), { status: 'passed', approval: { submission: target({ releaseKind: 'update', liveVersion: '1.1.0' }) } });
  assert.match(stageApprovalForm(run, node(run, 'release'), { accounts: [], draft }), /name="versionCode"[^>]*value="12"/, 'the uploaded build is filled in');
  assert.deepEqual(iosSubmission('internal', { iosApp: 'a1|' + BUNDLE, versionName: ' 1.2.0', versionCode: '12' }), target());
  assert.throws(() => iosSubmission('internal', { iosApp: '' }), /앱·버전·빌드/);
  const values = { flowType: 'improve', kind: 'ios', projectId: 'p', goal: 'g', iosApp: 'a1|' + BUNDLE, playApp: 'x|com.example.app' };
  const payload = newRunPayload(values);
  assert.deepEqual([payload.appStoreLink, payload.playLink], [{ accountId: 'a1', bundleId: BUNDLE }, undefined]);
  assert.equal(newRunPayload({ ...values, kind: 'bugfix' }).appStoreLink, undefined);
  assert.match(improveFields({ draft: (_name, fallback = '') => fallback, play: null }), /iOS 출시/);
  await loadIosApps(async () => { throw new Error('offline'); });
  assert.match(stageApprovalForm(iosRun(), node(iosRun(), 'internal'), { accounts: [], draft }), /불러오지 못했습니다: offline/);
});

test('the result says what was approved, with the kind and versions, and never that it is live', () => {
  const run = iosRun();
  Object.assign(node(run, 'release'), { status: 'passed', approval: { submission: target({ track: 'appstore', releaseKind: 'update', liveVersion: '1.1.0', accountName: 'Toris' }) },
    report: { outcome: 'passed', evidence: [], releaseLink: { ...releaseLink({ track: 'appstore' }), binary: { format: 'ipa', sha256: 'a'.repeat(64), packageName: BUNDLE, versionName: '1.2.0', versionCode: '12' } } } });
  assert.equal(completionLabel(run, null), 'App Store 심사 제출 승인 완료');
  const html = runResult(run, { runs: [run], play: null });
  assert.match(html, /업데이트 1\.1\.0 → 1\.2\.0 \(빌드 12\)/);
  assert.match(html, /심사 대기는 출시가 아닙니다/);
  assert.doesNotMatch(html, /Play|versionCode/);
});
