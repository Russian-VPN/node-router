import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { accountApiLogs, accounts, box, config, deployments, nodes, remnaNodes } from './store.js';
import { addManualNode, decoyHtml, editNode, followHaproxyLogs, nodeView, probeNodeFingerprint, readHaproxyLogs, removeNode, routes, saveRoutes, setContainersRunning, startCdnWorker } from './cdn.js';
import { accountRunway, ApiError, cloudLabel, cloudProvider, hfModel, hfToken, huggingFace, invalidateVultrAccount, ollamaCatalog, proxyAddress, proxyCountry } from './providers.js';
import { cloudAvailability, cloudBilling, cloudConsole, cloudInstances, cloudPlans, cloudProfile, cloudRegions, deploymentPlans, supportsDeployment } from './cloud.js';
import { accountById, acquire, checkDeployment, deploymentById, deploymentView, idleExpired, launch, logs, removeAccount, removeDeployment, requestDelete, requestModelChange, restartDeployment, startWorker } from './lifecycle.js';
import { auth, authenticationRoutes, equal, origin, session } from './auth.js';
import { connect, ollamaChannel } from './remote.js';
import * as remna from './remna.js';
import { remnawaveRoutes } from './remnawave-api.js';
import { diagnose, applyDiagnosticFix } from './diagnostics.js';
import { healthSettings, saveHealthSettings, startHealthWorker } from './health.js';

import { inventoryRoutes, listServers, startInventory, installationInput } from './inventory.js';

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({ 'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  next();
});
app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.use(['/api', '/inference'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.json({ limit: '8mb', strict: true }));
app.use('/api', (req, _res, next) => {
  if (!['GET', 'HEAD'].includes(req.method) && req.get('Origin') !== origin.origin) throw new ApiError(403, 'Недопустимый Origin');
  next();
});
authenticationRoutes(app);

const api = express.Router();
app.use('/api', auth, api);
inventoryRoutes(api);
const startRemnawaveSync = remnawaveRoutes(api, listServers);

function text(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) throw new ApiError(400, `Проверьте поле «${label}»`);
  return value.trim();
}

const listAccount = a => ({ id: a.id, name: a.name, provider: cloudProvider(a), providerLabel: cloudLabel(a), supportsGpu: supportsDeployment(a, 'gpu'), hasProxy: Boolean(a.proxy),
  proxyType: a.proxy ? new URL(box.open(a.proxy)).protocol.slice(0, -1).toUpperCase() : null,
  proxyCountry: a.proxyCountry || null });
api.get('/accounts', (_req, res) => res.json(accounts.all().map(listAccount)));
api.get('/accounts/overview', (_req, res) => res.json(accounts.all().map(accountStatusView)));
api.get('/accounts/:id/logs', (req, res) => res.json(accountApiLogs(accountById(req.params.id).id)));
api.post('/accounts/refresh', async (_req, res) => {
  await Promise.all(accounts.all().map(refreshAccount));
  res.json(accounts.all().map(accountStatusView));
});
api.delete('/accounts/:id', (req, res) => {
  if (req.body?.confirm !== true) throw new ApiError(400, 'Подтвердите удаление аккаунта и его карточек из панели');
  removeAccount(req.params.id);
  invalidateVultrAccount(req.params.id);
  res.json({ ok: true });
});
api.post('/accounts', async (req, res) => {
  const name = text(req.body?.name, 'Название', 120);
  const service = req.body?.provider ?? 'vultr';
  if (!['vultr', 'linode'].includes(service)) throw new ApiError(400, 'Этот сервис пока недоступен для подключения');
  const token = text(req.body?.token, 'API-ключ', 512);
  if (!/^[\x21-\x7e]+$/.test(token)) throw new ApiError(400, 'Некорректный API-ключ');
  const proxy = proxyAddress(req.body?.proxy ? text(req.body.proxy, 'Прокси', 2000) : '', req.body?.proxyProtocol);
  const account = { id: randomUUID(), name, provider: service, token: box.seal(token), proxy: proxy ? box.seal(proxy) : null };
  await cloudProfile(account);
  account.proxyCountry = await proxyCountry(account);
  accounts.set(account.id, account);
  res.status(201).json(listAccount(account));
});
const accountUpdates = new Map();
function patchAccountStatus(account, modify) {
  const latest = accounts.get(account.id);
  if (!latest || latest.token !== account.token || latest.proxy !== account.proxy) return;
  accounts.set(account.id, { ...latest, ...modify(latest) });
}

async function updateAccountStatus(account) {
  if (account.proxy && Date.now() - (account.proxyCountry?.checkedAt || account.proxyGeoCheckedAt || 0) > 3600000) {
    void proxyCountry(account).then(country => patchAccountStatus(account, latest => ({
      proxyCountry: country || latest.proxyCountry, proxyGeoCheckedAt: Date.now(),
    }))).catch(console.error);
  }
  const balance = cloudProfile(account, { cacheMs: 60000, refresh: true }).then(profile => {
    const billing = cloudBilling(account, profile);
    if (!billing) throw new ApiError(502, `${cloudLabel(account)} не вернул данные аккаунта`);
    const { balance, pendingCharges, prepayment, estimatedCredit } = accountRunway(billing, [], []);
    patchAccountStatus(account, latest => {
      const snapshot = latest.statusSnapshot || {};
      const hours = estimatedCredit !== null && snapshot.hourlyCost > 0 && !snapshot.unknownRates
        ? estimatedCredit / snapshot.hourlyCost : null;
      return { statusSnapshot: { ...snapshot, status: 'online', balance, pendingCharges, prepayment, estimatedCredit, hours,
        promoCredit: billing.promoCredit ?? null, promoCreditForInstances: billing.promoCreditForInstances ?? null, updatedAt: Date.now() } };
    });
  });
  const resources = updateAccountResources(account);
  const results = await Promise.allSettled([balance, resources]);
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  const closed = failures.find(error => error.upstreamStatus === 401 && /this account is currently closed/i.test(error.message));
  const error = [...new Set(failures.map(failure => failure.message))].join(' · ');
  patchAccountStatus(account, latest => ({ statusSnapshot: {
    ...latest.statusSnapshot, status: closed ? 'closed' : error ? 'error' : 'online', error,
  } }));
}

async function updateAccountResources(account) {
  const list = await cloudInstances(account, { cacheMs: 300000, refresh: true });
  const managed = new Map(deployments.all().filter(d => d.accountId === account.id && d.instanceId && d.status !== 'deleted')
    .map(d => [d.instanceId, d.label]));
  const [plans, regions] = list.length ? await Promise.all([
    cloudPlans(account).catch(() => []), cloudRegions(account).catch(() => []),
  ]) : [[], []];
  const countries = new Map(regions.map(region => [region.id, region.country]));
  const { hourlyCost, unknownRates } = accountRunway(null, list, plans);
  patchAccountStatus(account, latest => {
    const snapshot = latest.statusSnapshot || { status: 'loading' };
    const hours = Number.isFinite(snapshot.estimatedCredit) && hourlyCost > 0 && !unknownRates
      ? snapshot.estimatedCredit / hourlyCost : null;
    return { statusSnapshot: { ...snapshot, hourlyCost, unknownRates, hours, instancesKnown: true,
      instances: list.map(i => ({ id: i.id, label: i.label, region: i.region, country: countries.get(i.region), plan: i.plan,
        status: i.status, power: i.power_status, ip: i.main_ip, managed: Boolean(managed.get(i.id) && i.tags?.includes(managed.get(i.id))) })),
    } };
  });
}
function refreshAccount(account) {
  let update = accountUpdates.get(account.id);
  if (!update) {
    update = updateAccountStatus(account).finally(() => accountUpdates.delete(account.id));
    accountUpdates.set(account.id, update);
  }
  return update;
}

function accountStatusView(account) {
  const snapshot = account.statusSnapshot;
  return { ...listAccount(account), ...(snapshot || { status: 'not_checked', instancesKnown: false }),
    instances: (snapshot?.instances || []).map(instance => ({ ...instance, note: instanceNote(account.id, instance).note })),
    updating: accountUpdates.has(account.id) };
}

api.get('/accounts/:id/status', async (req, res) => {
  let account = accountById(req.params.id);
  if (req.query.refresh === '1') {
    await refreshAccount(account);
    account = accountById(req.params.id);
  }
  res.json(accountStatusView(account));
});

function instanceNote(accountId, instance) {
  const deployment = instance.managed && deployments.all().find(d => d.accountId === accountId && d.instanceId === instance.id);
  const noteKey = deployment ? `deployment:${deployment.id}` : `instance:${accountId}:${instance.id}`;
  return { note: config.get(noteKey)?.text || '', deploymentId: deployment ? deployment.id : undefined };
}

function saveNote(key, value) {
  if (typeof value !== 'string' || value.length > 2000) throw new ApiError(400, 'Заметка должна содержать не более 2000 символов');
  const text = value.trim();
  if (text) config.set(key, { text });
  else config.delete(key);
  return { note: text };
}

api.put('/accounts/:id/instances/:instance/note', (req, res) => {
  const account = accountById(req.params.id);
  const instance = account.statusSnapshot?.instances?.find(i => i.id === req.params.instance);
  if (!instance) throw new ApiError(404, 'Инстанс не найден в списке аккаунта');
  const { deploymentId } = instanceNote(account.id, instance);
  const key = deploymentId ? `deployment:${deploymentId}` : `instance:${account.id}:${instance.id}`;
  res.json(saveNote(key, req.body?.note));
});
api.patch('/accounts/:id', async (req, res) => {
  const account = accountById(req.params.id);
  const updates = {};
  if (req.body?.name !== undefined) updates.name = text(req.body.name, 'Название', 120);
  if (req.body?.proxy !== undefined) {
    const proxy = proxyAddress(req.body.proxy === '' ? '' : text(req.body.proxy, 'Прокси', 2000), req.body.proxyProtocol);
    updates.proxy = proxy ? box.seal(proxy) : null;
  }
  const candidate = { ...account, ...updates };
  if ('proxy' in updates) {
    await cloudProfile(candidate);
    candidate.proxyCountry = await proxyCountry(candidate);
    candidate.statusSnapshot = null;
    candidate.proxyGeoCheckedAt = Date.now();
  }
  accountById(account.id);
  accounts.set(account.id, candidate);
  if ('proxy' in updates) invalidateVultrAccount(account.id);
  res.json(listAccount(candidate));
});
api.get('/accounts/:id/plans', async (req, res) => {
  const account = accountById(req.params.id);
  const [plans, regions] = await Promise.all([deploymentPlans(account, 'gpu'), cloudRegions(account)]);
  res.json({ plans, regions });
});
api.get('/accounts/:id/compute-plans', async (req, res) => {
  const account = accountById(req.params.id);
  const [plans, regions] = await Promise.all([deploymentPlans(account, 'remna'), cloudRegions(account)]);
  res.json({ plans, regions });
});
api.get('/settings/node-health', (_req, res) => res.json(healthSettings()));
api.put('/settings/node-health', (req, res) => res.json(saveHealthSettings(req.body?.minutes)));
api.get('/cdn', (_req, res) => res.json({ ...routes(), nodes: nodes.all().map(node => ({ ...nodeView(node), health: node.health })) }));
api.post('/diagnostics/:kind/:id', async (req, res) => {
  res.json(await diagnose(req.params.kind, req.params.id));
});
api.post('/diagnostics/:kind/:id/fix', async (req, res) => {
  if (req.body?.confirm !== true) throw new ApiError(400, 'Подтвердите применение исправления');
  res.json(await applyDiagnosticFix(req.params.kind, req.params.id, req.body.fix));
});
api.get('/remnawave', (_req, res) => res.json({ nodes: remnaNodes.all().map(node => ({ ...remna.nodeView(node), health: node.health })) }));
api.get('/remnawave/settings/firewall', (_req, res) => res.json(remna.firewall()));
api.put('/remnawave/settings/firewall', (req, res) => {
  res.json(remna.saveFirewallSettings(req.body || {}));
});
api.get('/remnawave/nodes/:id/preview', (req, res) => {
  const node = remnaNodes.get(req.params.id);
  if (!node) throw new ApiError(404, 'Нода не найдена');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'self'; sandbox");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.type('html').send(remna.statusPage(node));
});
api.post('/remnawave/nodes', async (req, res) => res.status(202).json(remna.add(await installationInput(req.body || {}))));
api.put('/remnawave/nodes/:id/page', async (req, res) => res.json(await remna.updatePage(req.params.id, req.body?.template)));
api.post('/remnawave/nodes/:id/retry', (req, res) => res.status(202).json(remna.retry(req.params.id)));
api.post('/remnawave/nodes/:id/verify-domain', async (req, res) => res.json(await remna.verifyDomain(req.params.id)));
api.delete('/remnawave/nodes/:id', (req, res) => { remna.remove(req.params.id); res.json({ ok: true }); });
api.put('/cdn/routes', (req, res) => res.json(saveRoutes(req.body?.routes, req.body?.revision)));
api.post('/cdn/ssh-fingerprint', async (req, res) => {
  const fingerprint = await probeNodeFingerprint(req.body || {});
  res.json({ fingerprint });
});
api.post('/cdn/nodes', async (req, res) => res.status(201).json(await addManualNode(await installationInput(req.body || {}))));
api.patch('/cdn/nodes/:id', (req, res) => res.json(editNode(req.params.id, req.body || {})));
api.post('/cdn/nodes/:id/containers/:action', async (req, res) => {
  if (!['start', 'stop'].includes(req.params.action)) throw new ApiError(404, 'Команда не найдена');
  res.json(await setContainersRunning(req.params.id, req.params.action === 'start'));
});
api.delete('/cdn/nodes/:id', (req, res) => { removeNode(req.params.id); res.json({ ok: true }); });
api.get('/cdn/nodes/:id/haproxy-logs', async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await readHaproxyLogs(req.params.id));
});
api.get('/cdn/nodes/:id/haproxy-logs/stream', async (req, res) => {
  if (req.method === 'HEAD') return res.sendStatus(405);
  const node = nodes.get(req.params.id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const write = frame => {
    if (controller.signal.aborted || res.destroyed) return;
    if (res.writableLength > 128 * 1024) return res.destroy();
    res.write(frame);
  };
  const send = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000);
  try {
    const message = await followHaproxyLogs(node, controller.signal, chunk => send('log', chunk));
    send('finished', message);
  } catch (error) {
    send('finished', error instanceof ApiError ? error.message : 'Не удалось прочитать поток HAProxy по SSH');
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});
api.get('/cdn/nodes/:id/preview', (req, res) => {
  const node = nodes.get(req.params.id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.type('html').send(decoyHtml(node));
});
api.get('/accounts/:id/regions/:region/availability', async (req, res) => {
  const availablePlans = await cloudAvailability(accountById(req.params.id), req.params.region, { cacheMs: 300000 });
  res.json({ availablePlans });
});
api.get('/accounts/:id/console/:instance', async (req, res) => {
  const account = accountById(req.params.id);
  const link = await cloudConsole(account, req.params.instance);
  let url;
  try { url = new URL(link); } catch { throw new ApiError(404, 'Провайдер не выдал ссылку на консоль'); }
  if (url.protocol !== 'https:') throw new ApiError(502, 'Провайдер выдал неподдерживаемую ссылку на консоль');
  res.redirect(302, url.href);
});

api.get('/settings/huggingface', (_req, res) => res.json({ connected: Boolean(hfToken()) }));
api.put('/settings/huggingface', async (req, res) => {
  const token = text(req.body?.token, 'Токен Hugging Face', 256);
  if (!/^hf_[a-zA-Z0-9]+$/.test(token)) throw new ApiError(400, 'Ожидается токен Hugging Face в формате hf_…');
  await huggingFace('/whoami-v2', token);
  config.set('hf', { token: box.seal(token) });
  res.json({ connected: true });
});
api.delete('/settings/huggingface', (_req, res) => { config.delete('hf'); res.json({ connected: false }); });
api.get('/models/hf', async (req, res) => {
  const params = new URLSearchParams({ filter: 'gguf', sort: 'downloads', direction: '-1', limit: '40' });
  if (typeof req.query.q === 'string' && req.query.q.trim()) params.set('search', req.query.q.trim().slice(0, 120));
  const models = await huggingFace(`/models?${params}`);
  res.json(models.map(({ id, downloads, gated, private: isPrivate }) => ({ id, downloads, gated, private: isPrivate })));
});
api.get('/models/hf/files', async (req, res) => {
  const { files } = await hfModel(req.query.repo);
  res.json(files.map(f => ({ name: f.rfilename, bytes: f.lfs?.size || f.size })));
});
api.get('/models/ollama', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
  res.json(await ollamaCatalog(query, req.query.model));
});

const deploymentCard = d => ({
  ...deploymentView(d), note: config.get(`deployment:${d.id}`)?.text || '',
});
api.get('/deployments', (_req, res) => res.json(deployments.all().map(deploymentCard)));
api.get('/deployments/overview', (_req, res) => {
  const list = deployments.all();
  const nodeCards = [['cdn', nodes], ['remna', remnaNodes]].flatMap(([kind, store]) =>
    store.all().map(({ id, deploymentId, name, host, status, step, health, containers, appliedRevision, installStage, domain, dnsError }) => ({
      kind, id, deploymentId, name, host, status, step, health, domain, dnsError,
      stage: installStage,
      stopped: kind === 'cdn' && status === 'disabled' && (containers?.haproxy === false || (!appliedRevision && !containers?.haproxy)) ? true : undefined,
    })));
  const linked = new Map(nodeCards.filter(node => node.deploymentId)
    .map(node => [`${node.kind}:${node.deploymentId}`, node]));
  const attached = new Set();
  const cards = list.map(d => {
    const node = linked.get(`${d.deploymentType}:${d.id}`);
    if (node) attached.add(node);
    return { ...deploymentCard(d), node, health: node?.health ?? d.health, deleteRequested: Boolean(d.deleteRequested) };
  });
  res.json({ deployments: cards, nodes: nodeCards.filter(node => !attached.has(node)) });
});
api.put('/deployments/:id/note', (req, res) => {
  const d = deploymentById(req.params.id);
  res.json(saveNote(`deployment:${d.id}`, req.body?.note));
});
api.post('/deployments/check', async (req, res) => {
  const { fit } = await checkDeployment(req.body || {});
  res.json(fit);
});
api.post('/deployments', async (req, res) => res.status(202).json(await launch(req.body || {})));
api.delete('/deployments/:id', (req, res) => res.status(202).json(requestDelete(req.params.id)));
api.delete('/deployments/:id/permanent', (req, res) => {
  removeDeployment(req.params.id);
  res.json({ ok: true });
});
api.post('/deployments/:id/restart', async (req, res) => res.status(202).json(await restartDeployment(req.params.id)));
api.post('/deployments/:id/model', async (req, res) => res.status(202).json(await requestModelChange(req.params.id, req.body || {})));
api.get('/deployments/:id/logs', async (req, res) => res.json(await logs(req.params.id)));
api.get('/deployments/:id/access', (req, res) => {
  const d = deploymentById(req.params.id);
  if (!d.model || d.status !== 'ready' || d.deleteRequested || idleExpired(d)) throw new ApiError(409, 'Модель недоступна');
  const base = `${origin.origin}/inference/${d.id}`;
  res.json({ base, openaiBase: `${base}/v1`, chat: `${base}/api/chat`, generate: `${base}/api/generate`, embed: `${base}/api/embed`, key: box.open(d.apiKey), model: d.model.name, context: d.model.context?.tokens ?? null });
});

function inferenceDeployment(req) {
  const d = deployments.get(req.params.id);
  if (!d?.apiKey || !equal(req.get('Authorization') || '', `Bearer ${box.open(d.apiKey)}`)) throw new ApiError(401, 'Неверный ключ модели');
  return d;
}

function inferenceBody(req) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new ApiError(400, 'Ожидается объект JSON');
  return req.body;
}

async function proxyOllama(req, res, d, path, body, generates = false) {
  if (!generates && (d.status !== 'ready' || d.deleteRequested || idleExpired(d))) throw new ApiError(409, 'Модель недоступна');
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const release = generates ? acquire(d.id) : null;
  let client;
  let upstream;
  let agent;
  let channel;
  let closed = false;
  let timedOut = false;
  const close = () => {
    closed = true;
    upstream?.destroy();
    agent?.destroy();
    channel?.destroy();
    client?.end();
  };
  res.once('close', close);
  const timer = setTimeout(() => {
    timedOut = true;
    close();
  }, 15 * 60000);
  const checkConnection = () => {
    if (timedOut) throw new Error('Ollama request timed out');
    return !closed;
  };
  try {
    client = await connect(d);
    if (!checkConnection()) return;
    channel = await ollamaChannel(client);
    if (!checkConnection()) return;
    await new Promise((resolve, reject) => {
      agent = new http.Agent();
      agent.createConnection = () => channel;
        upstream = http.request({ hostname: '127.0.0.1', port: 11434, path, method: req.method, agent,
          headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, response => {
        res.status(response.statusCode).type(response.headers['content-type'] || 'application/json');
        response.once('error', reject);
        response.once('aborted', () => reject(new Error('Ollama closed the response')));
        finished(res, { cleanup: true }).then(resolve, reject);
        response.pipe(res);
      });
      upstream.once('error', reject);
      upstream.once('close', () => {
        if (!upstream.res?.complete) reject(new Error('Ollama connection closed'));
      });
      upstream.end(payload);
    });
  } catch {
    if (!res.headersSent && !res.destroyed) {
      throw timedOut
        ? new ApiError(504, 'Ollama не ответила за 15 минут')
        : new ApiError(502, 'Не удалось получить ответ от Ollama');
    }
    if (!res.writableEnded) res.destroy();
  } finally {
    clearTimeout(timer);
    res.removeListener('close', close);
    close();
      release?.();
  }
}

app.get('/inference/:id/api/tags', (req, res) => {
  const d = inferenceDeployment(req);
  if (d.status !== 'ready' || d.deleteRequested || idleExpired(d)) throw new ApiError(409, 'Модель недоступна');
  res.json({ models: [{ name: d.model.name, model: d.model.name }] });
});

app.post('/inference/:id/v1/chat/completions', (req, res) => {
  const d = inferenceDeployment(req);
  return proxyOllama(req, res, d, '/v1/chat/completions', { ...inferenceBody(req), model: d.model.name }, true);
});

app.post('/inference/:id/api/:action', (req, res) => {
  const { action } = req.params;
  if (!['chat', 'generate', 'embed', 'show'].includes(action)) throw new ApiError(404, 'Метод Ollama не поддерживается');
  const d = inferenceDeployment(req);
  const body = inferenceBody(req);
  if (action === 'show') return proxyOllama(req, res, d, '/api/show', { model: d.model.name });
  const options = body.options && typeof body.options === 'object' && !Array.isArray(body.options) ? body.options : {};
  const contextLimit = d.model.context?.tokens || 8192;
  const numCtx = Number.isFinite(options.num_ctx) ? Math.min(contextLimit, Math.max(256, Math.trunc(options.num_ctx))) : contextLimit;
  return proxyOllama(req, res, d, `/api/${action}`, { ...body, model: d.model.name, keep_alive: '5m', options: { ...options, num_ctx: numCtx } }, true);
});

app.all('/inference/:id/api/:action', (req, res, next) => {
  if (!['chat', 'generate', 'embed'].includes(req.params.action)) return next();
  res.set('Allow', 'POST');
  throw new ApiError(405, 'Используйте POST с телом JSON и заголовком Authorization: Bearer <ключ модели>');
});

app.use('/vendor/webauthn.js', (_req, res) => res.sendFile(fileURLToPath(new URL('../node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js', import.meta.url))));
app.use('/vendor/flags', express.static(fileURLToPath(new URL('../node_modules/flag-icons', import.meta.url))));
app.get(['/', '/index.html', '/login'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  const authenticated = Boolean(session(req));
  if (req.path === '/login' && authenticated) return res.redirect('/');
  res.sendFile(fileURLToPath(new URL(authenticated ? '../private/panel.html' : '../public/index.html', import.meta.url)));
});
app.get('/map-globe.js', auth, (_req, res) => {
  res.set('Cache-Control', 'no-cache').sendFile(fileURLToPath(new URL('../private/assets/map-globe.js', import.meta.url)));
});
app.get('/panel.css', auth, (_req, res) => {
  res.set('Cache-Control', 'no-cache').sendFile(fileURLToPath(new URL('../private/assets/panel.css', import.meta.url)));
});
app.get('/panel.js', auth, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(fileURLToPath(new URL('../private/assets/panel.js', import.meta.url)));
});
app.get('/login.js', (_req, res) => {
  res.sendFile(fileURLToPath(new URL('../private/assets/login.js', import.meta.url)));
});
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
app.use((_req, _res, next) => next(new ApiError(404, 'Маршрут не найден')));
app.use((error, _req, res, _next) => {
  if (res.headersSent) return res.destroy();
  if (error instanceof ApiError) return res.status(error.status).json({ error: error.message });
  if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') return res.status(error.status).json({ error: 'Некорректный или слишком большой JSON' });
  console.error('Unexpected request error:', error.name, error.code || '');
  res.status(500).json({ error: 'Внутренняя ошибка панели' });
});

const server = app.listen(Number(process.env.PORT || 3001), process.env.BIND_HOST || '127.0.0.1', () => {
  console.log(`Node Router: ${origin.origin}`);
  startInventory();
  startWorker();
  startCdnWorker();
  remna.startWorker();
  startRemnawaveSync();
  startHealthWorker();
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
});
