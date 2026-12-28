import { listenersByPort } from '../shared/flow-servers.js';
import { emptyGraph, kinds, fixed, exit, newBlock, parseGraph } from '../shared/flow.js';

// Keep legacy exits readable in saved diagrams, but exclude them from new blocks.
export const paletteKinds = Object.keys(kinds).filter(kind => !fixed(kind) && !exit(kind) && !['panel', 'dns'].includes(kind));

export const link = (source, target) => ({ source, target, priority: 0, conditions: [] });

export function sampleGraph() {
  const graph = emptyGraph();
  const add = (kind, id, name, params) => graph.nodes.push({ ...newBlock(kind, id, 0, 0), name, ...params });
  add('remna', 'entry-a', 'Remnawave Node 01', { servers: ['sample-a'], inbound: 'entry-01' });
  add('remna', 'entry-b', 'Remnawave Node 02', { servers: ['sample-b'], inbound: 'entry-02' });
  add('block', 'ads', 'Блокировка рекламы', {});
  add('remna', 'transit', 'Remnawave Node 03', { inbound: 'transit-in', servers: ['sample-c'] });
  for (const suffix of ['a', 'b']) {
    const entry = 'entry-' + suffix;
    graph.edges.push(link('gateway', entry), link(entry, 'transit'),
      { source: entry, target: 'ads', priority: 100, conditions: [{ type: 'geosite', values: ['category-ads-all'] }] });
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

export function proxyInputs(graph, target) {
  return [...listenersByPort(graph, target).values()].filter(service => service?.kind === 'remna');
}

export function replaceBlock(graph, node) {
  const exists = graph.nodes.some(n => n.id === node.id);
  const nodes = exists ? graph.nodes.map(n => n.id === node.id ? node : n) : graph.nodes.concat(node);
  let edges = !exists && exit(node.kind) ? graph.edges.concat(link(node.id, 'internet')) : graph.edges;
  // A proxy route is stored by port. Follow only an unambiguous existing listener.
  if (node.parent && node.kind === 'remna') {
    const previous = proxyInputs(graph, node.parent).find(service => service.id === node.id);
    if (previous && previous.port !== node.port) {
      const proxies = new Set(nodes.filter(n => n.kind === 'haproxy').map(n => n.id));
      const attached = e => e.target === node.parent && e.port === previous.port && proxies.has(e.source);
      if (edges.some(attached) && nodes.some(n => n.id !== node.id && n.parent === node.parent && n.port === node.port))
        throw new Error('Порт занят другим приложением. Для связи HAProxy нужен отдельный порт.');
      edges = edges.map(e => attached(e) ? { ...e, port: node.port } : e);
    }
  }
  return parseGraph({ ...graph, nodes, edges });
}

export function removalMessage(graph, node) {
  if (!node.parent) return 'Убрать блок и все его связи со схемы? Сервер останется в реестре.';
  const name = id => graph.nodes.find(n => n.id === id).name;
  const links = graph.edges.filter(e => e.source === node.id || e.target === node.id)
    .map(e => name(e.source) + ' → ' + name(e.target));
  const messages = ['Убрать «' + name(node.id) + '» из «' + name(node.parent) + '» на схеме?'];
  if (links.length) messages.push('Также удалятся связи (' + links.length + ') — ' + links.slice(0, 5).join(', ') + (links.length > 5 ? '…' : '.'));
  if (graph.edges.some(e => e.target === node.parent && e.port === node.port))
    messages.push('Проверьте оставшиеся подключения к порту ' + node.port + ' сервера.');
  messages.push('На самом сервере приложение останется.');
  return messages.join(' ');
}

export function removeBlock(graph, id) {
  return { ...graph, nodes: graph.nodes.filter(n => n.id !== id), edges: graph.edges.filter(e => e.target !== id && e.source !== id) };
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

// Update legacy defaults on load without rewriting the saved diagram.
export function withCurrentNames(graph) {
  const nodes = graph.nodes.map(node => node.kind === 'gateway' && node.name === 'Balanced Gateway'
    ? { ...node, name: kinds.gateway } : node);
  return { ...graph, nodes };
}
