import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { compareVersions } from './iosrelease.mjs';

/**
 * App Store tab: apps, the review state of their versions (first release or update) and their TestFlight
 * builds, read with an App Store Connect API key. Also the account and app an iOS release run is approved for.
 * GET-only, one fixed host. The key lives in the OS keyring; no answer of this service carries it.
 * https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps
 */
export const APP_STORE_KEY = 'toris-neon.appstore.accounts.v1';
const API = 'https://api.appstoreconnect.apple.com/v1/';
// shortcut: 50 versions per app is the API's cap for included ones; read /apps/{id}/appStoreVersions if an app ever has more.
const APPS_URL = API + 'apps?limit=200&include=appStoreVersions&limit[appStoreVersions]=50&fields[apps]=name,bundleId,appStoreVersions' +
  '&fields[appStoreVersions]=versionString,appVersionState,appStoreState,platform,createdDate';
// Unexpired builds only (Apple expires them after 90 days). 50 a page: Apple includes at most 50 beta details per answer.
const BUILDS_URL = API + 'builds?limit=50&sort=-uploadedDate&filter[expired]=false&include=app,preReleaseVersion,buildBetaDetail&fields[apps]=bundleId' +
  '&fields[builds]=version,uploadedDate,expirationDate,processingState,app,preReleaseVersion,buildBetaDetail&fields[preReleaseVersions]=version,platform&fields[buildBetaDetails]=internalBuildState,externalBuildState';
const MAX_KEY_BYTES = 16384, MAX_PAGES = 10, SHOWN_VERSIONS = 4, SHOWN_BUILDS = 3, TOKEN_SECONDS = 600, TIMEOUT_MS = 20000;
const secretKey = (id) => 'appstore.api-key.' + id;
const cacheKey = (id) => 'toris-neon.appstore.cache.v1.' + id;
const line = (value, limit = 120) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit) : '';
const fail = (code, message) => Object.assign(new Error(message), { code, appStore: true });

const STATUS = {
  REJECTED: 'rejected', METADATA_REJECTED: 'rejected', INVALID_BINARY: 'rejected',
  WAITING_FOR_REVIEW: 'in_review', IN_REVIEW: 'in_review',
  ACCEPTED: 'approved', PENDING_DEVELOPER_RELEASE: 'approved', PENDING_APPLE_RELEASE: 'approved', PROCESSING_FOR_DISTRIBUTION: 'approved',
  PREPARE_FOR_SUBMISSION: 'draft', READY_FOR_REVIEW: 'draft', DEVELOPER_REJECTED: 'draft', WAITING_FOR_EXPORT_COMPLIANCE: 'draft',
  READY_FOR_DISTRIBUTION: 'published', REMOVED_FROM_SALE: 'removed'
};
export const versionStatus = (state) => Object.hasOwn(STATUS, state) ? STATUS[state] : 'unknown';

/** Per platform, newest first: the version in progress (if newer than the live one), then the live one. */
export function appStatuses(versions) {
  const found = [...new Set(versions.map((item) => item.platform))].flatMap((platform) => {
    const own = versions.filter((item) => item.platform === platform);
    const live = own.findIndex((item) => ['published', 'removed'].includes(versionStatus(item.state)));
    return [...(live === 0 || !own.length ? [] : [versionStatus(own[0].state)]), ...(live < 0 ? [] : [versionStatus(own[live].state)])];
  });
  return found.length ? [...new Set(found)] : ['draft'];
}

const wasLive = ({ state }) => ['published', 'removed'].includes(versionStatus(state)) || state.startsWith('REPLACED_WITH_NEW');
/**
 * Per platform, from every version newest first: the version going out (or the live one when nothing is),
 * whether it is the app's first release or an update, and the live version it replaces or replaced.
 */
export function appReleases(versions) {
  return [...new Set(versions.map((item) => item.platform))].map((platform) => {
    const own = versions.filter((item) => item.platform === platform), [current] = own;
    const previous = own.find((item) => item !== current && wasLive(item));
    return { platform, version: current.version, state: current.state, kind: previous ? 'update' : 'new', previous: previous?.version ?? null, live: own.find(wasLive)?.version ?? null };
  });
}

/** A fastlane API key JSON, or Apple's .p8 with its key id (also read from AuthKey_<id>.p8) and issuer id. */
export function parseAppStoreKey(raw, { keyId = '', issuerId = '', file = '' } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw) > MAX_KEY_BYTES) throw fail('invalid_credential', '16KB보다 작은 API 키 파일(.p8 또는 JSON)이 필요합니다.');
  let json = null;
  if (raw.trim().startsWith('{')) { try { json = JSON.parse(raw); } catch { throw fail('invalid_credential', 'API 키 JSON 형식이 올바르지 않습니다.'); } }
  const id = keyId || json?.key_id || /AuthKey_([A-Z0-9]+)\.p8$/.exec(file)?.[1] || '', issuer = issuerId || json?.issuer_id || '';
  if (!/^[A-Z0-9]{8,20}$/.test(id)) throw fail('invalid_credential', 'App Store Connect의 키 ID를 입력해 주세요.');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(issuer)) throw fail('invalid_credential', 'App Store Connect의 Issuer ID를 입력해 주세요.');
  let pem = json ? json.key : raw;
  if (json?.is_key_content_base64) pem = Buffer.from(String(pem), 'base64').toString('utf8');
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('wrong key type');
    return { keyId: id, issuerId: issuer, key: key.export({ type: 'pkcs8', format: 'pem' }) };
  } catch { throw fail('invalid_credential', 'API 개인 키를 읽지 못했습니다. Apple에서 받은 .p8 파일인지 확인해 주세요.'); }
}

export function appStoreToken({ keyId, issuerId, key }, nowMs) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url'), iat = Math.floor(nowMs / 1000);
  const body = part({ alg: 'ES256', kid: keyId, typ: 'JWT' }) + '.' + part({ iss: issuerId, iat, exp: iat + TOKEN_SECONDS, aud: 'appstoreconnect-v1' });
  return body + '.' + sign('sha256', Buffer.from(body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

function httpError(status, body) {
  const codes = (Array.isArray(body?.errors) ? body.errors : []).map((item) => String(item?.code ?? '')).join(' ');
  if (codes.includes('REQUIRED_AGREEMENTS')) return fail('agreement', 'App Store Connect에 동의하지 않은 계약이 있어 조회가 막혔습니다. 계정 소유자가 웹에서 계약에 동의해야 합니다.');
  if (status === 401) return fail('unauthorized', 'Apple이 이 API 키를 거부했습니다. 키 ID·Issuer ID와 키가 취소되지 않았는지 확인해 주세요.');
  if (status === 403) return fail('forbidden', '이 API 키에는 앱을 조회할 권한이 없습니다. App Store Connect에서 키 역할을 확인해 주세요.');
  if (status === 429) return fail('rate_limited', 'Apple의 요청 한도에 걸렸습니다. 잠시 뒤 다시 점검해 주세요.');
  return fail('unavailable', 'App Store Connect가 오류를 돌려줬습니다(HTTP ' + status + '). 잠시 뒤 다시 점검해 주세요.');
}

function appsOf(page) {
  const included = new Map((page.included ?? []).filter((item) => item.type === 'appStoreVersions').map((item) => [item.id, item.attributes ?? {}]));
  return (page.data ?? []).filter((item) => /^\d+$/.test(item.id)).map((item) => {
    const all = (item.relationships?.appStoreVersions?.data ?? []).map(({ id }) => included.get(id)).filter(Boolean)
      .map((version) => ({ version: line(version.versionString, 40), platform: line(version.platform, 30), createdAt: line(version.createdDate, 40),
        state: /REMOVED_FROM_SALE$/.test(version.appStoreState ?? '') ? 'REMOVED_FROM_SALE' : line(version.appVersionState ?? version.appStoreState, 60) }))
      .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    const versions = all.filter((version) => !version.state.startsWith('REPLACED_WITH_NEW'));
    return { id: item.id, name: line(item.attributes?.name) || line(item.attributes?.bundleId), bundleId: line(item.attributes?.bundleId, 200), statuses: appStatuses(versions), releases: appReleases(all), versions: versions.slice(0, SHOWN_VERSIONS) };
  });
}

const OUTSIDE = new Set(['IN_BETA_TESTING', 'WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW', 'BETA_REJECTED', 'BETA_APPROVED', 'READY_FOR_BETA_TESTING']); // external testing has begun or is asked for
/** [app id, build] of one page of builds, newest upload first. */
function buildsOf(page) {
  const included = new Map((page.included ?? []).map((item) => [item.type + ':' + item.id, item.attributes ?? {}]));
  const related = (item, name) => { const data = item.relationships?.[name]?.data; return data ? included.get(data.type + ':' + data.id) ?? {} : {}; };
  return page.data.filter((item) => item.relationships?.app?.data?.id).map((item) => {
    const beta = related(item, 'buildBetaDetail'), train = related(item, 'preReleaseVersion'), { processingState, version, uploadedDate, expirationDate } = item.attributes ?? {};
    const state = processingState !== 'VALID' ? processingState : OUTSIDE.has(beta.externalBuildState) ? 'EXTERNAL_' + beta.externalBuildState : beta.internalBuildState;
    return [item.relationships.app.data.id, { version: line(train.version, 40), build: line(version, 40), platform: line(train.platform, 30), state: line(state, 60), uploadedAt: line(uploadedDate, 40), expiresAt: line(expirationDate, 40) }];
  });
}

export function createAppStoreService({ storage, secrets, fetch: fetcher = globalThis.fetch, now = Date.now, readKeyFile = readLocalKey }) {
  const running = new Map();
  let edits = Promise.resolve();
  const serialized = (work) => { const result = edits.then(work, work); edits = result.catch(() => {}); return result; };
  const iso = () => new Date(now()).toISOString();
  const accounts = async () => { const saved = await storage.get(APP_STORE_KEY); return saved?.version === 1 && Array.isArray(saved.accounts) ? saved.accounts : []; };
  const saveAccounts = (rows) => storage.set(APP_STORE_KEY, { version: 1, accounts: rows });
  const cache = async (id) => { const saved = await storage.get(cacheKey(id)); return saved?.version === 1 ? saved : { version: 1, apps: [], checkedAt: null, error: null }; };
  const requireKeyring = async () => { if ((await secrets.protection())?.status !== 'os-keyring') throw fail('keyring_unavailable', '운영체제 키 저장소를 쓸 수 없어 API 키를 보관하지 않았습니다.'); };
  const find = async (id) => { const account = (await accounts()).find((item) => item.id === id); if (!account) throw fail('not_found', '연결된 App Store 계정이 아닙니다.'); return account; };
  const view = async ({ id, name, keyId, issuerId }) => { const { apps, checkedAt, error, buildsError = null } = await cache(id); return { id, name, keyId, issuerId, apps, checkedAt, error, buildsError }; };

  async function get(url, token) {
    if (!url.startsWith(API)) throw fail('request_rejected', '허용되지 않은 주소라 요청하지 않았습니다.'); // links.next is Apple's text, not ours
    let response;
    try { response = await fetcher(url, { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch { throw fail('network', 'App Store Connect에 연결하지 못했습니다. 마지막으로 확인한 결과를 그대로 보여 줍니다.'); }
    const body = await response.json().catch(() => null);
    if (!response.ok) throw httpError(response.status, body);
    if (!Array.isArray(body?.data)) throw fail('invalid_response', 'App Store Connect의 응답을 읽지 못했습니다.');
    return body;
  }
  async function tokenOf(account) {
    const saved = await secrets.get(secretKey(account.id));
    if (!saved) throw fail('credential_unavailable', '보관한 API 키를 찾지 못했습니다. 계정 설정에서 키를 다시 연결해 주세요.');
    return appStoreToken(JSON.parse(saved), now());
  }
  async function pages(first, token, read) {
    const rows = [];
    let url = first;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const body = await get(url, token);
      rows.push(...read(body));
      url = body.links?.next ?? null;
    }
    return rows;
  }
  /** Apps with their TestFlight builds. A key that may not read builds still gets its apps, with the last known builds and why. */
  async function readAccount(account, before) {
    const token = await tokenOf(account);
    const [apps, builds] = await Promise.all([pages(APPS_URL, token, appsOf), pages(BUILDS_URL, token, buildsOf).catch((error) => ({ error }))]);
    const known = new Map(before.apps.map((app) => [app.id, app.builds ?? null]));
    const ofApp = (id) => builds.error ? known.get(id) ?? null : builds.filter(([appId]) => appId === id).slice(0, SHOWN_BUILDS).map(([, build]) => build);
    return { apps: apps.map((app) => ({ ...app, builds: ofApp(app.id) })), buildsError: builds.error ? (builds.error.appStore ? builds.error.message : '다시 점검해 주세요.') : null };
  }
  /** Which release of `app` on iOS this is: its first, or an update of the live version. */
  const iosRelease = (app) => { const ios = (app.releases ?? []).find((item) => item.platform === 'IOS'); return { releaseKind: ios?.live ? 'update' : 'new', liveVersion: ios?.live ?? null, ios }; };
  const notFound = (bundleId) => fail('not_found', bundleId + '를 이 App Store 계정에서 찾지 못했습니다. App Store 탭에서 지금 점검을 누르거나, App Store Connect에 앱을 먼저 만드세요.');

  return {
    list: async () => ({ accounts: await Promise.all((await accounts()).map(view)) }),
    /** The iOS apps a run can be linked to or approved for, from the last check. */
    releaseApps: async () => (await Promise.all((await accounts()).map(view))).flatMap((account) => account.apps.filter((app) => app.releases).map((app) => { // a check older than this field says nothing about releases
      const { releaseKind, liveVersion } = iosRelease(app);
      return { accountId: account.id, accountName: account.name, bundleId: app.bundleId, name: app.name, releaseKind, liveVersion };
    })),
    /** What a new iOS release run keeps about its app (src/improve.mjs). */
    appSnapshot: async ({ accountId, bundleId }) => {
      const account = await find(accountId), { apps, checkedAt } = await cache(account.id), app = apps.find((item) => item.bundleId === bundleId && item.releases);
      if (!app) throw notFound(bundleId);
      const { ios, ...release } = iosRelease(app);
      return { accountId: account.id, accountName: account.name, bundleId, appId: app.id, appName: app.name, ...release,
        current: ios && ios.version !== ios.live ? { version: ios.version, state: ios.state } : null, observedAt: checkedAt };
    },
    /** The approved target's account and app, and its first release or update; `verifyAccess` asks Apple again right before the stage starts. */
    submissionAccount: async ({ accountId, packageName, versionName }, { verifyAccess = false } = {}) => {
      const account = await find(accountId);
      const apps = verifyAccess ? appsOf(await get(APPS_URL + '&filter[bundleId]=' + encodeURIComponent(packageName), await tokenOf(account))) : (await cache(account.id)).apps;
      const app = apps.find((item) => item.bundleId === packageName && item.releases);
      if (!app) throw notFound(packageName);
      const { releaseKind, liveVersion } = iosRelease(app);
      if (liveVersion && compareVersions(versionName, liveVersion) <= 0) throw fail('invalid_input', 'App Store에 이미 ' + liveVersion + '이 출시돼 있어 ' + versionName + '은 제출할 수 없습니다. 더 높은 버전이 필요합니다.');
      return { accountId: account.id, accountName: account.name, appId: app.id, appName: app.name, releaseKind, liveVersion };
    },
    saveAccount: (input = {}) => serialized(async () => {
      const rows = await accounts(), current = input.id ? await find(input.id) : null;
      const name = line(input.name, 80) || current?.name;
      if (!name) throw fail('invalid_input', '계정 이름을 입력해 주세요.');
      const file = line(input.credentialPath, 4096), pasted = typeof input.keyText === 'string' && input.keyText.trim() ? input.keyText : null;
      if (file && pasted) throw fail('invalid_input', '키 파일 경로와 직접 붙여넣기 중 하나만 입력해 주세요.');
      if (!file && !pasted && !current) throw fail('invalid_credential', 'API 키 파일의 경로를 입력해 주세요.');
      const key = file || pasted ? parseAppStoreKey(pasted ?? await readKeyFile(file), { keyId: line(input.keyId, 40), issuerId: line(input.issuerId, 60), file }) : null;
      const id = current?.id ?? randomUUID();
      const account = { id, name, keyId: key?.keyId ?? current.keyId, issuerId: key?.issuerId ?? current.issuerId };
      const previous = key && current ? await secrets.get(secretKey(id)) : null;
      if (key) { await requireKeyring(); await secrets.set(secretKey(id), JSON.stringify(key)); }
      try { await saveAccounts(current ? rows.map((item) => item.id === id ? account : item) : [...rows, account]); }
      catch (error) { // never leave a key that no saved account describes
        if (key) await (previous ? secrets.set(secretKey(id), previous) : secrets.delete(secretKey(id)));
        throw error;
      }
      return view(account);
    }),
    removeAccount: ({ accountId } = {}) => serialized(async () => {
      const { id } = await find(accountId);
      await secrets.delete(secretKey(id));
      await saveAccounts((await accounts()).filter((item) => item.id !== id));
      await storage.set(cacheKey(id), { version: 1, apps: [], checkedAt: null, error: null });
      return { removed: id };
    }),
    check: ({ accountId } = {}) => {
      if (running.has(accountId)) return running.get(accountId);
      const work = serialized(async () => {
        const account = await find(accountId), before = await cache(account.id);
        let next;
        try { next = { version: 1, ...await readAccount(account, before), checkedAt: iso(), error: null }; }
        catch (error) { next = { ...before, error: { code: error.appStore ? error.code : 'unavailable', message: error.appStore ? error.message : '점검을 마치지 못했습니다. 다시 시도해 주세요.' } }; }
        await storage.set(cacheKey(account.id), next);
        return view(account);
      }).finally(() => running.delete(accountId));
      running.set(accountId, work);
      return work;
    }
  };
}

async function readLocalKey(value) {
  try {
    const file = path.resolve(value.replace(/^~(?=$|\/)/, homedir())), info = await stat(file);
    if (!info.isFile() || info.size > MAX_KEY_BYTES) throw new Error('not a key file');
    return await readFile(file, 'utf8');
  } catch { throw fail('credential_unavailable', 'API 키 파일을 읽지 못했습니다. 경로를 확인해 주세요.'); }
}

export const appStoreHandlers = (service) => ({
  'appstore.list': () => service.list(), 'appstore.releaseApps': () => service.releaseApps(), 'appstore.check': (input) => service.check(input),
  'appstore.account.save': (input) => service.saveAccount(input), 'appstore.account.remove': (input) => service.removeAccount(input)
});
