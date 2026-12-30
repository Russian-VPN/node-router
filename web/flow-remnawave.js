import { dnsIp, dnsName } from '../shared/flow-dns.js';
import { listenersByPort } from '../shared/flow-servers.js';

const normalized = value => dnsIp(value) || dnsName(value) || value?.toLowerCase();

// A saved choice is authoritative. Never silently switch nodes if it disappears.
export function matches(node, host, remnaId) {
  if (remnaId) return node.uuid === remnaId;
  const address = normalized(host);
  return [node.address, ...node.ips, ...(node.aliases || [])].some(value => normalized(value) === address);
}

export function binding(panel, host, tag, remnaId) {
  const found = panel.nodes.filter(n => matches(n, host, remnaId));
  if (found.length !== 1) return {};
  const node = found[0];
  const profile = panel.profiles.find(p => p.uuid === node.profileId);
  const inbounds = (profile?.inbounds || []).filter(i => node.inbounds.some(a => a.uuid === i.uuid));
  const inbound = inbounds.find(i => i.tag === tag);
  return { node, profile, inbounds, inbound, active: !!inbound };
}

export function blockBinding(panel, graph, block, servers) {
  const box = graph.nodes.find(n => n.id === block.parent);
  const host = servers.find(s => s.id === box?.serverId)?.host;
  return host ? binding(panel, block.remnaAddress || host, block.inbound, block.remnaId) : {};
}

export function hostsFor(panel, profile, inbound) {
  if (!profile || !inbound) return [];
  return panel.hosts.filter(h => h.profileId === profile.uuid && h.inboundId === inbound.uuid);
}

export function selectedHost(hosts, block) {
  const matches = hosts.filter(h => h.address.toLowerCase() === block.host?.toLowerCase() && h.port === block.port);
  return matches.length === 1 ? matches[0] : null;
}

export function internetExits(panel, graph, source, servers) {
  if (!panel) return null;
  const { profile } = blockBinding(panel, graph, source, servers);
  if (!profile) return null;
  const tags = profile.outbounds;
  const direct = tags.filter(tag => tag.toLowerCase() === 'direct');
  return { tags, preferred: tags.includes('direct') ? 'direct' : direct.length === 1 ? direct[0] : '' };
}

export function hostsForProxy(panel, graph, block, servers) {
  const found = new Set();
  for (const edge of graph.edges.filter(e => e.source === block.id)) {
    if (!edge.sni) continue;
    const input = listenersByPort(graph, edge.target).get(edge.port);
    if (input?.kind !== 'remna') continue;
    const { profile, inbound } = blockBinding(panel, graph, input, servers);
    for (const host of hostsFor(panel, profile, inbound))
      if (host.sni.toLowerCase() === edge.sni.toLowerCase()) found.add(host);
  }
  return [...found];
}

// A route to a VPS selects its receiving service by port.
export function incomingLinks(graph, block) {
  return graph.edges.filter(e => e.target === block.id ||
    (block.parent && e.target === block.parent && (e.port === block.port || e.endpoints?.some(a => a.port === block.port))));
}

export function sourceProfiles(panel, graph, block, servers) {
  const profiles = new Map();
  for (const edge of incomingLinks(graph, block)) {
    const source = graph.nodes.find(n => n.id === edge.source);
    if (source?.kind !== 'remna' || source.parent === block.parent) continue;
    const { profile } = blockBinding(panel, graph, source, servers);
    if (profile) profiles.set(profile.uuid, profile);
  }
  return [...profiles.values()];
}
