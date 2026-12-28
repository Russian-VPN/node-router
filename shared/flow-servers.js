// Server boxes are layout and inventory references. Only service routes enter
// the Xray and HAProxy plans. Never trust a visual flag supplied by a client.
export const services = ['haproxy', 'remna', 'web', 'panel'];
export const decorative = n => n?.kind === 'web' || n?.kind === 'panel';
export const localLink = (a, b) => !!a?.parent && a.parent === b?.parent;
export const visualLink = (a, b) => localLink(a, b) || decorative(a) || decorative(b);
export const members = (graph, id) => graph.nodes.filter(n => n.parent === id);

// Server labels are derived from inventory. A rename must not edit the draft
// or make undo restore an obsolete label. Services keep their own names.
export function withServerNames(graph, servers) {
  const names = new Map(servers.map(s => [s.id, s.name || s.host]));
  const nodes = graph.nodes.map(node => {
    if (node.kind !== 'server') return node;
    const name = names.get(node.serverId) || 'Сервер · ' + node.serverId;
    return node.name === name ? node : { ...node, name };
  });
  return { ...graph, nodes };
}

// A duplicate port has no unambiguous destination. The canvas and routing
// preview must agree on the listener, including wildcard client connections.
export function listenersByPort(graph, boxId) {
  const ports = new Map();
  for (const service of members(graph, boxId))
    ports.set(service.port, ports.has(service.port) ? null : service);
  return ports;
}

export function requestedPorts(graph, edge, from, listeners) {
  const incoming = from.kind === 'dns' ? graph.edges.filter(e => e.target === from.id).map(e => e.port)
    : edge.port ? [edge.port] : (edge.endpoints || []).map(e => e.port);
  return incoming.length ? new Set(incoming) : listeners.keys();
}

export function serviceGraph(graph, servers) {
  const index = new Map(graph.nodes.map(n => [n.id, n]));
  const registry = new Map(servers.map(s => [s.id, s]));
  const issues = [], edges = [];
  const problem = (n, message) => issues.push({ id: n.id, message: n.name + ' · ' + message });
  const nodes = graph.nodes.filter(n => n.kind !== 'server' && !decorative(n));
  const listeners = new Map();
  for (const box of graph.nodes.filter(n => n.kind === 'server')) {
    if (!registry.has(box.serverId)) problem(box, 'сервер отсутствует в реестре');
    const ports = listenersByPort(graph, box.id);
    listeners.set(box.id, ports);
    for (const [port, service] of ports)
      if (!service) problem(box, 'несколько приложений на порту ' + port);
  }
  for (const edge of graph.edges) {
    const from = index.get(edge.source), to = index.get(edge.target);
    if (visualLink(from, to)) continue;
    const proxy = from.kind === 'haproxy';
    const viaDns = proxy && to.kind === 'dns';
    const destination = viaDns ? index.get(graph.edges.find(e => e.source === to.id)?.target) : to;
    if (viaDns && destination?.kind !== 'server') {
      problem(to, 'укажите сервер назначения для HAProxy');
      continue;
    }
    if (destination.kind !== 'server') {
      edges.push(edge);
      continue;
    }
    const box = destination;
    const ports = listeners.get(box.id);
    for (const port of requestedPorts(graph, edge, from, ports)) {
      const child = ports.get(port);
      if (!child) {
        if (!ports.has(port)) problem(box, 'нет приложения на порту ' + port);
        continue;
      }
      if (decorative(child)) {
        if (proxy) problem(box, 'на порту ' + port + ' нет входа Xray');
        continue;
      }
      if (proxy && (child.kind !== 'remna' || child.parent === from.parent)) {
        problem(from, 'выберите вход Xray на другом сервере');
        continue;
      }
      if (from.servers && child.kind !== 'remna') {
        problem(from, 'выберите порт Remnawave Node');
        continue;
      }
      edges.push({ ...edge, target: child.id,
        ...(edge.endpoints && { endpoints: edge.endpoints.filter(a => a.port === port) }),
        ...(viaDns ? { domain: to.domain } : {}) });
    }
    // DNS is a dependency, never an extra Xray or HAProxy hop.
    if (viaDns) edges.push({ ...edge, dependency: true });
  }
  // A return path can be hidden behind a server boundary in the saved graph.
  const seen = new Set(), pending = new Set();
  function visit(id) {
    if (pending.has(id)) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    pending.add(id);
    const cycle = edges.some(e => e.source === id && !e.dependency && visit(e.target));
    pending.delete(id);
    return cycle;
  }
  const root = nodes.find(n => visit(n.id));
  if (root) problem(root, 'маршрут между сервисами образует цикл');
  return { nodes, edges, issues };
}
