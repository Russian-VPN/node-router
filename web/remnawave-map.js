// These edges describe profile assignments. They are not physical routes
// and never go into the editable or published Flow Studio graph.
export function remnawaveGroups({ profiles, nodes, hosts }, query = '') {
  const groups = new Map(profiles.map(profile => [profile.uuid, { profile, hosts: [], nodes: [] }]));
  const unassigned = { hosts: [], nodes: [] };
  for (const node of nodes) (groups.get(node.profileId) || unassigned).nodes.push(node);
  for (const host of hosts) (groups.get(host.profileId) || unassigned).hosts.push(host);
  const all = [...groups.values()].sort((a, b) => b.nodes.length - a.nodes.length || b.hosts.length - a.hosts.length);
  all.push(unassigned);
  const term = query.trim().toLowerCase();
  const matches = item => [item.name, item.remark, item.address, item.sni, ...(item.inbounds || []).map(i => i.tag)]
    .some(value => value?.toLowerCase().includes(term));
  return all.flatMap(group => {
    const { profile, hosts, nodes } = group;
    if (!profile && !hosts.length && !nodes.length) return [];
    if (!term || (profile && matches(profile))) return [group];
    const left = hosts.filter(matches), right = nodes.filter(matches);
    if (!left.length && !right.length) return [];
    return [{ profile, hosts: left.length || !profile ? left : hosts, nodes: right.length || !profile ? right : nodes }];
  });
}

export function remnawaveGraph(groups) {
  const nodes = [], edges = [];
  let row = 0;
  for (const { profile, hosts, nodes: servers } of groups) {
    const height = Math.max(1, hosts.length, servers.length);
    function add(kind, item, x, offset) {
      const id = kind + '-' + item.uuid;
      nodes.push({ id, type: 'resource', position: { x, y: (row + offset) * 62 }, data: { kind, item, profile } });
      return id;
    }
    const center = profile && add('profile', profile, 400, (height - 1) / 2);
    for (const [kind, items] of [['host', hosts], ['node', servers]]) {
      items.forEach((item, i) => {
        const left = kind === 'host';
        const id = add(kind, item, left ? 0 : 800, i + (height - items.length) / 2);
        if (!center) return;
        const inactive = left ? item.isDisabled : item.disabled || !item.connected;
        edges.push({ id: 'link-' + id, source: left ? id : center, target: left ? center : id,
          style: { stroke: inactive ? '#657286' : left ? '#6edef0' : '#86e6b7', strokeWidth: 1.8,
            strokeDasharray: inactive ? '5 5' : undefined } });
      });
    }
    row += height + 0.22;
  }
  return { nodes, edges };
}
