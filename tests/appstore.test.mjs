import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { createAppStoreService, parseAppStoreKey, appStatuses, appReleases } from '../src/appstore.mjs';
import { appStoreView, matchingApps } from '../panel/appstoreview.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const ISSUER = '11111111-2222-3333-4444-555555555555', NOW = Date.parse('2026-12-23T00:00:00Z');
const json = JSON.stringify({ key_id: 'ABCDE12345', issuer_id: ISSUER, key: pem });
const version = (id, state, createdDate, extra = {}) => ({ type: 'appStoreVersions', id, attributes: { versionString: id, appVersionState: state, platform: 'IOS', createdDate, ...extra } });
const page = (apps, included = [], next) => ({ data: apps.map(([id, name, versions]) => ({ id, attributes: { name, bundleId: 'com.example.' + id }, relationships: { appStoreVersions: { data: versions.map((item) => ({ type: 'appStoreVersions', id: item })) } } })), included, links: next ? { next } : {} });
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function setup(replies, { keyring = 'os-keyring', brokenStorage = () => false, builds = () => reply({ data: [] }) } = {}) {
  const stored = new Map(), secret = new Map(), calls = [];
  const service = createAppStoreService({ now: () => NOW, readKeyFile: async () => json,
    storage: { get: async (key) => structuredClone(stored.get(key)), set: async (key, value) => { if (brokenStorage(key)) throw new Error('disk'); stored.set(key, structuredClone(value)); } },
    secrets: { get: async (key) => secret.get(key), set: async (key, value) => { secret.set(key, value); }, delete: async (key) => { secret.delete(key); }, protection: async () => ({ status: keyring }) },
    fetch: async (url, init) => { if (url.includes('/v1/builds?')) return builds(url, init); calls.push({ url, init }); const next = replies.shift(); if (next instanceof Error) throw next; return next; } });
  return { service, stored, secret, calls };
}

test('a check signs a short ES256 token, follows pages, and keeps the state of each version', async () => {
  const { service, calls, stored } = setup([
    reply(page([['1', '산책', ['1.1', '1.0']]], [version('1.0', 'READY_FOR_DISTRIBUTION', '2026-01-01'), version('1.1', 'IN_REVIEW', '2026-02-01')], 'https://api.appstoreconnect.apple.com/v1/apps?cursor=2')),
    reply(page([['2', '메모', ['2.0']]], [version('2.0', 'REJECTED', '2026-02-01')]))]);
  const { id } = await service.saveAccount({ name: 'Toris', credentialPath: '~/key.json' });
  const account = await service.check({ accountId: id });
  assert.deepEqual(account.apps.map((app) => [app.name, app.statuses]), [['산책', ['in_review', 'published']], ['메모', ['rejected']]]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ init }) => init.redirect === 'error' && !init.method));
  const [head, body, signature] = calls[0].init.headers.Authorization.replace('Bearer ', '').split('.');
  assert.ok(verify('sha256', Buffer.from(head + '.' + body), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  assert.deepEqual([claims.iss, claims.aud, claims.exp - claims.iat], [ISSUER, 'appstoreconnect-v1', 600]);
  assert.doesNotMatch(JSON.stringify([account, await service.list(), [...stored]]), /PRIVATE KEY/, 'the key is only in the keyring');
});

test('a next page on another host never receives the token', async () => {
  const { service, calls } = setup([reply(page([], [], 'https://evil.example.com/v1/apps'))]);
  const { id } = await service.saveAccount({ name: 'Toris', keyText: json });
  assert.equal((await service.check({ accountId: id })).error.code, 'request_rejected');
  assert.equal(calls.length, 1);
});

test('a failed check keeps the last apps and says why', async () => {
  const { service } = setup([reply(page([['1', '산책', []]])), reply({ errors: [{ code: 'FORBIDDEN.REQUIRED_AGREEMENTS_MISSING_OR_EXPIRED' }] }, 403), new Error('offline')]);
  const { id } = await service.saveAccount({ name: 'Toris', keyText: json });
  const first = await service.check({ accountId: id });
  const blocked = await service.check({ accountId: id });
  assert.deepEqual([blocked.apps.length, blocked.checkedAt, blocked.error.code], [1, first.checkedAt, 'agreement']);
  assert.equal((await service.check({ accountId: id })).error.code, 'network');
});

test('a key is saved only with the OS keyring, never without its account, and is removed with it', async () => {
  const locked = setup([], { keyring: 'unavailable' });
  await assert.rejects(locked.service.saveAccount({ name: 'A', keyText: json }), { code: 'keyring_unavailable' });
  const broken = setup([], { brokenStorage: () => true });
  await assert.rejects(broken.service.saveAccount({ name: 'A', keyText: json }));
  assert.equal(locked.secret.size + broken.secret.size, 0);
  const { service, secret } = setup([]);
  const { id } = await service.saveAccount({ name: 'A', keyText: json });
  assert.equal(secret.size, 1);
  await service.saveAccount({ id, name: 'B' }); // renaming keeps the key
  assert.equal(secret.size, 1);
  await service.removeAccount({ accountId: id });
  assert.deepEqual([secret.size, (await service.list()).accounts.length], [0, 0]);
});

test('keys: .p8 takes its id from the file name; wrong or incomplete keys are refused', () => {
  assert.equal(parseAppStoreKey(pem, { issuerId: ISSUER, file: '/k/AuthKey_ABCDE12345.p8' }).keyId, 'ABCDE12345');
  assert.throws(() => parseAppStoreKey(pem, { issuerId: ISSUER }), /키 ID/);
  assert.throws(() => parseAppStoreKey(pem, { keyId: 'ABCDE12345' }), /Issuer ID/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => parseAppStoreKey(rsa, { keyId: 'ABCDE12345', issuerId: ISSUER }), /개인 키/);
});

const build = (id, app, number, internalBuildState, externalBuildState = 'READY_FOR_BETA_SUBMISSION', processingState = 'VALID') => ({
  data: { type: 'builds', id, attributes: { version: number, uploadedDate: '2026-12-20T00:00:00Z', expirationDate: '2027-03-20T00:00:00Z', processingState },
    relationships: { app: { data: { type: 'apps', id: app } }, preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'v' } }, buildBetaDetail: { data: { type: 'buildBetaDetails', id } } } },
  included: [{ type: 'preReleaseVersions', id: 'v', attributes: { version: '1.1', platform: 'IOS' } }, { type: 'buildBetaDetails', id, attributes: { internalBuildState, externalBuildState } }] });
const buildPage = (items) => reply({ data: items.map((item) => item.data), included: items.flatMap((item) => item.included) });

test('releases: a first release, an update with its live version, and what replaced what', () => {
  const at = (version, state, platform = 'IOS') => ({ version, state, platform }), one = (...versions) => { const [{ kind, version, previous }] = appReleases(versions); return [kind, version, previous]; };
  assert.deepEqual(one(at('1.0', 'WAITING_FOR_REVIEW')), ['new', '1.0', null]);
  assert.deepEqual(one(at('1.0', 'READY_FOR_DISTRIBUTION')), ['new', '1.0', null], 'live, but still its first version');
  assert.deepEqual(one(at('1.2', 'IN_REVIEW'), at('1.1', 'READY_FOR_DISTRIBUTION'), at('1.0', 'READY_FOR_DISTRIBUTION')), ['update', '1.2', '1.1']);
  assert.deepEqual(one(at('1.1', 'READY_FOR_DISTRIBUTION'), at('1.0', 'REPLACED_WITH_NEW_VERSION')), ['update', '1.1', '1.0']);
  assert.deepEqual(one(at('1.1', 'PREPARE_FOR_SUBMISSION'), at('1.0', 'REJECTED')), ['new', '1.1', null], 'a rejected version was never out');
  assert.deepEqual(appReleases([at('1.0', 'PREPARE_FOR_SUBMISSION', 'MAC_OS'), at('2.0', 'READY_FOR_DISTRIBUTION')]).map((item) => [item.platform, item.kind]), [['MAC_OS', 'new'], ['IOS', 'new']]);
  assert.deepEqual(appReleases([]), []);
});

test('TestFlight builds come with their app; a key that may not read them keeps the apps and the last builds', async () => {
  const answers = [buildPage([build('b2', '1', '12', 'IN_BETA_TESTING'), build('b1', '1', '11', 'READY_FOR_BETA_TESTING', 'WAITING_FOR_BETA_REVIEW'), build('b3', '1', '10', 'PROCESSING', undefined, 'PROCESSING')]), reply({ errors: [] }, 403)];
  const apps = () => reply(page([['1', '산책', []], ['2', '메모', []]]));
  const { service } = setup([apps(), apps()], { builds: () => answers.shift() });
  const { id } = await service.saveAccount({ name: 'Toris', keyText: json });
  const first = await service.check({ accountId: id });
  assert.deepEqual(first.apps[0].builds.map((item) => [item.version, item.build, item.state]), [['1.1', '12', 'IN_BETA_TESTING'], ['1.1', '11', 'EXTERNAL_WAITING_FOR_BETA_REVIEW'], ['1.1', '10', 'PROCESSING']]);
  assert.deepEqual([first.apps[1].builds, first.buildsError], [[], null]);
  const second = await service.check({ accountId: id });
  assert.equal(second.apps[0].builds.length, 3);
  assert.deepEqual([second.error, /권한/.test(second.buildsError)], [null, true]);
  const html = appStoreView({ accounts: [second], selected: null, form: null, filters: { query: '', status: 'all' } });
  assert.match(html, /1\.1 \(12\)<\/span><span class="badge">내부 테스트 중/);
  assert.match(html, /마지막으로 확인한 빌드/);
});

test('a submission target must be this account\'s app and above its live version, asked of Apple again before the start', async () => {
  const live = (state) => reply(page([['1', '산책', ['1.1', '1.0']]], [version('1.0', 'READY_FOR_DISTRIBUTION', '2026-01-01'), version('1.1', state, '2026-02-01')]));
  const { service, calls } = setup([live('IN_REVIEW'), live('READY_FOR_DISTRIBUTION')]);
  const { id } = await service.saveAccount({ name: 'Toris', keyText: json });
  const target = { accountId: id, packageName: 'com.example.1', versionName: '1.1' };
  await assert.rejects(service.submissionAccount(target), { code: 'not_found' }, 'nothing checked yet');
  await service.check({ accountId: id });
  assert.deepEqual([(await service.submissionAccount(target)).releaseKind, (await service.submissionAccount(target)).liveVersion], ['update', '1.0']);
  assert.equal((await service.appSnapshot({ accountId: id, bundleId: 'com.example.1' })).current.version, '1.1');
  assert.equal((await service.releaseApps())[0].releaseKind, 'update');
  await assert.rejects(service.submissionAccount({ ...target, versionName: '1.0' }), /이미 1\.0/);
  await assert.rejects(service.submissionAccount(target, { verifyAccess: true }), /이미 1\.1/, '1.1 went live after the approval');
  assert.match(calls.at(-1).url, /filter\[bundleId\]=com\.example\.1/);
});

test('statuses: a live app alone, per platform, removed from sale, and a state Apple adds later', () => {
  const at = (state, platform = 'IOS') => ({ state, platform });
  assert.deepEqual(appStatuses([at('READY_FOR_DISTRIBUTION'), at('REJECTED')]), ['published'], 'an older rejection is past');
  assert.deepEqual(appStatuses([at('READY_FOR_DISTRIBUTION'), at('PREPARE_FOR_SUBMISSION', 'MAC_OS')]), ['published', 'draft']);
  assert.deepEqual(appStatuses([at('REMOVED_FROM_SALE')]), ['removed']);
  assert.deepEqual(appStatuses([at('SOMETHING_NEW')]), ['unknown']);
  assert.deepEqual(appStatuses([]), ['draft']);
});

test('the list puts rejected apps first, filters, and escapes names', () => {
  const app = (id, name, statuses) => ({ id, name, bundleId: 'com.example.' + id, statuses, versions: [] });
  const apps = [app('1', '가', ['published']), app('2', '<img>', ['rejected']), app('3', '나', ['in_review', 'published'])];
  assert.deepEqual(matchingApps(apps, { query: '', status: 'all' }).map((item) => item.id), ['2', '3', '1']);
  assert.deepEqual(matchingApps(apps, { query: 'EXAMPLE.3', status: 'published' }).map((item) => item.id), ['3']);
  const html = appStoreView({ accounts: [{ id: 'a', name: 'Toris', keyId: 'K', apps, checkedAt: '2026-12-23T00:00:00Z', error: null }], selected: null, form: null, filters: { query: '', status: 'all' } });
  assert.doesNotMatch(html, /<img>/);
  assert.match(html, /전체 3개/);
});
