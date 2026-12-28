import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kinds, newBlock, emptyGraph } from '../shared/flow.js';
import { sampleGraph, sampleServers, link } from '../web/flow-data.js';
import { blockTabs, sections, inspectBlock, serverCards, inboundSection } from '../web/flow-block.js';
import { chooseNode } from '../web/flow-remnawave.js';

test('node sections follow the demonstration and other blocks only expose relevant controls', () => {
  assert.deepEqual(blockTabs('remna'), ['servers', 'mode', 'connection', 'protection', 'sniffing',
    'traffic', 'fallbacks', 'network']);
  assert.equal(kinds.remna, 'Remnawave Node');
  assert.ok(!kinds.entry && !kinds.transit);
  assert.deepEqual(blockTabs('internet'), []);
  assert.deepEqual(blockTabs('gateway'), ['general', 'traffic']);
  assert.ok(blockTabs('haproxy').includes('hosts'));
  assert.ok(!blockTabs('warp').includes('servers'));
  for (const kind of Object.keys(kinds)) {
    const tabs = blockTabs(kind);
    assert.equal(new Set(tabs).size, tabs.length);
    assert.ok(tabs.every(tab => sections[tab]));
    assert.ok(!tabs.includes('preview') && !tabs.includes('check'));
  }
});

test('a field on an inactive tab can prevent saving and identifies the section to fix', () => {
  const graph = sampleGraph();
  const before = structuredClone(graph);
  for (const [kind, patch, tab] of [
    ['remna', { name: '  ' }, 'servers'], ['remna', { port: 65536 }, 'connection'],
    ['remna', { sni: 'https://invalid' }, 'protection'], ['remna', { inbound: '' }, 'connection'],
    ['remna', { tag: 'bad tag' }, 'traffic'], ['cdn', { host: '' }, 'connection'],
    ['haproxy', { address: 'invalid' }, 'general'],
  ]) {
    const node = graph.nodes.find(n => n.kind === kind) || newBlock(kind, 'new', 0, 0);
    const { next, issues } = inspectBlock(graph, { ...node, ...patch }, sampleServers);
    assert.equal(next, undefined);
    assert.equal(issues[0].tab, tab);
    assert.equal(issues[0].blocking, true);
  }
  assert.deepEqual(graph, before);
});

test('block validation uses the pending values and adds automatic exits only once', () => {
  const graph = sampleGraph();
  const entry = graph.nodes.find(n => n.kind === 'remna');
  const result = inspectBlock(graph, { ...entry, inbound: 'NEW' }, sampleServers);
  assert.deepEqual(result.issues, []);
  assert.equal(result.next.nodes.find(n => n.id === entry.id).inbound, 'NEW');
  assert.notEqual(entry.inbound, 'NEW');
  const warp = newBlock('warp', 'extra', 0, 0);
  const created = inspectBlock(graph, warp, sampleServers);
  const edited = inspectBlock(created.next, warp, sampleServers);
  assert.deepEqual(edited.next.edges.filter(e => e.source === warp.id), [link(warp.id, 'internet')]);
  assert.equal(created.issues.length, 1);
});

test('an unfinished draft remains editable and warns about missing targets and SNI', () => {
  const graph = emptyGraph();
  const entry = newBlock('remna', 'node', 0, 0);
  const ha = newBlock('haproxy', 'ha', 0, 0);
  graph.nodes.push(ha, entry);
  graph.edges.push(link('gateway', ha.id), link(ha.id, entry.id), link(entry.id, 'internet'));
  const { issues, next } = inspectBlock(graph, entry, []);
  assert.ok(next);
  assert.deepEqual(issues.map(i => i.tab), ['servers', 'protection']);
  const assigned = inspectBlock(graph, { ...entry, sni: 'vpn.example.org', backend: '192.0.2.8' }, []);
  assert.deepEqual(assigned.issues, []);
});

test('one server card per unique match and no automatic SSH binding for ambiguous addresses', () => {
  const server = sampleServers[0];
  const node = { address: 'one.example.org', ips: [server.host], uuid: 'one' };
  const panel = { nodes: [node], profiles: [] };
  assert.deepEqual(serverCards(panel, [server]), [{ server, node }]);
  panel.nodes.push({ ...node, address: 'two.example.org', uuid: 'two' });
  assert.equal(serverCards(panel, [server]).length, 3);
  assert.deepEqual(chooseNode(panel, node, [server], {}).servers, []);
  assert.equal(serverCards(null, sampleServers).length, sampleServers.length);
});

test('profile edits affect only the chosen fragment and preserve unrelated settings', () => {
  const config = {
    inbounds: [{ tag: 'IN', settings: { clients: [{ id: 'keep' }] }, streamSettings: { network: 'tcp', security: 'tls' } },
      { tag: 'OTHER', sniffing: { enabled: true } }], outbounds: [{ tag: 'DIRECT' }], routing: { rules: [] },
  };
  const before = structuredClone(config);
  const net = inboundSection(config, 'IN', 'network').replace({ mark: 4 });
  const sniff = inboundSection(net, 'IN', 'sniffing').replace({ enabled: true });
  const next = inboundSection(sniff, 'IN', 'fallbacks').replace([{ dest: 8080 }]);
  assert.deepEqual(next.inbounds[0].streamSettings, { network: 'tcp', security: 'tls', sockopt: { mark: 4 } });
  assert.deepEqual(next.inbounds[0].settings, { clients: [{ id: 'keep' }], fallbacks: [{ dest: 8080 }] });
  assert.deepEqual(next.inbounds[0].sniffing, { enabled: true });
  assert.deepEqual(next.inbounds[1], before.inbounds[1]);
  assert.deepEqual(config, before);
  assert.throws(() => inboundSection(config, 'MISSING', 'protection'));
  assert.throws(() => inboundSection({ inbounds: [{ tag: 'IN' }, { tag: 'IN' }] }, 'IN', 'protection'));
  assert.throws(() => inboundSection(config, 'IN', 'network').replace(null));
  assert.throws(() => inboundSection(config, 'IN', 'fallbacks').replace([1]));
});

test('Remnawave Node tabs expose the active inbound JSON and reflect overlapping socket changes', () => {
  const settings = { network: 'tcp', sockopt: { mark: 9 } };
  const config = { inbounds: [{ tag: 'IN', streamSettings: settings, sniffing: { enabled: true } }] };
  for (const [tab, path, expected] of [
    ['protection', 'streamSettings', settings],
    ['network', 'streamSettings.sockopt', { mark: 9 }],
    ['sniffing', 'sniffing', { enabled: true }],
    ['fallbacks', 'settings.fallbacks', []],
  ]) {
    assert.ok(blockTabs('remna', 'server').includes(tab));
    const section = inboundSection(config, 'IN', tab);
    assert.equal(section.path, path);
    assert.deepEqual(section.original, expected);
  }
  const next = inboundSection(config, 'IN', 'network').replace({ mark: 10 });
  assert.notDeepEqual(inboundSection(next, 'IN', 'protection').original, settings);
  assert.equal(inboundSection(next, 'IN', 'protection').original.sockopt.mark, 10);
  assert.equal(settings.sockopt.mark, 9);
});
