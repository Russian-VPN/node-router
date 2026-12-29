import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newBlock } from '../shared/flow.js';
import { link } from '../web/flow-data.js';
import { binding, blockBinding, internetExits, hostsFor, hostsForProxy, selectedHost, sourceProfiles } from '../web/flow-remnawave.js';

const profile = { uuid: 'prod', name: 'Production', inbounds: [
  { uuid: 'a', tag: 'ENTRY', port: 9000 }, { uuid: 'b', tag: 'OTHER', port: 8443 },
], outbounds: ['DIRECT', 'BLOCK'] };
const first = { uuid: '1', name: 'Node 1', address: '192.0.2.1', aliases: ['one.example.org'], ips: [],
  inbounds: [{ uuid: 'a' }], profileId: profile.uuid };
const host = { uuid: 'host', profileId: profile.uuid, inboundId: 'a', sni: 'one.example.org', address: 'edge.example.org', port: 443 };
const panel = { profiles: [profile], nodes: [first], hosts: [
  host, { ...host, uuid: 'other', sni: 'two.example.org' }, { ...host, uuid: 'wrong-inbound', inboundId: 'b' },
  { ...host, uuid: 'wrong-profile', profileId: 'another' },
] };
const servers = [{ id: 'ssh', host: 'one.example.org' }];
const box = { ...newBlock('server','box',0,0), serverId:'ssh' };
const entry = { ...newBlock('remna', 'entry1', 0, 0), parent:'box', inbound:'ENTRY' };

test('block settings match the exact registered node and only its active inbound', () => {
  const matched = blockBinding(panel, { nodes:[box] }, entry, servers);
  assert.equal(matched.node, first);
  assert.deepEqual(matched.inbounds, [profile.inbounds[0]]);
  assert.equal(matched.active, true);
  assert.equal(binding(panel, first.address, 'OTHER').active, false);
  assert.deepEqual(binding({ ...panel, nodes: [first, first] }, first.address, 'ENTRY'), {});
  assert.deepEqual(hostsFor(panel, matched.profile, matched.inbound), panel.hosts.slice(0, 2));
});

test('only a unique address and port select a subscription host', () => {
  const endpoint = { host: host.address, port: host.port };
  assert.equal(selectedHost([host], endpoint), host);
  assert.equal(selectedHost(panel.hosts, endpoint), null);
  assert.equal(selectedHost([host], { ...endpoint, port: 8443 }), null);
});

test('HAProxy resolves the SNI on the link and the listener inside the VPS', () => {
  const proxy = { ...newBlock('haproxy', 'ha', 38, 96), parent:'front' };
  const graph = { nodes: [proxy, box, entry],
    edges: [{ ...link('ha','box'), sni:host.sni, port:entry.port }] };
  assert.deepEqual(hostsForProxy(panel, graph, proxy, servers), [host]);
  graph.edges[0].port++;
  assert.deepEqual(hostsForProxy(panel, graph, proxy, servers), []);
});

test('previous profile is selected through the destination server and matching port', () => {
  const block = { ...newBlock('remna', 'receiver', 0, 0), parent:'vps', port:9000 };
  const graph = { nodes:[box,entry,block], edges:[{ ...link(entry.id,'vps'), port:9000 }] };
  assert.deepEqual(sourceProfiles(panel, graph, block, servers), [profile]);
  assert.deepEqual(sourceProfiles(panel, graph, { ...block, port:443 }, servers), []);
});

test('Internet routes use the parent VPS and preserve the case of direct', () => {
  const graph = { nodes:[box,entry] };
  assert.deepEqual(internetExits(panel, graph, entry, servers), { tags: ['DIRECT', 'BLOCK'], preferred: 'DIRECT' });
  assert.equal(internetExits(panel, graph, entry, []), null);
});
