import { button, e } from './kit.mjs';

const source = 'https://github.com/torisKR/orca-toris-neon';
const revision = '716bd95f6d0af48f56654e01ba23d2f02eeb9b7a';
const sourceButton = (label, path) => button(label, 'external', 'data-url="' + e(source + path) + '"', 'small');
const commands = [
  ['대시보드 프로세스와 시스템 메모리 압력', `pgrep -fl '[d]ashboard/server.mjs'
# 12345에 위에서 확인한 Node PID를 입력
NEON_DASHBOARD_PID=12345
/usr/bin/top -l 8 -s 2 -pid "$NEON_DASHBOARD_PID" -stats pid,command,cpu,mem,threads,time
/usr/bin/memory_pressure`],
  ['Orca CLI와 대표 프로젝트 Git 비용', `/usr/bin/time -l orca project list --json >/dev/null
/usr/bin/time -l orca worktree list --json >/dev/null
/usr/bin/time -l orca worktree ps --json >/dev/null
GIT_OPTIONAL_LOCKS=0 /usr/bin/time -l git -C "/path/to/repo" log --all -1 --format=%H%x1f%ct%x1f%D%x1f%s >/dev/null
GIT_OPTIONAL_LOCKS=0 /usr/bin/time -l git -C "/path/to/repo" log --all --since=21.days -n 300 --format=%H%x1f%ct%x1f%D%x1f%s >/dev/null
GIT_OPTIONAL_LOCKS=0 /usr/bin/time -l git -C "/path/to/worktree" status --porcelain >/dev/null`],
  ['이미 실행 중인 대시보드 응답 시간과 크기', `curl -fsS -o /dev/null -w 'HTTP %{http_code} · %{time_total} s · %{size_download} bytes\\n' http://127.0.0.1:4317/api/snapshot`],
];

export function dashboardPerformanceGuide() {
  return `<details class="card px-fold dashboard-performance" data-disclosure="dashboard-performance">
    <summary>대시보드 성능 점검 · 읽기 전용</summary>
    <p class="hint">2026년 11월 28일 main 기준 · M5 Pro / RAM 24GB에서 확인할 항목</p>
    <ul>
      <li><strong>Neon · 20초</strong> — 갱신 시 전체 실행·보관 기록과 Play 캐시를 CLI 두 개로 읽습니다. 워커 응답 직렬화, CLI 출력 버퍼, Node의 JSON 파싱과 캐시가 겹칠 수 있습니다. RPC 실패 시 저장 파일 전체를 파싱하며 읽기에 실패하면 최대 3회 시도합니다. CLI별 64 MiB는 출력 상한입니다. 최초 조회는 소스를 기다리고, 이후 만료 때는 이전 값을 반환하면서 백그라운드 갱신을 시작합니다.</li>
      <li><strong>Orca · 60초</strong> — 프로젝트 목록, 작업 공간 목록과 에이전트 상태를 CLI 세 개로 병렬 조회합니다. 이어서 프로젝트 최대 8개씩 스택과 패키지 파일을 확인합니다. 프로젝트 수와 파일 크기에 따라 파일 I/O가 달라집니다.</li>
      <li><strong>Git · 120초</strong> — 프로젝트 최대 6개씩 최근 커밋과 전체 참조의 21일 이력을 조회합니다. 프로젝트마다 Git 프로세스 2개를 띄워 로그 단계는 최대 12개, 이후 작업 공간 상태 조회는 최대 6개입니다. 미추적 파일이 많은 작업 공간에서는 상태 검사 비용도 커질 수 있습니다.</li>
      <li><strong>프런트엔드 · 60초</strong> — 보이는 탭은 전체 스냅샷을 폴링합니다. 소스 캐시가 살아 있어도 서버는 실행 요약·토큰·타임라인을 조합해 JSON을 만들고, 브라우저는 응답을 파싱해 화면을 갱신합니다. 20초 TTL은 20초마다 요청을 예약하지 않습니다. 서버는 같은 소스의 진행 중인 갱신을 공유합니다. 여러 탭은 응답 조합과 렌더링을 각자 요청합니다.</li>
    </ul>
    <p>PR #3은 자동 개발 백로그 파일을 60초 캐시로 읽어 개요와 앱 카드에 표시합니다. 대시보드가 보여 주는 토큰은 기존 실행의 기록에서 집계합니다. CLI 조회·Git·파싱·폴링은 로컬 CPU·메모리·I/O 비용이며, 별도 봇이나 에이전트가 모델을 호출하면 그 세션에서 토큰이 발생합니다.</p>
    <h3>기능을 유지하는 최적화 순서</h3>
    <ol>
      <li>소스가 바뀔 때만 파생 스냅샷을 다시 만들고, 프런트엔드는 요청 중복을 막고 응답이 바뀐 부분만 갱신합니다.</li>
      <li>개요에는 실행 요약·일별 토큰·최근 타임라인만 보내고, 실행 상세는 선택할 때 조회합니다. 보관 실행 상세와 기록의 의미를 유지합니다.</li>
      <li>Git 로그와 상태의 비용을 따로 측정한 뒤 중복 저장소 조회를 제거합니다. 작업 공간별 상태와 모든 브랜치 기준 최신 커밋은 계속 제공합니다.</li>
      <li>Orca 소스 파일 탐색을 프로젝트 변경 시로 줄이고, 로그와 CPU 표본에서 경합이 확인되면 동시성과 갱신 간격을 조정합니다.</li>
    </ol>
    <h3>읽기 전용 측정</h3>
    <p>캐시가 비었을 때, 갱신 직전·직후, 유효할 때를 나눠 비교하세요. <code>time -l</code>은 명령 하나의 CPU 시간과 최대 RSS를 보여 줍니다. <code>top</code>은 실행 중인 Node의 표본이며 짧게 끝나는 CLI는 표본 사이에 빠질 수 있습니다. 스냅샷 응답 시간은 백그라운드 갱신 시간을 포함하지 않을 수 있습니다.</p>
    ${commands.map(([label, command]) => '<h4>' + e(label) + '</h4><pre><code>' + e(command) + '</code></pre>').join('')}
    <p>브라우저 개발자 도구의 Network에서 <code>/api/snapshot</code> 응답 크기와 주기를 확인하고, Performance 기록에서 JSON 파싱과 화면 렌더링을 비교하세요. 실제 CPU·메모리 사용량은 이 환경에서 측정한 값으로 판단하세요.</p>
    <div class="actions">${sourceButton('스냅샷 모델', '/blob/' + revision + '/dashboard/model.mjs')}
    ${sourceButton('데이터 소스', '/blob/' + revision + '/dashboard/sources.mjs')}
    ${sourceButton('병합된 PR #3', '/pull/3')}</div>
  </details>`;
}
