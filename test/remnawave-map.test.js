import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remnawaveGraph, remnawaveGroups } from '../web/remnawave-map.js';

const data = {
  profiles: [
    { uuid: 'empty', name: 'No nodes', inbounds: [] },
    { uuid: 'one', name: 'Europe', inbounds: [{ tag: 'REALITY' }] },
  ],
  hosts: [
    { uuid: 'a', profileId: 'one', remark: 'Active', sni: 'eu.example.org' },
    { uuid: 'b', profileId: 'one', remark: 'Disabled', isDisabled: true },
    { uuid: 'c', profileId: 'missing', remark: 'Orphan' },
  ],
  nodes: [
    { uuid: 'a', profileId: 'one', name: 'Frankfurt', connected: true },
    { uuid: 'b', profileId: 'one', name: 'Paris', connected: false },
    { uuid: 'c', profileId: null, name: 'Unassigned' },
  ],
};

test('show every object, even disabled or unmatched, without inventing host-to-node routes', () => {
  const before = structuredClone(data);
  const { nodes, edges } = remnawaveGraph(remnawaveGroups(data));
  assert.equal(nodes.length, 8);
  assert.equal(new Set(nodes.map(n => n.id)).size, 8);
  assert.equal(new Set(nodes.map(n => JSON.stringify(n.position))).size, 8);
  assert.deepEqual(edges.map(e => [e.source, e.target]), [
    ['host-a', 'profile-one'], ['host-b', 'profile-one'], ['profile-one', 'node-a'], ['profile-one', 'node-b'],
  ]);
  assert.deepEqual(edges.filter(e => e.style.strokeDasharray).map(e => e.id), ['link-host-b', 'link-node-b']);
  assert.deepEqual(data, before);
});

test('search keeps the matching profile and the opposite side of its assignment', () => {
  const find = query => remnawaveGraph(remnawaveGroups(data, query)).nodes.map(n => n.id);
  assert.deepEqual(find('  EU.EXAMPLE  '), ['profile-one', 'host-a', 'node-a', 'node-b']);
  assert.deepEqual(find('Frankfurt'), ['profile-one', 'host-a', 'host-b', 'node-a']);
  assert.deepEqual(find('reality'), ['profile-one', 'host-a', 'host-b', 'node-a', 'node-b']);
  assert.deepEqual(find('Orphan'), ['host-c']);
  assert.deepEqual(find('missing'), []);
});
