import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyGraph, newBlock, parseGraph, planRouting } from '../shared/flow.js';
import { paletteKinds, withCurrentNames, arrange, link, mergeProfile, removeBlock, sampleGraph, sampleServers } from '../web/flow-data.js';

const directory = mkdtempSync(join(tmpdir(), 'nr-flow-'));
process.env.DATA_DIR = directory;
process.env.ENCRYPTION_KEY = 'cd'.repeat(32);
const { config, nodes, closeStore } = await import('../src/store.js');
const { compileFlow, flowRoutes } = await import('../src/flow.js');
const { routes, saveRoutes } = await import('../src/cdn.js');
beforeEach(() => {
  config.delete('flow-studio');
  config.delete('cdn-routes');
  nodes.delete('proxy');
});
after(() => {
  closeStore();
  rmSync(directory, { recursive: true, force: true });
});

function fixture(servers = sampleServers) {
  const handlers = {};
  const register = method => (path, callback) => { handlers[method + path] = callback; };
  flowRoutes({ get: register('GET'), post: register('POST'), put: register('PUT') }, async () => servers);
  const run = async (path, body, params) => handlers[path]({ body, params }, { json: value => value });
  return {
    get: () => run('GET/flow'),
    servers: () => run('GET/flow/servers'),
    put: (graph, revision = 0) => run('PUT/flow', { graph, revision }),
    history: revision => run('GET/flow/history/:revision', {}, { revision: String(revision) }),
    preview: (revision = 1) => run('POST/flow/preview', { revision }),
    apply: (fingerprint, revision = 1, confirm = true) => run('POST/flow/apply-cdn', { revision, fingerprint, confirm }),
  };
}

function viaProxy() {
  const graph = sampleGraph();
  graph.nodes.push(newBlock('haproxy', 'edge', 150, 50));
  graph.nodes.find(n => n.id === 'entry-a').sni = 'vpn.example.com';
  graph.edges.find(e => e.target === 'entry-a').source = 'edge';
  graph.edges.push(link('gateway', 'edge'));
  return graph;
}

test('opening a saved DNS path leaves storage intact and the next edit preserves the original revision', async () => {
  const api = fixture();
  const original = viaProxy();
  original.nodes.push({ ...newBlock('dns', 'public', 40, 50), domain: 'edge.example.org', ip: '192.0.2.4', name: 'edge.example.org' });
  original.edges = original.edges.filter(e => e.target !== 'edge');
  original.edges.push({ ...link('gateway', 'public'), port: 8443 }, link('public', 'edge'));
  config.set('flow-studio', { graph: original, revision: 42, history: [] });
  const { graph, revision } = await api.get();
  assert.equal(revision, 42);
  assert.deepEqual(config.get('flow-studio').graph, original);
  assert.ok(!graph.nodes.some(n => n.kind === 'dns'));
  assert.deepEqual(graph.domains, [{ domain: 'edge.example.org', ip: '192.0.2.4' }]);
  assert.deepEqual(graph.edges.find(e => e.target === 'edge').endpoints, [{ host: 'edge.example.org', port: 8443 }]);
  await api.put(graph, revision);
  assert.deepEqual(await api.history(42), original);
  assert.deepEqual((await api.get()).graph, parseGraph(graph));
});

test('VPS names follow inventory without edits to the saved draft or service labels', async () => {
  const server = { id: 'vps', name: 'Berlin', host: '192.0.2.6', credential: 'secret' };
  const servers = [server];
  const api = fixture(servers);
  const graph = emptyGraph();
  graph.nodes.push({ ...newBlock('server', 'box', 100, 0), serverId: server.id, name: 'Old alias' },
    { ...newBlock('web', 'site', 0, 0), name: 'Landing', parent: 'box' });
  graph.edges.push({ ...link('gateway', 'box'), endpoints: [{ host: 'edge.example.org', port: 443 }] });
  config.set('flow-studio', { graph, revision: 7, history: [] });
  const box = g => g.nodes.find(n => n.id === 'box');
  const first = await api.get();
  assert.equal(box(first.graph).name, 'Berlin');
  server.name = 'N'.repeat(120);
  server.host = '192.0.2.7';
  const [fresh] = await api.servers();
  assert.equal(fresh.name, server.name);
  assert.equal(fresh.host, server.host);
  assert.ok(!('credential' in fresh));
  const renamed = await api.get();
  assert.equal(box(renamed.graph).name, server.name);
  assert.equal(renamed.graph.nodes.find(n => n.id === 'site').name, 'Landing');
  const plan = await api.preview(7);
  assert.equal(plan.endpoints[0].name, server.name);
  assert.ok(plan.issues.some(i => i.message.startsWith(server.name + ' · ')));
  assert.equal(box(config.get('flow-studio').graph).name, 'Old alias');
  await api.put(first.graph, 7);
  assert.ok(!('name' in box(config.get('flow-studio').graph)));
  assert.equal(box((await api.get()).graph).name, server.name);
  server.name = '';
  assert.equal(box((await api.get()).graph).name, server.host);
  servers.length = 0;
  assert.equal(box((await api.get()).graph).serverId, 'vps');
  assert.ok((await api.preview(8)).issues.some(i => i.message.includes('отсутствует в реестре')));
});

test('palette and sample retain CDN and blocking but exclude retired exits', () => {
  assert.ok(paletteKinds.includes('cdn') && paletteKinds.includes('block'));
  for (const kind of ['external', 'warp', 'proxy', 'openflux']) {
    assert.ok(!paletteKinds.includes(kind));
    assert.ok(!sampleGraph().nodes.some(n => n.kind === kind));
  }
});

test('the example is a complete, editable plan with no live writes', () => {
  const graph = parseGraph(sampleGraph());
  assert.equal(graph.nodes.length, 6);
  assert.equal(graph.edges.length, 7);
  assert.deepEqual(arrange(graph), graph);
  const { preview } = compileFlow(graph, sampleServers);
  assert.deepEqual(preview.issues, []);
  assert.equal(preview.profiles.length, 3);
  assert.deepEqual(preview.profiles[0].routing.rules, [
    { type: 'field', inboundTag: ['entry-01'], outboundTag: 'block', domain: ['geosite:category-ads-all'] },
    { type: 'field', inboundTag: ['entry-01'], outboundTag: 'transit' },
  ]);
  assert.equal(preview.profiles[2].routing.rules[0].outboundTag, 'direct');
  assert.equal(routes().revision, 0);
  assert.equal(config.get('flow-studio'), null);
  const cut = removeBlock(graph, 'transit');
  assert.equal(cut.edges.length, 4);
  assert.equal(planRouting(cut, sampleServers).issues.filter(i => /основного/.test(i.message)).length, 2);
});

test('a connection bypassing a node remains visible after arranging', () => {
  const graph = removeBlock(removeBlock(sampleGraph(), 'entry-b'), 'ads');
  Object.assign(graph.edges.find(e => e.target === 'transit'), {
    priority: 100, conditions: [{ type: 'port', values: ['443'] }],
  });
  graph.edges.push(link('entry-a', 'internet'));
  const layout = arrange(graph);
  const y = id => layout.nodes.find(n => n.id === id).y;
  assert.equal(y('entry-a'), y('internet'));
  assert.ok(Math.abs(y('transit') - y('internet')) > 74);
});

test('normalized conditions compile by descending priority with fallback last', () => {
  const graph = sampleGraph();
  graph.nodes.push({ ...newBlock('block', 'deny', 900, 0), tag: 'deny' });
  graph.edges.push({ source: 'entry-a', target: 'deny', priority: 150, conditions: [
    { type: 'geoip', values: ['RU'] }, { type: 'port', values: ['443', '500-600'] },
    { type: 'network', values: ['tcp', 'udp'] }, { type: 'domain', values: ['Test.Example.com', 'test.example.com'] },
    { type: 'geosite', values: ['github'] },
  ] });
  const plan = planRouting(parseGraph(graph), sampleServers);
  const rules = plan.profiles[0].routing.rules;
  assert.deepEqual(rules.map(r => r.outboundTag), ['deny', 'block', 'transit']);
  assert.deepEqual(rules[0], { type: 'field', inboundTag: ['entry-01'], outboundTag: 'deny',
    ip: ['geoip:ru'], domain: ['domain:test.example.com', 'geosite:github'], port: '443,500-600', network: 'tcp,udp' });
});

test('invalid graphs and empty conditions cannot become unrestricted routes', () => {
  for (const mutate of [
    g => g.nodes.shift(),
    g => g.nodes.push(g.nodes.at(-1)),
    g => g.nodes[2].x = Infinity,
    g => g.nodes[2].kind = '__proto__',
    g => g.nodes[2].inbound = 'bad\ntag',
    g => g.nodes[2].port = 65536,
    g => g.nodes[2].sni = 'bad/path',
    g => g.nodes[2].servers = ['x'.repeat(81)],
    g => g.edges.push(link('gateway', 'missing')),
    g => g.edges.push(link('internet', 'gateway')),
    g => g.edges.push(link('gateway', 'entry-a')),
    g => g.edges.push(link('entry-a', 'internet')),
    g => g.edges[2].conditions = [],
    g => g.edges[2].conditions[0].values = [],
    g => g.edges[2].conditions[0].values = [' '],
    g => g.edges[2].conditions[0] = { type: 'port', values: ['900-100'] },
    g => g.edges[2].priority = 0,
    g => g.edges.push({ ...g.edges[2], target: 'internet' }),
  ]) {
    const graph = sampleGraph();
    mutate(graph);
    assert.throws(() => parseGraph(graph));
  }
  const graph = sampleGraph();
  graph.nodes.push(newBlock('remna', 'next', 0, 0));
  graph.edges.push(link('transit', 'next'), link('next', 'transit'));
  assert.throws(() => parseGraph(graph), /цикл/);
});

test('draft revisions are bounded, omit credentials and reject stale edits or previews', async () => {
  const servers = [{ ...sampleServers[0], secret: 'server-secret', facts: { user: 'private' } }];
  const api = fixture(servers);
  const draft = await api.get();
  assert.equal(draft.revision, 0);
  assert.deepEqual(draft.graph, emptyGraph());
  assert.doesNotMatch(JSON.stringify(draft), /secret|private/);
  const graph = sampleGraph();
  graph.nodes[2].password = 'not-saved';
  await api.put(graph);
  assert.doesNotMatch(JSON.stringify(await api.get()), /not-saved/);
  await assert.rejects(api.put(graph), { status: 409 });
  await assert.rejects(api.preview(0), { status: 409 });
  await assert.rejects(api.put({}, 1), { status: 400 });
  assert.ok((await api.preview()).issues.some(i => /удалён/.test(i.message)));
  for (let i = 1; i <= 11; i++) await api.put(emptyGraph(), i);
  const result = await api.get();
  assert.equal(result.revision, 12);
  assert.equal(result.history.length, 10);
  assert.deepEqual(await api.history(2), emptyGraph());
  await assert.rejects(api.history(1), { status: 404 });
});

test('HAProxy requires a confirmed, fresh preview and preserves unrelated routes', async () => {
  const other = { sni: 'keep.example.com', target: '192.0.2.110', port: 443 };
  const before = { sni: 'vpn.example.com', target: 'old.example.org', port: 444 };
  saveRoutes([other, before], 0);
  const servers = structuredClone(sampleServers);
  const api = fixture(servers);
  await api.put(viaProxy());
  const plan = await api.preview();
  const next = { sni: before.sni, target: servers[0].host, port: 443 };
  assert.deepEqual(plan.changes, [{ before, next }]);
  assert.deepEqual(routes().routes, [other, before]);
  await assert.rejects(api.apply(plan.fingerprint, 1, false), { status: 400 });
  await assert.rejects(api.apply('incorrect'), { status: 409 });
  servers[0].host = '192.0.2.42';
  await assert.rejects(api.apply(plan.fingerprint), { status: 409 });
  servers[0].host = next.target;
  saveRoutes([other, before], 1);
  await assert.rejects(api.apply(plan.fingerprint), { status: 409 });
  const current = await api.preview();
  assert.deepEqual((await api.apply(current.fingerprint)).routes, [other, next]);
  assert.deepEqual((await api.preview()).changes, []);
  await assert.rejects(api.apply(current.fingerprint), { status: 409 });
  assert.equal(routes().revision, 3);
});

test('HAProxy refuses invalid plans, self-routes and reserved SNI', async () => {
  const api = fixture();
  await api.put(viaProxy());
  nodes.set('proxy', { host: sampleServers[0].host, domain: 'vpn.example.com', id: 'proxy', enabled: true });
  const plan = await api.preview();
  assert.ok(plan.issues.some(i => /совпадает/.test(i.message)));
  assert.ok(plan.issues.some(i => /резервной/.test(i.message)));
  await assert.rejects(api.apply(plan.fingerprint), { status: 409 });
  assert.equal(routes().revision, 0);
});

test('local profile export preserves existing routing and fails closed on missing or conflicting tags', () => {
  const { routing } = planRouting(sampleGraph(), sampleServers).profiles[0];
  const profile = { inbounds: [{ tag: 'entry-01' }], outbounds: [{ tag: 'block' }, { tag: 'transit' }],
    routing: { domainStrategy: 'AsIs', rules: [{ port: '53', outboundTag: 'dns' }] } };
  const result = mergeProfile(profile, routing);
  assert.equal(profile.routing.rules.length, 1);
  assert.equal(result.routing.domainStrategy, 'AsIs');
  assert.deepEqual(result.routing.rules, [...profile.routing.rules, ...routing.rules]);
  assert.throws(() => mergeProfile({ ...profile, inbounds: [] }, routing), /входа/);
  assert.throws(() => mergeProfile({ ...profile, outbounds: [] }, routing), /выхода/);
  assert.throws(() => mergeProfile(result, routing), /уже есть/);
});

test('one HAProxy displays its address and plans every SNI, including legacy drafts', () => {
  const graph = viaProxy();
  const proxy = graph.nodes.find(n => n.kind === 'haproxy');
  delete proxy.address;
  assert.equal(parseGraph(graph).nodes.find(n => n.id === proxy.id).address, '');
  proxy.address = '192.0.2.200';
  graph.edges.find(e => e.target === 'entry-b').source = proxy.id;
  graph.nodes.find(n => n.id === 'entry-b').sni = 'second.example.com';
  const plan = planRouting(parseGraph(graph), sampleServers);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.additions.map(a => a.sni).sort(), ['second.example.com', 'vpn.example.com']);
  proxy.address = sampleServers[1].host;
  assert.ok(planRouting(parseGraph(graph), sampleServers).issues.some(i => /совпадает/.test(i.message)));
  proxy.address = 'invalid:443';
  assert.throws(() => parseGraph(graph), /IPv4/);
});

test('manual backends produce real previews without granting publication', async () => {
  const graph = viaProxy();
  const entry = graph.nodes.find(n => n.id === 'entry-a');
  entry.backend = 'EDGE.example.org';
  assert.throws(() => parseGraph(graph), /реестра/);
  entry.servers = [];
  const api = fixture();
  await api.put(graph);
  const plan = await api.preview();
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.manualTargets, true);
  assert.equal(plan.changes[0].next.target, 'edge.example.org');
  assert.equal(plan.profiles.find(p => p.id === entry.id).host, 'edge.example.org');
  await assert.rejects(api.apply(plan.fingerprint), { status: 409 });
  for (const value of ['invalid:443', '256.0.0.1', 'https://edge.example.org', 12]) {
    entry.backend = value;
    assert.throws(() => parseGraph(graph), /IPv4/);
  }
  entry.backend = '';
  assert.ok(planRouting(parseGraph(graph), sampleServers).issues.length);
});

test('a manual node can use its own case-sensitive direct tag', () => {
  const graph = sampleGraph();
  const transit = graph.nodes.find(n => n.id === 'transit');
  Object.assign(transit, { servers: [], backend: '192.0.2.12', directTag: 'DIRECT' });
  const plan = planRouting(parseGraph(graph), sampleServers);
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.profiles.find(p => p.id === transit.id).routing.rules.at(-1).outboundTag, 'DIRECT');
});

test('existing server bindings survive a draft save without copying SSH credentials', async () => {
  const servers = sampleServers.map(s => ({ ...s, credential: 'never-copy' }));
  const api = fixture(servers);
  const graph = viaProxy();
  await api.put(graph);
  const saved = await api.get();
  assert.deepEqual(saved.graph, graph);
  const plan = await api.preview();
  assert.equal(plan.changes[0].next.target, servers[0].host);
  assert.doesNotMatch(JSON.stringify([saved, plan]), /never-copy/);
});

test('client connects through a subscription address to HAProxy with separate SNI', async () => {
  const api = fixture();
  const graph = viaProxy();
  const endpoints = [{ host: 'public.example.org', port: 443 }, { host: '192.0.2.1', port: 8443 }];
  graph.edges.find(e => e.target === 'edge').endpoints = endpoints;
  await api.put(graph);
  const plan = await api.preview();
  assert.deepEqual(plan.issues, []);
  assert.equal(plan.endpoints[0].host, 'public.example.org');
  assert.equal(plan.changes[0].next.sni, 'vpn.example.com');
  const saved = (await api.get()).graph;
  assert.deepEqual(saved.edges.find(e => e.target === 'edge').endpoints, endpoints);
  const client = saved.nodes.find(n => n.kind === 'gateway');
  client.name = 'Balanced Gateway';
  assert.equal(withCurrentNames(saved).nodes.find(n => n.kind === 'gateway').name, 'Клиент');
  client.name = 'Телефон';
  assert.equal(withCurrentNames(saved).nodes.find(n => n.kind === 'gateway').name, 'Телефон');
});

test('only client links accept valid subscription addresses', () => {
  const graph = viaProxy();
  const edge = graph.edges.find(e => e.target === 'edge');
  edge.endpoints = [{ host: 'https://bad.example.org', port: 443 }];
  assert.throws(() => parseGraph(graph), /домен/);
  edge.endpoints = [{ host: 'valid.example.org', port: 65536 }];
  assert.throws(() => parseGraph(graph), /порт/);
  delete edge.endpoints;
  graph.edges.find(e => e.source === 'edge').endpoints = [{ host: 'valid.example.org', port: 443 }];
  assert.throws(() => parseGraph(graph), /клиента/);
});

test('retired address blocks cannot prevent creating a new client link', async () => {
  const api = fixture();
  const graph = viaProxy();
  graph.edges = graph.edges.filter(e => e.target !== 'edge');
  const clean = structuredClone(graph);
  for (const id of ['old1', 'old2', 'old3']) {
    graph.nodes.push({ kind: 'ingress', id, name: id, host: id + '.example.org', port: 443, x: 0, y: 0 });
    graph.edges.push(link('gateway', id), link(id, 'edge'));
  }
  config.set('flow-studio', { graph, revision: 57, history: [] });
  const draft = await api.get();
  assert.deepEqual(draft.graph, clean);
  assert.deepEqual((await api.preview(57)).endpoints, []);
  draft.graph.edges.push({ ...link('gateway', 'edge'), endpoints: [{ host: 'new.example.org', port: 443 }] });
  await api.put(parseGraph(draft.graph), 57);
  assert.deepEqual((await api.get()).graph, draft.graph);
  assert.equal((await api.preview(58)).endpoints[0].host, 'new.example.org');
  assert.deepEqual(await api.history(57), graph);
});

test('Internet is a fixed endpoint and old exit tags move to individual routes without changing the saved revision', async () => {
  const api = fixture();
  const original = emptyGraph();
  Object.assign(original.nodes[1], { name:'Old exit', tag:'DIRECT' });
  for (const [i, id] of ['a','b'].entries()) {
    original.nodes.push({ ...newBlock('remna',id,10,20), servers:[sampleServers[i].id], ...(i && {directTag:'direct'}) });
    original.edges.push(link('gateway', id), link(id,'internet'));
  }
  config.set('flow-studio', { graph:original,revision:12,history:[] });
  const {graph} = await api.get();
  assert.deepEqual(graph.nodes[1],emptyGraph().nodes[1]);
  assert.ok(!graph.nodes.some(n => n.directTag));
  const routes = graph.edges.filter(e => e.target === 'internet');
  assert.deepEqual(routes.map(e => e.outboundTag),['DIRECT','direct']);
  const tags = plan => plan.profiles.map(p => p.routing.rules[0].outboundTag);
  assert.deepEqual(tags(await api.preview(12)),['DIRECT','direct']);
  assert.deepEqual(config.get('flow-studio').graph,original);
  routes[0].outboundTag = 'custom-out';
  await api.put(graph,12);
  assert.deepEqual(tags(await api.preview(13)),['custom-out','direct']);
  assert.deepEqual((await api.get()).graph,parseGraph(graph));
  assert.deepEqual(await api.history(12),original);
  routes[0].outboundTag = 'bad tag';
  assert.throws(() => parseGraph(graph),/тег выхода/);
  assert.throws(() => parseGraph({ ...graph,edges:[{ ...link('gateway','a'),outboundTag:'bad' }] }),/Тег выхода/);
});
