/** App Store tab markup (panel/appstore.mjs mounts it). Stamps reuse the Play tab's printed marks. */
import { e, button, empty, localDate, options } from './kit.mjs';
import { releaseText } from './iosrelease.mjs';

const STATUS = { // order is the list order: what needs a person first
  rejected: ['거부됨', 'stop', 'rejected'], approved: ['승인 · 출시 전', 'warn', 'approved_not_published'], unknown: ['미확인', 'neutral', 'unknown'],
  draft: ['제출 전', 'neutral', 'draft'], in_review: ['심사 중', 'warn', 'in_review'], removed: ['판매 중지', 'neutral', 'no_production'], published: ['출시됨', 'good', 'published']
};
const ORDER = Object.keys(STATUS);
const STATE = {
  PREPARE_FOR_SUBMISSION: '제출 준비 중', READY_FOR_REVIEW: '심사 제출 준비됨', WAITING_FOR_REVIEW: '심사 대기', IN_REVIEW: '심사 중', PENDING_DEVELOPER_RELEASE: '승인됨 · 개발자 출시 대기',
  PENDING_APPLE_RELEASE: '승인됨 · Apple 출시 대기', PROCESSING_FOR_DISTRIBUTION: '배포 처리 중', READY_FOR_DISTRIBUTION: '출시됨', ACCEPTED: '승인됨', REJECTED: '거부됨', METADATA_REJECTED: '메타데이터 거부됨',
  INVALID_BINARY: '빌드 오류', DEVELOPER_REJECTED: '개발자가 제출 취소', WAITING_FOR_EXPORT_COMPLIANCE: '수출 규정 확인 대기', REMOVED_FROM_SALE: '판매 중지'
};
const PLATFORM = { IOS: 'iOS', MAC_OS: 'macOS', TV_OS: 'tvOS', VISION_OS: 'visionOS' };
const BUILD = {
  PROCESSING: 'Apple 처리 중', FAILED: '처리 실패', INVALID: '빌드 오류', MISSING_EXPORT_COMPLIANCE: '수출 규정 답변 필요', IN_EXPORT_COMPLIANCE_REVIEW: '수출 규정 검토 중', PROCESSING_EXCEPTION: '처리 오류',
  READY_FOR_BETA_TESTING: '내부 테스트 가능', IN_BETA_TESTING: '내부 테스트 중', EXTERNAL_IN_BETA_TESTING: '외부 테스트 중', EXTERNAL_WAITING_FOR_BETA_REVIEW: '베타 심사 대기', EXTERNAL_IN_BETA_REVIEW: '베타 심사 중',
  EXTERNAL_BETA_REJECTED: '베타 심사 거부', EXTERNAL_BETA_APPROVED: '베타 심사 승인', EXTERNAL_READY_FOR_BETA_TESTING: '외부 테스트 가능'
};
export const FILTERS = [{ value: 'all', label: '모든 상태' }, { value: 'action', label: '조치 필요' }, ...ORDER.filter((id) => id !== 'unknown').map((value) => ({ value, label: STATUS[value][0] }))];
const names = new Intl.Collator('ko-KR', { numeric: true, sensitivity: 'base' });
const rank = (app) => Math.min(...app.statuses.map((id) => ORDER.indexOf(id)));
const plain = (value) => value.normalize('NFKC').toLowerCase();

export function matchingApps(apps, { query, status }) {
  const words = plain(query).split(/\s+/).filter(Boolean);
  return apps.filter((app) => words.every((word) => plain(app.name + ' ' + app.bundleId).includes(word)) &&
    (status === 'all' || app.statuses.includes(status) || (status === 'action' && app.statuses.some((id) => ['rejected', 'approved'].includes(id)))))
    .sort((a, b) => rank(a) - rank(b) || names.compare(a.name, b.name));
}
const stamp = (id) => { const [label, tone, mark] = STATUS[id] ?? STATUS.unknown; return '<span class="px-stamp" data-tone="' + tone + '"><span class="px-mark" data-mark="' + mark + '" aria-hidden="true"></span>' + label + '</span>'; };
const act = (label, action, extra = '', kind = 'small') => button(label, '', 'data-as="' + action + '" ' + extra, kind);

const platformOf = (id) => PLATFORM[id] ?? id;
/** First release or update, with versions; the platform is named when the app has more than one. */
function releaseLine(app) {
  const releases = app.releases ?? [], [build] = app.builds ?? [];
  return [...releases.map((item) => (releases.length > 1 ? platformOf(item.platform) + ' ' : '') + releaseText(item.kind, item.version, item.previous)), ...(build ? ['TestFlight ' + build.version + ' (' + build.build + ')'] : [])]
    .map((text) => '<span class="as-release">' + e(text) + '</span>').join('');
}
const day = (value) => Number.isNaN(Date.parse(value)) ? '' : new Date(value).toLocaleDateString('ko-KR');
function buildRows(app) {
  if (app.builds === undefined) return ''; // checked before TestFlight was read
  return '<h4 class="as-heading">TestFlight 빌드</h4>' + (app.builds === null ? '<p>TestFlight 빌드를 읽지 못했습니다.</p>' : app.builds.map((item) => '<div class="release-row"><span>' + e(platformOf(item.platform)) + '</span><span class="mono">' + e(item.version) + ' (' + e(item.build) + ')</span><span class="badge">' + e(BUILD[item.state] ?? (item.state || '상태 미확인')) + '</span>' +
    '<span class="hint">' + [day(item.uploadedAt) && day(item.uploadedAt) + ' 업로드', day(item.expiresAt) && day(item.expiresAt) + ' 만료'].filter(Boolean).map(e).join(' · ') + '</span></div>').join('') || '<p>지금 쓸 수 있는 빌드가 없습니다. 빌드는 올린 뒤 90일이 지나면 만료됩니다.</p>');
}

export function appList(apps, filters) {
  const found = matchingApps(apps, filters);
  if (!found.length) return empty('검색 결과가 없습니다', '검색어나 상태 필터를 바꿔 보세요.');
  return '<ul class="play-list as-list" aria-label="App Store 앱">' + found.map((app) => '<li><details class="play-app" data-disclosure="as-app:' + e(app.id) + '"><summary class="as-row"><span class="play-app-name"><span class="play-title">' + e(app.name) +
    '</span><span class="mono play-package">' + e(app.bundleId) + '</span>' + releaseLine(app) + '</span><span class="play-app-status">' + app.statuses.map(stamp).join(' ') + '</span><span class="play-chevron" aria-hidden="true"></span></summary><div class="play-app-tracks"><h4 class="as-heading">버전</h4>' +
    (app.versions.map((item) => '<div class="release-row"><span>' + e(PLATFORM[item.platform] ?? item.platform) + '</span><span class="mono">' + e(item.version) + '</span><span class="badge">' + e(STATE[item.state] ?? item.state) + '</span></div>').join('') || '<p>등록된 버전이 없습니다.</p>') + buildRows(app) +
    '<div class="actions">' + button('App Store Connect ↗', 'external', 'data-url="https://appstoreconnect.apple.com/apps/' + e(app.id) + '"', 'small') +
    (app.statuses.includes('published') ? button('스토어 페이지 ↗', 'external', 'data-url="https://apps.apple.com/app/id' + e(app.id) + '"', 'small') : '') + '</div></div></details></li>').join('') + '</ul>';
}

export function accountForm(account) {
  return '<section class="card"><div class="section-heading"><h2>' + (account ? '계정 설정' : 'App Store 계정 연결') + '</h2>' + act('닫기', 'close') + '</div><form id="appstore-account"' + (account ? ' data-account="' + e(account.id) + '"' : '') + '>' +
    '<label class="label" for="as-name">계정 이름</label><input class="field" id="as-name" name="name" required maxlength="80" value="' + e(account?.name ?? '') + '" placeholder="예: Toris">' +
    '<label class="label" for="as-path">이 컴퓨터의 API 키 파일 경로</label><input class="field mono" id="as-path" name="credentialPath" autocomplete="off" spellcheck="false" placeholder="~/keys/AuthKey_XXXXXXXXXX.p8">' +
    '<p class="hint">' + (account ? '비워 두면 지금 키를 유지합니다. ' : '') + 'Apple에서 받은 .p8 파일이나 fastlane용 JSON 파일을 쓸 수 있습니다. 키는 운영체제 키 저장소에만 보관하고 화면에 다시 보여 주지 않습니다.</p>' +
    '<div class="field-grid"><div><label class="label" for="as-key-id">키 ID</label><input class="field mono" id="as-key-id" name="keyId" autocomplete="off" maxlength="20"></div><div><label class="label" for="as-issuer">Issuer ID</label><input class="field mono" id="as-issuer" name="issuerId" autocomplete="off" maxlength="36"></div></div>' +
    '<p class="hint">JSON 파일이면 두 칸을 비워 두세요. .p8 파일이면 Issuer ID가 필요하고, 키 ID는 파일 이름에 없을 때만 입력합니다. App Store Connect의 사용자 및 액세스 → 통합에서 볼 수 있습니다.</p>' +
    '<details class="spacer"><summary>키 내용 직접 붙여넣기</summary><textarea class="field mono" name="keyText" aria-label="API 키 내용" autocomplete="off" spellcheck="false"></textarea></details>' +
    '<div class="actions"><button class="button primary" type="submit">저장하고 점검</button></div></form></section>';
}

export function appStoreView({ accounts, selected, form, filters, loading, message }) {
  const account = accounts?.find((item) => item.id === selected) ?? accounts?.[0];
  const head = '<section class="hero play-hero"><div class="hero-row"><h1>App Store</h1>' + act('+ 계정 연결', 'new') + '</div></section>' +
    (message ? '<div class="callout ' + (message.error ? 'error' : '') + '" role="' + (message.error ? 'alert' : 'status') + '">' + e(message.text) + '</div>' : '');
  if (form) return head + accountForm(form === 'new' ? null : accounts?.find((item) => item.id === form));
  if (!accounts) return head + (message?.error ? '' : '<p class="muted">App Store 계정을 불러오고 있습니다.</p>');
  if (!account) return head + empty('App Store 계정을 연결하세요', 'App Store Connect API 키로 앱 목록과 신규 출시·업데이트 여부, 버전별 심사 상태, TestFlight 빌드를 읽습니다. 앱이나 심사 내용은 바꾸지 않습니다.', act('첫 계정 연결', 'new', '', 'primary'));
  const id = 'data-account="' + e(account.id) + '"';
  return head + (accounts.length > 1 ? '<div class="account-switcher" role="group" aria-label="App Store 계정">' + accounts.map((item) => act(e(item.name), 'select', 'data-account="' + e(item.id) + '" aria-pressed="' + (item === account) + '"', item === account ? 'active' : '')).join('') + '</div>' : '') +
    '<section class="play-account"><div class="play-account-toolbar"><span class="hint">' + (accounts.length > 1 ? '' : e(account.name) + ' · ') + '마지막 점검 · ' + (account.checkedAt ? e(localDate(account.checkedAt)) : '없음') + '</span>' + act(loading ? '점검 중…' : '지금 점검', 'check', id + (loading ? ' disabled' : ''), 'primary small') + '</div>' +
    '<details class="play-account-settings" data-disclosure="as-account"><summary>계정 관리</summary><p class="hint">키 ID <span class="mono">' + e(account.keyId) + '</span></p><div class="actions">' + act('계정 설정', 'edit', id) + act('연결 해제', 'remove', id, 'small danger') + '</div></details>' +
    (account.error ? '<div class="callout error">' + e(account.error.message) + '</div>' : '') + (account.buildsError ? '<div class="callout warning">TestFlight 빌드를 읽지 못해 마지막으로 확인한 빌드를 보여 줍니다. ' + e(account.buildsError) + '</div>' : '') + '</section>' +
    (account.apps.length ? '<section class="play-catalog" aria-labelledby="as-list-title"><div class="section-heading play-list-heading"><h2 id="as-list-title">앱 목록</h2><span class="hint" data-as-count role="status">' + countText(account.apps, filters) + '</span></div><div class="play-filters"><div><label class="label" for="as-search">앱 검색</label><input type="search" class="field" id="as-search" placeholder="앱 이름 또는 번들 ID" autocomplete="off" value="' + e(filters.query) + '"></div><div><label class="label" for="as-status">상태 필터</label><select class="field" id="as-status">' + options(FILTERS, filters.status) + '</select></div></div><div data-as-results>' + appList(account.apps, filters) + '</div></section>'
      : account.checkedAt ? empty('등록된 앱이 없습니다', '이 API 키로 볼 수 있는 앱이 없습니다.') : empty('아직 점검 결과가 없습니다', '지금 점검을 눌러 앱 목록과 심사 상태를 읽어오세요.'));
}
export const countText = (apps, filters) => { const shown = matchingApps(apps, filters).length; return shown === apps.length ? '전체 ' + shown + '개' : apps.length + '개 중 ' + shown + '개'; };
