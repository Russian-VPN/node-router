import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyGraph, newBlock, parseGraph, planRouting } from '../shared/flow.js';
import { link, proxyInputs, replaceBlock, removalMessage, removeBlock } from '../web/flow-data.js';
import { visibleConnections, arrangeServers, groupAssigned, inside, setCollapsed, removeServer, positionServices, serviceBlock, serverSize, serviceExtent } from '../web/flow-servers.js';

const servers = [{ id: 'a', host: '192.0.2.10' }, { id: 'b', host: '192.0.2.20' }];
function example() {
  const graph = emptyGraph();
  const add = (kind, id, props) => graph.nodes.push({ ...newBlock(kind, id, 0, 0), ...props });
  add('server', 'one', { serverId:'a' });
  add('server', 'two', { serverId:'b' });
  add('web', 'web', { parent:'one' });
  add('panel', 'panel', { parent:'one' });
  add('haproxy', 'ha', { parent:'one', port:443 });
  add('remna', 'xray', { parent:'two', port:9000, servers:['a'] });
  graph.edges.push(link('gateway','one'), { ...link('ha','two'), domain:'node.example.org', sni:'vpn.example.org', port:9000 },
    link('xray','internet'));
  return parseGraph(graph);
}

test('VPS owns Xray binding and domain routing preserves independent SNI', () => {
  const graph = example();
  assert.deepEqual(graph.nodes.find(n => n.id === 'xray').servers, ['b']);
  const plan = planRouting(graph, servers);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.additions, [{ sni:'vpn.example.org', target:'node.example.org', port:9000 }]);
  assert.equal(plan.profiles[0].host, servers[1].host);
  assert.equal(plan.profiles[0].routing.rules[0].outboundTag, 'direct');
});

test('internal lines cannot publish HAProxy or Xray changes', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('remna','local',0,0), parent:'one', port:8443 });
  const before = planRouting(parseGraph(graph), servers);
  graph.edges.push(link('ha','local'), link('ha','web'), link('web','panel'), link('local','panel'));
  const edited = parseGraph(graph);
  assert.deepEqual(planRouting(edited,servers), before);
  edited.nodes.find(n => n.id === 'one').collapsed = true;
  assert.deepEqual(planRouting(parseGraph(edited), servers), before);
});

test('bad ownership, unbound servers and ambiguous ports are detected', () => {
  const graph = example();
  const web = graph.nodes.find(n => n.id === 'web');
  web.parent = 'ha';
  assert.throws(() => parseGraph(graph), /родительский/);
  web.parent = 'two';
  web.port = 9000;
  const conflict = planRouting(parseGraph(graph), servers);
  assert.ok(conflict.issues.some(i => /9000/.test(i.message)));
  assert.deepEqual(conflict.additions, []);
  assert.ok(planRouting(graph, []).issues.some(i => /реестре/.test(i.message)));
});

test('layout, expansion and deletion preserve independent nodes and remove dangling edges', () => {
  const graph = example();
  const arranged = arrangeServers(graph);
  assert.ok(arranged.nodes.find(n => n.id === 'two').x > arranged.nodes.find(n => n.id === 'one').x);
  const folded = setCollapsed(graph, 'one', true);
  const expanded = setCollapsed(folded, 'one', false);
  assert.deepEqual(expanded.nodes.map(n => [n.x, n.y]), graph.nodes.map(n => [n.x, n.y]));
  assert.equal(folded.nodes.find(n => n.id === 'one').collapsed, true);
  assert.equal(inside(expanded, { x: 20, y: 100 }, 'two').id, 'two');
  const removed = removeServer(graph,'two');
  assert.ok(!removed.nodes.some(n => n.id === 'xray'));
  assert.ok(!removed.edges.some(e => e.source === 'xray' || e.target === 'two'));
  assert.ok(planRouting(removed, servers).issues.some(i => /основного/.test(i.message)));
});

test('grouping only uses uniquely assigned servers and leaves the original draft untouched', () => {
  const original = emptyGraph();
  const ha = { ...newBlock('haproxy','ha',100,0), address:servers[0].host };
  const entry = { ...newBlock('remna','xray',400,0), servers:['b'], port:9000, sni:'vpn.example.org' };
  original.nodes.push(ha, entry);
  original.edges.push(link('gateway','ha'),link('ha','xray'),link('xray','internet'));
  const snapshot = structuredClone(original);
  const next = groupAssigned(original, servers);
  assert.deepEqual(original, snapshot);
  assert.equal(next.nodes.filter(n => n.kind === 'server').length, 2);
  assert.deepEqual(planRouting(next,servers),planRouting(original,servers));
  assert.throws(() => groupAssigned(original, []), /привязок/);
});

test('DNS changes never rewrite the SNI or authorize a missing or local destination', () => {
  const graph = example();
  const dns = graph.edges.find(e => e.source === 'ha');
  dns.domain = 'other.example.org';
  const plan = planRouting(parseGraph(graph), servers);
  assert.deepEqual(plan.additions, [{ sni:'vpn.example.org', target:dns.domain, port:9000 }]);
  dns.target = 'one';
  assert.throws(() => parseGraph(graph), /направлении/);
});

test('internal connections cannot carry conditional rules or bypass ownership checks', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('remna','other',0,0), parent:'two', port:9443 });
  graph.edges.push({ ...link('xray','other'), priority:1, conditions:[{ type:'port', values:['80'] }] });
  assert.throws(() => parseGraph(graph), /Приоритет/);
  graph.edges.pop();
  graph.edges.push({ ...link('xray','other'), endpoints: [] });
  assert.throws(() => parseGraph(graph), /от клиента/);
  graph.edges.pop();
  graph.edges.push(link('gateway','xray'));
  assert.throws(() => parseGraph(graph), /направлении/);
});

test('port forwarding cannot conceal a cycle across two server boundaries', () => {
  const graph = example();
  for (const parent of ['one','two']) graph.nodes.push({
    ...newBlock('remna', 't-' + parent, 0, 0), port:1080, parent,
  });
  graph.edges.push({ ...link('t-one','two'), port:1080 },{ ...link('t-two','one'), port:1080 });
  assert.ok(planRouting(parseGraph(graph), servers).issues.some(i => /цикл/.test(i.message)));
});

test('one Remnawave Node accepts HAProxy, client and inter-server traffic on the same listener', () => {
  const graph = example();
  const receiver = graph.nodes.find(n => n.id === 'xray');
  receiver.tag = 'via-berlin';
  graph.nodes.push({ ...newBlock('remna', 'sender', 0, 0), parent:'one', port:8443 });
  graph.edges.push(link('gateway', 'two'), { ...link('sender', 'two'), port:9000 });
  const plan = planRouting(parseGraph(graph), servers);
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.profiles.find(p => p.id === 'sender').routing.rules[0].outboundTag, receiver.tag);
  assert.deepEqual(plan.additions, [{ sni:'vpn.example.org', target:'node.example.org', port:9000 }]);
});

test('removing a service preserves its VPS, siblings and server-level routes', () => {
  const graph = example();
  graph.edges.push(link('web','ha'));
  const ha = graph.nodes.find(n => n.id === 'ha');
  const message = removalMessage(graph, ha);
  assert.ok(message.includes('Веб-сервер → HAProxy'));
  assert.ok(message.includes('HAProxy → Сервер'));
  const next = parseGraph(removeBlock(graph, ha.id));
  assert.deepEqual(next.nodes, graph.nodes.filter(n => n.id !== ha.id));
  assert.deepEqual(next.edges, graph.edges.filter(e => e.source !== ha.id && e.target !== ha.id));
  assert.ok(graph.nodes.includes(ha));
});

test('service positions survive a round trip, server movement, collapse, arrangement and sibling removal', () => {
  const graph = positionServices(example());
  const box = graph.nodes.find(n => n.id === 'one');
  const items = graph.nodes.filter(n => n.parent === box.id);
  assert.equal(new Set(items.map(n => n.x + ',' + n.y)).size, items.length);
  const web = items.find(n => n.id === 'web');
  Object.assign(web, { x: 319, y: 203 });
  box.x -= 800;
  box.y += 230;
  const next = positionServices(parseGraph(setCollapsed(removeBlock(graph, 'panel'), box.id, true)));
  const arranged = arrangeServers(setCollapsed(next, box.id, false));
  assert.deepEqual(arranged.nodes.find(n => n.id === 'web'), web);
  assert.deepEqual(positionServices(arranged), arranged);
});

test('palette drops use server coordinates and avoid placing new services over existing apps', () => {
  const graph = positionServices(example());
  const box = graph.nodes.find(n => n.id === 'one');
  box.x = -410;
  box.y = 210;
  const block = serviceBlock(graph, box, 'web', { x: box.x + 440, y: box.y + 261 });
  assert.deepEqual([block.x, block.y], [331,224]);
  graph.nodes.push(block);
  const extra = serviceBlock(graph, box, 'web', { x: box.x + 440, y: box.y + 261 });
  const items = [...graph.nodes.filter(n => n.parent === box.id), extra];
  const size = serverSize(box, items);
  const [[x,y],[right,bottom]] = serviceExtent(box, items);
  assert.ok(extra.y > block.y);
  assert.ok(extra.x >= x && extra.y >= y && extra.x + 218 <= right && extra.y + 74 <= bottom);
  assert.ok(right < size.width && bottom < size.height);
});

test('opposite web and Remnawave arrows stay visual and reject duplicates and self-links', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('web', 'nginx', 0, 0), parent:'two', port:80 });
  const before = planRouting(parseGraph(graph), servers);
  graph.edges.push(link('nginx','xray'), link('xray','nginx'));
  const edited = parseGraph(graph);
  assert.deepEqual(planRouting(edited, servers), before);
  for (const edge of [link('nginx','xray'), link('xray','xray')])
    assert.throws(() => parseGraph({ ...graph, edges: graph.edges.concat(edge) }));
});

test('incoming lines follow the listening application independently of the source VPS', () => {
  const graph = example();
  const proxy = { ...link('ha','two'), sni:'vpn.example.org', port:9000 };
  graph.edges = [proxy, link('xray','internet'), link('ha','web')];
  const paths = draft => visibleConnections(draft).map(c => [c.source, c.target]);
  assert.deepEqual(paths(graph), [['ha','xray'], ['xray','internet'], ['ha','web']]);
  const left = setCollapsed(graph, 'one', true);
  assert.deepEqual(paths(left), [['one','xray'], ['xray','internet']]);
  assert.deepEqual(paths(setCollapsed(left, 'two', true)), [['one','two'], ['two','internet']]);
  assert.deepEqual(paths(setCollapsed(graph, 'two', true)), [['ha','two'], ['two','internet'], ['ha','web']]);
  const [line] = visibleConnections(graph);
  assert.equal(line.edge, proxy);
  assert.equal(proxy.target, 'two');
  assert.equal(line.unresolved, false);
});

test('client connections split by port, keeping aliases and the original connection for editing', () => {
  const graph = example();
  const edge = link('gateway','one');
  graph.edges = [edge];
  assert.deepEqual(visibleConnections(graph).map(c => c.target), ['web','panel','ha']);
  edge.endpoints = [
    { host:'first.example.org', port:443 }, { host:'web.example.org', port:80 },
    { host:'alias.example.org', port:443 }, { host:'wrong.example.org', port:9999 },
  ];
  const lines = visibleConnections(graph);
  assert.deepEqual(lines.map(c => c.target), ['ha','web','one']);
  assert.deepEqual(lines.map(c => c.unresolved), [false,false,true]);
  assert.deepEqual(lines[0].endpoints, [edge.endpoints[0],edge.endpoints[2]]);
  assert.deepEqual(lines[2].endpoints, [edge.endpoints[3]]);
  assert.ok(lines.every(c => c.edge === edge));
  assert.equal(visibleConnections(setCollapsed(graph, 'one', true)).length, 1);
  assert.equal(edge.endpoints.length, 4);
});

test('conflicting or absent listeners keep one unresolved line at the server boundary', () => {
  const graph = example();
  graph.nodes.find(n => n.id === 'web').port = 443;
  graph.edges = [{ ...link('gateway','one'), endpoints: [
    { host:'first.example.org', port:443 }, { host:'second.example.org', port:80 },
  ] }];
  const lines = visibleConnections(graph);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].target, 'one');
  assert.equal(lines[0].unresolved, true);
  assert.deepEqual(lines[0].endpoints, graph.edges[0].endpoints);
});

test('HAProxy follows the selected node port without changing SNI, overrides or client ports', () => {
  const graph = example();
  const node = graph.nodes.find(n => n.id === 'xray');
  graph.edges.push({ ...link('gateway', 'two'), endpoints: [{ host: 'client.example.org', port: 9000 }] });
  assert.deepEqual(proxyInputs(graph, 'two'), [node]);
  for (const domain of [undefined, 'backend.example.org']) {
    graph.edges.find(e => e.source === 'ha').domain = domain;
    const next = replaceBlock(graph, { ...node, port: 9443 });
    assert.equal(next.edges.find(e => e.source === 'gateway' && e.target === 'two').endpoints[0].port, 9000);
    assert.deepEqual(planRouting(next, servers).additions, [{ sni: 'vpn.example.org', target: domain || servers[1].host, port: 9443 }]);
  }
});

test('HAProxy only offers unique Remnawave listeners on the selected server', () => {
  const graph = example();
  const node = graph.nodes.find(n => n.id === 'xray');
  graph.nodes.push({ ...node, id: 'second', inbound: 'second', port: 8443 });
  assert.deepEqual(proxyInputs(graph, 'two').map(n => n.port), [9000, 8443]);
  assert.throws(() => replaceBlock(graph, { ...node, port: 8443 }), /Порт занят/);
  graph.nodes.push({ ...newBlock('web', 'extra', 0, 0), parent: 'two', port: 9000 });
  assert.deepEqual(proxyInputs(graph, 'two').map(n => n.port), [8443]);
  assert.deepEqual(proxyInputs(graph, 'one'), []);
});

test('an Xray rule targeting a web listener blocks publication instead of passing silently', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('web','nginx',0,0), parent:'two' },
    { ...newBlock('remna','source',0,0), parent:'one', port:9443 });
  graph.edges.push(link('source','internet'), { ...link('source','two'), port:80,
    priority:100, conditions:[{ type:'domain', values:['example.org'] }] });
  const plan = planRouting(parseGraph(graph), servers);
  assert.ok(plan.issues.some(i => i.id === 'source' && /Remnawave Node/.test(i.message)));
});

test('CDN selects a single server listener by port in the editor and plan', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('cdn','edge',0,0), host:'cdn.example.org' },
    { ...newBlock('remna','unused',0,0), parent:'two', port:8443 });
  graph.edges = [link('gateway','edge'), { ...link('edge','two'), port:9000 }, link('xray','internet')];
  const saved = parseGraph(graph);
  assert.deepEqual(visibleConnections(saved).filter(c => c.source === 'edge').map(c => c.target), ['xray']);
  assert.deepEqual(planRouting(saved, servers).issues, []);
  delete graph.edges[1].port;
  assert.throws(() => parseGraph(graph), /порт/);
});

test('multiple HAProxy routes share a VPS but keep unique SNI and individual ports', () => {
  const graph = example();
  graph.nodes.push({ ...newBlock('remna','second',0,0), parent:'two', port:8443, inbound:'second' });
  const route = { ...link('ha','two'), sni:'second.example.org', port:8443 };
  graph.edges.push(route, link('second','internet'));
  const saved = parseGraph(graph);
  const plan = planRouting(saved, servers);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.additions.map(r => [r.sni, r.port]), [['vpn.example.org',9000], ['second.example.org',8443]]);
  const lines = g => visibleConnections(g).filter(c => c.edge.source === 'ha');
  assert.deepEqual(lines(saved).map(c => c.target), ['xray','second']);
  assert.equal(lines(setCollapsed(saved, 'two', true))[0].routeCount, 2);
  route.sni = 'VPN.EXAMPLE.ORG';
  assert.throws(() => parseGraph(graph), /SNI/);
});
