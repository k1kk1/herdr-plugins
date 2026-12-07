import test from 'node:test';
import assert from 'node:assert/strict';
import { initialScope, resolveInitialScope, scopedRows, waitingQueue } from '../scope.js';
const rows = [
  { address: 'a', live: { space: 's1' }, group: 'needs_you', reason: 'approval · verify' },
  { address: 'child', live: { space: 's1', parent: 'a' }, group: 'needs_you', reason: '質問' },
  { address: 'b', live: { space: 's2' }, group: 'working' },
  { address: 'unknown', live: {}, group: 'needs_you' },
];
test('context chooses pane, space or all without inventing identity', () => {
  assert.equal(initialScope({ terminal: 'a', space: 's1' }), 'pane');
  assert.equal(initialScope({ space: 's1' }), 'space');
  assert.equal(initialScope(null), 'all');
  assert.deepEqual(scopedRows(rows, 'pane', null), []);
  assert.deepEqual(scopedRows(rows, 'space', { space: 's1' }).map(r => r.address), ['a', 'child']);
  assert.deepEqual(scopedRows(rows, 'pane', { terminal: 'a' }).map(r => r.address), ['a', 'child']);
  assert.deepEqual(waitingQueue(scopedRows(rows, 'all', null)).map(r => r.address), ['a', 'child', 'unknown']);
});
test('pane ancestry handles shells and cycles without inventing siblings', () => {
  const withShell = [{ address: 'child', live: {}, group: 'needs_you' }, { address: 'other', live: {}, group: 'needs_you' }];
  const terminals = [{ address: 'child', parent: 'shell' }, { address: 'shell', parent: 'a' }, { address: 'other', parent: 'other' }];
  assert.deepEqual(scopedRows(withShell, 'pane', { terminal: 'a' }, terminals).map(r => r.address), ['child']);
});

test('missing terminal parent uses resolved live ancestry without overriding a known terminal parent', () => {
  const list = [
    { address: 'null-parent', live: { parent: 'a' } },
    { address: 'missing-parent', live: { parent: 'a' } },
    { address: 'different-parent', live: { parent: 'a' } },
  ];
  const terminals = [
    { address: 'null-parent', parent: null },
    { address: 'missing-parent' },
    { address: 'different-parent', parent: 'other' },
  ];
  assert.deepEqual(scopedRows(list, 'pane', { terminal: 'a' }, terminals).map(r => r.address), ['null-parent', 'missing-parent']);
});

test('right panel defaults initial scope to space while respecting saved user selection', () => {
  assert.equal(initialScope({ terminal: 'a', space: 's1' }, { panel: true }), 'space');
  assert.equal(initialScope({ space: 's1' }, { panel: true }), 'space');
  assert.equal(initialScope({ terminal: 'a' }, { panel: true }), 'all');
  assert.equal(initialScope(null, { panel: true }), 'all');

  assert.equal(resolveInitialScope({ terminal: 'a', space: 's1' }, { panel: true, savedScope: null }), 'space');
  assert.equal(resolveInitialScope({ terminal: 'a', space: 's1' }, { panel: true, savedScope: 'pane' }), 'pane');
  assert.equal(resolveInitialScope({ terminal: 'a', space: 's1' }, { panel: true, savedScope: 'all' }), 'all');
  assert.equal(resolveInitialScope({ terminal: 'a', space: 's1' }, { panel: true, savedScope: 'bogus' }), 'space');
  assert.equal(resolveInitialScope({ terminal: 'a', space: 's1' }, { panel: false, savedScope: 'all' }), 'pane');
});
