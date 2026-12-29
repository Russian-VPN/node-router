import { arrangeServers } from './flow-servers.js';
import { listenersByPort } from '../shared/flow-servers.js';
import { emptyGraph, kinds, fixed, newBlock, parseGraph } from '../shared/flow.js';

export const paletteKinds = Object.keys(kinds).filter(kind => !fixed(kind) && kind !== 'panel');

export const link = (source, target) => ({ source, target, priority: 0, conditions: [] });

export function sampleGraph() {
  const graph = emptyGraph();
  for (const [i, server] of sampleServers.entries()) {
    const id = ['entry-a', 'entry-b', 'transit'][i];
    graph.nodes.push({ ...newBlock('server', server.id, i * 400, 0), serverId: server.id },
      { ...newBlock('remna', id, 38, 96), parent: server.id, inbound: i === 2 ? 'transit-in' : 'entry-0' + (i + 1) });
    if (i < 2) graph.edges.push(link('gateway', server.id), { ...link(id, 'sample-c'), port: 443 },
      { ...link(id, 'ads'), priority: 100, conditions: [{ type: 'geosite', values: ['category-ads-all'] }] });
  }
  graph.nodes.push({ ...newBlock('block', 'ads', 0, 0), name: 'Блокировка рекламы' });
  graph.edges.push(link('transit', 'internet'));
  return arrangeServers(graph);
}

export const sampleServers = ['a', 'b', 'c'].map((id, i) => ({
  id: 'sample-' + id, name: 'nl-amsterdam-0' + [5, 4, 1][i], host: '192.0.2.' + (10 + i),
}));

export function proxyInputs(graph, target) {
  return [...listenersByPort(graph, target).values()].filter(service => service?.kind === 'remna');
}

export function replaceBlock(graph, node) {
  const exists = graph.nodes.some(n => n.id === node.id);
  const nodes = exists ? graph.nodes.map(n => n.id === node.id ? node : n) : graph.nodes.concat(node);
  let edges = graph.edges;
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
  const name = id => {
    const item = graph.nodes.find(n => n.id === id);
    return item.name || kinds[item.kind];
  };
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
