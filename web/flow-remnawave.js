import { listenersByPort } from '../shared/flow-servers.js';

// Resolve only unambiguous inventory bindings. A shared profile or the name
// of a block alone never identifies a server or authorizes a panel change.
export function matches(node, host) {
  return [node.address, ...node.ips, ...(node.aliases || [])].some(value => value.toLowerCase() === host?.toLowerCase());
}

export function binding(panel, host, tag, remnaId) {
  const found = panel.nodes.filter(n => matches(n, host) && (!remnaId || n.uuid === remnaId));
  if (found.length !== 1) return {};
  const node = found[0];
  const profile = panel.profiles.find(p => p.uuid === node.profileId);
  const inbounds = (profile?.inbounds || []).filter(i => node.inbounds.some(a => a.uuid === i.uuid));
  const inbound = inbounds.find(i => i.tag === tag);
  return { node, profile, inbounds, inbound, active: !!inbound };
}

export function blockBindings(panel, block, servers) {
  const addresses = block.backend ? [block.backend] : (block.servers || []).map(id => servers.find(s => s.id === id)?.host);
  return addresses.map(host => binding(panel, host, block.inbound, block.remnaId));
}

// Several nodes can share a profile. Only hosts need a matching active inbound.
export function nodeResources(panel, refs) {
  const profiles = new Map();
  const hosts = new Map();
  for (const { profile, inbound } of refs) {
    if (!profile) continue;
    profiles.set(profile.uuid, profile);
    for (const host of hostsFor(panel, profile, inbound)) hosts.set(host.uuid, host);
  }
  return { profiles: [...profiles.values()], hosts: [...hosts.values()] };
}

export function hostsFor(panel, profile, inbound) {
  if (!profile || !inbound) return [];
  return panel.hosts.filter(h => h.profileId === profile.uuid && h.inboundId === inbound.uuid);
}

export function selectedHost(hosts, block) {
  const matches = hosts.filter(h => h.address.toLowerCase() === block.host?.toLowerCase() && h.port === block.port);
  return matches.length === 1 ? matches[0] : null;
}

export function chooseNode(panel, node, servers, block) {
  const profile = panel.profiles.find(p => p.uuid === node.profileId);
  const registry = servers.filter(s => matches(node, s.host));
  const server = registry.length === 1 && panel.nodes.filter(n => matches(n, registry[0].host)).length === 1
    ? registry[0] : null;
  const active = profile?.inbounds.filter(i => node.inbounds.some(a => a.uuid === i.uuid)) || [];
  const inbound = active.find(i => i.tag === block.inbound) || (active.length === 1 ? active[0] : null);
  return {
    servers: server ? [server.id] : [], backend: server ? '' : node.address,
    inbound: inbound?.tag || '', port: inbound?.port || block.port, sni: '',
  };
}

// One route can be used by several nodes. Only offer tags their profiles share.
export function internetExits(panel, source, servers) {
  if (!panel) return null;
  const refs = blockBindings(panel, source, servers);
  if (!refs.length || refs.some(r => !r.profile)) return null;
  const tags = refs[0].profile.outbounds.filter(tag => refs.every(r => r.profile.outbounds.includes(tag)));
  const direct = tags.filter(tag => tag.toLowerCase() === 'direct');
  return { tags, preferred: tags.includes('direct') ? 'direct' : direct.length === 1 ? direct[0] : '' };
}

export function hostsForProxy(panel, graph, block, servers) {
  const found = new Set();
  for (const edge of graph.edges.filter(e => e.source === block.id)) {
    const target = graph.nodes.find(n => n.id === edge.target);
    const input = target.kind === 'server' ? listenersByPort(graph, target.id).get(edge.port) : target;
    if (input?.kind !== 'remna' || (block.parent && block.parent === input.parent)) continue;
    const refs = blockBindings(panel, input, servers);
    if (refs.length !== 1) continue;
    for (const host of hostsFor(panel, refs[0].profile, refs[0].inbound))
      if (host.sni.toLowerCase() === (edge.sni || input.sni)?.toLowerCase()) found.add(host);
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
    if (!source?.servers || (block.parent && source.parent === block.parent)) continue;
    for (const { profile } of blockBindings(panel, source, servers)) {
      if (profile) profiles.set(profile.uuid, profile);
    }
  }
  return [...profiles.values()];
}
