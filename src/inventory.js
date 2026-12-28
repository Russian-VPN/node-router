import { flowRoutes } from './flow.js';
import { mapLocationRoutes } from './map-locations.js';
import { actionRoutes } from './actions/index.js';
import { ApiError } from './providers.js';
import { config, nodes, remnaNodes, deployments } from './store.js';
import { openInventory } from './inventory/service.js';
import { Problem } from './inventory/problem.js';

let inventory;
let pending = 0;

export function startInventory() {
  if (inventory) return;
  inventory = openInventory();
  const poll = () => inventory.poll().catch(() => console.error('Inventory polling failed'));
  void poll();
  setInterval(poll, 60000).unref();
}

async function run(op, id, body) {
  if (!inventory || pending >= 32) throw new ApiError(503, 'Проверка временно недоступна');
  if (body != null && (typeof body !== 'object' || Array.isArray(body))) throw new ApiError(422, 'Некорректные параметры');
  pending++;
  try {
    return await inventory.dispatch(op, id, body || {});
  } catch (error) {
    if (error instanceof Problem) throw new ApiError(422, error.message);
    throw error;
  } finally {
    pending--;
  }
}

// Existing managed nodes remain owned by their original workers. Listing never triggers SSH.
function mergeManaged(items) {
  function link(host, port, name, kind, node) {
    if (!host) return;
    let server = items.find(s => s.host.toLowerCase() === host.toLowerCase() && s.sshPort === port);
    if (!server) {
      server = { id: kind + '-' + node.id, host, sshPort: port, name: name || host, group: 'Панель', tags: '', legacy: true };
      items.push(server);
    }
    (server.managed ||= []).push({ kind, nodeId: node.id, status: node.status, mode: node.mode, health: node.health && { state: node.health.state, checkedAt: node.health.checkedAt },
      port: node.listenPort, transportPort: node.transportPort, domain: node.domain });
  }
  for (const d of deployments.all()) if (!['deleted','create_failed'].includes(d.status))
    link(d.ip, 22, d.name || d.label, 'deployments', d);
  for (const n of nodes.all()) link(n.host, n.sshPort || 22, n.name, 'cdn', n);
  for (const n of remnaNodes.all()) link(n.host, n.sshPort || 22, n.name, 'remna', n);
  return items;
}

export const listServers = async () => mergeManaged(await run('list'));

export function inventoryRoutes(api) {
  actionRoutes(api,()=>inventory);
  // Check external input before resolving any previously stored credentials.
  api.post(['/servers', '/cdn/nodes', '/remnawave/nodes'], (req, _res, next) => {
    const body = req.body || {};
    if (Array.isArray(body) || typeof body !== 'object') throw new ApiError(422, 'Некорректные параметры');
    if ((body.authType !== undefined && body.authType !== 'password') ||
        'privateKey' in body || 'passphrase' in body ||
        /-----BEGIN [^-]*PRIVATE KEY-----|PuTTY-User-Key-File-/i.test(body.credential || '')) {
      throw new ApiError(400, 'Для нового SSH-подключения используйте пароль');
    }
    next();
  });
  api.get('/automation/templates', async (_req,res) => res.json(await run('templates')));
  api.post('/automation/templates', async (req,res) => res.json(await run('templates', null, req.body)));
  api.post('/automation/preview', async (req,res) => res.json(await run('preview', null, req.body)));
  api.post('/automation/apply', async (req,res) => res.json(await run('apply', null, req.body)));
  api.get('/servers/:id/versions', async (req,res) => res.json(await run('versions', req.params.id)));
  mapLocationRoutes(api, listServers);
  flowRoutes(api, listServers);
  api.get('/servers', async (_req, res) => res.json(await listServers()));
  api.post('/servers', async (req, res) => res.status(201).json(await run('add', null, req.body)));
  api.patch('/servers/:id', async (req, res) => res.json(await run('edit', req.params.id, req.body)));
  api.delete('/servers/:id', async (req, res) => {
    const result = await run('remove', req.params.id);
    config.delete('map-location:' + req.params.id);
    res.json(result);
  });
  api.post('/servers/:id/refresh', async (req, res) => res.json(await run('refresh', req.params.id)));
  api.get('/servers/:id/haproxy-config', async (req, res) => res.json(await run('haproxy_config', req.params.id)));
  api.get('/servers/:id/nginx-config', async (req, res) => res.json(await run('nginx_config', req.params.id)));
  api.get('/servers/:id/metrics', async (req, res) => res.json(await run('metrics', req.params.id)));
}

export async function installationInput(body = {}) {
  if (!body.serverId) {
    if (typeof body.host === 'string' && (await run('list')).some(s => s.protected && s.host === body.host.trim().toLowerCase()))
      throw new ApiError(403, 'Сервер панели защищён');
    return body;
  }
  if (body.confirmInstall !== true) throw new ApiError(400, 'Подтвердите настройку сервера');
  const ssh = await run('install_connection', body.serverId);
  return { ...body, ...ssh };
}
