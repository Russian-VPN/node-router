import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newBlock, emptyGraph, parseGraph } from '../shared/flow.js';
import { link } from '../web/flow-data.js';
import { binding, blockBindings, nodeResources, chooseNode, internetExits, hostsFor, hostsForProxy, selectedHost, sourceProfiles } from '../web/flow-remnawave.js';

const profile = { uuid: 'prod', name: 'Production', inbounds: [
  { uuid: 'a', tag: 'ENTRY', port: 9000 }, { uuid: 'b', tag: 'OTHER', port: 8443 },
], outbounds: ['DIRECT', 'BLOCK'] };
const first = { uuid: '1', name: 'Node 1', address: '192.0.2.1', aliases: ['one.example.org'], ips: [],
  inbounds: [{ uuid: 'a' }], profileId: profile.uuid };
const second = { ...first, uuid: '2', name: 'Node 2', aliases: [], address: '192.0.2.2' };
const host = { uuid: 'host', profileId: profile.uuid, inboundId: 'a', sni: 'one.example.org', address: 'edge.example.org', port: 443 };
const panel = { profiles: [profile], nodes: [first, second], hosts: [
  host, { ...host, uuid: 'other', sni: 'two.example.org' }, { ...host, uuid: 'wrong-inbound', inboundId: 'b' },
  { ...host, uuid: 'wrong-profile', profileId: 'another' },
] };
const servers = [{ id: 'ssh', host: 'one.example.org' }];
const entry = { ...newBlock('remna', 'entry1', 0, 0), servers: ['ssh'], inbound: 'ENTRY', sni: host.sni };

test('block settings match the exact registered node and only its active inbound', () => {
  const [matched] = blockBindings(panel, entry, servers);
  assert.equal(matched.node, first);
  assert.deepEqual(matched.inbounds, [profile.inbounds[0]]);
  assert.equal(matched.active, true);
  assert.equal(binding(panel, first.address, 'OTHER').active, false);
  assert.deepEqual(binding({ ...panel, nodes: [first, first] }, first.address, 'ENTRY'), {});
  assert.deepEqual(hostsFor(panel, matched.profile, matched.inbound), panel.hosts.slice(0, 2));
});

test('choosing a panel node copies only draft settings and keeps Xray and public ports separate', () => {
  const before = structuredClone(panel);
  const patch = chooseNode(panel, first, servers, entry);
  assert.deepEqual(patch, { servers: ['ssh'], backend: '', inbound: 'ENTRY', port: 9000, sni: '' });
  const manual = chooseNode(panel, second, servers, entry);
  assert.equal(manual.backend, second.address);
  assert.deepEqual(manual.servers, []);
  const graph = emptyGraph();
  graph.nodes.push({ ...entry, ...manual });
  assert.equal(parseGraph(graph).nodes[2].port, 9000);
  assert.equal(host.port, 443);
  assert.deepEqual(panel, before);
});

test('do not guess a registry record or active input when several are available', () => {
  const multi = { ...first, inbounds: profile.inbounds };
  const patch = chooseNode(panel, multi, [...servers, { id: 'second', host: first.address }], newBlock('remna', 'new', 0, 0));
  assert.equal(patch.inbound, '');
  assert.deepEqual(patch.servers, []);
  assert.equal(patch.backend, first.address);
});

test('HAProxy settings filter the shared profile by SNI and inbound, exits use upstream profiles', () => {
  const proxy = newBlock('haproxy', 'ha', 0, 0);
  const graph = emptyGraph();
  graph.nodes.push(proxy, entry);
  graph.edges.push(link('gateway', 'ha'), link('ha', entry.id), link(entry.id, 'internet'));
  assert.deepEqual(hostsForProxy(panel, graph, proxy, servers), [host]);
  assert.deepEqual(hostsForProxy(panel, graph, proxy, []), []);
  assert.deepEqual(sourceProfiles(panel, graph, graph.nodes[1], servers), [profile]);
  assert.deepEqual(sourceProfiles(panel, graph, proxy, servers), []);
});

test('only a unique address and port select a subscription host', () => {
  const endpoint = { host: host.address, port: host.port };
  assert.equal(selectedHost([host], endpoint), host);
  assert.equal(selectedHost(panel.hosts, endpoint), null);
  assert.equal(selectedHost([host], { ...endpoint, port: 8443 }), null);
});

test('HAProxy resolves the SNI on the link and the listener inside the VPS', () => {
  const proxy = newBlock('haproxy', 'ha', 0, 0);
  const graph = { nodes: [proxy, { kind:'server', id:'box' }, { ...entry, parent:'box', sni:'' }],
    edges: [{ ...link('ha','box'), sni:host.sni, port:entry.port }] };
  assert.deepEqual(hostsForProxy(panel, graph, proxy, servers), [host]);
  graph.edges[0].port++;
  assert.deepEqual(hostsForProxy(panel, graph, proxy, servers), []);
});

test('previous profile is selected through the destination server and matching port', () => {
  const block = { ...newBlock('remna', 'receiver', 0, 0), parent:'vps', port:9000 };
  const graph = { nodes:[entry,block], edges:[{ ...link(entry.id,'vps'), port:9000 }] };
  assert.deepEqual(sourceProfiles(panel, graph, block, servers), [profile]);
  assert.deepEqual(sourceProfiles(panel, graph, { ...block, port:443 }, servers), []);
});

test('Internet routes use only common exits and preserve the case of direct', () => {
  assert.deepEqual(internetExits(panel, entry, servers), { tags: ['DIRECT', 'BLOCK'], preferred: 'DIRECT' });
  assert.equal(internetExits(panel, entry, []), null);
  const other = { ...profile, uuid:'other', outbounds:['BLOCK','direct'] };
  const multiple = { profiles:[profile,other], nodes:[first,{ ...second,profileId:'other' }] };
  const registry = [...servers, { id:'second',host:second.address }];
  assert.deepEqual(internetExits(multiple, { ...entry,servers:['ssh','second'] }, registry), { tags:['BLOCK'],preferred:'' });
});

test('node tabs show each assigned profile once, independent of the selected inbound, and only related hosts', () => {
  const a = binding(panel, first.address, 'ENTRY');
  const b = binding(panel, second.address, 'ENTRY');
  const missing = binding(panel, first.address, 'OTHER');
  assert.deepEqual(nodeResources(panel, [a, b, {}]), { profiles: [profile], hosts: panel.hosts.slice(0, 2) });
  assert.deepEqual(nodeResources(panel, [missing]), { profiles: [profile], hosts: [] });
  assert.deepEqual(nodeResources(panel, [{}]), { profiles: [], hosts: [] });
});
