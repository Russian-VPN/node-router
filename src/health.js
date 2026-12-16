import { config, deployments, nodeHealthInterval, nodes, remnaNodes } from './store.js';
import { ApiError } from './providers.js';
import { connect, exec } from './remote.js';
import { connectNode } from './cdn.js';
import { connect as connectRemna } from './remna.js';

export function healthSettings() {
  return config.get('node-health-settings') ?? { minutes: 15 };
}

export function saveHealthSettings(minutes) {
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440) throw new ApiError(400, 'Интервал проверки: от 15 до 1440 минут');
  const settings = { minutes };
  config.set('node-health-settings', settings);
  return settings;
}

const available = node => !node.deleteRequested && !['deleted', 'deleting', 'delete_failed', 'create_failed', 'queued', 'creating', 'awaiting_dns'].includes(node.status);
const stoppedCdn = node => node.status === 'disabled' && (node.containers?.haproxy === false || (!node.appliedRevision && !node.containers?.haproxy));
const commands = {
  cdn: node => {
    const port = Number(node.listenPort ?? 443);
    if (!/^[a-z0-9.-]+$/i.test(node.domain ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) {
      return 'exit 2';
    }
    return `curl --noproxy '*' -fsS --max-time 5 --resolve '${node.domain}:${port}:127.0.0.1' 'https://${node.domain}:${port}/' -o /dev/null && echo ok`;
  },
  remna: node => `ss -ltnH 'sport = :${Number(node.nodePort ?? 2222)}'`,
  deployment: () => 'curl --noproxy "*" -fsS --max-time 4 http://127.0.0.1:11434/api/version',
};

async function probe(kind, node) {
  let client;
  let uptimeSeconds;
  try {
    client = kind === 'cdn' ? (await connectNode(node)).client : kind === 'remna' ? await connectRemna(node) : await connect(node);
    const uptime = await exec(client, 'cat /proc/uptime', undefined, 5000);
    const seconds = Number.parseFloat(uptime.stdout);
    if (uptime.code === 0 && Number.isFinite(seconds)) uptimeSeconds = Math.floor(seconds);
    if (node.status === 'prepared' || (kind === 'cdn' && stoppedCdn(node))) return { state: 'online', uptimeSeconds };
    const result = await exec(client, commands[kind](node), undefined, 7000);
    if (result.code !== 0 || !result.stdout.trim()) {
      return { state: 'error', uptimeSeconds, detail: result.code ? `Ошибка проверки сервиса (код ${result.code})` : 'Сервис не отвечает на ожидаемом порту' };
    }
    return { state: 'online', uptimeSeconds };
  } catch (error) {
    const authentication = error.level === 'client-authentication';
    const handshake = error.level === 'handshake';
    if (authentication || handshake) return { state: 'error', detail: authentication ? 'SSH: ошибка авторизации' : 'SSH: ошибка рукопожатия или отпечатка ключа' };
    const code = /^[A-Z][A-Z0-9_]{1,31}$/.test(error.code ?? '') ? ` (${error.code})` : '';
    return { state: client ? 'error' : 'offline', uptimeSeconds,
      detail: client ? 'SSH: проверка сервиса не завершилась' : `SSH недоступен${code}` };
  } finally { client?.end(); }
}

export function startHealthWorker() {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const cloud = new Map(deployments.all().map(d => [d.id, d]));
      const due = Date.now() - nodeHealthInterval();
      const targets = [['cdn', nodes], ['remna', remnaNodes], ['deployment', deployments]].flatMap(([kind, store]) =>
        store.all().filter(node => available(node) && (kind === 'deployment'
          ? !['cdn', 'remna'].includes(node.deploymentType) && node.ip && node.keys
          : node.host && (!node.deploymentId || (cloud.has(node.deploymentId) && available(cloud.get(node.deploymentId))))
        ) && (node.health?.checkedAt ?? 0) <= due).map(node => ({ kind, store, node })));
      for (let index = 0; index < targets.length; index += 4) {
        await Promise.all(targets.slice(index, index + 4).map(async ({ kind, store, node }) => {
          const sameTarget = latest => latest && available(latest) && latest.host === node.host && latest.ip === node.ip && latest.instanceId === node.instanceId;
          if (!sameTarget(store.get(node.id))) return;
          const health = await probe(kind, node);
          const latest = store.get(node.id);
          if (sameTarget(latest)) {
            store.set(node.id, { ...latest, health: { ...health, checkedAt: Date.now() } });
          }
        }));
      }
    } finally { running = false; }
  }
  const run = () => void tick().catch(error => console.error('Node health worker:', error.name));
  setInterval(run, 15000).unref();
  run();
}
