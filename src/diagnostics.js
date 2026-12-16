import { deployments, nodes, remnaNodes } from './store.js';
import { ApiError } from './providers.js';
import { connect as connectDeployment, exec } from './remote.js';
import { connectNode } from './cdn.js';
import { connect as connectRemna } from './remna.js';

const listenCounters = 'nstat -asz TcpExtListenOverflows TcpExtListenDrops';

const checks = {
  system: ['Система и нагрузка', 'uname -sr; uptime; nproc; free -m; df -h /'],
  pressure: ['Давление CPU, памяти и диска', 'for f in /proc/pressure/cpu /proc/pressure/memory /proc/pressure/io; do if test -r "$f"; then printf "\\n%s\\n" "$f"; cat "$f"; fi; done; head -n 1 /proc/stat'],
  network: ['Интерфейсы и ошибки сети', 'ip -s link; ip route show default'],
  tcp: ['TCP и очередь соединений', 'sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control net.core.somaxconn net.core.default_qdisc; ss -s'],
  conntrack: ['Conntrack', 'for key in count max; do file="/proc/sys/net/netfilter/nf_conntrack_$key"; if test -r "$file"; then printf "%s: " "$key"; cat "$file"; fi; done'],
  udp: ['Ошибки UDP и переполнение очередей TCP', 'grep "^Udp:" /proc/net/snmp; nstat -asz UdpRcvbufErrors UdpSndbufErrors TcpExtListenOverflows TcpExtListenDrops'],
  sockets: ['Локальные слушающие порты', 'ss -lntup'],
};

const fixes = {
  bbr: { label: 'Включить BBR до перезапуска сервера', key: 'net.ipv4.tcp_congestion_control', value: 'bbr',
    precondition: 'test "$(sysctl -n net.ipv4.tcp_congestion_control)" != bbr && sysctl -n net.ipv4.tcp_available_congestion_control | grep -qw bbr' },
  backlog: { label: 'Увеличить somaxconn до 8192 до перезапуска сервера', key: 'net.core.somaxconn', value: '8192',
    precondition: `test "$(sysctl -n net.core.somaxconn)" -lt 8192 && counts=$(${listenCounters}) && printf '%s\\n' "$counts" | awk '$1 ~ /^TcpExtListen(Overflows|Drops)$/ && $2 ~ /^[0-9]+$/ && $2 > 0 { seen = 1 } END { exit !seen }'` },
};
const busy = new Set();

async function withServer(kind, id, action) {
  const stores = { cdn: nodes, remna: remnaNodes, deployment: deployments };
  const store = Object.hasOwn(stores, kind) ? stores[kind] : null;
  const node = store?.get(id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  if (kind === 'deployment' && (node.status !== 'ready' || node.deleteRequested)) throw new ApiError(409, 'Дождитесь готовности сервера');
  if (kind !== 'deployment' && node.deploymentId) {
    const deployment = deployments.get(node.deploymentId);
    if (!deployment || deployment.deleteRequested || ['deleting', 'deleted', 'delete_failed'].includes(deployment.status)) {
      throw new ApiError(409, 'Развёртывание больше недоступно для диагностики');
    }
  }
  if (['awaiting_dns', 'pending', 'installing'].includes(node.status)) throw new ApiError(409, 'Дождитесь завершения установки');
  const host = node.host || node.ip;
  if (!host) throw new ApiError(409, 'У сервера ещё нет адреса');
  if (busy.has(host)) throw new ApiError(409, 'На этом сервере уже идёт диагностика или исправление');
  busy.add(host);
  let client;
  try {
    client = kind === 'cdn' ? (await connectNode(node)).client : kind === 'remna' ? await connectRemna(node) : await connectDeployment(node);
    return await action(client, node.login === 'root' ? '' : 'sudo -n ');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, client ? 'Не удалось выполнить проверку по SSH' : 'SSH недоступен. Проверьте адрес, порт, отпечаток и учётные данные.');
  } finally { client?.end(); busy.delete(host); }
}

export async function diagnose(kind, id) {
  return withServer(kind, id, async client => {
    const results = [];
    for (const [key, [title, command]] of Object.entries(checks)) {
      const result = await exec(client, command).catch(() => null);
      const output = result?.output.trim();
      results.push({ key, title, status: !output ? 'unavailable' : result.code === 0 ? 'ok' : 'partial', output: output || '' });
    }
    const tcp = results.find(result => result.key === 'tcp').output;
    const current = /^net\.ipv4\.tcp_congestion_control\s*=\s*(\S+)/m.exec(tcp)?.[1];
    const available = /^net\.ipv4\.tcp_available_congestion_control\s*=\s*(.*)$/m.exec(tcp)?.[1]?.split(/\s+/);
    const backlog = Number(/^net\.core\.somaxconn\s*=\s*(\d+)/m.exec(tcp)?.[1]);
    const counters = results.find(result => result.key === 'udp').output;
    const queuePressure = Array.from(counters.matchAll(/^TcpExtListen(?:Overflows|Drops)[ \t]+(\d+)\b/gm))
      .some(([, count]) => Number(count) > 0);
    const suggestions = [];
    if (current && current !== 'bbr' && available?.includes('bbr')) suggestions.push({ id: 'bbr', label: fixes.bbr.label });
    if (Number.isFinite(backlog) && backlog < 8192 && queuePressure) suggestions.push({ id: 'backlog', label: fixes.backlog.label });
    return { results, suggestions };
  });
}

export async function applyDiagnosticFix(kind, id, fixId) {
  if (typeof fixId !== 'string' || !Object.hasOwn(fixes, fixId)) throw new ApiError(400, 'Исправление не поддерживается');
  const fix = fixes[fixId];
  return withServer(kind, id, async (client, sudo) => {
    // Run only an allowlisted command; recheck the condition on the target before changing it.
    const eligible = await exec(client, fix.precondition);
    if (eligible.code !== 0) throw new ApiError(409, 'Исправление больше не применимо. Запустите проверку ещё раз.');
    const applied = await exec(client, `${sudo}sysctl -w ${fix.key}=${fix.value}`);
    if (applied.code !== 0) throw new ApiError(502, 'Не удалось изменить sysctl. Проверьте права root или sudo без пароля.');
    const verified = await exec(client, `sysctl -n ${fix.key}`);
    if (verified.code !== 0 || verified.stdout.trim() !== fix.value) throw new ApiError(502, 'Изменение отправлено, но подтвердить новое значение не удалось');
    return { key: fix.key, value: fix.value };
  });
}
