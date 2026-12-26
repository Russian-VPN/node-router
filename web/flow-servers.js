import { members } from '../shared/flow-servers.js';
import { newBlock, parseGraph, router } from '../shared/flow.js';

export const width = 348;
export const height = (box, count) => box.collapsed ? 80 : 130 + count * 90;

export function inside(graph, point) {
  return graph.nodes.find(box => box.kind === 'server' && point.x >= box.x && point.x <= box.x + width &&
    point.y >= box.y && point.y <= box.y + height(box, members(graph, box.id).length));
}

export function serviceBlock(graph, box, kind) {
  const block = newBlock(kind, crypto.randomUUID(), 0, 0);
  block.parent = box.id;
  const used = members(graph, box.id);
  if (kind === 'haproxy') block.port = 443;
  if (router(kind)) {
    block.servers = [box.serverId];
    block.name = kind === 'entry' ? 'Xray' : 'Xray · транзит';
    if (used.some(n => n.port === 443)) block.port = 9000;
  }
  while (used.some(n => n.port === block.port) && block.port < 65535) block.port++;
  const count = used.filter(n => n.kind === kind).length;
  if (count) {
    block.name += ' ' + (count + 1);
    if (block.inbound) block.inbound += '-' + (count + 1);
  }
  return block;
}

export function removeServer(graph, id) {
  const ids = new Set([id, ...members(graph, id).map(n => n.id)]);
  return parseGraph({ nodes: graph.nodes.filter(n => !ids.has(n.id)),
    edges: graph.edges.filter(e => !ids.has(e.source) && !ids.has(e.target)) });
}

// Rank whole servers, not their children. Opposite routes on different
// ports can form a loop between boxes, so use a bounded breadth-first walk.
export function arrangeServers(graph) {
  const roots = graph.nodes.filter(n => !n.parent);
  const owner = new Map(graph.nodes.map(n => [n.id, n.parent || n.id]));
  const ranks = new Map([['gateway', 0]]);
  for (const [id, rank] of ranks) {
    for (const e of graph.edges) {
      const target = owner.get(e.target);
      if (owner.get(e.source) === id && !ranks.has(target)) ranks.set(target, rank + 1);
    }
  }
  ranks.set('internet', 1 + Math.max(1, ...ranks.values()));
  const size = n => n.kind === 'server' ? height(n, members(graph, n.id).length) : 74;
  const rank = n => ranks.get(n.id) ?? 1;
  const offsets = [0];
  for (let i = 0; i < ranks.get('internet'); i++) {
    const column = roots.filter(n => rank(n) === i);
    const wide = column.some(n => n.kind === 'server');
    const labels = graph.edges.some(e => e.sni && column.some(n => n.id === owner.get(e.source)));
    offsets.push(offsets[i] + (wide ? width : 218) + (labels ? 188 : 74));
  }
  return { ...graph, nodes: graph.nodes.map(n => {
    if (n.parent) return n;
    const column = roots.filter(other => rank(other) === rank(n));
    const total = list => list.reduce((sum, item) => sum + size(item) + 60, 0);
    return { ...n, x: offsets[rank(n)], y: Math.round(total(column.slice(0, column.indexOf(n))) - total(column) / 2) };
  }) };
}

// Make room below a growing server without resetting the user's layout.
export function makeRoom(graph, id) {
  const box = graph.nodes.find(n => n.id === id);
  if (!box || box.collapsed) return graph;
  const size = n => n.kind === 'server' ? height(n, members(graph, n.id).length) : 74;
  let bottom = box.y + size(box) + 24;
  const moved = new Map();
  for (const n of graph.nodes.filter(n => !n.parent && n !== box && n.y >= box.y &&
    n.x < box.x + width && n.x + (n.kind === 'server' ? width : 218) > box.x).sort((a,b) => a.y - b.y)) {
    if (n.y >= bottom) break;
    moved.set(n.id, bottom);
    bottom += size(n) + 24;
  }
  return { ...graph, nodes: graph.nodes.map(n => moved.has(n.id) ? { ...n, y: moved.get(n.id) } : n) };
}

// Only reuse explicit single-server assignments or a unique proxy address.
// This runs on request. It does not query machines or install services.
export function groupAssigned(graph, servers) {
  const boxes = [], owner = new Map();
  for (const node of graph.nodes) {
    if (node.parent) continue;
    const matches = servers.filter(s => node.servers?.length === 1 ? s.id === node.servers[0]
      : node.kind === 'haproxy' && node.address && s.host.toLowerCase() === node.address.toLowerCase());
    if (matches.length !== 1) continue;
    const server = matches[0];
    let box = [...graph.nodes, ...boxes].find(n => n.serverId === server.id);
    if (!box) {
      box = { ...newBlock('server', crypto.randomUUID(), node.x, node.y), serverId: server.id,
        name: (server.name || server.host).slice(0,64) };
      boxes.push(box);
    }
    owner.set(node.id, box.id);
  }
  if (!owner.size) throw new Error('Нет однозначных привязок. Проверьте адрес HAProxy и выбранные серверы нод.');
  const nodes = graph.nodes.map(n => owner.has(n.id) ? { ...n, parent: owner.get(n.id),
    ...(n.kind === 'haproxy' ? { port: 443 } : {}) } : n).concat(boxes);
  const edges = graph.edges.map(edge => {
    const box = owner.get(edge.target);
    const from = nodes.find(n => n.id === edge.source);
    const to = nodes.find(n => n.id === edge.target);
    if (!box || box === from.parent) return edge;
    const route = { ...edge, target: box };
    if (from.kind === 'haproxy' || router(from.kind)) route.port = to.port;
    if (from.kind === 'haproxy') route.sni = to.sni;
    return route;
  });
  return arrangeServers(parseGraph({ nodes, edges }));
}
