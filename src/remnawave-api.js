import { createHash, randomUUID } from 'node:crypto';
import { config, box } from './store.js';
import { DOMAIN, resolveHost } from './inventory/probes.js';
import { ApiError } from './providers.js';

const key = 'remnawave-api';
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && !!value.trim();
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;
const badData = () => new ApiError(502, 'Remnawave вернула неполные данные. Проверьте адрес и версию API.');
const conflict = () => new ApiError(409, 'Настройки Remnawave изменились. Синхронизируйте данные и откройте редактор заново.');
const fingerprint = value => createHash('sha256').update(JSON.stringify(value, (_, item) =>
  object(item) ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item)).digest('hex');

function connection(input) {
  let url;
  try { url = new URL(input?.url); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\/(?:api\/?)?$/.test(url.pathname))
    throw new ApiError(400, 'Укажите HTTPS-адрес панели без параметров, например https://panel.example.org');
  const token = typeof input.token === 'string' ? input.token.trim().replace(/^Bearer\s+/i, '') : '';
  if (!/^[\x21-\x7e]{1,8192}$/.test(token)) throw new ApiError(400, 'Проверьте API-токен Remnawave');
  return { url: url.origin, id: randomUUID(), token: box.seal(token) };
}

// Keep upstream credentials, error bodies and unrestricted API paths out of the browser.
async function request(conn, path, patch) {
  const token = box.open(conn.token);
  try {
    const response = await fetch(conn.url + '/api/' + path, {
      method: patch ? 'PATCH' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', ...(patch && { 'Content-Type': 'application/json' }) },
      body: patch && JSON.stringify(patch),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const reason = {
        400: 'Панель отклонила параметры конфигурации',
        401: 'Неверный или отозванный API-токен',
        403: 'Недостаточно прав API-токена',
        404: 'Объект или метод API не найден',
        429: 'Слишком много запросов, повторите позже',
      }[response.status] || 'Ошибка API';
      throw new ApiError(502, 'Remnawave · ' + reason + ' (' + path.split('/')[0] + ', HTTP ' + response.status + ')', response.status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) throw new ApiError(502, 'Ответ Remnawave больше 16 МБ');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data?.error || data?.success === false || data?.response == null) throw badData();
    return data.response;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof SyntaxError) throw badData();
    throw new ApiError(502, 'Не удалось получить ответ Remnawave. Проверьте доступность панели и HTTPS.');
  }
}

function list(data, field) {
  const items = Array.isArray(data) ? data : data?.[field];
  if (!Array.isArray(items) || (data.total != null && data.total !== items.length) ||
      items.some(item => !uuid(item?.uuid)) || new Set(items.map(i => i.uuid)).size !== items.length) throw badData();
  return items;
}

function inboundRefs(items) {
  if (!Array.isArray(items)) throw badData();
  return items.map(item => {
    if (uuid(item)) return { uuid: item };
    if (!uuid(item?.uuid) || !string(item.tag)) throw badData();
    return { uuid: item.uuid, tag: item.tag, port: port(item.port) ? item.port : null,
      type: String(item.type || ''), network: String(item.network || '') };
  });
}

function profileView(conn, profile) {
  if (!uuid(profile?.uuid) || !string(profile.name) || !Array.isArray(profile.nodes)) throw badData();
  const nodes = list(profile.nodes).map(n => ({ uuid: n.uuid, name: String(n.name || n.uuid) }))
    .sort((a, b) => a.uuid.localeCompare(b.uuid));
  const inbounds = inboundRefs(profile.inbounds);
  const outbounds = Array.isArray(profile.config?.outbounds) ? profile.config.outbounds.map(o => o?.tag).filter(string) : [];
  return { uuid: profile.uuid, name: profile.name, nodes, inbounds, outbounds,
    revision: fingerprint([conn.id, profile.uuid, profile.name, profile.updatedAt, profile.config, inbounds, nodes]) };
}

function nodeView(conn, node) {
  const profile = node.configProfile;
  if (!string(node.name) || !string(node.address) || !object(profile) ||
      (profile.activeConfigProfileUuid != null && !uuid(profile.activeConfigProfileUuid))) throw badData();
  const active = profile.activeConfigProfileUuid == null ? profile.activeInbounds ?? [] : profile.activeInbounds;
  const binding = { profileId: profile.activeConfigProfileUuid, inbounds: inboundRefs(active) };
  const ips = Array.isArray(node.ips) ? node.ips.map(i => i?.ip).filter(string) : [];
  return { uuid: node.uuid, name: node.name, address: node.address, ips, ...binding,
    connected: node.isConnected === true, disabled: node.isDisabled === true,
    revision: fingerprint([conn.id, node.uuid, node.name, node.address, binding]) };
}

function hostView(conn, host) {
  if (!string(host.remark) || !string(host.address) || !port(host.port) || typeof host.isDisabled !== 'boolean') throw badData();
  return { uuid: host.uuid, remark: host.remark, address: host.address, port: host.port, isDisabled: host.isDisabled,
    sni: String(host.sni || ''), path: String(host.path || ''), profileId: host.inbound?.configProfileUuid,
    inboundId: host.inbound?.configProfileInboundUuid, revision: fingerprint([conn.id, host]) };
}

async function readInventory(conn) {
  let hostsError = '';
  const [profiles, nodes, hosts] = await Promise.all([
    request(conn, 'config-profiles'), request(conn, 'nodes'),
    request(conn, 'hosts').catch(error => {
      if (error.upstreamStatus !== 403) throw error;
      hostsError = error.message;
      return [];
    }),
  ]);
  return {
    profiles: list(profiles, 'configProfiles').map(p => profileView(conn, p)),
    nodes: list(nodes, 'nodes').map(n => nodeView(conn, n)),
    hosts: list(hosts, 'hosts').map(h => hostView(conn, h)),
    hostsError, syncedAt: Date.now(),
  };
}

async function readProfile(conn, id) {
  if (!uuid(id)) throw new ApiError(400, 'Неверный идентификатор профиля');
  const profile = await request(conn, 'config-profiles/' + id);
  if (profile.uuid !== id || !object(profile.config)) throw badData();
  return { ...profileView(conn, profile), config: profile.config };
}

function profilePatch(current, next) {
  const objects = value => Array.isArray(value) && value.every(object);
  if (!object(next) || !objects(next.inbounds) || !objects(next.outbounds) ||
      (next.routing !== undefined && (!object(next.routing) || (next.routing.rules !== undefined && !objects(next.routing.rules)))))
    throw new ApiError(400, 'Нужен объект Xray с массивами inbounds и outbounds. Проверьте routing.rules.');
  const tags = next.inbounds.map(i => i.tag).filter(string);
  if (new Set(tags).size !== tags.length || current.inbounds.some(i => !tags.includes(i.tag)))
    throw new ApiError(400, 'Сохраните все существующие теги входов, чтобы не потерять привязки нод и хостов.');
  if (fingerprint(current.config) === fingerprint(next)) throw new ApiError(400, 'Профиль не изменился');
  return { config: next };
}

function nodePatch(data, input) {
  const target = data.profiles.find(p => p.uuid === input.profileId);
  if (!target || target.revision !== input.profileRevision) throw conflict();
  const ids = input.inbounds;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !target.inbounds.some(i => i.uuid === id)))
    throw new ApiError(400, 'Выберите входы из указанного профиля');
  return { configProfile: { activeConfigProfileUuid: target.uuid, activeInbounds: ids } };
}

function hostPatch(current, input) {
  const { remark, address, port: number, sni, path, isDisabled } = input;
  if (!string(remark) || remark.length > 100 || !string(address) || /[\s/]/.test(address) || !port(number) ||
      typeof sni !== 'string' || typeof path !== 'string' || typeof isDisabled !== 'boolean')
    throw new ApiError(400, 'Проверьте название, адрес, порт и параметры хоста');
  const changes = Object.entries({ remark, address, port: number, sni, path, isDisabled }).filter(([k, v]) => current[k] !== v);
  if (!changes.length) throw new ApiError(400, 'Хост не изменился');
  return Object.fromEntries(changes.map(([k, v]) => [k, v === '' ? null : v]));
}

// DNS supplies matching hints only. Keep SSH targets and panel addresses intact.
// Return all candidates for a shared IP so Flow Studio can ask the user to choose.
export async function matchRegistryDomains(nodes, servers, resolve = resolveHost) {
  if (!servers.length || !nodes.length) return nodes.map(n => ({ ...n, aliases: [] }));
  const hosts = new Set(servers.map(s => s.host.toLowerCase()));
  const names = new Set(nodes.map(n => n.address.toLowerCase()));
  const domains = new Set([...hosts, ...names].filter(host => DOMAIN.test(host)));
  const resolved = new Map();
  await Promise.all([...domains].map(async domain => {
    const addresses = await resolve(domain);
    if (addresses.size === 1) resolved.set(domain, [...addresses][0]);
  }));

  const byIp = new Map();
  for (const host of hosts) {
    if (names.has(host) && DOMAIN.test(host)) continue;
    const ip = resolved.get(host) || host;
    if (!byIp.has(ip)) byIp.set(ip, []);
    byIp.get(ip).push(host);
  }
  return nodes.map(node => {
    const address = node.address.toLowerCase();
    const ips = new Set([resolved.get(address) || address, ...node.ips]);
    const aliases = [...ips].flatMap(ip => byIp.get(ip) || []).filter(host => host !== address && !node.ips.includes(host));
    return { ...node, aliases: aliases.sort() };
  });
}

// A single Node Router instance owns the local connection. Only summaries live
// in the refresh cache. Never let an old refresh race a reconnect or a PATCH.
export function remnawaveRoutes(api, listServers = async () => []) {
  async function load(panel) {
    const data = await readInventory(panel);
    const servers = await listServers().catch(() => []);
    return { ...data, nodes: await matchRegistryDomains(data.nodes, servers) };
  }
  let conn = config.get(key);
  let snapshot = null, busy = false, error = '';
  const status = () => conn ? { connected: true, url: conn.url, id: conn.id, error, ...snapshot }
    : { connected: false, url: process.env.REMNAWAVE_URL || '' };
  const exclusive = async task => {
    if (busy) throw new ApiError(409, 'Идёт обмен с Remnawave. Повторите через несколько секунд.');
    busy = true;
    try { return await task(); }
    finally { busy = false; }
  };
  function check(id) {
    if (!conn || conn.id !== id) throw conflict();
  }
  async function refresh() {
    try {
      snapshot = await load(conn);
      error = '';
    } catch (failure) {
      error = failure instanceof ApiError ? failure.message : 'Ошибка синхронизации Remnawave';
    }
    return status();
  }

  api.get('/remnawave/panel', (_req, res) => res.json(status()));
  api.put('/remnawave/panel', async (req, res) => res.json(await exclusive(async () => {
    if (req.body?.id !== conn?.id) throw conflict();
    const next = connection(req.body);
    const initial = await load(next);
    config.set(key, next);
    conn = next;
    snapshot = initial;
    error = '';
    return status();
  })));
  api.delete('/remnawave/panel', async (req, res) => res.json(await exclusive(() => {
    check(req.body?.id);
    config.delete(key);
    conn = snapshot = null;
    return status();
  })));
  api.post('/remnawave/panel/sync', async (req, res) => res.json(await exclusive(() => {
    check(req.body?.id);
    return refresh();
  })));
  api.get('/remnawave/panel/profiles/:uuid', async (req, res) => {
    check(req.query.id);
    const profile = await readProfile(conn, req.params.uuid);
    check(req.query.id);
    return res.json(profile);
  });

  async function update(kind, id, input) {
    check(input?.id);
    if (input.confirm !== true || !uuid(id)) throw new ApiError(400, 'Подтвердите изменение в Remnawave');
    const profile = kind === 'profiles';
    const path = profile ? 'config-profiles' : kind;
    const data = profile ? null : await readInventory(conn);
    const current = profile ? await readProfile(conn, id) : data[kind].find(item => item.uuid === id);
    if (!current || current.revision !== input.revision) throw conflict();

    let patch;
    if (profile) {
      if (input.flowRevision !== undefined && input.flowRevision !== config.get('flow-studio')?.revision)
        throw new ApiError(409, 'Схема изменилась. Снова проверьте план в Flow Studio.');
      patch = profilePatch(current, input.config);
    } else if (kind === 'nodes') patch = nodePatch(data, input);
    else patch = hostPatch(current, input);

    // A lost response is ambiguous. Re-read once, never repeat a write.
    let failure;
    try { await request(conn, path, { uuid: id, ...patch }); }
    catch (e) {
      if (e.upstreamStatus >= 400 && e.upstreamStatus < 500) throw e;
      failure = e;
    }
    const state = await refresh();
    let ok = false;
    if (profile) {
      const result = await readProfile(conn, id).catch(() => null);
      ok = !!result && fingerprint(result.config) === fingerprint(patch.config);
    } else if (!state.error) {
      const result = state[kind].find(item => item.uuid === id);
      if (kind === 'nodes') {
        ok = result?.profileId === input.profileId &&
          fingerprint(result.inbounds.map(i => i.uuid).sort()) === fingerprint([...input.inbounds].sort());
      } else ok = !!result && Object.entries(patch).every(([k, v]) => result[k] === (v ?? ''));
    }
    if (!ok) throw new ApiError(502, (failure ? 'Ответ на запись не получен.' : 'Результат записи не подтверждён.') +
      ' Сверьте данные в Remnawave перед повтором.');
    return state;
  }
  for (const kind of ['profiles', 'nodes', 'hosts']) {
    api.put('/remnawave/panel/' + kind + '/:uuid', async (req, res) =>
      res.json(await exclusive(() => update(kind, req.params.uuid, req.body))));
  }

  const tick = () => { if (conn && !busy) void exclusive(refresh); };
  return () => {
    tick();
    return setInterval(tick, 60000).unref();
  };
}
