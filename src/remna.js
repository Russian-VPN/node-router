import { createHash, randomUUID } from 'node:crypto';
import { resolve4 } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import ssh2 from 'ssh2';
import { box, config, deployments, remnaNodes } from './store.js';
import { ApiError } from './providers.js';
import { exec } from './remote.js';
import { scriptDecoys } from './decoys.js';

const busy = new Set();
export const nodeOperationInProgress = id => busy.has(id);
const defaultTransportPort = 9000;
const usesTransport = node => ['self-sni', 'websocket'].includes(node.mode);
function pageTemplate(value = 'status') {
  if (value === 'status' || scriptDecoys.some(template => template.id === value)) return value;
  throw new ApiError(400, 'Неизвестный шаблон страницы');
}
const steps = {
  preflight: 'Проверка Ubuntu, прав и порта',
  packages: 'Docker, Compose и logrotate',
  firewall: 'Настройка файрвола Remnawave',
  tcp: 'Настройка TCP congestion control',
  protection: 'Защита SSH от перебора паролей',
  compose: 'Подготовка конфигурации контейнера',
  logs: 'Настройка ротации логов',
  start: 'Запуск контейнера и проверка порта',
};

export function deploymentSettings(input = {}, sshPort = 22) {
  if (!input || typeof input !== 'object') throw new ApiError(400, 'Укажите настройки ноды Remnawave');
  const { name, secretKey } = input;
  const nodePort = Number(input.nodePort ?? 2222);
  const pagePort = Number(input.pagePort ?? 8080);
  const mode = input.mode ?? 'http';
  const transportPort = firewall().transportPort;
  if (!['http', 'self-sni', 'websocket'].includes(mode)) throw new ApiError(400, 'Выберите тип установки Remnawave');
  const domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
  const wsPath = typeof input.wsPath === 'string' ? input.wsPath.trim() : '';
  if (mode !== 'http' && (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(domain))) {
    throw new ApiError(400, 'Укажите домен ноды для HTTPS');
  }
  if (mode === 'websocket' && !/^\/[a-zA-Z0-9_-]{1,100}$/.test(wsPath)) throw new ApiError(400, 'Укажите путь WebSocket, например /ws');
  const panelIp = input.panelIp || firewall().panelIp;
  if (typeof name !== 'string' || !name.trim() || name.length > 120) throw new ApiError(400, 'Укажите название ноды');
  if (![sshPort, nodePort].every(p => Number.isInteger(p) && p > 0 && p <= 65535) || sshPort === nodePort) {
    throw new ApiError(400, 'Укажите разные допустимые порты SSH и Remnawave');
  }
  if (mode === 'http' && (!Number.isInteger(pagePort) || pagePort < 1024 || pagePort > 65535 || [sshPort, nodePort].includes(pagePort))) {
    throw new ApiError(400, 'Укажите отдельный HTTP-порт для страницы (1024–65535)');
  }
  if ([22, defaultTransportPort, transportPort].includes(nodePort)) throw new ApiError(400, 'Порт управления не должен совпадать с обязательными портами файрвола');
  if (mode !== 'http' && [80, 443, transportPort].some(port => [sshPort, nodePort].includes(port))) throw new ApiError(400, `Порты SSH и управления не должны совпадать с 80, 443 или ${transportPort}`);
  if (typeof secretKey !== 'string' || !/^[A-Za-z0-9._+/=-]{16,16384}$/.test(secretKey)) throw new ApiError(400, 'Вставьте значение SECRET_KEY одной строкой, без кавычек');
  const runContainer = input.runContainer === true;
  if (!isIPv4(panelIp) || panelIp === '0.0.0.0') throw new ApiError(400, 'Укажите IPv4 панели в общих настройках Remnawave');
  if (allowedPorts().some(rule => rule.port === sshPort || rule.port === nodePort)) throw new ApiError(400, 'Общий список портов не должен содержать порт SSH или Remnawave');
  return {
    name: name.trim(), nodePort, mode, ...(mode === 'http' ? { pagePort } : { domain, transportPort }),
    ...(mode === 'websocket' ? { wsPath } : {}), panelIp, runContainer, protectSsh: input.protectSsh === true, optimizeTcp: input.optimizeTcp === true,
    secretKey: box.seal(secretKey), template: pageTemplate(input.template),
  };
}

export function settings(input) {
  const { host, login, fingerprint, credential, authType } = input;
  const sshPort = Number(input.sshPort ?? 22);
  if (!isIPv4(host) || typeof login !== 'string' || !/^[a-z_][a-z0-9_-]{0,63}$/i.test(login)) throw new ApiError(400, 'Проверьте IPv4 и SSH-логин');
  if (typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new ApiError(400, 'Подтвердите отпечаток SSH-ключа');
  if (!['key', 'password'].includes(authType) || typeof credential !== 'string' || !credential.trim() || credential.length > 20000) {
    throw new ApiError(400, 'Укажите пароль или приватный SSH-ключ');
  }
  return { ...deploymentSettings(input, sshPort), host, login, fingerprint, sshPort,
    ...(authType === 'key' ? { privateKey: box.seal(credential), passphrase: input.passphrase ? box.seal(input.passphrase) : null } : { password: box.seal(credential) }),
  };
}

export function nodeView(node) {
  const { id, name, host, sshPort, nodePort, pagePort, panelIp, status, step, logs } = node;
  return { id, name, host, sshPort, nodePort, pagePort, panelIp, status, step, logs, deploymentId: node.deploymentId, stage: node.installStage, template: node.template ?? 'status',
    mode: node.mode ?? 'http', domain: node.domain, wsPath: node.wsPath, transportPort: node.transportPort ?? defaultTransportPort,
    protectSsh: node.protectSsh, optimizeTcp: node.optimizeTcp, runContainer: node.runContainer,
    firewallPending: firewall().revision !== (node.firewallRevision ?? 0), firewallError: node.firewallError,
    pendingTransportPort: firewall().syncTransport && usesTransport(node) && (node.transportPort ?? defaultTransportPort) !== firewall().transportPort ? firewall().transportPort : undefined,
    transportError: node.transportError, dnsPending: status === 'awaiting_dns', dnsError: node.dnsError };
}

export async function verifyDomain(id, resolve = resolve4) {
  const node = remnaNodes.get(id);
  if (!node) throw new ApiError(404, 'Нода не найдена');
  if (node.status !== 'awaiting_dns') return nodeView(node);
  if (busy.has(id)) throw new ApiError(409, 'Проверка уже выполняется');
  const checkDeployment = () => {
    const deployment = node.deploymentId && deployments.get(node.deploymentId);
    if (node.deploymentId && (!deployment || deployment.deleteRequested || ['deleting', 'deleted', 'delete_failed'].includes(deployment.status))) {
      throw new ApiError(409, 'Развёртывание больше недоступно для установки');
    }
    return deployment;
  };
  checkDeployment();
  busy.add(id);
  try {
    let addresses;
    try { addresses = [...new Set(await resolve(`${node.domain}.`))]; }
    catch (error) {
      if (!['ENODATA', 'ENOTFOUND'].includes(error.code)) throw new ApiError(502, 'Не удалось запросить DNS. Повторите проверку.');
      addresses = [];
    }
    const deployment = checkDeployment();
    const latest = remnaNodes.get(id);
    if (!latest || latest.host !== node.host) throw new ApiError(409, 'IP ноды изменился. Повторите проверку.');
    if (addresses.length !== 1 || addresses[0] !== node.host) {
      const found = addresses.length ? `Найдены A-записи: ${addresses.join(', ')}.` : 'A-запись не найдена.';
      const next = { ...latest, dnsError: `${found} Ожидается ${node.host}.` };
      remnaNodes.set(id, next);
      return nodeView(next);
    }
    const startedAt = Date.now();
    const next = update({ ...latest, startedAt, dnsError: null }, 'pending', 'Ожидает установки', 'Привязка домена подтверждена');
    if (deployment) deployments.set(id, { ...deployment, status: 'provisioning', step: next.step, provisionStartedAt: startedAt });
    return nodeView(next);
  } finally {
    busy.delete(id);
  }
}

export function remove(id) {
  const node = remnaNodes.get(id);
  if (!node) throw new ApiError(404, 'Нода не найдена');
  if (node.deploymentId) throw new ApiError(409, 'Нода создана через «Развёртывания»; удалите её там');
  if (busy.has(id) || ['pending', 'installing'].includes(node.status)) throw new ApiError(409, 'Дождитесь завершения или остановки установки');
  remnaNodes.delete(id);
}

export function statusPage(node) {
  const template = scriptDecoys.find(template => template.id === node.template);
  if (template) return template.html;
  const name = node.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${name}</title>
<style>body{min-height:100vh;margin:0;display:grid;place-items:center;background:#0d0b18;color:#f2f2ff;font:16px system-ui}main{padding:2rem;border:1px solid #ff2e88;border-radius:1rem}small{color:#ff2e88}</style>
<main><small>СТАТУС СЕРВЕРА</small><h1>${name}</h1><p>Информационная страница сервера.</p></main></html>`;
}

function portRule(port, protocol) {
  const number = Number(port);
  if (!Number.isInteger(number) || number < 1 || number > 65535 || !['tcp', 'udp'].includes(protocol)) throw new ApiError(400, 'Некорректное правило порта');
  return `${number}/${protocol}`;
}

function normalizedAllowedPorts(entries) {
  if (!Array.isArray(entries) || entries.length > 64) throw new ApiError(400, 'Укажите не более 64 правил портов');
  return [...new Map(entries.flatMap(entry => {
    if (!entry || Number(entry.port) === 22) throw new ApiError(400, 'Порт SSH 22 не включается в общие правила');
    return entry.protocol === 'any' ? [{ ...entry, protocol: 'tcp' }, { ...entry, protocol: 'udp' }] : [entry];
  }).map(entry => {
    const rule = portRule(entry.port, entry.protocol);
    return [rule, { port: Number(entry.port), protocol: entry.protocol }];
  })).values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

export function firewall() {
  const policy = config.get('remna-firewall') || { panelIp: config.get('remna-panel-ip') || '', ports: config.get('remna-firewall-ports') || [], revision: 0 };
  return { transportPort: defaultTransportPort, ...policy };
}
export function allowedPorts() { return firewall().ports; }

export function updateAllowedPorts(entries, panelIp = firewall().panelIp, transportPort = firewall().transportPort, syncTransport = firewall().syncTransport === true) {
  if (!isIPv4(panelIp) || panelIp === '0.0.0.0') throw new ApiError(400, 'Укажите IPv4 панели Remnawave');
  if (!Number.isInteger(transportPort) || transportPort < 1024 || transportPort > 65535) throw new ApiError(400, 'Укажите порт Self-SNI / WebSocket от 1024 до 65535');
  const normalized = normalizedAllowedPorts(entries);
  const reserved = new Set([...remnaNodes.all(), ...deployments.all().filter(d => d.remna).map(d => d.remna)].flatMap(node => [node.sshPort ?? 22, node.nodePort ?? 2222]));
  if (reserved.has(transportPort)) throw new ApiError(400, 'Порт Self-SNI / WebSocket уже используется для SSH или управления Remnawave');
  if (normalized.some(rule => reserved.has(rule.port))) throw new ApiError(400, 'Общий список не должен содержать порты SSH или управления Remnawave');
  const next = { panelIp, ports: normalized, transportPort, syncTransport, revision: firewall().revision + 1 };
  config.set('remna-firewall', next);
  return next;
}

export function saveFirewallSettings(input = {}) {
  const policy = firewall();
  if ((input.confirmTransportChange === true || (input.transportPort !== undefined && input.transportPort !== policy.transportPort)) &&
      (input.confirmTransportChange !== true || input.revision !== policy.revision)) {
    throw new ApiError(409, 'Подтвердите смену порта. Если настройки уже изменились, откройте их заново.');
  }
  return updateAllowedPorts(input.ports, input.panelIp, input.transportPort, policy.syncTransport === true || input.confirmTransportChange === true);
}

export function firewallScript(node, policy) {
  const panelIp = policy.panelIp || node.panelIp;
  if (!isIPv4(panelIp) || panelIp === '0.0.0.0') throw new ApiError(400, 'Укажите IPv4 панели Remnawave');
  const nodePort = Number(node.nodePort);
  portRule(nodePort, 'tcp');
  const rules = normalizedAllowedPorts(policy.ports).filter(rule => ![Number(node.sshPort), nodePort].includes(rule.port));
  const ufwPorts = [...new Set([22, defaultTransportPort, policy.transportPort ?? defaultTransportPort, node.transportPort, node.sshPort ?? 22])]
    .filter(port => port !== undefined && Number(port) !== nodePort);
  ufwPorts.forEach(port => portRule(port, 'tcp'));
  return `set -eu
command -v nft >/dev/null
install -d -m 0700 /etc/node-router-remna
rules=$(mktemp /etc/node-router-remna/rules.XXXXXX)
trap 'rm -f "$rules"' EXIT
cat > "$rules" <<'NFT'
table inet node_router_remna
delete table inet node_router_remna
table inet node_router_remna {
  chain input {
    type filter hook input priority -10; policy accept;
    ip saddr ${panelIp} tcp dport ${nodePort} accept
    tcp dport ${nodePort} drop
${rules.map(rule => `    ${rule.protocol} dport ${rule.port} accept`).join('\n')}
  }
}
NFT
nft -c -f "$rules"
if command -v ufw >/dev/null; then
${ufwPorts.map(port => `  ufw allow ${port}/tcp`).join('\n')}
fi
nft -f "$rules"
mv -f "$rules" /etc/node-router-remna/firewall.nft
cat > /etc/systemd/system/node-router-remna-firewall.service <<'UNIT'
[Unit]
Description=Node Router Remnawave firewall
After=nftables.service ufw.service
Before=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/node-router-remna/firewall.nft
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now node-router-remna-firewall.service
`;
}

export function connect(node) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.on('error', reject);
    client.once('close', () => reject(new Error('SSH-соединение закрыто')));
    client.once('ready', () => resolve(client));
    client.connect({ host: node.host, port: node.sshPort, username: node.login,
      ...(node.password ? { password: box.open(node.password) } : { privateKey: box.open(node.privateKey), passphrase: node.passphrase ? box.open(node.passphrase) : undefined }),
      readyTimeout: 12000,
      algorithms: { serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'] },
      hostVerifier: key => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '') === node.fingerprint,
    });
  });
}

function jobPaths(node) {
  const root = `/opt/node-router-remna/${node.id}`;
  return { root, state: `${root}/state-${node.attempt}`, unit: `node-router-remna-${node.id}-${node.attempt}` };
}

function pageCaddyfile(node) {
  const selfSni = node.mode === 'self-sni';
  const websocket = node.mode === 'websocket';
  const transportPort = node.transportPort ?? defaultTransportPort;
  const headers = `header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"
    header X-Content-Type-Options nosniff`;
  if (!selfSni && !websocket) return `{
    admin off
}
:8080 {
    root * /srv
    ${headers}
    file_server
}`;
  return `{
    admin off
    auto_https disable_redirects
    servers {
        protocols h1 h2
    }
${selfSni ? `    servers 127.0.0.1:${transportPort} {
        protocols h1 h2
        listener_wrappers {
            proxy_protocol {
                allow 127.0.0.1/32
                fallback_policy reject
            }
            tls
        }
    }` : ''}
}
http://${node.domain} {
    redir https://${node.domain}{uri} permanent
}
https://${node.domain}${selfSni ? `:${transportPort}` : ''} {
    ${selfSni ? 'bind 127.0.0.1' : ''}
    tls {
        issuer acme {
            disable_tlsalpn_challenge
        }
    }
${websocket ? `    @websocket {
        path ${node.wsPath}
        header Upgrade websocket
    }
    handle @websocket {
        reverse_proxy 127.0.0.1:${transportPort}
    }` : ''}
    handle {
        root * /srv
        ${headers}
        file_server
    }
}`;
}

export function transportUpdateScript(node, transportPort) {
  portRule(transportPort, 'tcp');
  const { root } = jobPaths(node);
  const page = Buffer.from(pageCaddyfile({ ...node, transportPort })).toString('base64');
  return `set -eu
cd ${root}
test -f Caddyfile
compose() { docker compose -p nr-remna-${node.id} -f compose.yaml "$@"; }
next=$(mktemp .Caddyfile.next.XXXXXX)
backup=$(mktemp .Caddyfile.backup.XXXXXX)
trap 'rm -f -- "$next" "$backup"' EXIT
printf '%s' '${page}' | base64 -d > "$next"
chmod 0644 "$next"
${node.status === 'prepared' ? 'if cmp -s Caddyfile "$next"; then exit 0; fi' : `if cmp -s Caddyfile "$next" && compose exec -T status-page cat /etc/caddy/Caddyfile | cmp -s "$next" -; then exit 0; fi`}
${node.mode === 'self-sni' ? `if ! cmp -s Caddyfile "$next" && [ -n "$(ss -ltnH 'sport = :${transportPort}')" ]; then
  echo 'Порт ${transportPort}/TCP уже занят'; exit 1
fi` : ''}
docker run --rm --network none -v "$PWD/$next:/etc/caddy/Caddyfile:ro" caddy:2.10-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
cp -p Caddyfile "$backup"
mv -f "$next" Caddyfile
${node.status === 'prepared' ? ':' : `if ! (compose up -d --no-deps --force-recreate --wait --wait-timeout 25 status-page${node.mode === 'self-sni' ? ` &&
      test -n "$(ss -ltnH 'sport = :${transportPort}')"` : ''}); then
  mv -f "$backup" Caddyfile
  compose up -d --no-deps --force-recreate status-page || echo 'Не удалось запустить Caddy с прежними настройками'
  exit 1
fi`}
`;
}

export function installer(node, policy = firewall()) {
  const { root, state } = jobPaths(node);
  const selfSni = node.mode === 'self-sni';
  const websocket = node.mode === 'websocket';
  const https = selfSni || websocket;
  const ports = https ? [80, selfSni ? (node.transportPort ?? defaultTransportPort) : 443] : [node.pagePort ?? 8080];
  return `#!/bin/bash
set -Eeuo pipefail
umask 077
export DEBIAN_FRONTEND=noninteractive
root=${root}
state=${state}
set_state() { printf '%s\\n' "$1" > "$state.tmp"; mv -f "$state.tmp" "$state"; }
trap 'set_state "failed:$stage"' ERR
trap 'rm -f -- "$0"' EXIT
stage=preflight
set_state "$stage"
exec 9>/run/node-router-remna.lock
flock -n 9
. /etc/os-release
if [ "$ID" != ubuntu ] || [ "$VERSION_ID" != 24.04 ]; then echo 'Ubuntu 24.04 required'; false; fi
if [ -e /opt/remnanode/docker-compose.yml ] || [ -e /opt/remnanode/compose.yaml ]; then echo 'Existing Remnawave installation was not modified'; false; fi
printf 'Host: %s | CPU: %s | RAM: %s MiB\\n' "$PRETTY_NAME" "$(nproc)" "$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"
printf 'Kernel: %s | TCP congestion control: %s\\n' "$(uname -r)" "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo unavailable)"
df -h /opt
if ss -ltnH "sport = :${node.nodePort}" | grep . >/dev/null; then
 if ! docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" ps -q --status running remnanode 2>/dev/null | grep . >/dev/null; then
  echo 'Node port already occupied'; false
 fi
fi
for port in ${ports.join(' ')}; do
if ss -ltnH "sport = :$port" | grep . >/dev/null; then
 if ! docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" ps -q --status running status-page 2>/dev/null | grep . >/dev/null; then
   echo "Page port $port already occupied"; false
 fi
fi
done
stage=packages
set_state "$stage"
apt-get -o Acquire::Retries=3 update
apt-get install -y logrotate nftables ufw
if ! command -v docker >/dev/null; then apt-get install -y docker.io; systemctl enable --now docker; fi
if ! docker compose version >/dev/null 2>&1; then apt-get install -y docker-compose-v2; fi
stage=firewall
set_state "$stage"
(
${firewallScript(node, policy)}
)
${node.optimizeTcp ? `stage=tcp
set_state "$stage"
if sysctl -n net.ipv4.tcp_available_congestion_control | grep -w bbr >/dev/null; then
  printf '%s\\n' 'net.ipv4.tcp_congestion_control = bbr' > /etc/sysctl.d/90-node-router-remna.conf
  sysctl -p /etc/sysctl.d/90-node-router-remna.conf
else
  echo 'BBR unavailable; TCP settings unchanged'
fi` : ''}
${node.protectSsh ? `stage=protection
set_state "$stage"
apt-get install -y fail2ban
cat > /etc/fail2ban/jail.d/90-node-router-remna.local <<'JAIL'
[sshd]
enabled = true
backend = systemd
port = ${node.sshPort}
JAIL
fail2ban-client -t
systemctl enable --now fail2ban
fail2ban-client reload` : ''}
stage=compose
set_state "$stage"
install -d -m 0755 "$root/logs"
mkdir -p "$root/site"
printf '%s' '${Buffer.from(statusPage(node)).toString('base64')}' | base64 -d > "$root/site/index.html"
chmod 0755 "$root/site"
chmod 0644 "$root/site/index.html"
cat > "$root/Caddyfile" <<'CADDY'
${pageCaddyfile(node)}
CADDY
chmod 0644 "$root/Caddyfile"
cat > "$root/node.env" <<'ENV'
NODE_PORT=${node.nodePort}
SECRET_KEY=${box.open(node.secretKey)}
ENV
cat > "$root/compose.yaml" <<'YAML'
services:
  remnanode:
    image: remnawave/node:latest
    network_mode: host
    restart: unless-stopped
    env_file: node.env
    logging:
      driver: json-file
      options: { max-size: '20m', max-file: '3' }
    ulimits:
      nofile: { soft: 1048576, hard: 1048576 }
    volumes:
      - ./logs:/var/log/remnanode
  status-page:
    image: caddy:2.10-alpine
    restart: unless-stopped
${https ? '    network_mode: host' : `    ports:
      - '${ports[0]}:8080/tcp'`}
    volumes:
      - ./site:/srv:ro
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
${https ? '      - caddy-data:/data\nvolumes:\n  caddy-data:' : ''}
YAML
docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" config --quiet
stage=logs
set_state "$stage"
cat > /etc/logrotate.d/nr-remna-${node.id} <<'ROTATE'
${root}/logs/*.log {
    size 50M
    rotate 5
    compress
    missingok
    notifempty
    copytruncate
}
ROTATE
logrotate -d /etc/logrotate.d/nr-remna-${node.id}
${node.runContainer ? `stage=start
set_state "$stage"
docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" up -d
for attempt in $(seq 1 30); do
 if ss -ltnH "sport = :${node.nodePort}" | grep . >/dev/null && docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" ps -q --status running remnanode | grep . >/dev/null &&
     ${https ? `docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" ps -q --status running status-page | grep . >/dev/null &&
     ss -ltnH 'sport = :${ports[1]}' | grep . >/dev/null` : `docker compose -p nr-remna-${node.id} -f "$root/compose.yaml" exec -T status-page wget -q -O /dev/null http://127.0.0.1:8080/`}; then
  set_state ready; exit 0
 fi
 sleep 2
done
echo 'Container or node port did not become ready'
false` : 'set_state prepared'}
`;
}

function update(node, status, step, log) {
  const logs = node.logs || [];
  if (log && logs.at(-1)?.message !== log) logs.push({ time: Date.now(), message: log });
  const next = { ...node, health: remnaNodes.get(node.id)?.health, status, step, logs: logs.slice(-40) };
  remnaNodes.set(node.id, next);
  return next;
}

export function add(input) {
  const setup = settings(input);
  if (remnaNodes.all().some(node => node.host === setup.host)) throw new ApiError(409, 'Этот сервер уже добавлен');
  const initialStep = usesTransport(setup) ? 'Ожидается привязка домена к IP ноды' : 'Ожидает установки';
  const node = update({ id: randomUUID(), ...setup, attempt: 1, startedAt: Date.now(), logs: [] }, usesTransport(setup) ? 'awaiting_dns' : 'pending', initialStep);
  if (!usesTransport(setup)) void reconcile(node.id);
  return nodeView(node);
}

export function attachCloudDeployment(deployment) {
  if (!isIPv4(deployment.ip) || deployment.ip === '0.0.0.0') return null;
  const existing = remnaNodes.get(deployment.id);
  if (existing) {
    if (existing.host !== deployment.ip) return update({ ...existing, host: deployment.ip }, existing.status, existing.step);
    return existing;
  }
  return update({ ...deployment.remna, id: deployment.id, deploymentId: deployment.id,
    host: deployment.ip, login: 'panel', sshPort: 22, privateKey: deployment.keys.privateKey,
    fingerprint: 'SHA256:' + createHash('sha256').update(Buffer.from(deployment.keys.hostPublic, 'base64')).digest('base64').replace(/=+$/, ''),
    attempt: 1, startedAt: Date.now(), logs: [] }, usesTransport(deployment.remna) ? 'awaiting_dns' : 'pending', usesTransport(deployment.remna) ? 'Ожидается привязка домена к IP ноды' : 'Ожидает установки');
}

export function retry(id) {
  const node = remnaNodes.get(id);
  if (!node) throw new ApiError(404, 'Нода не найдена');
  const deployment = node.deploymentId && deployments.get(node.deploymentId);
  if (busy.has(id) || node.status !== 'error' || (node.deploymentId && (!deployment || deployment.deleteRequested || ['deleting', 'deleted', 'delete_failed'].includes(deployment.status)))) {
    throw new ApiError(409, 'Повтор доступен после ошибки установки, если нода не удаляется');
  }
  const next = update({ ...node, attempt: node.attempt + 1, startedAt: Date.now(), installStage: null }, 'pending', 'Повтор установки');
  void reconcile(id);
  return nodeView(next);
}

export async function updatePage(id, template) {
  const node = remnaNodes.get(id);
  if (!node) throw new ApiError(404, 'Нода не найдена');
  if (typeof template !== 'string') throw new ApiError(400, 'Выберите шаблон страницы');
  const next = { ...node, template: pageTemplate(template) };
  const deployment = node.deploymentId ? deployments.get(node.deploymentId) : null;
  if (busy.has(id) || (node.deploymentId && (!deployment || deployment.deleteRequested || ['deleting', 'deleted', 'delete_failed'].includes(deployment.status)))) {
    throw new ApiError(409, 'Дождитесь завершения операции с нодой');
  }
  if (!['ready', 'prepared'].includes(node.status)) throw new ApiError(409, 'Дождитесь завершения установки ноды');
  busy.add(id);
  let client;
  try {
    client = await connect(node);
    const { root } = jobPaths(node);
    const sudo = node.login === 'root' ? '' : 'sudo -n ';
    const html = statusPage(next);
    const checksum = createHash('sha256').update(html).digest('hex');
    // Caddy mounts the directory and reads index.html on each request.
    const result = await exec(client, `${sudo}flock -n /run/node-router-remna.lock /bin/bash -c '
set -eu
dir=${root}/site
test -f "$dir/index.html"
file=$(mktemp "$dir/.index.XXXXXX")
trap "rm -f -- $file" EXIT
cat > "$file"
echo "${checksum}  $file" | sha256sum --check --status
chmod 0644 "$file"
mv -f -- "$file" "$dir/index.html"
'`, html);
    if (result.code !== 0) throw new Error('Could not replace the page');
    const latest = remnaNodes.get(id);
    if (!latest) throw new ApiError(409, 'Нода больше недоступна');
    const saved = { ...latest, template: next.template };
    remnaNodes.set(id, saved);
    const latestDeployment = node.deploymentId && deployments.get(node.deploymentId);
    if (latestDeployment?.remna) deployments.set(latestDeployment.id, { ...latestDeployment, remna: { ...latestDeployment.remna, template: next.template } });
    return nodeView(saved);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'Не удалось обновить страницу Remnawave по SSH');
  } finally { client?.end(); busy.delete(id); }
}

async function reconcile(id) {
  const node = remnaNodes.get(id);
  if (!node || busy.has(id)) return;
  const policy = firewall();
  const installing = ['pending', 'installing'].includes(node.status);
  const changeTransport = policy.syncTransport && usesTransport(node) && (node.transportPort ?? defaultTransportPort) !== policy.transportPort;
  const sync = ['ready', 'prepared'].includes(node.status) && (changeTransport || policy.revision > (node.firewallRevision ?? 0))
    && Date.now() >= (node.firewallRetryAt || 0);
  if (!installing && !sync) return;
  const deployment = node.deploymentId && deployments.get(node.deploymentId);
  if (node.deploymentId && (!deployment || deployment.deleteRequested || ['deleting', 'deleted', 'delete_failed'].includes(deployment.status))) return;
  busy.add(id);
  let client;
  let updatingTransport = false;
  try {
    const { root, state, unit } = jobPaths(node);
    const sudo = node.login === 'root' ? '' : 'sudo -n ';
    client = await connect(node);
    if (sync) {
      const shell = `${sudo}flock -n /run/node-router-remna.lock /bin/bash -s`;
      let updated = node;
      if (policy.revision > (node.firewallRevision ?? 0)) {
        const result = await exec(client, shell, firewallScript(node, policy));
        if (result.code !== 0) throw new Error('Не удалось обновить правила файрвола');
        updated = { ...updated, firewallRevision: policy.revision, panelIp: policy.panelIp, firewallError: null };
        const latest = remnaNodes.get(id);
        if (!latest) return;
        remnaNodes.set(id, { ...latest, firewallRevision: updated.firewallRevision, panelIp: updated.panelIp, firewallError: null });
      }
      if (changeTransport) {
        updatingTransport = true;
        const result = await exec(client, shell, transportUpdateScript(node, policy.transportPort), 120000);
        if (result.code !== 0) throw new Error(result.output.trim().slice(-1000) || 'Не удалось обновить Caddy');
        updated = { ...updated, transportPort: policy.transportPort };
        const latestDeployment = node.deploymentId && deployments.get(node.deploymentId);
        if (latestDeployment?.remna) deployments.set(latestDeployment.id, { ...latestDeployment, remna: { ...latestDeployment.remna, transportPort: policy.transportPort } });
      }
      const latest = remnaNodes.get(id);
      if (latest) remnaNodes.set(id, { ...latest, transportPort: updated.transportPort, transportError: null, firewallRetryAt: null });
      return;
    }
    const probe = await exec(client, `${sudo}bash -c 'if test -f ${state}; then cat ${state}; fi; systemctl is-active ${unit} || true'`);
    if (probe.code !== 0) {
      update(node, 'error', 'Нет прав для установки', 'Для установки нужен root или sudo без пароля.');
      return;
    }
    const lines = probe.stdout.trim().split(/\r?\n/);
    const active = lines.pop();
    const stage = lines[0];
    if (['ready', 'prepared'].includes(stage)) {
      const journal = await exec(client, `${sudo}journalctl -u ${unit} -n 60 --no-pager -o cat`).catch(() => null);
      const details = journal?.output.replaceAll(box.open(node.secretKey), '[секрет скрыт]').trim().slice(-4500);
      update({ ...node, firewallRevision: node.installFirewallRevision ?? 0 }, stage, stage === 'ready' ? 'Контейнер ноды и HTTP-страница работают' : 'Конфигурация подготовлена; контейнеры не запущены', details || 'Установка завершена');
    } else if (stage?.startsWith('failed:') || active === 'failed' || (stage && active === 'inactive')) {
      const journal = await exec(client, `${sudo}journalctl -u ${unit} -n 35 --no-pager -o cat`);
      const details = journal.output.replaceAll(box.open(node.secretKey), '[секрет скрыт]').trim().slice(-3500);
      const failedStage = stage?.replace(/^failed:/, '');
      update({ ...node, installStage: Object.hasOwn(steps, failedStage) ? failedStage : node.installStage }, 'error', steps[failedStage] || 'Ошибка установки', details || 'Установщик завершился с ошибкой');
    } else if (active === 'active' || active === 'activating') {
      update({ ...node, installStage: Object.hasOwn(steps, stage) ? stage : node.installStage }, 'installing', steps[stage] || 'Запуск установщика');
    } else if (!stage) {
      const path = `${root}/setup-${node.attempt}.sh`;
      const setup = usesTransport(node) ? { ...node, transportPort: policy.transportPort } : node;
      const result = await exec(client, `${sudo}bash -c 'set -eu; umask 077; install -d -m 0700 ${root}; cat > ${path}; systemd-run --unit=${unit} --property=RuntimeMaxSec=1800 /bin/bash ${path}'`, installer(setup, policy));
      if (result.code !== 0) update(node, 'error', 'Не удалось запустить установщик', 'Проверьте права администратора и наличие systemd.');
      else update({ ...setup, installFirewallRevision: policy.revision, installStage: 'preflight' }, 'installing', 'Установщик запущен');
    } else {
      update(node, 'error', 'Установщик остановлен', 'Удалённый процесс установки больше не работает.');
    }
  } catch (error) {
    if (sync) {
      const latest = remnaNodes.get(id);
      if (latest) remnaNodes.set(id, { ...latest, ...(updatingTransport ? { transportError: error.message } : {
        firewallError: client ? 'Не удалось применить правила файрвола; панель повторит попытку' : 'SSH недоступен; панель повторит попытку',
      }), firewallRetryAt: Date.now() + 60000 });
    } else if (!client && node.status === 'pending' && !node.deploymentId) {
      update(node, 'error', 'SSH-подключение не установлено', 'Проверьте адрес, порт, отпечаток и учётные данные SSH.');
    } else if (Date.now() - node.startedAt >= 32 * 60000) update(node, 'error', 'Истекло время проверки установки', 'Не удалось получить статус по SSH.');
    else update(node, 'installing', 'Ожидается подтверждение по SSH');
  } finally { client?.end(); busy.delete(id); }
}

export function startWorker() {
  const tick = () => { for (const node of remnaNodes.all()) void reconcile(node.id); };
  tick();
  setInterval(tick, 15000).unref();
}
