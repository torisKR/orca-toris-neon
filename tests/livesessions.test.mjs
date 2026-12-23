import test from 'node:test';
import assert from 'node:assert/strict';
import { liveSessions } from '../panel/livesessions.mjs';

const row = (id, state, lastActivityAt, extra = {}) => ({ id, name: 'main', project: 'app-' + id, status: { state, lastActivityAt }, ...extra });

test('only working and waiting sessions show, the one waiting for a person first, then the latest', () => {
  const html = liveSessions([row('a', 'working', 1), row('b', 'inactive', 9), row('c', 'permission', 0), row('d', 'working', 5), { id: 'x', name: 'no status' }], 0);
  assert.deepEqual([...html.matchAll(/data-workspace="(\w)"/g)].map((match) => match[1]), ['c', 'd', 'a']);
  assert.match(html, /지금 일하는 세션 <span>3<\/span>/);
});

test('nothing live draws nothing, and names are escaped', () => {
  assert.equal(liveSessions(undefined, 0), '');
  assert.equal(liveSessions([row('a', 'done', 1)], 0), '');
  assert.doesNotMatch(liveSessions([row('a', 'working', 1, { project: '<img src=x>' })], 0), /<img/);
});
