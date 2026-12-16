import { isIPv4 } from 'node:net';
import { ApiError, billingNumber, cloudLabel, cloudProvider, gpuPlans, linode, linodeList, regionAvailability, vultr, vultrCatalogCache, vultrList } from './providers.js';

const ubuntuImage = 'linode/ubuntu24.04';
const isLinode = account => cloudProvider(account) === 'linode';
const instancePath = (account, id) => `${isLinode(account) ? '/linode' : ''}/instances/${encodeURIComponent(id)}`;
const cpuClasses = new Set(['nanode', 'standard', 'highmem', 'dedicated', 'premium']);

export function cloudInstanceLabel(account, uuid) {
  const prefix = isLinode(account) ? 'nr' : 'ollama-panel';
  return `${prefix}-${uuid}`;
}

export function supportsDeployment(account, type) {
  return cloudProvider(account) === 'vultr' || (isLinode(account) && ['cdn', 'remna'].includes(type));
}

export function cloudProfile(account, options) {
  return isLinode(account) ? linode(account, '/account', 'GET', undefined, options) : vultr(account, '/account', 'GET', undefined, options);
}

export function cloudBilling(account, response) {
  if (!isLinode(account)) return response?.account;
  if (!response || !Object.hasOwn(response, 'balance')) return null;
  const billing = { balance: response.balance, pending_charges: response.balance_uninvoiced };
  if (!Array.isArray(response.active_promotions)) return billing;

  let promoCredit = 0;
  let promoCreditForInstances = 0;
  for (const promotion of response.active_promotions) {
    const expiresAt = promotion?.expire_dt;
    if (typeof expiresAt === 'string' && Date.parse(expiresAt.replace(/(T\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/, '$1Z')) <= Date.now()) continue;
    const remaining = billingNumber(promotion?.credit_remaining);
    if (remaining === null || remaining <= 0) continue;
    promoCredit += remaining;
    if (!['all', 'linode'].includes(promotion.service_type)) continue;
    const monthly = billingNumber(promotion.this_month_credit_remaining);
    if (monthly !== null) promoCreditForInstances += Math.max(0, Math.min(remaining, monthly));
  }
  return { ...billing, promoCredit, promoCreditForInstances };
}

export async function cloudRegions(account) {
  if (!isLinode(account)) return vultrList(account, '/regions', 'regions', vultrCatalogCache);
  const regions = await linodeList(account, '/regions', vultrCatalogCache);
  return regions.map(region => ({ id: region.id, city: region.label, country: region.country?.toUpperCase(),
    compute: region.status === 'ok' && region.capabilities?.includes('Linodes') && region.capabilities.includes('Metadata') }));
}

export async function cloudPlans(account) {
  if (!isLinode(account)) return vultrList(account, '/plans', 'plans', vultrCatalogCache);
  const types = await linodeList(account, '/linode/types', vultrCatalogCache);
  return types.map(type => ({ id: type.id, label: type.label, ram: type.memory, type: type.class,
    gpus: type.gpus, acceleratedDevices: type.accelerated_devices, hourly_cost: type.price?.hourly, monthly_cost: type.price?.monthly,
    location_cost: Object.fromEntries((type.region_prices || []).map(price => [price.id, { hourly_cost: price.hourly, monthly_cost: price.monthly }])) }));
}

export async function deploymentPlans(account, type) {
  if (!supportsDeployment(account, type)) throw new ApiError(400, 'GPU-развёртывания доступны только на Vultr');
  if (type === 'gpu') return gpuPlans(account, vultrCatalogCache);
  const plans = await cloudPlans(account);
  if (!isLinode(account)) return plans.filter(plan => plan.type === 'vc2' && plan.ram >= 1024 && plan.deploy_ondemand !== false);
  const locations = (await cloudRegions(account)).filter(region => region.compute).map(region => region.id);
  return plans.filter(plan => cpuClasses.has(plan.type) && plan.gpus === 0 && !plan.acceleratedDevices && plan.ram >= 1024)
    .map(plan => ({ ...plan, locations }));
}

export async function cloudAvailability(account, region, options) {
  if (!isLinode(account)) return regionAvailability(account, region, options);
  if (typeof region !== 'string' || !/^[a-z0-9-]{2,32}$/.test(region)) throw new ApiError(400, 'Некорректный регион Linode');
  const rows = await linodeList(account, '/regions/availability', { ...options, filter: { region } });
  return rows.filter(row => row.region === region && row.available === true).map(row => row.plan);
}

export async function cloudUbuntu(account) {
  if (isLinode(account)) return ubuntuImage;
  const images = await vultrList(account, '/os', 'os', vultrCatalogCache);
  const ubuntu = images.find(os => /^Ubuntu 24\.04\b/.test(os.name) && ['x64', 'x86_64', 'amd64'].includes(os.arch));
  if (!ubuntu) throw new ApiError(502, 'Vultr не вернул образ Ubuntu 24.04 x64');
  return ubuntu.id;
}

function linodeInstance(instance) {
  if (!Number.isSafeInteger(instance?.id) || instance.id <= 0) return null;
  const running = instance.status === 'running';
  return { id: String(instance.id), label: instance.label, tags: instance.tags, plan: instance.type, region: instance.region,
    main_ip: Array.isArray(instance.ipv4) ? instance.ipv4.find(isIPv4) : undefined,
    status: running ? 'active' : instance.status, power_status: instance.status };
}

export async function cloudInstances(account, options) {
  if (!isLinode(account)) return vultrList(account, '/instances', 'instances', options);
  return (await linodeList(account, '/linode/instances', options)).map(linodeInstance).filter(Boolean);
}

export async function findCloudInstance(account, label) {
  const instances = isLinode(account)
    ? await cloudInstances(account, { filter: { label } })
    : await vultrList(account, `/instances?tag=${encodeURIComponent(label)}`, 'instances');
  return instances.find(instance => instance.label === label && Array.isArray(instance.tags) && instance.tags.includes(label));
}

export async function createCloudInstance(account, deployment, userData) {
  const { region, plan, label, osId, keys } = deployment;
  if (isLinode(account)) {
    const instance = await linode(account, '/linode/instances', 'POST', { region, type: plan, image: osId, label,
      tags: [label], authorized_keys: [keys.publicKey.trim()], metadata: { user_data: userData }, backups_enabled: false });
    return linodeInstance(instance);
  }
  const result = await vultr(account, '/instances', 'POST', { region, plan, os_id: osId, label,
    tags: [label], backups: 'disabled', user_data: userData });
  return result?.instance;
}

export async function getCloudInstance(account, id) {
  const path = instancePath(account, id);
  if (isLinode(account)) return linodeInstance(await linode(account, path));
  return (await vultr(account, path))?.instance;
}

export function deleteCloudInstance(account, id) {
  const request = isLinode(account) ? linode : vultr;
  return request(account, instancePath(account, id), 'DELETE');
}

export async function cloudConsole(account, id) {
  const instance = await getCloudInstance(account, id);
  if (isLinode(account) && instance?.id === id) return `https://cloud.linode.com/linodes/${id}`;
  if (!instance?.kvm) throw new ApiError(404, `${cloudLabel(account)} пока не выдал ссылку на консоль`);
  return instance.kvm;
}
