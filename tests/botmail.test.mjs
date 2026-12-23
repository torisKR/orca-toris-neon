import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { terminalSends } from '../src/botmail.mjs';

const POSIX = { skip: process.platform === 'win32' };

/** An Orca whose terminals really run their command; its CLI is a script that prints what it was given. */
async function fakeOrca(script) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neon-orca-'));
  const bin = path.join(dir, 'orca');
  await writeFile(bin, '#!/bin/sh\n' + script + '\n');
  await chmod(bin, 0o755);
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[1] !== 'create') return { code: 0, stdout: '{"ok":true}', stderr: '' };
    execFile('/bin/sh', ['-c', args[args.indexOf('--command') + 1]], () => {});
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { terminal: { handle: 'term_1' } } }), stderr: '' };
  };
  return { bin, calls, run, clean: () => rm(dir, { recursive: true }) };
}
const SEND = ['orchestration', 'send', '--to', 'bot:Auto App', '--subject', "it's $(touch /tmp/neon-never) `id`", '--body', 'first\nsecond'];

test('a bot message is sent from a terminal opened for it, word for word, and the terminal is closed', POSIX, async () => {
  // Arrange
  const orca = await fakeOrca('for a in "$@"; do printf "%s|" "$a"; done');

  // Act
  const sent = await terminalSends(orca.run, { bin: orca.bin, folder: '/w/neon', stepMs: 10 })('orca', SEND);
  await orca.clean();

  // Assert
  assert.deepEqual(sent, { code: 0, stdout: SEND.join('|') + '|', stderr: '' });
  assert.deepEqual(orca.calls.map((call) => call.slice(0, 3)), [['orca', 'terminal', 'create'], ['orca', 'terminal', 'close']]);
  assert.ok(orca.calls[0].includes('path:/w/neon') && orca.calls[1].includes('term_1'));
  const script = orca.calls[0][orca.calls[0].indexOf('--command') + 1].match(/'(.+)'/)[1];
  await assert.rejects(access(script), 'the message does not stay on disk');
});

test('a refused message, no terminal and no answer all come back as failures', POSIX, async () => {
  // Arrange
  const refusing = await fakeOrca('echo "no such bot" >&2; exit 3');
  const silent = await fakeOrca('sleep 5');
  const closedOrca = async () => ({ code: 1, stdout: '', stderr: 'runtime unavailable' });

  // Act
  const refused = await terminalSends(refusing.run, { bin: refusing.bin, stepMs: 10 })('orca', SEND);
  const unanswered = await terminalSends(silent.run, { bin: silent.bin, waitMs: 40, stepMs: 10 })('orca', SEND);
  const unopened = await terminalSends(closedOrca)('orca', SEND);
  await Promise.all([refusing.clean(), silent.clean()]);

  // Assert
  assert.deepEqual([refused.code, refused.stderr.trim()], [3, 'no such bot']);
  assert.equal(unanswered.code, -1);
  assert.equal(silent.calls.at(-1)[2], 'close');
  assert.equal(unopened.stderr, 'runtime unavailable');
});

test('every other command goes straight to the runner', async () => {
  // Arrange
  const calls = [];
  const run = terminalSends(async (...args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; });

  // Act
  await run('git', ['status'], { cwd: '/w' });

  // Assert
  assert.deepEqual(calls, [['git', ['status'], { cwd: '/w' }]]);
});
