// One reader per editor. Share preloads with the dialog, never persist file
// contents in the graph, HTTP cache or browser storage.
export function haproxyReader(fetchFile, now = Date.now) {
  const entries = new Map();
  const fresh = 30_000, lifetime = 120_000;

  function read(id, force = false) {
    const entry = entries.get(id) || {};
    if (entry.pending) return entry.pending;
    if (!force && entry.data && now() - entry.at < fresh) return Promise.resolve(entry.data);
    clearTimeout(entry.timer);
    entries.set(id, entry);
    entry.pending = fetchFile(id).then(data => {
      if (entries.get(id) === entry) {
        entry.data = data;
        entry.at = now();
        entry.pending = null;
        entry.timer = setTimeout(() => entries.delete(id), lifetime);
      }
      return data;
    }).catch(error => {
      if (entries.get(id) === entry) entries.delete(id);
      throw error;
    });
    return entry.pending;
  }

  function peek(id) {
    const entry = entries.get(id);
    return entry?.data && now() - entry.at < lifetime ? entry.data : null;
  }

  function clear() {
    for (const entry of entries.values()) clearTimeout(entry.timer);
    entries.clear();
  }
  return { read, peek, clear };
}

export function expandedProxies(graph, servers) {
  const parents = new Set(graph.nodes.filter(n => n.kind === 'haproxy').map(n => n.parent));
  return graph.nodes.filter(n => n.kind === 'server' && !n.collapsed && parents.has(n.id)
    && servers.some(s => s.id === n.serverId && !s.legacy)).map(n => n.serverId);
}
