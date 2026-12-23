import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { createPlayService, DEFAULT_TRACKS, PLAY_STORAGE_KEY, PLAY_TOKEN_URL, storeDeveloperId, summarizeApp } from "../src/play.mjs";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" });
const credential = JSON.stringify({
  type: "service_account", client_email: "test@example.iam.gserviceaccount.com", private_key: privateKey,
  token_uri: "https://malicious.example/token", project_id: "do-not-return-this",
});
const release = (state = "PUBLISHED", code = 7) => ({
  releaseName: "v1", activeArtifacts: [{ versionCode: code }],
  releaseLifecycleState: `RELEASE_LIFECYCLE_STATE_${state}`,
});
const response = (value, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: name => headers[name.toLowerCase()] ?? null },
  json: async () => value,
});
const clone = value => value === undefined ? undefined : structuredClone(value);
function harness(handle, extra = {}) {
  const data = new Map(), keyring = new Map(), calls = [];
  let time = Date.parse("2026-11-19T05:00:00.000Z"), protection = "os-keyring";
  const service = createPlayService({
    storage: { get: async key => clone(data.get(key)), set: async (key, value) => { data.set(key, clone(value)); } },
    secrets: {
      protection: async () => ({ status: protection }),
      get: async key => keyring.get(key) ?? null,
      set: async (key, value) => { keyring.set(key, value); },
      delete: async key => keyring.delete(key),
    },
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      if (handle) return handle(url, init, calls);
      if (url === PLAY_TOKEN_URL) return response({ access_token: "test-access-token", expires_in: 3600 });
      if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app", displayName: "Example" }] });
      return response({ releases: [release()] });
    },
    now: () => time,
    ...extra,
  });
  return {
    service, data, keyring, calls,
    tick: ms => { time += ms; },
    protect: value => { protection = value; },
    account: input => service.saveAccount({ name: "Toris", serviceAccountJson: credential, ...input }),
  };
}

function faultableStorage() {
  const data = new Map();
  let rejectedKey = null;
  return {
    data,
    failNext: key => { rejectedKey = key; },
    adapter: {
      get: async key => clone(data.get(key)),
      set: async (key, value) => {
        if (rejectedKey === key) { rejectedKey = null; throw new Error("private-storage-details"); }
        data.set(key, clone(value));
      },
    },
  };
}

test("submission verifies the selected developer's explicit package with a GET for the exact track", async () => {
  const h = harness();
  const legacy = await h.account();
  const developerId = "1000000000000000000";
  const account = await h.account({ developerId, packages: ["com.example.app"] });
  const target = { accountId: account.id, developerId, packageName: "com.example.app", track: "internal" };
  assert.deepEqual(await h.service.listSubmissionAccounts(), [{ id: account.id, name: "Toris", developerId }]);
  await assert.rejects(h.service.submissionAccount({ ...target, accountId: legacy.id }), /계정이 변경됐습니다/);
  await assert.rejects(h.service.submissionAccount({ ...target, packageName: "com.other.app" }), /등록되어 있지 않습니다/);
  await assert.rejects(h.account({ developerId }), /이미 연결되어 있습니다/);
  await h.service.submissionAccount(target);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(await h.service.submissionAccount(target, { verifyAccess: true }), { accountId: account.id, accountName: "Toris", developerId });
  assert.deepEqual(h.calls.map(call => call.method), ["POST", "GET"]);
  assert.match(h.calls[1].url, /com\.example\.app\/tracks\/internal\/releases$/);
  await h.service.saveAccount({ id: account.id, packages: [] });
  await assert.rejects(h.service.submissionAccount(target, { verifyAccess: true }), /등록되어 있지 않습니다/);
  assert.equal(h.calls.length, 2);
});

test("credentials only enter protected secrets; public views and storage contain no key, email, path, or token", async () => {
  const h = harness();
  const account = await h.account();
  assert.equal(h.keyring.size, 1);
  const stored = JSON.parse([...h.keyring.values()][0]);
  assert.deepEqual(Object.keys(stored).sort(), ["client_email", "private_key", "type"]);
  await h.service.check({ accountId: account.id });
  const visible = JSON.stringify({ list: await h.service.list(), data: [...h.data] });
  for (const hidden of ["PRIVATE KEY", "test@example.iam.gserviceaccount.com", "test-access-token", "malicious.example", "do-not-return-this"]) assert.equal(visible.includes(hidden), false);
  assert.equal((await h.service.list()).accounts[0].hasCredential, true);
});

test("unavailable keyring rejects credentials before storage or network writes", async () => {
  const h = harness(); h.protect("unavailable");
  await assert.rejects(h.account(), error => error.code === "keyring_unavailable");
  assert.equal(h.data.size, 0);
  assert.equal(h.keyring.size, 0);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.service.list()).protection.status, "unavailable");
});

test("JWT uses pinned Google audience/endpoint and valid RS256; only POST is OAuth", async () => {
  const h = harness();
  const account = await h.account({ tracks: ["production"] });
  const checked = await h.service.check({ accountId: account.id });
  assert.equal(checked.apps[0].status, "published");
  const oauth = h.calls.find(call => call.method === "POST");
  assert.equal(oauth.url, PLAY_TOKEN_URL);
  assert.equal(oauth.redirect, "error");
  const assertion = new URLSearchParams(oauth.body).get("assertion");
  const [header, claims, signature] = assertion.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
  const jwt = JSON.parse(Buffer.from(claims, "base64url"));
  assert.equal(jwt.aud, PLAY_TOKEN_URL);
  assert.equal(jwt.exp - jwt.iat, 900);
  assert.match(jwt.scope, /playdeveloperreporting/);
  assert.match(jwt.scope, /androidpublisher/);
  assert.equal(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(pair.publicKey, Buffer.from(signature, "base64url")), true);
  assert.equal(h.calls.filter(call => call.method === "POST").length, 1);
  assert.equal(h.calls.some(call => /edits|upload|promote/.test(call.url)), false);
  assert.equal(h.calls.every(call => call.redirect === "error" && call.signal instanceof AbortSignal), true);
});

test("app discovery paginates, deduplicates apps, and reads custom/form-factor tracks", async () => {
  const h = harness((url) => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) {
      if (url.includes("pageToken=")) {
        assert.equal(new URL(url).searchParams.get("pageToken"), "page +/2");
        return response({ apps: [{ packageName: "com.example.two", displayName: "Two" }, { packageName: "com.example.one" }] });
      }
      return response({ apps: [{ packageName: "com.example.one", displayName: "One" }], nextPageToken: "page +/2" });
    }
    return response({ releases: [release("IN_REVIEW")] });
  });
  const account = await h.account({ tracks: ["production", "closed-friends", "wear:production"] });
  const result = await h.service.check({ accountId: account.id });
  assert.equal(result.apps.length, 2);
  assert.equal(h.calls.filter(call => call.url.includes("/releases")).length, 6);
  assert.ok(h.calls.some(call => call.url.includes("/tracks/wear%3Aproduction/releases")));
  assert.deepEqual(result.apps[0].tracks.map(track => track.track), ["production", "closed-friends", "wear:production"]);
  assert.equal(result.apps[0].status, "in_review");
  assert.equal(result.discovery.stale, false);
});

test("manual packages remain checkable if reporting discovery is forbidden", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ error: { message: "secret-server-error" } }, 403);
    return response({ releases: [release()] });
  });
  const account = await h.account({ packages: ["com.manual.app"], tracks: ["production"] });
  const result = await h.service.check({ accountId: account.id });
  assert.equal(result.apps[0].packageName, "com.manual.app");
  assert.equal(result.apps[0].status, "published");
  assert.equal(result.discovery.error.code, "permission");
  assert.equal(result.checkedAt, null);
  assert.equal(JSON.stringify(result).includes("secret-server-error"), false);
});

test("configured packages restrict requests to that allowlist", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.keep.app" }, { packageName: "com.unselected.app" }] });
    return response({ releases: [release()] });
  });
  const account = await h.account({ packages: ["com.keep.app", "com.manual.app"], tracks: ["production"] });
  const result = await h.service.check({ accountId: account.id });
  assert.deepEqual(result.apps.map(app => app.packageName), ["com.keep.app", "com.manual.app"]);
  assert.equal(h.calls.some(call => call.url.includes("com.unselected.app")), false);
});

test("failed track keeps the exact previous observation time and data, with stale/error markers", async () => {
  let fail = false;
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    if (fail && url.includes("/production/")) return response({ error: { message: "sensitive provider body" } }, 503);
    return response({ releases: [release(url.includes("/production/") ? "PUBLISHED" : "IN_REVIEW")] });
  });
  const account = await h.account({ tracks: ["production", "internal"] });
  const first = await h.service.check({ accountId: account.id });
  const observed = first.apps[0].tracks[0].observedAt;
  fail = true; h.tick(120000);
  const second = await h.service.check({ accountId: account.id, force: true });
  assert.equal(second.apps[0].tracks[0].observedAt, observed);
  assert.equal(second.apps[0].tracks[0].stale, true);
  assert.equal(second.apps[0].tracks[0].releases[0].state, "published");
  assert.equal(second.apps[0].tracks[0].error.status, 503);
  assert.notEqual(second.apps[0].tracks[1].observedAt, observed);
  assert.equal(second.apps[0].tracks[1].stale, false);
  assert.equal(second.checkedAt, first.checkedAt);
  assert.equal(second.error.code, "partial");
  assert.equal(JSON.stringify(second).includes("sensitive provider body"), false);
});

test("authentication failure never leaks Google response contents and keeps prior observations stale", async () => {
  let fail = false;
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return fail ? response({ error_description: privateKey }, 400) : response({ access_token: "token", expires_in: 60 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    return response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production"] });
  const first = await h.service.check({ accountId: account.id });
  fail = true; h.tick(120000);
  const failed = await h.service.check({ accountId: account.id, force: true });
  assert.equal(failed.error.code, "authentication");
  assert.equal(failed.apps[0].tracks[0].observedAt, first.apps[0].tracks[0].observedAt);
  assert.equal(failed.apps[0].tracks[0].stale, true);
  assert.equal(JSON.stringify(failed).includes("PRIVATE KEY"), false);
});

test("429 respects cooldown even with force and retains last-known releases", async () => {
  let fail = false;
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    return fail ? response({ error: "quota" }, 429, { "retry-after": "120" }) : response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production"] });
  await h.service.check({ accountId: account.id });
  fail = true; h.tick(1000);
  const limited = await h.service.check({ accountId: account.id, force: true });
  assert.equal(limited.error.code, "rate_limited");
  assert.equal(limited.apps[0].tracks[0].stale, true);
  const count = h.calls.length;
  await h.service.saveAccount({ id: account.id, name: "Renamed while cooling down" });
  await h.service.check({ accountId: account.id, force: true });
  assert.equal(h.calls.length, count);
  h.tick(120001); fail = false;
  const recovered = await h.service.check({ accountId: account.id, force: true });
  assert.equal(recovered.apps[0].tracks[0].stale, false);
  assert.equal(recovered.error, null);
});

test("expired account observations are stale when opened; saving metadata does not renew verification", async () => {
  const h = harness();
  const account = await h.account({ tracks: ["production"] });
  const first = await h.service.check({ accountId: account.id });
  h.tick(3600001);
  const opened = await h.service.list();
  assert.equal(opened.accounts[0].apps[0].tracks[0].stale, true);
  assert.equal(opened.accounts[0].apps[0].tracks[0].observedAt, first.apps[0].tracks[0].observedAt);
  const edited = await h.service.saveAccount({ id: account.id, name: "Renamed" });
  assert.equal(edited.checkedAt, null);
  assert.equal(edited.apps[0].tracks[0].stale, true);
});

test("cached checks spend no requests; per-account access tokens are reused and isolated", async () => {
  const h = harness();
  const a = await h.account({ name: "Toris", tracks: ["production"] });
  const b = await h.account({ name: "Another", tracks: ["internal"] });
  await h.service.check({ accountId: a.id });
  const count = h.calls.length;
  await h.service.check({ accountId: a.id });
  assert.equal(h.calls.length, count);
  await h.service.check({ accountId: a.id, force: true });
  assert.equal(h.calls.filter(call => call.url === PLAY_TOKEN_URL).length, 1);
  await h.service.check({ accountId: b.id });
  assert.equal(h.calls.filter(call => call.url === PLAY_TOKEN_URL).length, 2);
  assert.equal((await h.service.list()).accounts.length, 2);
});

test("concurrency stays at three across accounts and duplicate checks share work", async () => {
  let active = 0, high = 0;
  const h = harness(async url => {
    active++; high = Math.max(high, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: ["one", "two", "three"].map(name => ({ packageName: `com.example.${name}` })) });
    return response({ releases: [release()] });
  });
  const a = await h.account(), b = await h.account({ name: "Second" });
  const [one, again] = await Promise.all([
    h.service.check({ accountId: a.id }), h.service.check({ accountId: a.id }),
    h.service.check({ accountId: b.id }),
  ]);
  assert.deepEqual(one, again);
  assert.ok(high <= 3, `observed ${high} concurrent requests`);
  assert.equal(h.calls.filter(call => call.url.includes("/releases")).length, 3 * DEFAULT_TRACKS.length * 2);
});

test("malformed/repeated app pagination is bounded and falls back to manual packages", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [], nextPageToken: "same-page" });
    return response({ releases: [release()] });
  });
  const a = await h.account({ packages: ["com.manual.app"], tracks: ["production"] });
  const result = await h.service.check({ accountId: a.id });
  assert.equal(result.discovery.error.code, "pagination");
  assert.equal(h.calls.filter(call => call.url.includes("apps:search")).length, 2);
  assert.equal(result.apps[0].packageName, "com.manual.app");
});

test("404 and malformed release data are unknown, not a successful empty release", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    if (url.includes("/production/")) return response({}, 404);
    return response({ releases: "wrong" });
  });
  const a = await h.account({ tracks: ["production", "internal"] });
  const result = await h.service.check({ accountId: a.id });
  assert.equal(result.apps[0].status, "unknown");
  assert.equal(result.apps[0].tracks[0].error.code, "not_found");
  assert.equal(result.apps[0].tracks[1].error.code, "invalid_response");
});

test("network failures are sanitized and do not call any mutation endpoint", async () => {
  const h = harness(() => { throw new Error(privateKey); });
  const a = await h.account();
  const result = await h.service.check({ accountId: a.id });
  assert.equal(result.error.code, "network");
  assert.equal(JSON.stringify(result).includes("PRIVATE KEY"), false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, PLAY_TOKEN_URL);
});

test("input validation rejects malformed credentials/paths/packages/tracks without revealing supplied values", async () => {
  const h = harness();
  await assert.rejects(h.account({ serviceAccountJson: '{"private_key":"secret-input' }), error => error.code === "invalid_credential" && !error.message.includes("secret-input"));
  await assert.rejects(h.account({ tracks: ["../../edits"] }), error => error.code === "invalid_input");
  await assert.rejects(h.account({ packages: ["com.example.app?access_token=secret"] }), error => error.code === "invalid_input");
  await assert.rejects(h.account({ tracks: [] }), error => error.code === "invalid_input");
  await assert.rejects(h.account({ credentialPath: "/path/to/secret.json" }), error => error.code === "invalid_input");
  assert.equal(h.keyring.size, 0);
  assert.equal(h.calls.length, 0);
});

test("selected credential file is read once, then only encrypted JSON is retained", async () => {
  let reads = 0;
  const h = harness(null, { readCredentialFile: async path => { reads++; assert.match(path, /chosen-key\.json$/); return credential; } });
  const a = await h.service.saveAccount({ name: "From file", credentialPath: "~/chosen-key.json", tracks: ["production"] });
  await h.service.check({ accountId: a.id });
  assert.equal(reads, 1);
  assert.equal(JSON.stringify([...h.data]).includes("chosen-key"), false);
});

test("removing one account removes its credential/cache and leaves other accounts intact", async () => {
  const h = harness();
  const a = await h.account(), b = await h.account({ name: "Second" });
  await h.service.check({ accountId: a.id });
  assert.deepEqual(await h.service.removeAccount({ accountId: a.id }), { removed: a.id });
  assert.equal(h.keyring.size, 1);
  const list = await h.service.list();
  assert.deepEqual(list.accounts.map(account => account.id), [b.id]);
  assert.equal(h.data.get(PLAY_STORAGE_KEY).accounts.length, 1);
  await assert.rejects(h.service.check({ accountId: a.id }), error => error.code === "not_found");
});

test("status gives review/rejection priority while retaining published flag; newer approved release supersedes rejection", () => {
  const track = (name, releases) => ({ track: name, releases, observedAt: "2026-11-19", stale: false, error: null });
  const r = (state, code) => ({ name: state, state, versionCodes: [code] });
  const rejected = summarizeApp([track("production", [r("published", 1), r("not_approved", 2)])]);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.published, true);
  const superseded = summarizeApp([track("production", [r("not_approved", 2), r("published", 3)])]);
  assert.equal(superseded.status, "published");
  assert.equal(superseded.needsAttention, false);
  assert.equal(summarizeApp([track("internal", [r("published", 2)])]).status, "testing");
  assert.equal(summarizeApp([track("production", [])]).status, "no_release");
  assert.equal(summarizeApp([track("production", [r("in_review", 4)])]).status, "in_review");
});

test("a check waits behind an earlier account edit or removal instead of making it busy", async () => {
  const h = harness();
  const account = await h.account({ tracks: ["production"] });
  const saved = h.service.saveAccount({ id: account.id, name: "Renamed first" });
  const checking = h.service.check({ accountId: account.id });
  const [updated, checked] = await Promise.all([saved, checking]);
  assert.equal(updated.name, "Renamed first");
  assert.equal(checked.name, "Renamed first");

  const removing = h.service.removeAccount({ accountId: account.id });
  const afterRemoval = h.service.check({ accountId: account.id }).then(() => null, error => error);
  const [removed, error] = await Promise.all([removing, afterRemoval]);
  assert.deepEqual(removed, { removed: account.id });
  assert.equal(error.code, "not_found");
  assert.equal(h.keyring.size, 0);
});

test("an active check blocks account edits and removal until its observations are saved", async () => {
  let releaseRequest, markStarted;
  const gate = new Promise(resolve => { releaseRequest = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  const h = harness(async url => {
    if (url === PLAY_TOKEN_URL) {
      markStarted();
      await gate;
      return response({ access_token: "token", expires_in: 3600 });
    }
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    return response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production"] });
  const checking = h.service.check({ accountId: account.id });
  await started;
  try {
    await assert.rejects(h.service.saveAccount({ id: account.id, name: "Too early" }), error => error.code === "busy");
    await assert.rejects(h.service.removeAccount({ accountId: account.id }), error => error.code === "busy");
    assert.equal(h.keyring.size, 1);
  } finally { releaseRequest(); }
  const checked = await checking;
  assert.equal(checked.name, "Toris");
  assert.equal(checked.error, null);
});

test("changing a package allowlist immediately hides cached apps outside the selection", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: ["one", "two"].map(name => ({ packageName: "com.example." + name })) });
    return response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production"] });
  assert.equal((await h.service.check({ accountId: account.id })).apps.length, 2);
  const edited = await h.service.saveAccount({ id: account.id, packages: ["com.example.one"] });
  assert.deepEqual(edited.apps.map(app => app.packageName), ["com.example.one"]);
  assert.equal(edited.apps[0].tracks[0].stale, true);
  const listed = (await h.service.list()).accounts[0];
  assert.deepEqual(listed.apps.map(app => app.packageName), ["com.example.one"]);
});

test("cache reuse requires every selected observation to remain fresh at the exact TTL boundary", async () => {
  const h = harness();
  const account = await h.account({ tracks: ["production", "internal"] });
  await h.service.check({ accountId: account.id });
  const cached = h.data.get("toris-neon.play.cache.v1." + account.id);
  cached.apps[0].tracks[0].observedAt = new Date(Date.parse(cached.checkedAt) - 3600000).toISOString();
  const listed = (await h.service.list()).accounts[0];
  assert.equal(listed.apps[0].tracks[0].stale, true);
  assert.equal(listed.apps[0].tracks[1].stale, false);
  const count = h.calls.length;
  const refreshed = await h.service.check({ accountId: account.id });
  assert.ok(h.calls.length > count);
  assert.equal(refreshed.apps[0].tracks.every(track => !track.stale), true);
});

test("invalid or future observation timestamps never count as fresh cache entries", async () => {
  const h = harness();
  const account = await h.account({ tracks: ["production"] });
  await h.service.check({ accountId: account.id });
  const cached = h.data.get("toris-neon.play.cache.v1." + account.id);
  cached.apps[0].tracks[0].observedAt = "not-a-date";
  cached.discovery.observedAt = "2099-01-01T00:00:00.000Z";
  cached.checkedAt = "2099-01-01T00:00:00.000Z";
  const listed = (await h.service.list()).accounts[0];
  assert.equal(listed.apps[0].tracks[0].stale, true);
  assert.equal(listed.discovery.stale, true);
  const count = h.calls.length;
  const refreshed = await h.service.check({ accountId: account.id });
  assert.ok(h.calls.length > count);
  assert.equal(refreshed.apps[0].tracks[0].stale, false);
});

test("discovery authentication failure stops release requests and discards the rejected token", async () => {
  let rejected = false;
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return rejected ? response({ error: privateKey }, 401) : response({ apps: [{ packageName: "com.example.app" }] });
    return response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production"] });
  const first = await h.service.check({ accountId: account.id });
  rejected = true;
  const count = h.calls.length;
  const failed = await h.service.check({ accountId: account.id, force: true });
  assert.equal(h.calls.length - count, 1);
  assert.equal(failed.error.code, "authentication");
  assert.equal(failed.apps[0].tracks[0].stale, true);
  assert.equal(failed.apps[0].tracks[0].observedAt, first.apps[0].tracks[0].observedAt);
  assert.equal(JSON.stringify(failed).includes("PRIVATE KEY"), false);
  rejected = false;
  await h.service.check({ accountId: account.id, force: true });
  assert.equal(h.calls.filter(call => call.url === PLAY_TOKEN_URL).length, 2);
});

test("a rejected bearer stops unsent release checks after at most three in-flight requests", async () => {
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: ["one", "two", "three"].map(name => ({ packageName: "com.example." + name })) });
    return response({ error: "secret-provider-body" }, 401);
  });
  const account = await h.account();
  const checked = await h.service.check({ accountId: account.id });
  assert.ok(h.calls.filter(call => call.url.includes("/releases")).length <= 3);
  assert.equal(checked.error.code, "authentication");
  assert.equal(checked.apps.every(app => app.tracks.every(track => track.stale && track.error.code === "authentication")), true);
  assert.equal(JSON.stringify(checked).includes("secret-provider-body"), false);
});

test("cache invalidation failure leaves account metadata and credential unchanged", async () => {
  const store = faultableStorage();
  const h = harness(null, { storage: store.adapter });
  const account = await h.account({ tracks: ["production"] });
  const first = await h.service.check({ accountId: account.id });
  const previousKey = [...h.keyring.values()][0];
  store.failNext("toris-neon.play.cache.v1." + account.id);
  const replacement = JSON.stringify({ ...JSON.parse(credential), client_email: "replacement@example.iam.gserviceaccount.com" });
  await assert.rejects(h.service.saveAccount({ id: account.id, name: "Changed", serviceAccountJson: replacement }),
    error => error.code === "storage" && !error.message.includes("private-storage-details"));
  assert.equal([...h.keyring.values()][0] === previousKey, true, "the previous credential must be retained");
  const unchanged = (await h.service.list()).accounts[0];
  assert.equal(unchanged.name, account.name);
  assert.equal(unchanged.checkedAt, first.checkedAt);
});

test("failed account metadata persistence restores the previous credential and leaves observations stale", async () => {
  const store = faultableStorage();
  const h = harness(null, { storage: store.adapter });
  const account = await h.account({ tracks: ["production"] });
  await h.service.check({ accountId: account.id });
  const previousKey = [...h.keyring.values()][0];
  store.failNext(PLAY_STORAGE_KEY);
  const replacement = JSON.stringify({ ...JSON.parse(credential), client_email: "replacement@example.iam.gserviceaccount.com" });
  await assert.rejects(h.service.saveAccount({ id: account.id, name: "Changed", serviceAccountJson: replacement }), error => error.code === "storage");
  assert.equal([...h.keyring.values()][0] === previousKey, true, "the previous credential must be restored");
  const unchanged = (await h.service.list()).accounts[0];
  assert.equal(unchanged.name, account.name);
  assert.equal(unchanged.checkedAt, null);
  assert.equal(unchanged.apps[0].tracks[0].stale, true);
});

test("failed account removal persistence restores the protected credential", async () => {
  const store = faultableStorage();
  const h = harness(null, { storage: store.adapter });
  const account = await h.account({ tracks: ["production"] });
  const previousKey = [...h.keyring.values()][0];
  store.failNext(PLAY_STORAGE_KEY);
  await assert.rejects(h.service.removeAccount({ accountId: account.id }), error => error.code === "storage");
  assert.equal([...h.keyring.values()][0] === previousKey, true, "the removed credential must be restored");
  assert.equal((await h.service.list()).accounts[0].id, account.id);
  const checked = await h.service.check({ accountId: account.id });
  assert.equal(checked.error, null);
});

test("simultaneous rate limits retain the longest Retry-After delay", async () => {
  let limited = true;
  const h = harness(url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app" }] });
    if (limited) return response({}, 429, { "retry-after": url.includes("/production/") ? "180" : "60" });
    return response({ releases: [release()] });
  });
  const account = await h.account({ tracks: ["production", "internal", "beta"] });
  await h.service.check({ accountId: account.id });
  const count = h.calls.length;
  h.tick(60001);
  await h.service.check({ accountId: account.id, force: true });
  assert.equal(h.calls.length, count);
  h.tick(120000); limited = false;
  assert.equal((await h.service.check({ accountId: account.id, force: true })).error, null);
});

test("an app snapshot for an update run carries the linked package's store status and versions, nothing secret", async () => {
  const h = harness();
  const account = await h.account({ packages: ["com.example.app"] });
  await h.service.check({ accountId: account.id });
  const snapshot = await h.service.appSnapshot({ accountId: account.id, packageName: "com.example.app" });
  assert.equal(snapshot.accountId, account.id);
  assert.equal(snapshot.accountName, "Toris");
  assert.equal(snapshot.packageName, "com.example.app");
  assert.equal(snapshot.status, "published");
  assert.ok(snapshot.tracks.some(track => track.track === "production" && track.versionCodes.includes(7)));
  assert.equal(JSON.stringify(snapshot).includes("PRIVATE KEY"), false);
  await assert.rejects(h.service.appSnapshot({ accountId: account.id, packageName: "com.other.app" }), /등록된 패키지/);
  await assert.rejects(h.service.appSnapshot({ accountId: "missing", packageName: "com.example.app" }), /계정/);
});

// ---- apps transferred to another registered developer account ----
const OLD_DEV = "1000000000000000001", NEW_DEV = "2000000000000000002";
const storePage = id => `<a href="/store/apps/dev?id=${id}">Dev</a><a href="/store/apps/dev?id=9999999999999999999">Other</a>`;
/** One key that sees every app of both accounts, as when it is invited to both. `owners`: package -> developer id. */
async function twoAccounts({ owners, oldPackages = ["com.example.moved", "com.example.kept"], newPackages = ["com.example.own"] }) {
  const pages = { fail: false };
  const h = harness(async url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "test-access-token", expires_in: 3600 });
    if (url.startsWith("https://play.google.com/")) {
      if (pages.fail) throw new Error("offline");
      const id = owners[new URL(url).searchParams.get("id")];
      return { ok: Boolean(id), status: id ? 200 : 404, text: async () => storePage(id) };
    }
    if (url.includes("apps:search")) return response({ apps: ["moved", "kept", "own"].map(name => ({ packageName: "com.example." + name, displayName: name })) });
    return response({ releases: [release()] });
  });
  const from = await h.account({ name: "Old", developerId: OLD_DEV, packages: oldPackages });
  return { ...h, pages, owners, from, join: () => h.account({ name: "New", developerId: NEW_DEV, packages: newPackages }) };
}
const listed = async (service, id) => (await service.list()).accounts.find(account => account.id === id);
const names = account => account.apps.map(app => app.packageName).sort();

test("the store page names an owner only through its first link, and only by id", () => {
  assert.equal(storeDeveloperId(storePage(NEW_DEV)), NEW_DEV);
  assert.equal(storeDeveloperId('<a href="/store/apps/developer?id=Someone">x</a>' + storePage(NEW_DEV)), null);
  assert.equal(storeDeveloperId("<html></html>"), null);
  assert.equal(storeDeveloperId(null), null);
});

test("an app transferred to another registered account moves there even though the old key still reads it", async () => {
  const h = await twoAccounts({ owners: { "com.example.moved": OLD_DEV, "com.example.kept": OLD_DEV } });
  await h.service.check({ accountId: h.from.id, force: true });
  const to = await h.join();
  h.owners["com.example.moved"] = NEW_DEV;
  const before = h.calls.length;
  const result = await h.service.check({ accountId: h.from.id, force: true });
  assert.deepEqual(result.moved, [{ packageName: "com.example.moved", name: "moved", accountName: "New" }]);
  assert.deepEqual([result.packages, names(result)], [["com.example.kept"], ["com.example.kept"]]);
  const owner = await listed(h.service, to.id);
  assert.deepEqual(owner.packages, ["com.example.own", "com.example.moved"]);
  assert.equal(owner.checkedAt, null);
  assert.equal(owner.apps[0].tracks[0].releases[0].state, "published");
  assert.ok(owner.apps[0].tracks.every(track => track.stale), "the last observation is kept but not presented as fresh");
  const calls = h.calls.slice(before);
  assert.ok(!calls.some(call => call.url.includes("com.example.moved/tracks")), "no release quota is spent on an app of another account");
  const store = calls.filter(call => call.url.startsWith("https://play.google.com/"));
  assert.ok(store.length && store.every(call => call.method === "GET" && !call.headers), "the store page is read without credentials");
  await assert.rejects(h.service.submissionAccount({ accountId: h.from.id, developerId: OLD_DEV, packageName: "com.example.moved", track: "production" }), /등록되어 있지 않습니다/);
  assert.equal((await h.service.submissionAccount({ accountId: to.id, developerId: NEW_DEV, packageName: "com.example.moved", track: "production" })).accountId, to.id);
  const checked = await h.service.check({ accountId: to.id, force: true });
  assert.deepEqual([names(checked), checked.moved], [["com.example.moved", "com.example.own"], undefined]);
});

test("an app whose owner is unknown, unregistered or unreadable stays where it is", async () => {
  const h = await twoAccounts({ owners: { "com.example.kept": "3000000000000000003" } });
  await h.join();
  for (const fail of [false, true]) {
    h.pages.fail = fail;
    const result = await h.service.check({ accountId: h.from.id, force: true });
    assert.deepEqual([names(result), result.packages, result.moved], [["com.example.kept", "com.example.moved"], ["com.example.moved", "com.example.kept"], undefined]);
  }
});

test("an account that lists every visible app leaves out the other account's apps, also when the store page later fails", async () => {
  const h = await twoAccounts({ owners: { "com.example.moved": NEW_DEV, "com.example.kept": OLD_DEV, "com.example.own": NEW_DEV }, oldPackages: [] });
  const to = await h.join();
  assert.deepEqual(names(await h.service.check({ accountId: h.from.id, force: true })), ["com.example.kept"]);
  h.pages.fail = true;
  assert.deepEqual(names(await h.service.check({ accountId: h.from.id, force: true })), ["com.example.kept"]);
  assert.deepEqual((await listed(h.service, to.id)).packages, ["com.example.own"], "an app the old account never listed is not added");
});

test("checking both accounts at once neither blocks nor loses the moved app", async () => {
  const h = await twoAccounts({ owners: { "com.example.moved": NEW_DEV, "com.example.own": OLD_DEV }, newPackages: ["com.example.own", "com.example.stays"] });
  const to = await h.join();
  await Promise.all([h.service.check({ accountId: h.from.id, force: true }), h.service.check({ accountId: to.id, force: true })]);
  assert.deepEqual([(await listed(h.service, h.from.id)).packages, (await listed(h.service, to.id)).packages],
    [["com.example.kept", "com.example.own"], ["com.example.stays", "com.example.moved"]]);
});

test("a single account never asks the store page", async () => {
  const h = await twoAccounts({ owners: {} });
  await h.service.check({ accountId: h.from.id, force: true });
  assert.ok(!h.calls.some(call => call.url.startsWith("https://play.google.com/")));
});

// ---- the releases quota, which Google reports as a 403 ----
const quotaError = () => response({ error: { code: 403, message: "Listing releases quota exceeded. private-detail" } }, 403);
function quotaHarness(allowed) {
  let reads = 0, h;
  h = harness(async url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "test-access-token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [{ packageName: "com.example.app", displayName: "Example" }] });
    return allowed(++reads) ? response({ releases: [release()] }) : quotaError();
  }, { sleep: async ms => { h.tick(ms); } });
  return { ...h, reads: () => reads };
}

test("a release read over the quota waits and is read again", async () => {
  const h = quotaHarness(read => read > 5);
  const account = await h.account({ packages: ["com.example.app"] });
  const result = await h.service.check({ accountId: account.id, force: true });
  assert.equal(result.error, null);
  assert.ok(result.apps[0].tracks.every(track => !track.error && !track.stale));
});

test("a quota that stays used up ends the check, says it is not a permission problem and stops asking", async () => {
  const h = quotaHarness(() => false);
  const packages = Array.from({ length: 30 }, (_, index) => "com.example.app" + index);
  const account = await h.account({ packages });
  const result = await h.service.check({ accountId: account.id, force: true });
  assert.equal(result.error.code, "quota");
  assert.match(result.error.message, /권한 문제가 아닙니다/);
  assert.ok(!JSON.stringify(result).includes("private-detail"));
  assert.ok(result.apps.every(app => app.tracks.every(track => track.error.code === "quota")));
  assert.ok(h.reads() < 60, "120 tracks are not each asked again: " + h.reads());
});

// ---- fewer reads: an empty test track is read once a day ----
const DAY = 24 * 3600000;
/** Two apps: production is live, internal has a build, alpha is empty and beta holds what the test puts there. */
async function quietTracks(extra = {}) {
  const beta = [], read = [];
  const h = harness(async url => {
    if (url === PLAY_TOKEN_URL) return response({ access_token: "test-access-token", expires_in: 3600 });
    if (url.includes("apps:search")) return response({ apps: [] });
    const [, name, track] = /applications\/([^/]+)\/tracks\/([^/]+)\//.exec(url);
    read.push(name.split(".").at(-1) + ":" + track);
    if (extra.answer) { const answer = extra.answer(track); if (answer) return answer; }
    return response({ releases: track === "beta" ? beta : track === "alpha" ? [] : [release()] });
  }, { sleep: async ms => { h.tick(ms); } });
  const account = await h.account({ packages: ["com.example.one", "com.example.two"] });
  const check = async (input = {}) => { read.length = 0; const view = await h.service.check({ accountId: account.id, force: true, ...input }); return { view, read: [...read] }; };
  return { ...h, account, beta, check };
}

test("a forced check reads production and used tracks, and an empty test track once a day", async () => {
  const h = await quietTracks();
  assert.equal((await h.check()).read.length, 8);
  h.tick(2 * 3600000);
  const second = await h.check();
  assert.deepEqual(second.read.toSorted(), ["one:internal", "one:production", "two:internal", "two:production"]);
  assert.equal(second.view.error, null);
  const beta = second.view.apps[0].tracks.find(track => track.track === "beta");
  assert.deepEqual([beta.stale, beta.observedAt], [false, "2026-11-19T05:00:00.000Z"], "it keeps the time it was really read");
  h.beta.push(release("IN_REVIEW", 9));
  h.tick(DAY);
  const third = await h.check();
  assert.equal(third.read.length, 8);
  assert.equal(third.view.apps[0].tracks.find(track => track.track === "beta").releases[0].state, "in_review");
});

test("an app named in the check has every track read now, even while another check runs", async () => {
  const h = await quietTracks();
  await h.check();
  h.beta.push(release("PUBLISHED", 9));
  const running = h.service.check({ accountId: h.account.id, force: true });
  const view = await h.service.check({ accountId: h.account.id, force: true, packageName: "com.example.one" });
  await running;
  const beta = name => view.apps.find(app => app.packageName === name).tracks.find(track => track.track === "beta").releases.length;
  assert.deepEqual([beta("com.example.one"), beta("com.example.two")], [1, 0]);
});

test("changed account settings make the next check read every track again", async () => {
  const h = await quietTracks();
  await h.check();
  await h.service.saveAccount({ id: h.account.id, serviceAccountJson: credential });
  assert.equal((await h.check()).read.length, 8);
});

test("when the quota runs out production was read first, and a quota error does not make an empty track count as unread", async () => {
  const state = { left: Infinity };
  const h = await quietTracks({ answer: () => state.left-- > 0 ? null : quotaError() });
  await h.check();
  state.left = 2;
  const cut = await h.check();
  assert.deepEqual(cut.read.slice(0, 2), ["one:production", "two:production"]);
  assert.ok(cut.view.apps.every(app => !app.tracks[0].error && app.tracks.at(-1).error.code === "quota"));
  state.left = Infinity;
  assert.equal((await h.check()).read.length, 4);
});
