import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { ApiError } from './providers.js';
import { nodes, remnaNodes, deployments } from './store.js';

let worker;
let sequence = 0;
const pending = new Map();

export function startInventory() {
  if (worker) return;
  const python = existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3';
  const child = spawn(python, ['inventory/worker.py'], {
    env: { PATH: process.env.PATH, DATA_DIR: process.env.DATA_DIR || './data',
      ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, PYTHONUTF8: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  worker = child;
  const fail = () => {
    if (worker !== child) return;
    worker = null;
    for (const job of pending.values()) job.reject(new ApiError(503, 'Сервис инвентаризации недоступен'));
    pending.clear();
    child.kill();
    setTimeout(startInventory, 30000).unref();
  };
  child.once('error', fail);
  child.once('close', fail);
  child.stdin.on('error', fail);
  createInterface({ input: child.stdout }).on('line', line => {
    let result;
    try { result = JSON.parse(line); } catch { return fail(); }
    const job = pending.get(result.seq);
    if (!job) return;
    pending.delete(result.seq);
    if (result.error) job.reject(new ApiError(422, result.error));
    else job.resolve(result.data);
  });
}

function rpc(op, uid, data) {
  if (!worker || pending.size >= 32) throw new ApiError(503, 'Инвентаризация временно недоступна');
  const seq = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(seq, { resolve, reject });
    worker.stdin.write(JSON.stringify({ op, uid, data, seq }) + '\n');
  });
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
    (server.managed ||= []).push({ kind, status: node.status, mode: node.mode,
      port: node.listenPort, transportPort: node.transportPort, domain: node.domain });
  }
  for (const d of deployments.all()) if (!['deleted','create_failed'].includes(d.status))
    link(d.ip, 22, d.name || d.label, 'deployments', d);
  for (const n of nodes.all()) link(n.host, n.sshPort || 22, n.name, 'cdn', n);
  for (const n of remnaNodes.all()) link(n.host, n.sshPort || 22, n.name, 'remna', n);
  return items;
}

export function inventoryRoutes(api) {
  // Check external input before resolving any previously stored credentials.
  api.post(['/servers', '/cdn/nodes', '/remnawave/nodes'], (req, _res, next) => {
    const body = req.body || {};
    if ((body.authType !== undefined && body.authType !== 'password') ||
        'privateKey' in body || 'passphrase' in body ||
        /-----BEGIN [^-]*PRIVATE KEY-----|PuTTY-User-Key-File-/i.test(body.credential || '')) {
      throw new ApiError(400, 'Для нового SSH-подключения используйте пароль');
    }
    next();
  });
  api.get('/automation/templates', async (_req,res) => res.json(await rpc('templates')));
  api.post('/automation/templates', async (req,res) => res.json(await rpc('templates', null, req.body)));
  api.post('/automation/preview', async (req,res) => res.json(await rpc('preview', null, req.body)));
  api.post('/automation/apply', async (req,res) => res.json(await rpc('apply', null, req.body)));
  api.get('/servers/:id/versions', async (req,res) => res.json(await rpc('versions', req.params.id)));
  api.get('/servers', async (_req, res) => res.json(mergeManaged(await rpc('list'))));
  api.post('/servers', async (req, res) => res.status(201).json(await rpc('add', null, req.body)));
  api.patch('/servers/:id', async (req, res) => res.json(await rpc('edit', req.params.id, req.body)));
  api.delete('/servers/:id', async (req, res) => res.json(await rpc('remove', req.params.id)));
  api.post('/servers/:id/refresh', async (req, res) => res.json(await rpc('refresh', req.params.id)));
  api.get('/servers/:id/history', async (req, res) => res.json(await rpc('history', req.params.id)));
}

export async function installationInput(body = {}) {
  if (!body.serverId) {
    if (typeof body.host === 'string' && (await rpc('list')).some(s => s.protected && s.host === body.host.trim().toLowerCase()))
      throw new ApiError(403, 'Сервер панели защищён');
    return body;
  }
  if (body.confirmInstall !== true) throw new ApiError(400, 'Подтвердите настройку сервера');
  const ssh = await rpc('install_connection', body.serverId);
  return { ...body, ...ssh };
}
