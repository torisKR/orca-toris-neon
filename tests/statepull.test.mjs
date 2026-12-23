import test from 'node:test';
import assert from 'node:assert/strict';
import { followState } from '../panel/statepull.mjs';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(read) {
  const accepted = [], waits = [];
  let reads = 0;
  const follow = followState({ read: () => read(++reads), accept: (state) => accepted.push(state), wait: () => new Promise((resolve) => waits.push(resolve)) });
  return { follow, accepted, waits, reads: () => reads };
}

test('a pushed state is accepted as it is, without a read', async () => {
  const h = harness(() => assert.fail('no read'));
  h.follow({ revision: 3, runs: [] });
  assert.deepEqual(h.accepted, [{ revision: 3, runs: [] }]);
});

test('a burst of too-large notices costs one read now and one after the pause', async () => {
  const h = harness((revision) => ({ revision }));
  for (let index = 0; index < 5; index++) h.follow({ tooLarge: true, revision: index });
  await settle();
  assert.equal(h.reads(), 1);
  h.follow({ tooLarge: true, revision: 9 });
  await settle();
  assert.equal(h.reads(), 1, 'nothing is read during the pause');
  h.waits.shift()(); await settle();
  assert.deepEqual(h.accepted, [{ revision: 1 }, { revision: 2 }]);
  h.waits.shift()(); await settle();
  assert.equal(h.reads(), 2, 'no notice, no read');
});

test('a failed read does not stop later ones', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const h = harness((count) => { if (count === 1) throw new Error('timeout'); return { revision: count }; });
  h.follow({ tooLarge: true }); await settle();
  assert.deepEqual(h.accepted, []);
  h.waits.shift()(); await settle();
  h.follow({ tooLarge: true }); await settle();
  assert.deepEqual(h.accepted, [{ revision: 2 }]);
});
