import { dnsName, dnsIp, dnsStatus } from './flow-dns.js';

export function parseDomains(rows) {
  if (!Array.isArray(rows) || rows.length > 500) throw new Error('В списке допустимо до 500 доменов');
  const seen = new Set();
  return rows.map(item => {
    const domain = dnsName(item?.domain);
    const ip = dnsIp(item?.ip);
    if (!domain) throw new Error('Укажите домен без протокола и порта');
    if (item.ip !== '' && !ip) throw new Error('Проверьте ожидаемый IPv4 или IPv6');
    if (seen.has(domain)) throw new Error('Домен уже добавлен');
    seen.add(domain);
    return { domain, ip };
  });
}

// A hostname is the key. SNI is a match condition, never a DNS reference.
export function edgeHosts(edge) {
  return edge.domain ? [edge.domain] : (edge.endpoints || []).map(a => a.host);
}

export function domainList(graph) {
  const rows = new Map((graph.domains || []).map(n => [n.domain, n]));
  for (const edge of graph.edges) for (const host of edgeHosts(edge)) {
    if (dnsName(host) && !rows.has(host)) rows.set(host, { domain: host, ip: '' });
  }
  return [...rows.values()];
}

export function changeDomain(graph, previous, value) {
  const rows = domainList(graph).filter(n => n.domain !== previous);
  if (!value && graph.edges.some(e => edgeHosts(e).includes(previous)))
    throw new Error('Домен используется в Flow Studio. Сначала измените адрес на связях.');
  const domains = parseDomains(value ? [...rows, value] : rows);
  const name = domains.at(-1)?.domain;
  if (!previous || !value || previous === name) return { ...graph, domains };
  const edges = graph.edges.map(edge => {
    if (edge.domain === previous) return { ...edge, domain: name };
    if (!edge.endpoints) return edge;
    return { ...edge, endpoints: edge.endpoints.map(a => a.host === previous ? { ...a, host: name } : a) };
  });
  return { ...graph, domains, edges };
}

// Collapse complete DNS paths into direct connections. Keep ambiguous
// legacy branches editable instead of silently dropping or inventing routes.
export function migrateDns(graph) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const domains = new Map((graph.domains || []).map(d => [d.domain, d]));
  let edges = graph.edges;
  for (const dns of graph.nodes.filter(n => n.kind === 'dns')) {
    const existing = domains.get(dns.domain);
    if (!existing?.ip) domains.set(dns.domain, { domain: dns.domain, ip: dns.ip || '' });
    if (existing?.ip && dns.ip && existing.ip !== dns.ip) continue;
    const incoming = edges.filter(e => e.target === dns.id);
    const outgoing = edges.filter(e => e.source === dns.id);
    if (!incoming.length && !outgoing.length) { nodes.delete(dns.id); continue; }
    if (!incoming.length || outgoing.length !== 1) continue;
    const target = outgoing[0].target;
    const next = edges.filter(e => e.target !== dns.id && e.source !== dns.id);
    const ok = incoming.every(e => {
      const kind = nodes.get(e.source)?.kind;
      const index = next.findIndex(item => item.source === e.source && item.target === target);
      if (kind === 'gateway') {
        const endpoint = { host: dns.domain, port: e.port };
        if (index < 0) next.push({ ...outgoing[0], source: e.source, endpoints: [endpoint] });
        else {
          const direct = next[index];
          if (!direct.endpoints?.length || direct.endpoints.length >= 80) return false;
          if (!direct.endpoints.some(a => a.host === endpoint.host && a.port === endpoint.port))
            next[index] = { ...direct, endpoints: direct.endpoints.concat(endpoint) };
        }
      } else if (kind === 'haproxy' && nodes.get(target)?.kind === 'server' && index < 0) {
        next.push({ ...e, target, domain: dns.domain });
      } else return false;
      return true;
    });
    if (ok) { nodes.delete(dns.id); edges = next; }
  }
  return { ...graph, nodes: [...nodes.values()], edges, ...(domains.size && { domains: [...domains.values()] }) };
}

export function targetHost(graph, servers, target) {
  const n = graph.nodes.find(item => item.id === target);
  const id = n?.serverId || (n?.servers?.length === 1 && n.servers[0]);
  return servers.find(s => s.id === id)?.host || n?.backend || n?.address || '';
}

export function domainChecks(graph, servers, results) {
  const entries = new Map(domainList(graph).map(d => [d.domain, { ...d, targets: new Set(), edges: [] }]));
  for (const edge of graph.edges) for (const host of new Set(edgeHosts(edge))) {
    const row = entries.get(host);
    if (!row) continue;
    row.edges.push(edge);
    const ip = dnsIp(targetHost(graph, servers, edge.target));
    if (ip) row.targets.add(ip);
  }
  return [...entries.values()].map(row => {
    const records = results[row.domain];
    const ips = [...new Set([row.ip, ...row.targets].filter(Boolean))];
    const ip = row.ip || ips[0] || '';
    const status = ips.map(addr => dnsStatus(addr, records)).find(([color]) => color === 'fb-warn') || dnsStatus(ip, records);
    return { ...row, expected: ips, records, status };
  });
}

export function edgeLabel(edge, checks, serverHost = '', unresolved = false) {
  const hosts = edgeHosts(edge);
  const serverIp = dnsIp(serverHost);
  const states = checks.filter(row => hosts.includes(row.domain)).map(row => {
    if (!serverIp) return row.status[0];
    const serverStatus = dnsStatus(serverIp, row.records)[0];
    return row.ip && dnsStatus(row.ip, row.records)[0] === 'fb-warn' ? 'fb-warn' : serverStatus;
  });
  if (serverIp && hosts.some(host => dnsIp(host) && dnsIp(host) !== serverIp)) states.push('fb-warn');
  if (unresolved) states.push('fb-warn');
  const status = ['bad', 'fb-warn', 'idle', 'good'].find(s => states.includes(s));
  const address = edge.endpoints?.[0];
  const host = address?.host || edge.domain || '';
  const port = address?.port || edge.port;
  const extra = edge.endpoints?.length > 1 ? ' +' + (edge.endpoints.length - 1) : '';
  const endpoint = (host.includes(':') ? '[' + host + ']' : host) + (port ? ':' + port : '') + extra;
  const sni = !host && edge.sni ? 'SNI ' + edge.sni + ' → ' : '';
  const prefix = { bad: '✕ ', 'fb-warn': '⚠ ', good: '✓ ', idle: '' }[status] || '';
  return { status, text: prefix + sni + (endpoint || (unresolved ? 'Проверьте порт' : '')) };
}
