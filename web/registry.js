export function matches(server, query) {
  const values = [
    server.name,
    server.host,
    ...(server.facts?.sites || []).map((s) => s.domain),
    ...(server.managed || []).map((n) => n.domain),
  ];
  return values.some((v) => v && v.toLowerCase().includes(query.trim().toLowerCase()));
}

export function route(hash) {
  const [path, search] = hash.split('?');
  const [, , id, tab] = path.split('/');
  return { id, tab: tab || 'overview', params: new URLSearchParams(search) };
}

export const visibleServices = ['Remnanode', 'Xray', 'Nginx', 'Caddy', 'HAProxy'];
