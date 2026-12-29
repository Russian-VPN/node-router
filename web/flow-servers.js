import { listenersByPort, members, requestedPorts } from '../shared/flow-servers.js';
import { newBlock, parseGraph, router } from '../shared/flow.js';

const card = { width: 218, height: 74 };
const left = 28, top = 96, footer = 68;
const column = 310, row = 124;
const compactWidth = 348, fullWidth = 604;

// Expand only the displayed paths. All branches edit the same saved
// server connection, even when each branch has its own address label.
export function visibleConnections(graph) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const visible = n => nodes.get(n.parent)?.collapsed ? n.parent : n.id;
  const expanded = new Map(graph.nodes.filter(n => n.kind === 'server' && !n.collapsed)
    .map(n => [n.id, listenersByPort(graph, n.id)]));
  const paths = graph.edges.flatMap(edge => {
    const from = nodes.get(edge.source);
    const source = visible(from);
    const target = visible(nodes.get(edge.target));
    if (source === target) return [];
    const listeners = expanded.get(edge.target);
    if (!listeners) return [{ edge, source, target }];
    const destination = port => listeners.get(port)?.id || target;
    const targets = new Set();
    for (const port of requestedPorts(edge, listeners)) targets.add(destination(port));
    if (!targets.size) return [{ edge, source, target }];
    return [...targets].map(id => ({
      edge, source, target: id, unresolved: id === target,
      endpoints: edge.endpoints?.filter(a => destination(a.port) === id),
    }));
  });
  // Routes sharing a visible line are selectable in the same editor.
  const routes = new Map();
  return paths.filter(path => {
    if (!path.edge.sni) return true;
    const key = path.edge.source + ':' + path.edge.target + ':' + path.target;
    const first = routes.get(key);
    if (first) {
      first.routeCount++;
      return false;
    }
    path.routeCount = 1;
    routes.set(key, path);
    return true;
  });
}

// Keep coordinates local to the VPS. The header, footer and connection
// handles stay accessible even when a service is dragged to an edge.
export function serverSize(box, items) {
  if (box.collapsed) return { width: compactWidth, height: 80 };
  if (!items.length) return { width: compactWidth, height: 134 };
  const wide = items.length > 1 || items.some(n => n.x + card.width + left > compactWidth);
  const bottom = Math.max(...items.map(n => n.y + card.height + footer));
  return { width: wide ? fullWidth : compactWidth,
    height: Math.max(bottom, wide ? 376 + Math.max(0, Math.ceil(items.length / 2) - 2) * row : 290) };
}

export function serviceExtent(box, items) {
  const { width, height } = serverSize({ ...box, collapsed: false }, items);
  return [[left, top], [width - left, height - footer]];
}

function freePosition(items, preferred) {
  const free = ({ x, y }) => items.every(n =>
    Math.abs(n.x - x) >= card.width + 24 || Math.abs(n.y - y) >= card.height + 32);
  if (preferred && free(preferred)) return preferred;
  for (let slot = 0; ; slot++) {
    const point = { x: 38 + slot % 2 * column, y: top + Math.floor(slot / 2) * row };
    if (free(point)) return point;
  }
}

// Group newly assigned services without moving already placed siblings.
export function positionServices(graph) {
  const placed = graph.nodes.filter(n => n.parent && n.positioned && n.x >= left &&
    n.x <= fullWidth - left - card.width && n.y >= top && n.y <= 20000);
  const nodes = graph.nodes.map(n => {
    if (!n.parent || placed.includes(n)) return n;
    const next = { ...n, ...freePosition(placed.filter(item => item.parent === n.parent)), positioned: true };
    placed.push(next);
    return next;
  });
  return { ...graph, nodes };
}

export function inside(graph, point, raised) {
  const contains = box => {
    if (box.kind !== 'server') return false;
    const { width, height } = serverSize(box, members(graph, box.id));
    return point.x >= box.x && point.x <= box.x + width && point.y >= box.y && point.y <= box.y + height;
  };
  return graph.nodes.find(n => n.id === raised && contains(n)) || graph.nodes.find(contains);
}

export function serviceBlock(graph, box, kind, point) {
  const block = newBlock(kind, crypto.randomUUID(), 0, 0);
  block.parent = box.id;
  const used = members(graph, box.id);
  let preferred;
  if (point && !box.collapsed && used.length) {
    const { width, height } = serverSize(box, used);
    preferred = {
      x: Math.max(left, Math.min(width - left - card.width, Math.round(point.x - box.x - card.width / 2))),
      y: Math.max(top, Math.min(height - footer - card.height, Math.round(point.y - box.y - card.height / 2))),
    };
  }
  Object.assign(block, freePosition(used, preferred), { positioned: true });
  if (kind === 'haproxy') block.port = 443;
  if (router(kind)) {
    block.servers = [box.serverId];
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
  return parseGraph({ ...graph, nodes: graph.nodes.filter(n => !ids.has(n.id)),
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
  const size = n => n.kind === 'server' ? serverSize(n, members(graph, n.id)) : card;
  const rank = n => ranks.get(n.id) ?? 1;
  const offsets = [0];
  for (let i = 0; i < ranks.get('internet'); i++) {
    const column = roots.filter(n => rank(n) === i);
    const width = Math.max(card.width, ...column.map(n => size(n).width));
    const labels = graph.edges.filter(e => column.some(n => n.id === owner.get(e.source)));
    const gap = Math.max(74, ...labels.map(e => {
      const host = e.domain || e.endpoints?.[0]?.host || '';
      const length = host.length || (e.sni ? e.sni.length + 6 : 0);
      return length ? Math.min(530, length * 8 + 84) : 74;
    }));
    offsets.push(offsets[i] + width + gap);
  }
  return { ...graph, nodes: graph.nodes.map(n => {
    if (n.parent) return n;
    const column = roots.filter(other => rank(other) === rank(n));
    const total = list => list.reduce((sum, item) => sum + size(item).height + 60, 0);
    return { ...n, x: offsets[rank(n)], y: Math.round(total(column.slice(0, column.indexOf(n))) - total(column) / 2) };
  }) };
}

// Expanding a server only changes its own bounds.
export function setCollapsed(graph, id, collapsed) {
  return { ...graph, nodes: graph.nodes.map(n => n.id === id ? { ...n, collapsed } : n) };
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
      box = { ...newBlock('server', crypto.randomUUID(), node.x, node.y), serverId: server.id };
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
    if (from.kind === 'haproxy' || from.kind === 'cdn' || router(from.kind)) route.port = to.port;
    if (from.kind === 'haproxy') route.sni = to.sni;
    return route;
  });
  return arrangeServers(positionServices(parseGraph({ ...graph, nodes, edges })));
}
