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

export function selectedHost(hosts, block, graph) {
  const endpoint = (host, entry) => host.address.toLowerCase() === entry.host?.toLowerCase() && host.port === entry.port;
  const matched = hosts.filter(h => block.host ? endpoint(h, block) :
    block.sni && h.sni.toLowerCase() === block.sni.toLowerCase());
  if (matched.length === 1) return matched[0];
  if (matched.length < 2 || !block.sni) return null;
  // Several public endpoints can share an SNI and an Xray inbound. Only use
  // an upstream address that is explicitly present in the local diagram.
  const parents = graph.nodes.filter(n => n.host && graph.edges.some(e => e.source === n.id && e.target === block.id));
  const upstream = graph.edges.filter(e => e.target === block.id).map(e => e.source);
  for (const edge of graph.edges) {
    if (edge.target === block.id || upstream.includes(edge.target)) parents.push(...(edge.endpoints || []));
  }
  for (const node of graph.nodes.filter(n => n.kind === 'dns' && upstream.includes(n.id))) {
    const client = graph.edges.find(e => e.target === node.id && e.source === 'gateway');
    if (client) parents.push({ host: node.domain, port: client.port });
  }
  const exact = matched.filter(h => parents.some(parent => endpoint(h, parent)));
  return exact.length === 1 ? exact[0] : null;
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
  const targets = graph.edges.filter(e => e.source === block.id).map(e => graph.nodes.find(n => n.id === e.target));
  return panel.hosts.filter(host => targets.some(target => {
    if (!target?.sni || target.sni.toLowerCase() !== host.sni.toLowerCase()) return false;
    const refs = blockBindings(panel, target, servers);
    return refs.length === 1 && hostsFor(panel, refs[0].profile, refs[0].inbound).includes(host);
  }));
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
