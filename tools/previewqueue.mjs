/**
 * Synthetic 실행 큐 for the UI preview (tools/preview.mjs): one item in every state the panel shows.
 * Nothing here runs a queue, git, gh or orca; the handlers only change this in-memory sample.
 */
import { queueSummary } from '../src/queueitem.mjs';

const HOUR = 3_600_000;
const PR = (n) => 'https://github.com/example/sample-app/pull/' + n;

export function createPreviewQueue({ projects, now = () => Date.now() }) {
  const at = (offset) => new Date(now() - offset).toISOString();
  const p = (index) => projects[index]?.id ?? 'preview-project';
  const item = (id, title, state, extra = {}) => ({ id, title, projectId: p(0), state, kind: 'feature', baseBranch: 'main', after: { merge: 'pr', deploy: 'bot' }, packageName: 'com.example.sample', events: [], ...extra });
  let state = {
    version: 1, deployBot: 'deploy bots',
    window: { status: 'running', startedAt: at(2.6 * HOUR), deadlineAt: now() + 4.4 * HOUR, hours: 7, minLeftMinutes: 90 },
    items: [
      item('q-1', '결제 화면의 로딩·실패 상태 정리', 'deploy-requested', { runId: 'preview-demo', merge: { prUrl: PR(41), commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', version: { versionName: '1.4.0', versionCode: 140 } },
        handoff: { messageId: 'msg-preview-1', at: at(1.2 * HOUR), to: 'deploy bots' } }),
      item('q-2', '첫 실행 안내 흐름 줄이기', 'done', { projectId: p(1), after: { merge: 'pr', deploy: 'none' }, merge: { prUrl: PR(42), commit: 'b2c3d4e5f60718293a4b5c6d7e8f901234567890' }, packageName: undefined }),
      item('q-3', '기록 화면 디자인·에셋 개선', 'running', { projectId: p(2), kind: 'design', runId: 'preview-demo', progress: { status: 'running', passed: 3, total: 6 },
        waitingOn: '앱 구현 에이전트가 권한·확인 화면에서 기다립니다', fallbacks: [{ nodeId: 'build', field: 'agent' }] }),
      item('q-4', '알림 시간 설정 오류 수정', 'needs-person', { projectId: p(3), kind: 'bugfix',
        reason: 'versionCode 충돌: 실행 브랜치 0.1.9 (213033840) ≤ Play에서 관측한 최대 213033840. 버전을 올리거나, CI가 매기는 앱이면 versionCI: true를 지정하세요.' }),
      item('q-5', '위젯 크기 옵션 추가', 'waiting', { projectId: p(4), versionCI: true }),
      item('q-6', '설정 화면 접근성 점검', 'waiting', { projectId: p(5), kind: 'maintenance', after: { merge: 'none', deploy: 'none' }, packageName: undefined })
    ]
  };
  const view = () => ({ ...queueSummary(state, now()), projects: projects.map((project) => ({ id: project.id, name: project.displayName ?? project.name })) });
  const index = (id) => { const found = state.items.findIndex((entry) => entry.id === id); if (found < 0) throw Error('큐 항목을 찾을 수 없습니다.'); return found; };
  return async (name, input = {}) => {
    if (name === 'queue.get') return view();
    if (name === 'queue.start') state = { ...state, window: { status: 'running', startedAt: at(0), deadlineAt: now() + Number(input.hours || 7) * HOUR, hours: Number(input.hours || 7), minLeftMinutes: Number(input.minLeftMinutes ?? 90) } };
    else if (name === 'queue.pause') state = { ...state, window: { ...state.window, status: 'paused' } };
    else if (name === 'queue.resume') state = { ...state, window: { ...state.window, status: 'running' } };
    else if (name === 'queue.add') state = { ...state, items: [...state.items, item('q-' + (state.items.length + 1) + '-' + now(), String(input.goal ?? '').split('\n')[0].slice(0, 80) || '새 항목', 'waiting', { projectId: input.projectId, after: input.after })] };
    else if (name === 'queue.remove') state = { ...state, items: state.items.filter((entry) => entry.id !== input.id) };
    else if (name === 'queue.move') { const items = [...state.items]; const [moved] = items.splice(index(input.id), 1); items.splice(input.to, 0, moved); state = { ...state, items }; }
    else throw Error('미리보기에서 지원하지 않는 큐 요청입니다.');
    return view();
  };
}
