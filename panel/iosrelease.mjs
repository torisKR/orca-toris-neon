/**
 * The panel side of an iOS release run (src/iosrelease.mjs): picking the App Store app, approving a TestFlight
 * upload or an App Store submission, and the words for a first release or an update with its versions.
 */
import { e, options } from './kit.mjs';

let apps = null, failure = null;
/** The apps of the last App Store check. An unreadable list never holds the Studio screen; the forms say why it is empty. */
export async function loadIosApps(request, runs) {
  if (runs && !runs.some(isIosRun)) return; // Studio refreshes often; only an iOS release run needs the list there
  try { apps = await request('appstore.releaseApps'); failure = null; } catch (error) { apps = null; failure = error.message ?? String(error); }
}
export const isIosRun = (run) => run?.template === 'improve' && run.improvement?.kind === 'ios';

/** '신규 출시 1.0.0' or '업데이트 1.1.0 → 1.2.0'. */
export const releaseText = (kind, version, from) => kind === 'update' ? '업데이트 ' + (from ? from + ' → ' : '') + version : '신규 출시 ' + version;
/** An approved App Store target in one line. */
export const iosTargetText = (target) => (target.track === 'testflight' ? 'TestFlight' : 'App Store 심사') + ' · ' + releaseText(target.releaseKind, target.versionName, target.liveVersion) + ' (빌드 ' + target.versionCode + ')';

const value = (accountId, bundleId) => accountId + '|' + bundleId;
const appOptions = (list) => (list ?? []).map((app) => ({ value: value(app.accountId, app.bundleId),
  label: [app.name, app.bundleId, app.releaseKind === 'update' ? '업데이트 · 현재 ' + app.liveVersion : '신규 출시', app.accountName].join(' · ') }));
const emptyHint = () => failure ? 'App Store 앱 목록을 불러오지 못했습니다: ' + failure : apps ? 'App Store 탭에서 계정을 연결하고 지금 점검을 누르면 앱을 고를 수 있습니다.' : 'App Store 앱을 불러오고 있습니다.';
const split = (chosen) => { const at = String(chosen).indexOf('|'); return { accountId: String(chosen).slice(0, at), bundleId: String(chosen).slice(at + 1) }; };

export const iosAppField = ({ draft }) => '<label class="label" for="app-ios">출시할 App Store 앱 (iOS 출시에서만)</label><select class="field" id="app-ios" name="iosApp"><option value="">연결하지 않음</option>' +
  options(appOptions(apps), draft('iosApp')) + '</select><p class="hint">' + e(apps?.length ? '연결하면 신규 출시인지 업데이트인지와 현재 버전을 모든 단계에 알려 줍니다.' : emptyHint()) + '</p>';
/** runs.create's appStoreLink, or null when no app was picked. */
export const iosAppLink = (chosen) => chosen ? split(chosen) : null;

export function iosApprovalForm(item, node, { draft }) {
  const upload = node.id === 'internal', earlier = item.nodes.find((entry) => entry.id === 'internal' && entry.status === 'passed')?.approval?.submission;
  const link = item.improvement?.appStoreLink, known = earlier ? value(earlier.accountId, earlier.packageName) : link ? value(link.accountId, link.bundleId) : '';
  const canSubmit = Boolean(apps?.length), actual = canSubmit && draft('approval', 'actualSubmission', false), required = actual ? ' required' : '';
  const number = (id, name, label, placeholder, fallback) => '<div><label class="label" for="' + id + '">' + label + '</label><input class="field mono" id="' + id + '" name="' + name + '" pattern="\\d+(\\.\\d+){0,2}" autocomplete="off" placeholder="' + placeholder + '" value="' + e(draft('approval', name, fallback ?? '')) + '"' + required + '></div>';
  return '<div class="divider"></div><form id="approval" data-run="' + e(item.id) + '" data-node="' + e(node.id) + '">' +
    '<label class="label" for="approval-note">이번 단계에서 허용할 작업</label><textarea class="field" id="approval-note" name="note" required maxlength="2000" placeholder="' +
    (upload ? '예: 배포용 IPA를 만들고 TestFlight에 올려 주세요.' : '예: TestFlight에서 확인한 빌드를 심사에 제출해 주세요.') + '">' + e(draft('approval', 'note')) + '</textarea>' +
    '<label class="checkbox"><input type="checkbox" name="actualSubmission" id="actual-submission"' + (actual ? ' checked' : '') + (canSubmit ? '' : ' disabled') + '>' + (upload ? '실제 TestFlight 업로드까지 승인' : '실제 App Store 심사 제출까지 승인') + '</label>' +
    (canSubmit ? '' : '<p class="hint">' + e(emptyHint()) + '</p>') +
    '<div id="submission-fields"' + (actual ? '' : ' hidden') + '><label class="label" for="submission-ios">App Store 앱</label><select class="field" id="submission-ios" name="iosApp"' + required + '><option value="">앱 선택</option>' + options(appOptions(apps), draft('approval', 'iosApp', known)) + '</select>' +
    '<div class="field-grid">' + number('submission-version-name', 'versionName', '버전', '1.2.0', earlier?.versionName) + number('submission-build', 'versionCode', '빌드 번호', '12', earlier?.versionCode) + '</div>' +
    '<p class="hint">' + (upload ? 'TestFlight에 빌드 하나만 올립니다. 심사 제출은 다음 단계에서 따로 승인합니다.' : 'TestFlight에 올린 이 빌드를 심사에 제출합니다. 심사 결과는 App Store 탭에서 확인하세요.') + ' 시작하기 직전에 App Store의 현재 버전을 다시 확인합니다.</p></div>' +
    '<div class="actions"><button class="button primary" type="submit">범위 승인 후 계속</button></div><p class="hint">기본 승인 범위는 준비와 검토입니다.</p></form>';
}

/** runs.approve's submission from the form's values. */
export function iosSubmission(nodeId, values) {
  if (!values.iosApp || !values.versionName || !values.versionCode) throw new Error('제출할 앱·버전·빌드 번호를 모두 입력해 주세요.');
  const { accountId, bundleId } = split(values.iosApp);
  return { store: 'appstore', accountId, packageName: bundleId, track: nodeId === 'internal' ? 'testflight' : 'appstore', versionName: values.versionName.trim(), versionCode: values.versionCode.trim() };
}
