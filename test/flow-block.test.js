import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kinds, newBlock, emptyGraph } from '../shared/flow.js';
import { sampleGraph, sampleServers, link } from '../web/flow-data.js';
import { blockTabs, sections, inspectBlock, serverCards, inboundSection } from '../web/flow-block.js';
import { chooseNode } from '../web/flow-remnawave.js';

test('node sections follow the demonstration and other blocks only expose relevant controls', () => {
  assert.deepEqual(blockTabs('entry'), ['servers', 'mode', 'connection', 'protection', 'sniffing',
    'traffic', 'fallbacks', 'network', 'preview', 'check']);
  assert.deepEqual(blockTabs('transit'), blockTabs('entry'));
  assert.ok(blockTabs('haproxy').includes('hosts'));
  assert.ok(!blockTabs('warp').includes('servers'));
  for (const kind of Object.keys(kinds)) {
    const tabs = blockTabs(kind);
    assert.equal(new Set(tabs).size, tabs.length);
    assert.ok(tabs.every(tab => sections[tab]));
    assert.deepEqual(tabs.slice(-2), ['preview', 'check']);
  }
});

test('a field on an inactive tab can prevent saving and identifies the section to fix', () => {
  const graph = sampleGraph();
  const before = structuredClone(graph);
  for (const [kind, patch, tab] of [
    ['entry', { name: '  ' }, 'servers'], ['entry', { port: 65536 }, 'connection'],
    ['entry', { sni: 'https://invalid' }, 'protection'], ['transit', { inbound: '' }, 'connection'],
    ['transit', { tag: 'bad tag' }, 'traffic'], ['cdn', { host: '' }, 'connection'],
    ['internet', { tag: '' }, 'traffic'], ['haproxy', { address: 'invalid' }, 'general'],
  ]) {
    const node = graph.nodes.find(n => n.kind === kind) || newBlock(kind, 'new', 0, 0);
    const { next, issues } = inspectBlock(graph, { ...node, ...patch }, sampleServers);
    assert.equal(next, undefined);
    assert.equal(issues[0].tab, tab);
    assert.equal(issues[0].blocking, true);
  }
  assert.deepEqual(graph, before);
});

test('the preview uses the pending values, sorts rules and adds automatic exits only once', () => {
  const graph = sampleGraph();
  const entry = graph.nodes.find(n => n.kind === 'entry');
  const result = inspectBlock(graph, { ...entry, inbound: 'NEW' }, sampleServers);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.rules.map(r => r.inboundTag), [['NEW'], ['NEW']]);
  assert.deepEqual(result.rules.map(r => r.outboundTag), ['warp-01', 'transit']);
  assert.notEqual(entry.inbound, 'NEW');
  const warp = newBlock('warp', 'extra', 0, 0);
  const created = inspectBlock(graph, warp, sampleServers);
  const edited = inspectBlock(created.next, warp, sampleServers);
  assert.deepEqual(edited.next.edges.filter(e => e.source === warp.id), [link(warp.id, 'internet')]);
  assert.equal(created.issues.length, 1);
});

test('an unfinished draft remains editable and warns about missing targets and SNI', () => {
  const graph = emptyGraph();
  const entry = newBlock('entry', 'node', 0, 0);
  const ha = newBlock('haproxy', 'ha', 0, 0);
  graph.nodes.push(ha, entry);
  graph.edges.push(link('gateway', ha.id), link(ha.id, entry.id), link(entry.id, 'internet'));
  const { issues, next } = inspectBlock(graph, entry, []);
  assert.ok(next);
  assert.deepEqual(issues.map(i => i.tab), ['servers', 'protection']);
  const assigned = inspectBlock(graph, { ...entry, sni: 'vpn.example.org', backend: '192.0.2.8' }, []);
  assert.deepEqual(inspectBlock(assigned.next, ha, []).routes, [{ sni: 'vpn.example.org', port: 443, target: '192.0.2.8' }]);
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

test('transport changes survive the draft and preserve the rest of the Xray inbound', async () => {
  const { parseGraph } = await import('../shared/flow.js');
  const { applyTransport } = await import('../shared/flow-transport.js');
  const graph = emptyGraph();
  const transport = { network: 'xhttp', path: '/lab', mode: 'stream-up' };
  const block = { ...newBlock('entry', 'lab', 200, 0), transport };
  graph.nodes.push(block);
  assert.deepEqual(parseGraph(graph).nodes.at(-1).transport, transport);
  const stream = { network: 'xhttp', security: 'tls', xhttpSettings: { extra: { xPaddingBytes: '100-200' } } };
  assert.deepEqual(applyTransport(stream, transport), { ...stream, xhttpSettings: { ...stream.xhttpSettings, path: '/lab', mode: 'stream-up' } });
  assert.throws(() => applyTransport({ network: 'tcp' }, transport));
  block.transport = { ...transport, path: '/bad path' };
  assert.throws(() => parseGraph(graph), /Укажите путь/);
});
