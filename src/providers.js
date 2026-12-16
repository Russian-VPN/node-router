import { fetch, ProxyAgent, Socks5ProxyAgent } from 'undici';
import { box, config, recordAccountApiLog } from './store.js';

export class ApiError extends Error {
  constructor(status, message, upstreamStatus) {
    super(message);
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

const proxyAgents = new Map();
export function proxyAddress(input, protocol = 'socks5') {
  if (!input) return '';
  if (!['http', 'https', 'socks5'].includes(protocol)) throw new ApiError(400, 'Выберите тип прокси');
  let url;
  try { url = new URL(input.includes('://') ? input : `${protocol}://${input}`); }
  catch { throw new ApiError(400, 'Неверный адрес прокси'); }
  if (!['http:', 'https:', 'socks5:'].includes(url.protocol) || !url.hostname || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new ApiError(400, 'Укажите HTTP(S) или SOCKS5-прокси: socks5://user:pass@host:1080');
  }
  try { decodeURIComponent(url.username); decodeURIComponent(url.password); }
  catch { throw new ApiError(400, 'Некорректное кодирование учётных данных прокси'); }
  if (url.protocol === 'socks5:' && [url.username, url.password].some(value => Buffer.byteLength(decodeURIComponent(value)) > 255)) {
    throw new ApiError(400, 'Логин и пароль SOCKS5 должны быть не длиннее 255 байт');
  }
  return url.href;
}

function dispatcher(account) {
  if (!account.proxy) return undefined;
  const current = proxyAgents.get(account.id);
  if (current?.encrypted === account.proxy) return current.agent;
  const url = new URL(box.open(account.proxy));
  const token = url.username || url.password
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')
    : undefined;
  const agent = url.protocol === 'socks5:' ? new Socks5ProxyAgent(url) : new ProxyAgent({ uri: url.origin, token });
  proxyAgents.set(account.id, { encrypted: account.proxy, agent });
  current?.agent.close().catch(() => {});
  return agent;
}

export async function proxyCountry(account) {
  if (!account.proxy) return null;
  try {
    // No Vultr credentials are sent to this service. The proxy supplies the exit IP.
    const result = await jsonRequest('Proxy location', 'https://ipwho.is/', { dispatcher: dispatcher(account) });
    if (result.success !== true || !/^[A-Z]{2}$/.test(result.country_code || '')) return null;
    return { code: result.country_code, name: result.country, checkedAt: Date.now() };
  } catch { return null; }
}

async function jsonRequest(provider, url, options, onResponse) {
  try {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20000), redirect: 'error' });
    onResponse?.(response.status);
    if (!response.ok) {
      let detail = '';
      try {
        const data = await response.json();
        if (typeof data.error === 'string') detail = data.error;
        else if (provider === 'Linode' && Array.isArray(data.errors)) {
          detail = data.errors.map(error => error?.reason).filter(reason => typeof reason === 'string').join(' · ');
        }
      } catch { /* Some upstreams return HTML errors. */ }
      const authorization = options.headers?.Authorization;
      if (authorization) detail = detail.replaceAll(authorization.replace(/^Bearer /, ''), '[secret]');
      detail = detail.slice(0, 500);
      throw new ApiError(response.status === 404 ? 404 : 502, `${provider}: HTTP ${response.status}${detail ? ` — ${detail}` : ''}`, response.status);
    }
    return response.status === 204 ? null : await response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, `${provider}: запрос не завершён. Проверьте сеть и настройки прокси.`);
  }
}

const vultrCache = new Map();
export const vultrCatalogCache = { cacheMs: 3600000 };
export const cloudProvider = account => account?.provider || 'vultr';
export const cloudLabel = account => cloudProvider(account) === 'linode' ? 'Linode' : 'Vultr';

function cachedVultr(account, key, cacheMs, refresh, load) {
  if (!cacheMs) return load();
  const cacheKey = JSON.stringify([account.id, account.token, account.proxy, key]);
  const current = vultrCache.get(cacheKey);
  if (current && (current.pending || (!refresh && current.expiresAt > Date.now()))) return current.promise;

  const entry = { accountId: account.id, key, pending: true };
  entry.promise = load().then(result => {
    entry.expiresAt = Date.now() + cacheMs;
    entry.pending = false;
    return result;
  }, error => {
    if (vultrCache.get(cacheKey) === entry) vultrCache.delete(cacheKey);
    throw error;
  });
  if (vultrCache.size >= 500) vultrCache.delete(vultrCache.keys().next().value);
  vultrCache.set(cacheKey, entry);
  return entry.promise;
}

export function invalidateVultrAccount(accountId, instancesOnly = false) {
  for (const [key, entry] of vultrCache) {
    if (entry.accountId !== accountId) continue;
    if (instancesOnly && !/^(?:\/account$|\/regions\/[^/]+\/availability$|list:\/instances[?:])/.test(entry.key)) continue;
    vultrCache.delete(key);
  }
}

function cloudRequest(account, path, method, body, { cacheMs, refresh, filter } = {}) {
  const provider = cloudLabel(account);
  const base = provider === 'Linode' ? 'https://api.linode.com/v4' : 'https://api.vultr.com/v2';
  const load = async () => {
    const options = {
      method, dispatcher: dispatcher(account),
      headers: { Authorization: `Bearer ${box.open(account.token)}`, ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(filter ? { 'X-Filter': JSON.stringify(filter) } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    };
    const time = Date.now();
    const start = performance.now();
    let status = null;
    let error = null;
    try {
      return await jsonRequest(provider, `${base}${path}`, options, code => { status = code; });
    } catch (failure) {
      if (status === null) error = 'Ответ не получен. Проверьте сеть и прокси.';
      else if (provider === 'Vultr' && status === 401 && /this account is currently closed/i.test(failure.message)) error = 'Аккаунт закрыт Vultr.';
      else if (status < 400) error = `Не удалось обработать ответ ${provider}.`;
      throw failure;
    } finally {
      try {
        recordAccountApiLog(account.id, { time, method, path: path.split(/[?#]/, 1)[0], status, error, durationMs: Math.round(performance.now() - start) });
      } catch (failure) {
        console.error(`${provider} API log write failed:`, failure.name);
      }
    }
  };
  if (method === 'GET') return cachedVultr(account, filter ? `${path}:${JSON.stringify(filter)}` : path, cacheMs, refresh, load);
  const instancesOnly = provider === 'Vultr';
  invalidateVultrAccount(account.id, instancesOnly);
  return load().finally(() => invalidateVultrAccount(account.id, instancesOnly));
}

export async function vultr(account, path, method = 'GET', body, options) {
  if (cloudProvider(account) !== 'vultr') throw new ApiError(400, 'Этот запрос доступен только для Vultr');
  return cloudRequest(account, path, method, body, options);
}

export async function linode(account, path, method = 'GET', body, options) {
  if (cloudProvider(account) !== 'linode') throw new ApiError(400, 'Этот запрос доступен только для Linode');
  return cloudRequest(account, path, method, body, options);
}

export function linodeList(account, path, { cacheMs, refresh, filter } = {}) {
  const key = `list:${path}:${JSON.stringify(filter ?? null)}`;
  return cachedVultr(account, key, cacheMs, refresh, async () => {
    const rows = [];
    for (let page = 1; ; page++) {
      const response = await linode(account, `${path}?page_size=100&page=${page}`, 'GET', undefined, { filter });
      if (!Array.isArray(response?.data) || !Number.isSafeInteger(response.pages) || response.pages < 0 || response.pages > 1000) {
        throw new ApiError(502, 'Linode вернул неполный список');
      }
      rows.push(...response.data);
      if (page >= response.pages) return rows;
    }
  });
}

export function vultrList(account, path, field, { cacheMs, refresh } = {}) {
  return cachedVultr(account, `list:${path}:${field}`, cacheMs, refresh, () => fetchVultrList(account, path, field));
}

async function fetchVultrList(account, path, field) {
  const params = new URLSearchParams({ per_page: '100' });
  const result = [];
  const seen = new Set();
  do {
    const data = await vultr(account, `${path}${path.includes('?') ? '&' : '?'}${params}`);
    if (!Array.isArray(data?.[field])) throw new ApiError(502, 'Vultr вернул неполный список');
    result.push(...data[field]);
    const next = data.meta?.links?.next;
    if (!next) return result;
    if (seen.has(next)) throw new ApiError(502, 'Vultr вернул повторяющийся курсор');
    seen.add(next);
    params.set('cursor', next);
  } while (true);
}

export const gpuPlans = async (account, options) => (await vultrList(account, '/plans', 'plans', options))
  .filter(plan => {
    const brand = plan.gpu_brand?.toLowerCase();
    const type = plan.gpu_type || '';
    if (plan.deploy_ondemand === false || !plan.locations?.length) return false;
    if (brand && brand !== 'none') return brand === 'nvidia';
    return /^nvidia/i.test(type) || /^vcg[-_](?:a16|a40|a100|h100|h200|l40s?|b200|b300)(?:[-_]|$)/i.test(plan.id);
  })
  .map(plan => {
    const advertised = plan.id.match(/-(\d+)vram(?:-|$)/i);
    return { ...plan, estimated_vram_gb: !plan.gpu_vram_gb && advertised ? Number(advertised[1]) : null };
  });

export async function regionAvailability(account, region, options) {
  if (typeof region !== 'string' || !/^[a-z0-9-]{2,32}$/.test(region)) {
    throw new ApiError(400, 'Некорректный код региона Vultr');
  }
  const path = `/regions/${region}/availability`;
  return cachedVultr(account, path, options?.cacheMs, options?.refresh, async () => {
    const response = await vultr(account, path);
    if (!Array.isArray(response?.available_plans)) throw new ApiError(502, 'Vultr не вернул список доступных тарифов');
    return response.available_plans;
  });
}

export function billingNumber(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function accountRunway(account, instances, plans) {
  const balance = billingNumber(account?.balance);
  const pendingCharges = billingNumber(account?.pending_charges);
  const prepayment = billingNumber(account?.prepayment_remaining);
  const catalog = new Map(plans.map(plan => [plan.id, plan]));
  const rates = instances.map(instance => {
    const plan = catalog.get(instance.plan);
    const price = plan?.location_cost?.[instance.region];
    const spot = instance.is_preemptible === true || instance.preemptible === true || instance.billing_type === 'preemptible';
    const rate = spot ? (price?.hourly_cost_preemptible ?? plan?.hourly_cost_preemptible) : (price?.hourly_cost ?? plan?.hourly_cost);
    return billingNumber(rate);
  });
  const unknownRates = rates.filter(rate => rate === null).length;
  const hourlyCost = rates.reduce((sum, rate) => sum + (rate ?? 0), 0);
  // A negative balance is a cash credit. Promotional credit cannot pay an old invoice.
  const promoCredit = billingNumber(account?.promoCreditForInstances) ?? 0;
  const availableCredit = promoCredit > 0 ? Math.max(0, -balance) + promoCredit : -balance;
  const estimatedCredit = balance !== null && pendingCharges !== null
    ? Math.round(Math.max(0, availableCredit - pendingCharges) * 100) / 100
    : null;
  return { balance, pendingCharges, prepayment, hourlyCost, unknownRates, estimatedCredit,
    hours: estimatedCredit !== null && hourlyCost > 0 && !unknownRates ? estimatedCredit / hourlyCost : null };
}

export function hfToken() {
  const value = config.get('hf');
  return value ? box.open(value.token) : '';
}

export function huggingFace(path, token = hfToken()) {
  return jsonRequest('Hugging Face', `https://huggingface.co/api${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

const ollamaPattern = /^[a-z0-9][a-z0-9._-]{0,79}(?:\/[a-z0-9][a-z0-9._-]{0,79})?(?::[a-z0-9][a-z0-9._-]{0,79})?$/i;
const hfPattern = /^[a-z0-9][a-z0-9_.-]{0,95}\/[a-z0-9][a-z0-9_.-]{0,95}$/i;
const filePattern = /^[a-z0-9_+.-][a-z0-9_+./ -]{0,240}\.gguf$/i;

const ollamaCatalogCache = new Map();
export async function ollamaCatalog(query = '', model) {
  if (model !== undefined && (typeof model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(model))) {
    throw new ApiError(400, 'Некорректное имя модели каталога Ollama');
  }
  const url = model ? `https://ollama.com/library/${model}/tags` : `https://ollama.com/search?${new URLSearchParams({ q: query })}`;
  const cached = ollamaCatalogCache.get(url);
  if (cached?.expiresAt > Date.now()) return cached.items;
  let html;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(); }
    html = await response.text();
  } catch { throw new ApiError(502, 'Каталог Ollama недоступен. Имя модели можно ввести вручную.'); }
  const links = [...html.matchAll(/\bhref=["']\/library\/([a-z0-9][a-z0-9._:-]{0,160})["']/gi)].map(match => match[1]);
  const items = [...new Set(links.filter(name => model ? name.startsWith(`${model}:`) && !name.endsWith('-cloud') : !name.includes(':')))]
    .slice(0, model ? 500 : 50);
  if (ollamaCatalogCache.size >= 100) ollamaCatalogCache.delete(ollamaCatalogCache.keys().next().value);
  ollamaCatalogCache.set(url, { items, expiresAt: Date.now() + 5 * 60000 });
  return items;
}

export async function hfModel(repo) {
  if (typeof repo !== 'string' || !hfPattern.test(repo)) throw new ApiError(400, 'Укажите репозиторий в формате автор/модель');
  const data = await huggingFace(`/models/${repo}?blobs=true`);
  const files = (data.siblings ?? []).filter(file => filePattern.test(file.rfilename)
    && !file.rfilename.split('/').some(part => !part || part === '.' || part === '..')
    && !/-\d{5}-of-\d{5}\.gguf$/i.test(file.rfilename)
    && !/(^|\/)mmproj/i.test(file.rfilename));
  if (!/^[a-f0-9]{40}$/i.test(data.sha || '')) throw new ApiError(502, 'Hugging Face не вернул ревизию модели');
  return { data, files };
}

export async function resolveModel(input) {
  if (input?.source === 'hf') {
    const { data, files } = await hfModel(input.repo);
    const file = files.find(value => value.rfilename === input.file);
    if (!file) throw new ApiError(400, 'Выберите поддерживаемый одиночный GGUF-файл');
    if ((data.private || data.gated) && !hfToken()) throw new ApiError(400, 'Для этой модели нужен токен Hugging Face с доступом к репозиторию');
    return {
      source: 'hf', name: 'deployed-model:latest', display: input.repo, file: input.file,
      bytes: file.lfs?.size || file.size || null,
      sha256: /^[a-f0-9]{64}$/i.test(file.lfs?.sha256 || '') ? file.lfs.sha256 : null,
      useToken: Boolean(data.gated || data.private),
      url: `https://huggingface.co/${input.repo}/resolve/${data.sha}/${input.file.split('/').map(encodeURIComponent).join('/')}`,
    };
  }
  if (input?.source !== 'ollama' || typeof input.name !== 'string' || !ollamaPattern.test(input.name)) {
    throw new ApiError(400, 'Укажите модель Ollama, например qwen2.5:7b');
  }
  const [model, tag = 'latest'] = input.name.split(':');
  const repo = model.includes('/') ? model : `library/${model}`;
  const manifest = await jsonRequest('Ollama Registry', `https://registry.ollama.ai/v2/${repo}/manifests/${tag}`, {
    headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json' },
  });
  const layers = manifest.layers?.filter(layer => /\.image\.(model|adapter|projector)$/.test(layer.mediaType));
  const bytes = layers?.reduce((sum, layer) => sum + Number(layer.size), 0) || null;
  return { source: 'ollama', name: `${model}:${tag}`, display: `${model}:${tag}`, bytes };
}

export function compatibility(plan, model) {
  const GiB = 1024 ** 3;
  const weights = model.bytes ? model.bytes / GiB : null;
  const vram = Number(plan.gpu_vram_gb || plan.estimated_vram_gb) || null;
  const required = weights ? Math.ceil(weights * 1.15 + 2) : null;
  const disk = Number(plan.disk) || null;
  const diskRequired = weights ? Math.ceil(weights * (model.source === 'hf' ? 2 : 1) + 15) : null;
  const result = { weights, vram, vramEstimated: Boolean(plan.estimated_vram_gb), required, disk, diskRequired };
  if (disk && diskRequired && diskRequired > disk) return { ...result, status: 'insufficient', reason: 'Недостаточно места на системном диске.' };
  if (vram && required && required > vram) return { ...result, status: 'insufficient', reason: 'Для полной загрузки на GPU может не хватить видеопамяти.' };
  if (!vram || !required || !disk) return { ...result, status: 'unknown', reason: 'Нет точных данных о размере весов, диске или VRAM.' };
  return { ...result, status: 'likely', reason: 'По объёму весов модель должна поместиться. Фактический расход зависит от архитектуры и контекста.' };
}

export const contextSizes = [2048, 4096, 8192, 16384, 32768];

export function modelContext(fit, requested = 'auto') {
  if (requested !== 'auto' && !contextSizes.includes(requested)) throw new ApiError(400, 'Выберите допустимый размер контекста');
  // KV cache size depends on the architecture. Reserve 1 GiB per 4096 tokens as a planning estimate.
  const available = fit.vram && fit.weights ? fit.vram - fit.weights * 1.15 - 2 : null;
  const budget = available === null ? null : Math.floor(available * 4096);
  const recommended = budget === null ? 4096 : contextSizes.filter(size => size <= budget).at(-1) || 2048;
  const tokens = requested === 'auto' ? recommended : requested;
  return { mode: requested === 'auto' ? 'auto' : 'manual', tokens, recommended,
    warning: budget !== null && tokens > budget ? 'Для такого контекста может не хватить VRAM: часть нагрузки перейдёт на CPU.' : null };
}
