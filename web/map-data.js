export function isVpnNode(server) {
  return Boolean(server.managed?.some(node => node.kind === 'remna')
    || server.facts?.services?.some(name => name === 'Remnanode' || name === 'Xray'));
}

export function statusOf(server, metrics = server.facts?.resources) {
  const nodes = server.managed || [];
  if (server.error || nodes.some(node => node.health?.state === 'offline')) return 'offline';
  if (nodes.some(node => ['creating', 'queued', 'provisioning', 'installing', 'pending', 'switching', 'deleting'].includes(node.status)))
    return 'working';
  if (nodes.some(node => node.health?.state === 'error' || ['error', 'provision_failed', 'delete_failed', 'awaiting_dns'].includes(node.status)))
    return 'warning';
  if (metrics?.cpuLoad >= 90 || (metrics?.total > 0 && metrics.available != null && metrics.available <= metrics.total * 0.1))
    return 'warning';
  if (server.checked || metrics?.cpuLoad != null || metrics?.uptimeSeconds != null
      || nodes.some(node => node.health?.state === 'online')) return 'online';
  return 'unknown';
}

const hostname = value => value?.toLowerCase().replace(/\.$/, '');

// Edges mean configured forwarding, never measured peer-to-peer traffic. The
// VPN layer identifies destinations by role; a role alone cannot create an edge.
export function buildRoutes(servers, cdn) {
  const hosts = new Map();
  function register(host, server) {
    const key = hostname(host);
    if (!key) return;
    // Shared IPs (e.g. distinct SSH ports) and shared domains are ambiguous.
    if (hosts.has(key) && hosts.get(key) !== server) hosts.set(key, null);
    else hosts.set(key, server);
  }
  for (const server of servers) {
    register(server.host, server);
    for (const site of server.facts?.sites || []) {
      if (site.dns === true) register(site.domain, server);
    }
  }

  const nodes = new Map(cdn?.nodes?.map(node => [node.id, node]));
  const routes = [];
  for (const server of servers) {
    const seen = new Set();
    function link(target, kind) {
      const host = hostname(target?.split(':')[0]);
      if (!host || host === 'localhost' || host.startsWith('127.') || host === '0.0.0.0') return;
      const peer = hosts.get(host);
      if (!peer || peer === server || seen.has(peer.id)) return;
      seen.add(peer.id);
      routes.push({ from: server.id, to: peer.id, kind, vpn: isVpnNode(peer) });
    }
    for (const signal of server.facts?.signals || []) {
      const [proxy, mode, , target] = signal.split(' ');
      if (proxy === 'HAProxy' && mode === 'sni') link(target, 'HAProxy');
    }
    for (const site of server.facts?.sites || []) {
      for (const rule of site.rules || []) {
        if (rule.action === 'Прокси' || rule.action === 'FastCGI') link(rule.target, site.kind);
      }
    }
    for (const managed of server.managed || []) {
      if (managed.kind !== 'cdn') continue;
      const node = nodes.get(managed.nodeId);
      // A saved route table can still be waiting to reach this specific edge.
      if (!node?.enabled || node.containers?.haproxy === false || !node.appliedRevision || !Number.isInteger(cdn.revision)
          || node.appliedRevision !== node.revision || node.appliedRoutes !== cdn.revision) continue;
      for (const route of cdn.routes || []) link(route.target, 'CDN');
    }
  }
  return routes;
}

// Demo data stays separate from inventory and uses documentation-only addresses.
const examples = [
  ['fra', 'edge-de-01', 'Франкфурт', 'DE', 50.11, 8.68, ['HAProxy', 'Caddy']],
  ['hel', 'vpn-fi-01', 'Хельсинки', 'FI', 60.17, 24.94, ['Remnanode', 'Xray', 'Nginx']],
  ['ala', 'vpn-kz-01', 'Алматы', 'KZ', 43.24, 76.89, ['Remnanode', 'Xray']],
  ['lis', 'edge-pt-01', 'Лиссабон', 'PT', 38.72, -9.14, ['HAProxy', 'Caddy']],
  ['dxb', 'edge-ae-01', 'Дубай', 'AE', 25.20, 55.27, ['Nginx']],
  ['svx', 'vpn-ru-01', 'Екатеринбург', 'RU', 56.84, 60.61, ['Remnanode', 'Xray']],
];

export const demoLocations = Object.fromEntries(examples.map(([key, , city, country, lat, lon]) =>
  ['demo-' + key, { city, country, lat, lon }]));

export const demoServers = examples.map(([key, name, , , , , services], i) => ({
  id: 'demo-' + key, name, demo: true, host: '192.0.2.' + (i + 10), sshPort: 22,
  facts: { services, os: 'Ubuntu 24.04', resources: demoMetrics('demo-' + key, 0) },
}));

export const demoRoutes = [
  ['fra', 'hel', 'HAProxy'], ['fra', 'ala', 'HAProxy'], ['fra', 'svx', 'HAProxy'],
  ['fra', 'dxb', 'CDN'], ['lis', 'fra', 'CDN'], ['lis', 'hel', 'HAProxy'],
  ['dxb', 'ala', 'Nginx'], ['hel', 'svx', 'Nginx'],
].map(([from, to, kind]) => ({
  from: 'demo-' + from, to: 'demo-' + to, kind,
  vpn: isVpnNode(demoServers.find(server => server.id === 'demo-' + to)),
}));

export function demoMetrics(id, timeMs = Date.now()) {
  const index = examples.findIndex(([key]) => 'demo-' + key === id);
  if (index < 0) return null;
  const t = timeMs / 1000 + index * 17;
  const wave = period => (Math.sin(t / period) + Math.sin(t / (period * 0.37))) / 2;
  const total = (index % 2 ? 4 : 8) * 1048576;
  return {
    cpuLoad: Math.round(index === 5 ? 94 + 4 * wave(4) : 24 + index * 8 + 14 * wave(4)),
    sampledAt: timeMs, total, available: Math.round(total * (0.39 + 0.1 * wave(11))),
    disks: [['/', 80 * 1048576, (23 + index * 5) * 1048576]],
    rxBps: Math.round((128 + 42 * wave(7) + 24 * wave(1.2)) * 125000),
    txBps: Math.round((42 + 18 * wave(5) + 9 * wave(0.8)) * 125000),
    uptimeSeconds: (16 + index * 3) * 86400 + Math.floor(timeMs / 1000) % 86400,
    sshMs: Math.round(25 + index * 7 + 4 * wave(2)),
  };
}
