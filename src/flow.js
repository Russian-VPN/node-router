import { withServerNames } from '../shared/flow-servers.js';
import { migrateDns } from '../shared/flow-domains.js';
import { lookupDns } from './flow-dns.js';
import { createHash } from 'node:crypto';
import { currentNode, emptyGraph, migrateInternet, parseGraph, planRouting } from '../shared/flow.js';
import { config, nodes } from './store.js';
import { routes, saveRoutes, validateRoutes } from './cdn.js';
import { ApiError } from './providers.js';

const key = 'flow-studio';
const read = () => config.get(key) ?? { revision: 0, graph: emptyGraph(), history: [] };
// Keep the original revision in history, but never feed retired address blocks
// to the editor or planner. Do not infer routes from deleted connections.
function activeGraph(graph) {
  const removed = new Set(graph.nodes.filter(n => n.kind === 'ingress').map(n => n.id));

  return migrateInternet(migrateDns({
    ...graph, nodes: graph.nodes.filter(n => !removed.has(n.id)).map(currentNode),
    edges: graph.edges.filter(e => !removed.has(e.source) && !removed.has(e.target)),
  }));
}

function current(revision) {
  const draft = read();
  if (revision !== draft.revision) throw new ApiError(409, 'Схема изменилась в другой вкладке. Скачайте свои правки и обновите страницу.');
  return draft;
}
function sanitized(graph) {
  try { return parseGraph(graph); }
  catch (error) { throw new ApiError(400, error.message); }
}

// Build a plan from fresh registry data. A saved draft can refer to a deleted
// server, but a plan must never silently bind to its replacement.
export function compileFlow(savedGraph, servers) {
  const graph = activeGraph(savedGraph);
  const shared = routes();
  const proxies = nodes.all().map(({ id, name, host, enabled }) => ({ id, name, host, enabled: !!enabled }));
  const { issues, profiles, endpoints, additions } = planRouting(graph, servers, proxies);
  // Shared SNI routes are additive. Never delete unrelated routes when a block
  // disappears. Show both sides of any replacement before allowing publication.
  const domains = new Set(additions.map(r => r.sni));
  const merged = shared.routes.filter(r => !domains.has(r.sni)).concat(additions);
  const changes = additions.map(next => ({ next, before: shared.routes.find(r => r.sni === next.sni) ?? null }))
    .filter(({ next, before }) => !before || before.target !== next.target || before.port !== next.port);
  if (additions.length) {
    try { validateRoutes(merged, shared.revision); }
    catch (error) {
      if (!(error instanceof ApiError)) throw error;
      issues.push({ message: 'HAProxy · ' + error.message });
    }
  }
  const manualTargets = graph.edges.some(edge =>
    graph.nodes.some(n => n.id === edge.source && n.kind === 'haproxy') &&
    graph.nodes.some(n => n.id === edge.target && n.backend));
  const plan = { manualTargets, issues, profiles, endpoints, changes, proxies, cdnRevision: shared.revision };
  const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  return { preview: { ...plan, fingerprint }, merged };
}

export function flowRoutes(api, listServers) {
  api.post('/flow/dns', async (req, res) => {
    try { return res.json(await lookupDns(req.body?.domain)); }
    catch (error) {
      if (error instanceof TypeError) throw new ApiError(400, error.message);
      throw error;
    }
  });
  const inventory = async () => (await listServers()).map(({ id, name, host, sshPort, legacy, readOnly, protected: protectedHost }) =>
    ({ id, name, host, sshPort, legacy, readOnly, protected: protectedHost }));
  api.get('/flow/servers', async (_req, res) => res.json(await inventory()));
  api.get('/flow', async (_req, res) => {
    const servers = await inventory();
    const { graph, revision, history } = read();
    return res.json({ graph: withServerNames(activeGraph(graph), servers), revision, servers, history: history.map(({ revision, date }) => ({ revision, date })) });
  });
  api.get('/flow/history/:revision', (req, res) => {
    const entry = read().history.find(item => String(item.revision) === req.params.revision);
    if (!entry) throw new ApiError(404, 'Версия больше недоступна');
    return res.json(entry.graph);
  });
  api.put('/flow', (req, res) => {
    const old = current(req.body?.revision);
    const graph = migrateDns(sanitized(req.body.graph));
    const history = old.history.slice(0, 9);
    if (old.revision) history.unshift({ revision: old.revision, graph: old.graph, date: old.date });
    const revision = old.revision + 1;
    config.set(key, { graph, revision, date: Date.now(), history });
    return res.json({ revision, history: history.map(({ revision, date }) => ({ revision, date })) });
  });
  api.post('/flow/preview', async (req, res) => {
    const servers = await listServers();
    const { graph } = current(req.body?.revision);
    return res.json(compileFlow(graph, servers).preview);
  });
  api.post('/flow/apply-cdn', async (req, res) => {
    if (req.body?.confirm !== true) throw new ApiError(400, 'Подтвердите изменение общих маршрутов HAProxy');
    const servers = await listServers();
    const { graph } = current(req.body.revision);
    const { preview, merged } = compileFlow(graph, servers);
    if (preview.manualTargets || preview.issues.length || !preview.changes.length || preview.fingerprint !== req.body.fingerprint)
      throw new ApiError(409, 'Проверьте схему и изменения HAProxy ещё раз');
    return res.json(saveRoutes(merged, preview.cdnRevision));
  });
}
