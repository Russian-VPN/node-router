import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kinds, newBlock, emptyGraph } from '../shared/flow.js';
import { sampleGraph, sampleServers, link } from '../web/flow-data.js';
import { blockTabs, sections, inspectBlock, serverCards } from '../web/flow-block.js';
import { chooseNode } from '../web/flow-remnawave.js';

test('Remnawave Node has three tabs and the remaining blocks keep their own controls', () => {
  assert.deepEqual(blockTabs('remna').map(key => sections[key]), ['Основное', 'Конфигурация', 'Хосты']);
  assert.equal(kinds.remna, 'Remnawave Node');
  assert.ok(!kinds.entry && !kinds.transit);
  assert.deepEqual(blockTabs('internet'), []);
  assert.deepEqual(blockTabs('gateway'), ['general']);
  assert.ok(blockTabs('haproxy').includes('hosts'));
  assert.ok(!blockTabs('warp').includes('servers'));
  for (const kind of Object.keys(kinds)) {
    const tabs = blockTabs(kind);
    assert.equal(new Set(tabs).size, tabs.length);
    assert.ok(tabs.every(tab => sections[tab]));
    assert.ok(!tabs.includes('traffic'));
    assert.ok(!tabs.includes('preview') && !tabs.includes('check'));
  }
});

test('a field on an inactive tab can prevent saving and identifies the section to fix', () => {
  const graph = sampleGraph();
  const before = structuredClone(graph);
  for (const [kind, patch, tab] of [
    ['remna', { name: '  ' }, 'general'], ['remna', { port: 65536 }, 'general'],
    ['remna', { sni: 'https://invalid' }, 'general'], ['remna', { inbound: '' }, 'general'],
    ['remna', { tag: 'bad tag' }, 'general'], ['cdn', { host: '' }, 'connection'],
    ['block', { tag: 'bad tag' }, 'general'],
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
  assert.deepEqual(issues.map(i => i.tab), ['general', 'general']);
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

test('profile warnings point to configuration while port and inbound issues stay on general', () => {
  const graph = emptyGraph();
  const node = { ...newBlock('remna', 'node', 0, 0), backend: '192.0.2.2', inbound: 'in' };
  graph.nodes.push(node);
  graph.edges.push(link('gateway', node.id), link(node.id, 'internet'));
  const inbound = { uuid: 'active', tag: 'in', port: 9000 };
  const panel = {
    nodes: [{ name: 'Test', address: node.backend, profileId: 'p', ips: [], inbounds: [inbound] }],
    profiles: [{ uuid: 'p', inbounds: [inbound], outbounds: [] }],
  };
  for (const tag of ['in', 'other']) {
    const { issues } = inspectBlock(graph, { ...node, inbound: tag }, [], panel);
    assert.deepEqual(issues.map(i => i.tab), ['general', 'config']);
    assert.match(issues[0].message, tag === 'in' ? /порт Xray/ : /не активен/);
    assert.match(issues[1].message, /нет выхода/);
  }
});
