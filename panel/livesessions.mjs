/** Every Orca workspace with an agent at work, above all tabs: its project name shimmers while it works. */
import { e } from './kit.mjs';

const SHIMMER_MS = 2600;
const LIVE = { permission: '확인 필요', working: '작업 중' }; // a session that waits for a person comes first
const order = Object.keys(LIVE);

export function liveSessions(workspaces, now) {
  const live = (workspaces ?? []).filter((item) => Object.hasOwn(LIVE, item.status?.state ?? ''))
    .sort((a, b) => order.indexOf(a.status.state) - order.indexOf(b.status.state) || (b.status.lastActivityAt ?? 0) - (a.status.lastActivityAt ?? 0));
  if (!live.length) return '';
  // The panel redraws its HTML on every update; the delay keeps the sweep where it was.
  const rows = live.map((item, index) => '<li><button type="button" class="live-session" data-state="' + item.status.state + '" data-action="open-workspace" data-workspace="' + e(item.id) + '">' +
    '<span class="live-spark" aria-hidden="true">✦</span><strong style="animation-delay:-' + ((now + index * 400) % SHIMMER_MS) + 'ms">' + e(item.project || item.name) + '</strong>' +
    (item.project && item.project !== item.name ? '<small>' + e(item.name) + '</small>' : '') + '<span class="live-state">' + LIVE[item.status.state] + '</span></button></li>').join('');
  return '<section class="live-sessions" aria-labelledby="live-sessions-title"><h2 id="live-sessions-title">지금 일하는 세션 <span>' + live.length + '</span></h2><ul>' + rows + '</ul></section>';
}
