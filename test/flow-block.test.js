import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kinds, newBlock, emptyGraph } from '../shared/flow.js';
import { sampleGraph, sampleServers, link } from '../web/flow-data.js';
import { blockTabs, sections, inspectBlock } from '../web/flow-block.js';

test('Remnawave Node has three tabs and the remaining blocks keep their own controls', () => {
  assert.deepEqual(blockTabs('remna').map(key => sections[key]), ['Основное', 'Конфигурация', 'Хосты']);
  assert.equal(kinds.remna, 'Remnawave Node');
  assert.ok(!kinds.entry && !kinds.transit);
  assert.deepEqual(blockTabs('internet'), []);
  assert.deepEqual(blockTabs('gateway'), ['general']);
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
    ['remna', { inbound: '' }, 'general'],
    ['remna', { tag: 'bad tag' }, 'general'], ['cdn', { host: '' }, 'connection'],
    ['block', { tag: 'bad tag' }, 'general'],
  ]) {
    const node = graph.nodes.find(n => n.kind === kind) || newBlock(kind, 'new', 0, 0);
    const { next, issues } = inspectBlock(graph, { ...node, ...patch }, sampleServers);
    assert.equal(next, undefined);
    assert.equal(issues[0].tab, tab);
    assert.equal(issues[0].blocking, true);
  }
  assert.deepEqual(graph, before);
});

test('block validation uses the pending values', () => {
  const graph = sampleGraph();
  const entry = graph.nodes.find(n => n.kind === 'remna');
  const result = inspectBlock(graph, { ...entry, inbound: 'NEW' }, sampleServers);
  assert.deepEqual(result.issues, []);
  assert.equal(result.next.nodes.find(n => n.id === entry.id).inbound, 'NEW');
  assert.notEqual(entry.inbound, 'NEW');
});

test('profile warnings point to configuration while port and inbound issues stay on general', () => {
  const graph = emptyGraph();
  const node = { ...newBlock('remna', 'node', 0, 0), parent:'box', inbound: 'in' };
  graph.nodes.push({ ...newBlock('server','box',0,0), serverId:sampleServers[0].id },node);
  graph.edges.push(link('gateway', 'box'), link(node.id, 'internet'));
  const inbound = { uuid: 'active', tag: 'in', port: 9000 };
  const panel = {
    nodes: [{ name: 'Test', address: sampleServers[0].host, profileId: 'p', ips: [], inbounds: [inbound] }],
    profiles: [{ uuid: 'p', inbounds: [inbound], outbounds: [] }],
  };
  for (const tag of ['in', 'other']) {
    const { issues } = inspectBlock(graph, { ...node, inbound: tag }, sampleServers, panel);
    assert.deepEqual(issues.map(i => i.tab), ['general', 'config']);
    assert.match(issues[0].message, tag === 'in' ? /порт Xray/ : /не активен/);
    assert.match(issues[1].message, /нет выхода/);
  }
});
