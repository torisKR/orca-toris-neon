# Herdr 작업 방식을 Orca로 옮기기

2026-12-23. 휴대폰과 데스크톱 양쪽에서 같은 작업을 보고 이어 가기 위해, herdr-toris-neon에서 쓰던 방식을 Orca에 맞춰 옮긴 기획입니다.

## 핵심 결정

1. **봇은 둘만 둡니다.** 일을 받는 `Auto App`과 배포하는 기존 `deploy bots`입니다. 여러 봇을 두었다가 정리한 적이 있어, 총괄 봇이나 단계별 봇은 만들지 않습니다.
2. **봇은 말을 받고, 일은 Neon과 작업자가 합니다.** 봇이 직접 코드를 쓰면 대화가 길어져 느려집니다.
3. **휴대폰에서는 봇의 항목이 화면입니다.** 방향과 시안은 항목의 선택지와 사진으로 고릅니다.
4. **승인은 사람이 합니다.** Neon의 승인 단계는 봇이 누르지 않고 알리기만 합니다. 승인은 데스크톱 Neon 패널에서 합니다.
5. **기다릴 때 조회하지 않습니다.** 봇이 맡긴 실행과 실행 큐 항목이 끝나거나 멈추거나 사람을 기다리면 Neon이 봇을 깨웁니다(`src/botnews.mjs`).
6. **toris-game-studio는 worktree를 만들지 않습니다.** 전체 worktree는 11GB, 빌드하면 약 30GB입니다. 기존 폴더에서 게임 하나에 수정하는 작업자 하나로 진행합니다.

7. **앱과 웹 서비스를 같은 길로 보냅니다.** 웹은 스토어 단계 없이 같은 실행 큐로 갑니다. `main`에 병합하면 바로 운영에 배포되는 저장소는 자동 병합을 끄고, 병합 전에 사람에게 묻습니다. 웹 배포도 `deploy bots`에 넘깁니다.
8. **화면은 정해진 도구로 봅니다.** 테스트가 먼저이고, 그다음은 아래 표의 순서입니다. 컴퓨터 조작(`orca-computer-use`)은 다른 도구가 닿지 않는 Mac 앱 창에만 씁니다.

## 화면을 확인하는 도구

| 대상 | 도구 |
|---|---|
| Android 앱·게임 | `orca-emulator-android` |
| iOS 앱·게임 | `orca-emulator` |
| 웹사이트·웹 서비스 | Orca 내장 브라우저(`orca-cli`), 로그인이 필요하면 `aside-browser` |
| Mac 앱, Godot처럼 위 도구가 닿지 않는 창 | `orca-computer-use` |

`orca-*` 스킬은 Orca에 들어 있지만 에이전트가 읽는 폴더에는 따로 설치해야 합니다.

```sh
orca skills install --skill orca-computer-use --skill orca-emulator --skill orca-emulator-android --agent claude,codex,antigravity
orca computer permissions --json   # 손쉬운 사용·화면 기록이 granted인지 확인
```

Neon도 증상 재현, 기준 측정, 검증 단계를 시작할 때 설치된 것 중 그 플랫폼에 맞는 도구와 안전 규칙을 지시에 넣습니다(`src/visual.mjs`). 봇과 작업자는 `orca-team` 스킬의 같은 규칙을 따릅니다. 권한·승인 창 누르기, 메시지 전송, 구매, 제출, 삭제, 창을 앞으로 꺼내기(`--restore-window`)는 하지 않습니다.

## 흐름

```mermaid
flowchart LR
  person["휴대폰·데스크톱"] -- "부탁" --> bot["Auto App"]
  bot -- "저장소가 따로 있는 앱·웹" --> queue["Neon 실행 큐"]
  bot -- "toris-game-studio" --> worker["작업자"]
  queue -- "끝남·멈춤·확인 필요" --> bot
  worker -- "보고" --> bot
  bot -- "선택지와 사진" --> person
  person -- "승인(데스크톱)" --> queue
  bot -- "배포 부탁" --> deploy["deploy bots"]
  deploy -- "확인 요청과 결과" --> person
```

## 무엇이 무엇으로 바뀌나

| Herdr | Orca |
|---|---|
| `@@autoapp` 봇 | `Auto App` 봇 (`bots/auto-app/SOUL.md`) |
| `herdr-new-app-pipeline`, `herdr-current-app-pipeline` | `orca-app-pipeline` 스킬 하나 |
| `herdr-orchestration` | Orca `orchestration` + `orca-team` 스킬(배정·한도·완료 기준) |
| `dag-*` 템플릿(모든 권한 미리 허용) | 옮기지 않음. Orca에 설정한 권한 모드를 씀 |
| `nv-pipeline` 진행기와 보드 | Neon Auto App과 실행 큐 |
| 완료 알림 | `src/botnews.mjs` → 봇 → 휴대폰 |
| `nv-today`, `nv-play` | Neon 오늘 이어하기, Play Store |
| `store-*-deploy`, `store-qa` | 같은 스킬. `hc` 명령은 `orca-team`의 대응표로 바꿔 실행 |

테마와 배치, 크리스마스 장식, Herdr 전용 단축키는 옮기지 않습니다.

## 함께 고친 문제

실행 큐가 배포 봇에 넘기는 단계는 두 가지 이유로 실패할 상태였고, 봇 소식도 같은 길을 쓰므로 함께 고쳤습니다.

- 플러그인 워커의 PATH에 `orca`가 없습니다. 앱 안의 `orca`를 씁니다(`src/queuemerge.mjs`).
- Orca는 살아 있는 터미널에서 보낸 봇 메시지만 받는데 워커에는 터미널이 없습니다. 보낼 때만 터미널을 하나 열고 닫습니다(`src/botmail.mjs`). 이때 orca-toris-neon에 "Neon 봇 메시지" 탭이 잠깐 보입니다.

## 제한

- 봇이 Neon을 부르는 길은 `orca plugin dev request`입니다. Neon을 개발 폴더로 불러온 동안에만 됩니다.
- Neon 패널은 휴대폰에서 열리지 않습니다. 승인 단계는 데스크톱에서만 처리합니다.
- 휴대폰에서 쓰려면 이 Mac이 켜져 있고 Orca가 실행 중이어야 합니다.
