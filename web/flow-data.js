import { emptyGraph, newBlock, parseGraph } from '../shared/flow.js';

export const link = (source, target) => ({ source, target, priority: 0, conditions: [] });

export function sampleGraph() {
  const graph = emptyGraph();
  const add = (kind, id, name, params) => graph.nodes.push({ ...newBlock(kind, id, 0, 0), name, ...params });
  add('entry', 'entry-a', 'Входная нода 01', { servers: ['sample-a'], inbound: 'entry-01' });
  add('entry', 'entry-b', 'Входная нода 02', { servers: ['sample-b'], inbound: 'entry-02' });
  add('warp', 'warp-a', 'WARP-выход 01', { tag: 'warp-01' });
  add('transit', 'transit', 'Транзитная нода', { servers: ['sample-c'] });
  add('warp', 'warp-b', 'WARP-выход 02', { tag: 'warp-02' });
  for (const suffix of ['a', 'b']) {
    const entry = 'entry-' + suffix, warp = 'warp-' + suffix;
    const values = suffix === 'a' ? ['2kgames', '36kr'] : ['aisiku', 'akamai', 'akiko'];
    graph.edges.push(link('gateway', entry), link(entry, 'transit'), link(warp, 'internet'),
      { source: entry, target: warp, priority: 100, conditions: [{ type: 'geosite', values }] });
  }
  graph.edges.push(link('transit', 'internet'));
  return arrange(graph);
}

export const sampleServers = ['a', 'b', 'c'].map((id, i) => ({
  id: 'sample-' + id, name: 'nl-amsterdam-0' + [5, 4, 1][i], host: '192.0.2.' + (10 + i),
}));

// Longest-path ranks keep branches aligned even with multiple parents.
export function arrange(graph) {
  const ranks = new Map();
  const rank = node => {
    if (!ranks.has(node.id)) {
      const parents = graph.edges.filter(e => e.target === node.id).map(e => graph.nodes.find(n => n.id === e.source));
      ranks.set(node.id, node.kind === 'gateway' ? 0 : 1 + Math.max(0, ...parents.map(rank)));
    }
    return ranks.get(node.id);
  };
  const blocks = graph.nodes.filter(n => n.kind !== 'internet');
  const last = Math.max(1, ...blocks.map(rank)) + 1;
  ranks.set('internet', last);
  const nodes = graph.nodes.map(node => {
    const at = rank(node);
    const column = graph.nodes.filter(n => rank(n) === at).sort((a, b) => a.y - b.y);
    // Keep the horizontal lane clear for a direct link bypassing this column.
    const bypass = graph.edges.some(e => ranks.get(e.source) < at && ranks.get(e.target) > at);
    const centered = column.indexOf(node) - (column.length - 1) / 2;
    const offset = bypass && column.length % 2 ? centered + (centered < 0 ? -0.75 : 0.75) : centered;
    return { ...node, x: at * 308, y: Math.round(offset * (column.length === 2 ? 204 : 146)) };
  });
  return { ...graph, nodes };
}

export function replaceBlock(graph, node) {
  const exists = graph.nodes.some(n => n.id === node.id);
  const nodes = exists ? graph.nodes.map(n => n.id === node.id ? node : n) : graph.nodes.concat(node);
  return parseGraph({ nodes, edges: graph.edges });
}

export function removeBlock(graph, id) {
  return { nodes: graph.nodes.filter(n => n.id !== id), edges: graph.edges.filter(e => e.target !== id && e.source !== id) };
}

export function saveFile(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// A user's profile may contain secrets. Merge it only in browser memory and
// append after existing rules so the editor cannot preempt existing policies.
export function mergeProfile(profile, routing) {
  if (!Array.isArray(profile?.inbounds) || !Array.isArray(profile.outbounds)
    || (profile.routing !== undefined && (!profile.routing || typeof profile.routing !== 'object' || Array.isArray(profile.routing)))
    || !Array.isArray(profile.routing?.rules ?? []) || profile.routing?.script)
    throw new Error('Нужен профиль JSON с inbounds, outbounds и маршрутизацией без скрипта');
  const rules = profile.routing?.rules ?? [];
  const [inbound] = routing.rules[0].inboundTag;
  if (!profile.inbounds.some(n => n?.tag === inbound)) throw new Error('В профиле нет входа ' + inbound);
  for (const { outboundTag } of routing.rules) {
    if (!profile.outbounds.some(n => n?.tag === outboundTag)) throw new Error('В профиле нет выхода ' + outboundTag);
  }
  if (rules.some(r => !r || typeof r !== 'object' || (r.inboundTag !== undefined && !Array.isArray(r.inboundTag))))
    throw new Error('Проверьте формат правил исходного профиля');
  if (rules.some(r => r.inboundTag?.includes(inbound))) throw new Error('В профиле уже есть правила для этого входа. Сверьте их с экспортом вручную.');
  return { ...profile, routing: { ...profile.routing, rules: [...rules, ...routing.rules] } };
}

// SSH inventory and HAProxy management are separate. A proxy is identified
// here by its monitoring address, never by its CDN deployment credentials.
export function sshTargets(graph, servers) {
  const hosts = new Map();
  for (const node of graph.nodes) {
    const host = node.kind === 'haproxy' ? node.address : node.backend;
    if (!host) continue;
    if (!hosts.has(host)) hosts.set(host, { host, names: [], bind: false,
      server: servers.find(s => s.host.toLowerCase() === host && s.sshPort === 22 && !s.legacy) });
    const target = hosts.get(host);
    target.names.push(node.name);
    if (node.backend) target.bind = true;
  }
  return [...hosts.values()];
}

export function bindSSH(graph, server) {
  return parseGraph({ ...graph, nodes: graph.nodes.map(node => {
    if (!node.backend || node.backend !== server.host.toLowerCase()) return node;
    const { backend, ...rest } = node;
    return { ...rest, servers: [server.id] };
  }) });
}
