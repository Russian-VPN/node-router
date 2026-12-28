import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandedProxies, haproxyReader } from '../web/flow-haproxy.js';

test('only expanded HAProxy boxes with inventory SSH can preload', () => {
  const boxes = ['first','second','third','other','missing'].map((id, i) => ({
    kind:'server', id, serverId:'ssh-' + id, collapsed:i === 1,
  }));
  const nodes = boxes.concat(boxes.filter(b => b.id !== 'other').map(b => ({ kind:'haproxy', parent:b.id })));
  const servers = boxes.slice(0,4).map(b => ({ id:b.serverId, legacy:b.id === 'third' }));
  assert.deepEqual(expandedProxies({nodes}, servers), ['ssh-first']);
});

test('HAProxy preload, open and refresh share a request without mixing servers or retaining failures', async t => {
  let now = 0;
  const calls = [];
  const configs = haproxyReader(id => new Promise((resolve, reject) => calls.push({id, resolve, reject})), () => now);
  t.after(() => configs.clear());
  const first = configs.read('a');
  assert.equal(configs.read('a'), first);
  assert.equal(calls.length, 1);
  calls[0].resolve('first');
  assert.equal(await first, 'first');
  assert.equal(configs.peek('b'), null);
  now = 29999;
  assert.equal(await configs.read('a'), 'first');
  assert.equal(calls.length, 1);
  const manual = configs.read('a', true);
  assert.equal(configs.peek('a'), 'first');
  assert.equal(configs.read('a'), manual);
  calls[1].resolve('second');
  await manual;
  now += 30000;
  const fresh = configs.read('a');
  assert.equal(configs.peek('a'), 'second');
  calls[2].reject(new Error('denied'));
  await assert.rejects(fresh, /denied/);
  assert.equal(configs.peek('a'), null);
  const retry = configs.read('a');
  calls[3].resolve('third');
  await retry;
  now += 120000;
  assert.equal(configs.peek('a'), null);
  const pending = configs.read('b');
  configs.clear();
  calls[4].resolve('late');
  await pending;
  assert.equal(configs.peek('b'), null);
});
