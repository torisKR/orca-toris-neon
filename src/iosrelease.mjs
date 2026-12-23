/**
 * The iOS release improvement (kind 'ios'): the same gated stages as a Play release (internal, release),
 * ending at TestFlight and App Store review. What its stages do, what a person approves, and whether
 * the version is a first release or an update of the live one. Apple's side is only read (src/appstore.mjs);
 * the upload and the review request are made by the stage's agent, for the approved target only.
 */
import { releaseText } from '../panel/iosrelease.mjs';

export const IOS_TRACKS = Object.freeze({ internal: 'testflight', release: 'appstore' });
export const isIosTrack = (track) => Object.values(IOS_TRACKS).includes(track);
export const isIosRun = (run) => run?.template === 'improve' && run.improvement?.kind === 'ios';
/** An App Store version or build number: one to three numbers with dots (CFBundleShortVersionString, CFBundleVersion). */
export const IOS_VERSION = /^\d{1,9}(\.\d{1,9}){0,2}$/;
export const BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export function compareVersions(a, b) {
  const [left, right] = [a, b].map((value) => String(value).split('.').map(Number));
  for (let index = 0; index < 3; index++) { const diff = (left[index] ?? 0) - (right[index] ?? 0); if (diff) return Math.sign(diff); }
  return 0;
}

export const IOS_RULE = '이것은 기존 앱의 iOS 출시입니다. 동작하는 기능과 사용자 데이터를 보존하고, 출시에 필요한 범위만 바꾸세요. 번들 ID, 서명 팀, 이미 판매한 구매·구독, 저장된 사용자 데이터 형식은 바꾸거나 무효화하지 마세요.';
export const IOS_BRIEFS = Object.freeze({
  identity: '이 앱의 iOS 빌드가 무엇인지 확인하세요(소스는 바꾸지 마세요): 현재 커밋과 미커밋 변경 여부, 스택(SwiftUI/UIKit, Flutter, React Native, Godot 등), 번들 ID, 마케팅 버전(CFBundleShortVersionString)과 빌드 번호(CFBundleVersion), 서명 방식과 팀, 최소 iOS 버전, 실제 빌드 대상과 검증 방법(명령·기존 시뮬레이터), 저장 데이터와 광고·결제, 기존 iOS 출시 도구. 빌드와 기존 테스트를 실제로 실행해 확인하세요. iOS 프로젝트가 없으면 만들지 말고 blocked로 보고하세요. 보고서에 "identity": {"commit", "dirty", "stack", "packageName"(번들 ID), "buildTarget", "verify", "flows": [...], "storedData": true|false, "billing", "ads", "releaseTooling", "releaseTarget"}를 넣으세요. 서명 비밀값은 적지 마세요.',
  test: '기존 기능 회귀 테스트를 실행하고 iOS 릴리스 구성으로 빌드하세요. 번들 ID·서명 설정이 그대로인지, 버전이 App Store의 현재 버전보다 높은지, 업데이트라면 이전 버전이 저장한 사용자 데이터가 열리는지 확인하세요. 시뮬레이터는 이미 있는 것만 쓰고 새로 만들지 마세요. 코드를 고치지 말고 실패는 재현 방법과 함께 failed로 보고하세요.',
  policy: 'App Store 심사 지침을 현재 소스 기준으로 점검하세요: 개인정보 매니페스트(PrivacyInfo.xcprivacy)와 앱 개인정보 항목, 권한 사용 목적 문구, 추적 동의(ATT), 디지털 상품의 앱 내 결제와 구매 복원, 외부 로그인이 있을 때의 로그인 요건, 계정 삭제, 수출 규정(암호화), 필요한 SDK·Xcode 버전, 미완성 화면과 깨진 링크. 공식 근거와 확인 날짜를 남기고, App Store Connect를 직접 확인하지 않은 항목은 추정하지 마세요.',
  listing: '신규 출시면 이름·부제·설명·키워드·스크린샷 촬영 목록·지원 URL·개인정보 처리방침 URL·연령 등급·심사 메모(데모 계정이 필요한지)를, 업데이트면 "이 버전의 새로운 기능"과 바뀐 자료를 한국어·영어로 준비하세요. 실제 앱에 있는 기능만 쓰고 글자 수 제한을 지키세요. App Store Connect에는 입력하지 마세요.',
  internal: '버전과 빌드 번호를 정하고 배포용으로 서명한 IPA와 테스트 안내를 준비하세요. 빌드 번호는 같은 버전으로 이미 올린 빌드보다 높아야 합니다. TestFlight 업로드는 사용자가 승인한 대상에만 하고, 업로드했다면 Apple의 처리가 끝난 상태까지 확인해 적으세요.',
  release: 'TestFlight에서 확인한 빌드와 심사 규정 점검·스토어 자료를 대조하고, 심사 제출에 빠진 항목과 문제가 생겼을 때의 계획을 검토하세요. 심사 제출은 사용자가 승인한 버전과 빌드에만 합니다.',
});

export const IOS_LINK_SHAPE = '"releaseLink": {"commit": "빌드한 소스 커밋 전체 해시", "artifact": "실제로 올린(올릴) IPA의 작업 공간 기준 경로", "sha256": "IPA SHA-256", "packageName": "번들 ID", "track": "testflight 또는 appstore", "versionName": "버전(예: 1.2.0)", "versionCode": "빌드 번호"}';

/** The App Store line of every stage's prompt: the linked app, and whether this is its first release. */
export function iosContext(link) {
  if (!link) return 'App Store 연결 없음: 번들 ID와 현재 출시 버전은 프로젝트 설정과 App Store Connect에서 확인하세요. 신규 출시인지 업데이트인지 확인한 근거를 적으세요.';
  return 'App Store 연결: ' + link.accountName + ' · ' + link.appName + ' · ' + link.bundleId + ' · ' +
    (link.releaseKind === 'update' ? '업데이트(현재 출시 버전 ' + (link.liveVersion ?? '미확인') + ', 이보다 높은 버전이어야 합니다)' : '신규 출시(아직 App Store에 나온 버전이 없습니다)') +
    (link.current ? ' · 진행 중인 버전 ' + link.current.version + ' ' + link.current.state : '') + (link.observedAt ? ' · 관측 ' + link.observedAt : '') +
    '. 거부된 버전이면 사람이 전한 거부 사유 없이 고치지 말고 blocked로 보고하세요.';
}

/** Typed into the approved stage's work prompt instead of the Play submission text. */
export function iosSubmissionInstruction(submission) {
  const target = JSON.stringify(submission);
  const step = submission.track === 'testflight'
    ? 'TestFlight에 이 빌드 하나만 올리세요. 외부 테스터 배포, 베타 심사 제출, App Store 심사 제출은 하지 마세요.'
    : '이미 TestFlight에 올라가 처리가 끝난 이 빌드를 버전에 연결해 App Store 심사에 제출하세요. 그 빌드가 없으면 새로 만들지 말고 blocked로 보고하세요. 가격·판매 지역·계약은 바꾸지 마세요.';
  return '사용자가 현재 소스와 다음 App Store 제출 대상을 명시적으로 승인했습니다: ' + target + ' (' + releaseText(submission.releaseKind, submission.versionName, submission.liveVersion) + ', 빌드 ' + submission.versionCode + '). ' + step +
    ' 저장소나 이 컴퓨터에 이미 구성된 iOS 출시 도구(fastlane, 설치된 App Store 배포 스킬)만 쓰고, 먼저 App Store Connect의 앱 번들 ID와 버전·빌드 번호가 승인한 대상과 같은지 대조하세요. 계정이나 권한을 확인할 수 없으면 blocked로 보고하세요. ' +
    '제출 결과에 버전, 빌드 번호와 App Store Connect가 돌려준 상태를 증거로 남기세요. 심사 대기는 출시가 아닙니다. 중복 제출하지 말고, 응답이 불명확하면 blocked로 보고하세요. 승인 뒤 소스와 버전을 바꾸지 마세요.';
}
