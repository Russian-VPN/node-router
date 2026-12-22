import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const directory = mkdtempSync(join(tmpdir(), 'node-router-map-'));
process.env.DATA_DIR = directory;
process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
const { config, closeStore } = await import('../src/store.js');
const { mapLocationRoutes } = await import('../src/map-locations.js');
after(() => {
  closeStore();
  rmSync(directory, { recursive: true, force: true });
});

function routes(servers) {
  const handlers = {};
  mapLocationRoutes({
    get: (path, handler) => { handlers[path] = handler; },
    put: (path, handler) => { handlers[path] = handler; },
  }, async () => servers);
  const res = { json: value => value };
  return {
    get: () => handlers['/map/locations']({}, res),
    put: (id, body) => handlers['/map/locations/:id']({ params: { id }, body }, res),
  };
}

test('offline DB-IP resolves IPv4/IPv6, leaves unlocated hosts empty and restores auto after reset', async () => {
  const servers = [
    { id: 'edge', host: '8.8.8.8' },
    { id: 'cdn-edge', host: '2001:4860:4860::8888' },
    { id: 'local', host: '10.1.1.1' },
    { id: 'named', host: 'edge.example.org' },
  ];
  const { get, put } = routes(servers);
  const [result, concurrent] = await Promise.all([get(), get()]);
  assert.deepEqual(result, concurrent);
  assert.equal(result.local, null);
  assert.equal(result.named, null);
  for (const row of [result.edge, result['cdn-edge']]) {
    assert.equal(row.manual, false);
    assert.ok(Math.abs(row.lat) <= 90 && Math.abs(row.lon) <= 180);
    assert.match(row.country, /^[A-Z]{2}$/);
    assert.equal(typeof row.city, 'string');
  }

  const position = { lat: 0, lon: -180, city: 'Мой город', country: 'PT', manual: true };
  assert.deepEqual(await put('cdn-edge', { lat: 0, lon: -180, city: ' Мой город ', country: 'pt' }), position);
  assert.deepEqual(config.get('map-location:cdn-edge'), position);
  assert.deepEqual((await routes(servers).get())['cdn-edge'], position);
  assert.deepEqual(await put('cdn-edge', { reset: true }), result['cdn-edge']);
  assert.deepEqual(await put('local', { lat: 90, lon: 180 }), { lat: 90, lon: 180, city: '', country: '', manual: true });
  assert.equal(await put('local', { reset: true }), null);
  assert.deepEqual(await get(), result);
});

test('manual map positions require an existing server and validated coordinates and text', async () => {
  const { get, put } = routes([{ id: 'private', host: 'db.internal' }]);
  await assert.rejects(put('missing', { lat: 0, lon: 0 }), { status: 404 });
  const initial = await put('private', { lat: 52.1, lon: 6.4 });
  for (const invalid of [null, {}, [], { reset: 'true' }, { lat: '0', lon: 3 }, { lat: 91, lon: 3 },
    { lat: -1, lon: -180.1 }, { lat: NaN, lon: 0 }, { lat: 1, lon: Infinity }, { lat: 1, lon: 0, city: 12 },
    { lat: 0, lon: 1, city: 'x'.repeat(101) }, { lat: 0, lon: 1, city: 'A\nB' }, { lat: 0, lon: 1, country: 'USA' }]) {
    await assert.rejects(put('private', invalid), { status: 400 });
  }
  assert.deepEqual(await get(), { private: initial });
  assert.deepEqual(await routes([]).get(), {});
});

test('deleting managed records also removes their manual locations', async () => {
  const { nodes, remnaNodes, deployments } = await import('../src/store.js');
  for (const [prefix, records] of [['cdn',nodes], ['remna',remnaNodes], ['deployments', deployments]]) {
    const id = prefix + '-fixture';
    records.set('fixture', { id:'fixture' });
    await routes([{id,host:'example.org'}]).put(id,{lat:10,lon:20});
    assert.ok(config.get('map-location:'+id));
    records.delete('fixture');
    assert.equal(config.get('map-location:'+id),null);
  }
});
