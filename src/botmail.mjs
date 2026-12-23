/**
 * Orca takes bot mail only from a live terminal, and its plugin worker has none
 * (no_active_sender_terminal). So a send runs in a terminal Neon opens for it, then closes.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { executable, spawnRunner } from './queuemerge.mjs';

// shortcut: a terminal needs a project Orca knows, and this folder is one while Neon is loaded from it; use the run's workspace once Neon is installed from a catalog
const NEON_FOLDER = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const quote = (text) => "'" + String(text).replace(/'/g, "'\\''") + "'";
const handleOf = (text) => { try { return JSON.parse(text).result.terminal.handle; } catch { return null; } };

async function inTerminal(runner, args, { bin, folder, waitMs, stepMs }) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'neon-mail-'));
  const at = (name) => path.join(dir, name);
  const read = (name) => fs.readFile(at(name), 'utf8').catch(() => '');
  let handle = null;
  try {
    // Agent-written text stays in this script, quoted; the terminal only gets its path.
    await fs.writeFile(at('send.sh'), [bin, ...args].map(quote).join(' ') + ' > ' + quote(at('out')) + ' 2> ' + quote(at('err')) + '\necho $? > ' + quote(at('code')) + '\n');
    const opened = await runner('orca', ['terminal', 'create', '--worktree', 'path:' + folder, '--title', 'Neon 봇 메시지', '--command', 'sh ' + quote(at('send.sh')), '--json']);
    if (opened.code) return opened;
    handle = handleOf(opened.stdout);
    for (const end = Date.now() + waitMs; Date.now() < end; await sleep(stepMs)) {
      const code = (await read('code')).trim();
      if (code) return { code: Number(code), stdout: await read('out'), stderr: await read('err') };
    }
    return { code: -1, stdout: '', stderr: '보냈다는 응답을 제때 받지 못했습니다.' };
  } finally {
    if (handle) await runner('orca', ['terminal', 'close', '--terminal', handle, '--json']);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** The runner src/queuemerge.mjs and src/botnews.mjs use in the worker: only `orca orchestration` takes the detour. */
export function terminalSends(runner = spawnRunner(), { bin = executable('orca', process.env), folder = NEON_FOLDER, waitMs = 60_000, stepMs = 500 } = {}) {
  return (command, args, options) => command === 'orca' && args[0] === 'orchestration'
    ? inTerminal(runner, args, { bin, folder, waitMs, stepMs }) : runner(command, args, options);
}
