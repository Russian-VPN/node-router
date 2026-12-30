import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import ssh2 from 'ssh2';
import { box, config, deployments, nodeHealthInterval, nodes } from './store.js';
import { ApiError } from './providers.js';
import { exec } from './remote.js';
import { scriptDecoys } from './decoys.js';

const busy = new Set();
export const nodeOperationInProgress = id => busy.has(id);
const hostKeyAlgorithms = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const escapeHtml = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const decoyById = id => scriptDecoys.find(template => template.id === id) || scriptDecoys[0];
export function hostname(value) {
  if (typeof value !== 'string' || value.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value)) {
    throw new ApiError(400, 'Укажите домен без протокола и пути');
  }
  return value.toLowerCase();
}
function port(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,5}$/.test(value))) throw new ApiError(400, 'Укажите числовой порт');
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 65535) throw new ApiError(400, 'Порт должен быть от 1 до 65535');
  return result;
}
function shortText(value, fallback, max = 120) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ApiError(400, 'Проверьте текстовые поля');
  return value.trim();
}
export function nodeSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError(400, 'Укажите настройки CDN-ноды');
  const listenPort = port(input.listenPort ?? 443);
  if ([22, 80, 8443].includes(listenPort)) throw new ApiError(400, 'Этот порт занят SSH, HTTP или внутренним TLS');
  const reuseCaddy = input.reuseCaddy ?? false;
  if (typeof reuseCaddy !== 'boolean') throw new ApiError(400, 'Некорректный режим Caddy');
  return { name: shortText(input.name, 'CDN-нода'), domain: hostname(input.domain), listenPort, reuseCaddy,
    template: scriptDecoys.some(template => template.id === input.template) ? input.template : scriptDecoys[0].id,
    title: shortText(input.title, 'Welcome'), description: shortText(input.description, 'Our website is available.', 500) };
}
export function routes() { return config.get('cdn-routes') || { revision: 0, routes: [] }; }
export function validateRoutes(input, expectedRevision) {
  if (!Array.isArray(input) || input.length > 200) throw new ApiError(400, 'Допускается не более 200 маршрутов');
  const current = routes();
  if (expectedRevision !== current.revision) throw new ApiError(409, 'Маршруты уже изменились. Загрузите актуальный список перед сохранением.');
  const seen = new Set();
  const reservedDomains = new Set([...nodes.all().map(node => node.domain),
    ...deployments.all().filter(d => d.cdn && !['deleted', 'create_failed'].includes(d.status)).map(d => d.cdn.domain)]);
  const result = input.map(row => {
    if (!row || typeof row !== 'object') throw new ApiError(400, 'Проверьте поля маршрута');
    const sni = hostname(row.sni);
    if (seen.has(sni)) throw new ApiError(400, `Домен ${sni} повторяется`);
    if (reservedDomains.has(sni)) throw new ApiError(400, `Домен ${sni} уже используется резервной страницей`);
    seen.add(sni);
    const target = isIP(row.target) ? row.target : hostname(row.target);
    if (isIP(target) === 6) throw new ApiError(400, 'Для backend используйте IPv4 или домен');
    return { sni, target, port: port(row.port ?? 443) };
  });
  return { revision: current.revision + 1, routes: result };
}
export function saveRoutes(input, expectedRevision) {
  const next = validateRoutes(input, expectedRevision);
  config.set('cdn-routes', next);
  return next;
}
export function decoyHtml(settings) {
  const template = decoyById(settings.template);
  return template.html;
}
export function haproxyConfig(settings, entries) {
  return `global
    log stdout format raw local0
    maxconn 20000
    master-worker
    user haproxy
    group haproxy
defaults
    mode tcp
    log global
    option tcplog
    option dontlognull
    timeout connect 5s
    timeout client 2m
    timeout server 2m
resolvers public_dns
    nameserver cf 1.1.1.1:53
    nameserver google 8.8.8.8:53
    hold valid 30s
frontend tls_router
    bind *:${settings.listenPort}
    tcp-request inspect-delay 5s
    tcp-request content set-var(sess.sni) req.ssl_sni if { req_ssl_hello_type 1 }
    tcp-request content accept if { req_ssl_hello_type 1 }
    log-format "%ci:%cp [%t] %ft %b/%s %Tw/%Tc/%Tt %B %ts %ac/%fc/%bc/%sc/%rc %sq/%bq sni=%[var(sess.sni)]"
${entries.map((r, i) => `    use_backend route_${i} if { req.ssl_sni -i ${r.sni} }`).join('\n')}
    default_backend decoy
backend decoy
    server decoy 127.0.0.1:8443 check
${entries.map((r, i) => `backend route_${i}\n    server origin ${r.target}:${r.port} resolvers public_dns init-addr libc,none resolve-prefer ipv4`).join('\n')}
`;
}
export function connectNode(node) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let fingerprint;
    client.on('error', reject);
    client.once('close', () => reject(new Error('SSH-соединение закрыто')));
    client.once('ready', () => resolve({ client, fingerprint }));
    client.connect({ host: node.host, port: node.sshPort, username: node.login,
      ...(node.password ? { password: box.open(node.password) } : { privateKey: box.open(node.privateKey), passphrase: node.passphrase ? box.open(node.passphrase) : undefined }),
      readyTimeout: 12000, keepaliveInterval: 15000,
      algorithms: { serverHostKey: hostKeyAlgorithms },
      hostVerifier(key) {
        fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
        return fingerprint === node.fingerprint;
      },
    });
  });
}
const sudo = node => node.login === 'root' ? '' : 'sudo -n ';
const portConflict = 'Ports occupied. Existing services were not changed.';

export function probeNodeFingerprint(input = {}) {
  const host = isIP(input.host) ? input.host : hostname(input.host);
  const sshPort = port(input.sshPort ?? 22);
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let tcpConnected = false;
    let bannerReceived = false;
    const fail = error => {
      const reason = {
        ECONNREFUSED: 'Подключение отклонено. Проверьте, слушает ли SSH указанный порт.',
        ENOTFOUND: 'Имя сервера не найдено в DNS.',
        EHOSTUNREACH: 'Сервер недоступен по сети.',
      }[error?.code];
      const message = reason || (error?.level === 'client-timeout' || error?.code === 'ETIMEDOUT'
        ? tcpConnected
          ? bannerReceived
            ? 'SSH-баннер получен, но обмен ключами не завершился. Проверьте журнал sshd и сетевой маршрут панели.'
            : 'TCP-порт доступен, но сервер не прислал SSH-баннер. Проверьте журнал sshd и маршрут через VPN или прокси.'
          : 'Не удалось подключиться к TCP-порту. Проверьте адрес, порт и файрвол.'
        : error?.level === 'handshake'
          ? 'Не удалось согласовать параметры SSH. Проверьте, что указанный порт обслуживает SSH и сервер поддерживает современные алгоритмы.'
          : 'SSH-соединение закрылось до получения отпечатка. Проверьте адрес и порт.');
      reject(new ApiError(502, message));
    };
    client.on('error', fail);
    client.once('close', fail);
    client.connect({ host, port: sshPort, username: 'probe', readyTimeout: 10000,
      algorithms: { serverHostKey: hostKeyAlgorithms },
      debug(message) {
        if (message === 'Socket connected') tcpConnected = true;
        if (message.startsWith('Remote ident:')) bannerReceived = true;
      },
      hostVerifier(key, done) {
        const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
        resolve(fingerprint);
        done(false); // End the handshake before authentication.
      },
    });
  });
}
export async function addManualNode(input) {
  const settings = nodeSettings(input);
  const host = isIP(input.host) ? input.host : hostname(input.host);
  const sshPort = port(input.sshPort ?? 22);
  if (settings.listenPort === sshPort) throw new ApiError(400, 'Порты HAProxy и SSH должны отличаться');
  if (routes().routes.some(route => route.sni === settings.domain)) throw new ApiError(400, 'Домен резервной страницы уже используется маршрутом');
  if (nodes.all().some(node => node.host === host)) throw new ApiError(409, 'Этот сервер уже добавлен');
  if (isIP(host) === 6) throw new ApiError(400, 'Пока поддерживается IPv4 или домен');
  const login = shortText(input.login, 'root', 64);
  if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(login)) throw new ApiError(400, 'Некорректный SSH-логин');
  const credential = input.credential;
  if (typeof credential !== 'string' || !credential.trim() || credential.length > 20000) throw new ApiError(400, 'Введите пароль или приватный SSH-ключ');
  if (!['password', 'key'].includes(input.authType)) throw new ApiError(400, 'Выберите способ входа');
  if (typeof input.fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(input.fingerprint)) throw new ApiError(400, 'Укажите проверенный отпечаток SSH-ключа (SHA256:…)');
  if (input.passphrase && typeof input.passphrase !== 'string') throw new ApiError(400, 'Некорректная парольная фраза');
  const node = { id: randomUUID(), ...settings, host, login, sshPort, enabled: false, revision: 1,
    ...(input.authType === 'key' ? { privateKey: box.seal(credential), passphrase: input.passphrase ? box.seal(input.passphrase) : null } : { password: box.seal(credential) }),
    fingerprint: input.fingerprint, status: 'disabled', logs: [] };
  let connection;
  try { connection = await connectNode(node); }
  catch { throw new ApiError(502, 'Не удалось войти по SSH. Проверьте порт, отпечаток ключа и учётные данные.'); }
  connection.client.end();
  if (nodes.all().some(existing => existing.host === host)) throw new ApiError(409, 'Этот сервер уже добавлен');
  node.fingerprint = connection.fingerprint;
  nodes.set(node.id, node);
  return nodeView(node);
}
export function nodeView(node) {
  return { id: node.id, name: node.name, host: node.host, login: node.login, sshPort: node.sshPort,
    domain: node.domain, listenPort: node.listenPort, template: node.template ?? scriptDecoys[0].id, title: node.title, description: node.description,
    fingerprint: node.fingerprint, enabled: node.enabled, status: node.status, step: node.step,
    revision: node.revision, appliedRevision: node.appliedRevision, appliedRoutes: node.appliedRoutes, stage: node.installStage,
    deploymentId: node.deploymentId, reuseCaddy: node.reuseCaddy === true, containers: node.containers, logs: node.logs?.slice(-30) || [] };
}
export function editNode(id, input) {
  const node = nodes.get(id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  if (busy.has(id) && input.enabled === false) throw new ApiError(409, 'Дождитесь завершения текущей SSH-операции');
  const settings = nodeSettings({ ...node, ...input });
  if (settings.reuseCaddy !== Boolean(node.reuseCaddy) && (node.appliedRevision || busy.has(id) || node.status === 'installing')) {
    throw new ApiError(409, 'Режим Caddy можно изменить только до первой успешной установки и вне текущей операции');
  }
  if (settings.listenPort === node.sshPort) throw new ApiError(400, 'Порты HAProxy и SSH должны отличаться');
  if (routes().routes.some(route => route.sni === settings.domain)) throw new ApiError(400, 'Домен резервной страницы уже используется маршрутом');
  const enabled = input.enabled === undefined ? node.enabled : input.enabled;
  if (typeof enabled !== 'boolean') throw new ApiError(400, 'Некорректный статус управления');
  if (enabled && input.confirmFingerprint !== node.fingerprint && !node.enabled) throw new ApiError(400, 'Подтвердите отпечаток SSH-ключа сервера');
  const next = { ...node, ...settings, enabled, status: enabled ? 'pending' : 'disabled', installStage: null, step: null, retryAt: null, revision: node.revision + 1 };
  nodes.set(id, next);
  if (node.deploymentId) {
    const deployment = deployments.get(node.deploymentId);
    if (deployment) deployments.set(deployment.id, { ...deployment, cdn: settings });
  }
  return nodeView(next);
}
export function buildFiles(node, entries) {
  const haproxy = `services:
  haproxy:
    image: haproxy:3.2-alpine
    container_name: node-router-haproxy
    network_mode: host
    user: "0:0"
    cap_drop: [ALL]
    cap_add: [NET_BIND_SERVICE, SETUID, SETGID]
    restart: unless-stopped
    volumes:
      - ./haproxy:/usr/local/etc/haproxy:ro
`;
  if (node.reuseCaddy) return { 'haproxy.cfg': haproxyConfig(node, entries), 'compose.yaml': haproxy };
  return {
    'haproxy.cfg': haproxyConfig(node, entries),
    'index.html': decoyHtml(node),
    Caddyfile: `http://${node.domain} {
  redir https://${node.domain}:${node.listenPort}{uri} permanent
}
https://${node.domain}:8443 {
  bind 127.0.0.1
  tls {
    issuer acme {
      disable_tlsalpn_challenge
    }
  }
  root * /srv
  header {
    X-Content-Type-Options nosniff
    Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'"
  }
  file_server
}
`,
    'compose.yaml': `${haproxy}  decoy:\n    image: caddy:2.10-alpine\n    container_name: node-router-decoy\n    network_mode: host\n    restart: unless-stopped\n    volumes:\n      - ./caddy:/etc/caddy:ro\n      - ./site:/srv:ro\n      - caddy-data:/data\n      - caddy-config:/config\nvolumes:\n  caddy-data:\n  caddy-config:\n`,
  };
}
export function installer(node, desired) {
  const files = buildFiles(node, desired.routes);
  const listenFilter = node.reuseCaddy ? `sport = :${node.listenPort}` : `sport = :80 or sport = :8443 or sport = :${node.listenPort}`;
  const writes = Object.entries(files).map(([name, data]) => {
    const destination = { 'haproxy.cfg': 'haproxy/haproxy.cfg', 'index.html': 'site/index.html', Caddyfile: 'caddy/Caddyfile', 'compose.yaml': 'compose.yaml' }[name];
    return `printf %s ${quote(Buffer.from(data).toString('base64'))} | base64 -d > "$stage/${destination}"`;
  }).join('\n');
  return `#!/bin/bash
set -euo pipefail
trap 'rm -f -- "$0"' EXIT
exec 9>/run/node-router-cdn.lock
flock -n 9
root=/opt/node-router-cdn
marker="$root/stage-${node.id}-${node.revision}-${desired.revision}"
set_stage() { printf '%s\\n' "$1" > "$marker.tmp"; mv -f "$marker.tmp" "$marker"; }
previous=$(readlink -e "$root/current" || true)
if test -z "$previous" || ! test -f "$previous/compose.yaml"; then previous=; fi
if test -z "$previous" || ! grep -Fxq '    bind *:${node.listenPort}' "$previous/haproxy/haproxy.cfg"; then
 set_stage preflight
 filter='sport = :${node.listenPort}'
 if test -z "$previous"; then filter='${listenFilter}'; fi
 listeners=$(ss -ltnpH "( $filter )")
 if test -n "$listeners"; then
   printf '${portConflict}\\n%s\\n' "$listeners"
  exit 1
 fi
fi
if test -z "$previous"; then set_stage packages; fi
export DEBIAN_FRONTEND=noninteractive
if ! command -v curl >/dev/null; then
 apt-get -o Acquire::Retries=3 update
 apt-get install -y curl ca-certificates
fi
${node.reuseCaddy ? `if test -z "$previous" && ! curl --noproxy '*' --silent --show-error --fail --max-time 5 --resolve ${node.domain}:8443:127.0.0.1 https://${node.domain}:8443/ -o /dev/null; then
 echo 'Existing Caddy must serve this domain with a valid TLS certificate on 127.0.0.1:8443.'; exit 1
fi` : ''}
if ! command -v docker >/dev/null; then
 apt-get -o Acquire::Retries=3 update
 apt-get -o Acquire::Retries=3 install -y docker.io
 systemctl enable --now docker
fi
if ! docker compose version >/dev/null 2>&1; then
 apt-get -o Acquire::Retries=3 update
 apt-get install -y docker-compose-v2
fi
mkdir -p "$root/releases"
for container in node-router-haproxy${node.reuseCaddy ? '' : ' node-router-decoy'}; do
 if docker inspect "$container" >/dev/null 2>&1 &&
    test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container")" != node-router-cdn; then
  echo "Container $container belongs to another project."; exit 1
 fi
done
set_stage config
stage=$(mktemp -d "$root/releases/release.XXXXXX")
mkdir -p "$stage/haproxy" "$stage/caddy" "$stage/site"
${writes}
chmod -R a+rX "$stage"
compose() { docker compose -p node-router-cdn -f "$1/compose.yaml" "\${@:2}"; }
haproxy_section() { sed -n '/^  haproxy:$/,/^  decoy:$/{ /^  decoy:$/!p; }' "$1/compose.yaml"; }
container_running() { test "$(docker inspect --format '{{.State.Status}}' "$1" 2>/dev/null)" = running; }
services=()
if test -z "$previous" || ! cmp -s "$previous/haproxy/haproxy.cfg" "$stage/haproxy/haproxy.cfg" ||
   ! diff -q <(haproxy_section "$previous") <(haproxy_section "$stage") >/dev/null ||
   ! container_running node-router-haproxy; then
 docker run --rm -v "$stage/haproxy:/usr/local/etc/haproxy:ro" haproxy:3.2-alpine haproxy -c -f /usr/local/etc/haproxy/haproxy.cfg
 services+=(haproxy)
fi
${node.reuseCaddy ? '' : `decoy_section() { sed -n '/^  decoy:$/,$p' "$1/compose.yaml"; }
if test -z "$previous" || ! cmp -s "$previous/caddy/Caddyfile" "$stage/caddy/Caddyfile" ||
   ! cmp -s "$previous/site/index.html" "$stage/site/index.html" ||
   ! diff -q <(decoy_section "$previous") <(decoy_section "$stage") >/dev/null ||
   ! container_running node-router-decoy; then
 docker run --rm -v "$stage/caddy:/etc/caddy:ro" caddy:2.10-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
 services+=(decoy)
fi`}
wait_for_listener() {
 for attempt in {1..15}; do
  if container_running node-router-haproxy &&
     test -n "$(ss -ltnH '( sport = :${node.listenPort} )')"; then return 0; fi
  sleep 1
 done
 echo 'HAProxy did not open TCP port ${node.listenPort}.'
 return 1
}
check_services() {
 for service in "\${services[@]}"; do
  case "$service" in
   haproxy) wait_for_listener || return 1 ;;
   ${node.reuseCaddy ? '' : 'decoy) container_running node-router-decoy || return 1 ;;'}
  esac
 done
}
if (( \${#services[@]} > 0 )); then
 set_stage containers
 if ! (compose "$stage" up -d --no-deps --force-recreate "\${services[@]}" && check_services); then
  for service in "\${services[@]}"; do
   docker logs --tail 15 "node-router-$service" 2>&1 || true
   if test -n "$previous" && grep -Fxq "  $service:" "$previous/compose.yaml"; then
    compose "$previous" up -d --no-deps --force-recreate "$service" || echo "Failed to restore $service."
   else
    compose "$stage" stop "$service" || echo "Failed to stop $service."
   fi
  done
  exit 1
 fi
 ln -sfn "$stage" "$root/current"
else
 rm -rf -- "$stage"
 echo 'No container changes required.'
fi
touch "$root/applied-${node.id}-${node.revision}-${desired.revision}"
rm -f "$marker"
`;
}
async function reconcileNode(id) {
  if (busy.has(id)) return;
  const node = nodes.get(id);
  if (!node?.enabled) return;
  const desired = routes();
  const applied = node.appliedRevision === node.revision && node.appliedRoutes === desired.revision;
  if (applied && Date.now() - (node.checkedAt || 0) < nodeHealthInterval()) return;
  if (node.retryAt > Date.now()) return;
  busy.add(id);
  let client;
  const isCurrent = () => {
    const latest = nodes.get(id);
    const deployment = latest?.deploymentId ? deployments.get(latest.deploymentId) : null;
    return latest?.enabled && latest.revision === node.revision && !deployment?.deleteRequested && !['deleting', 'delete_failed'].includes(deployment?.status);
  };
  const patch = changes => {
    if (isCurrent()) nodes.set(id, { ...nodes.get(id), ...changes });
  };
  try {
    if (!isCurrent()) return;
    ({ client } = await connectNode(node));
    const revision = `${node.id}-${node.revision}-${desired.revision}`;
    const unit = `node-router-cdn-${revision}`;
    const marker = `/opt/node-router-cdn/stage-${revision}`;
    const status = await exec(client, `${sudo(node)}bash -c 'if test -f /opt/node-router-cdn/applied-${revision}; then echo ready; elif systemctl is-failed --quiet ${unit}; then echo failed; cat ${marker} 2>/dev/null || echo unknown; journalctl -u ${unit} -n 35 --no-pager -o cat | tail -c 10000; elif systemctl is-active --quiet ${unit} || ! flock -n /run/node-router-cdn.lock true; then echo installing; cat ${marker} 2>/dev/null || true; else echo start; fi'`);
    if (status.code !== 0) throw new Error('Для установки нужен root или sudo без пароля');
    const [state, ...details] = status.stdout.trim().split('\n');
    if (state === 'failed') {
      patch({ installStage: details.shift() });
      throw new Error(details.join('\n').slice(-4000));
    }
    if (state === 'start') {
      if (!isCurrent() || routes().revision !== desired.revision) return;
      patch({ status: 'installing', installStage: node.appliedRevision ? 'config' : 'preflight',
        step: node.appliedRevision ? 'Подготовка обновления конфигурации' : 'Проверка портов' });
      const task = `/opt/node-router-cdn/${revision}.sh`;
      const command = `${sudo(node)}bash -c 'set -eu; umask 077; mkdir -p /opt/node-router-cdn; cat > ${task}; systemd-run --unit=${unit} --property=RuntimeMaxSec=1800 /bin/bash ${task}'`;
      const started = await exec(client, command, installer(node, desired));
      if (started.code !== 0) throw new Error(started.output);
    } else if (state === 'installing') {
      const stages = { preflight: 'Проверка портов', packages: 'Установка Docker и Compose', config: 'Проверка изменённых конфигураций', containers: 'Запуск и проверка обновлённых контейнеров' };
      const stage = details[0];
      patch({ status: 'installing', installStage: stage, step: Object.hasOwn(stages, stage) ? stages[stage] : 'Установка HAProxy и Caddy' });
    } else if (state === 'ready') {
      const health = await exec(client, `${sudo(node)}docker inspect --format '{{.State.Running}}' node-router-haproxy${node.reuseCaddy ? '' : ' node-router-decoy'}`);
      const running = health.stdout.trim().split('\n');
      const containers = { haproxy: running[0] === 'true', decoy: !node.reuseCaddy && running[1] === 'true' };
      patch({ containers });
      if (health.code !== 0 || !containers.haproxy || (!node.reuseCaddy && !containers.decoy)) throw new Error('Контейнеры не запущены');
      const tls = await exec(client, `curl --noproxy '*' --silent --show-error --fail --max-time 5 --resolve ${node.domain}:${node.listenPort}:127.0.0.1 https://${node.domain}:${node.listenPort}/ -o /dev/null`);
      const tlsPending = node.reuseCaddy ? 'HAProxy запущен; не прошла проверка HTTPS через существующий Caddy' : 'Контейнеры запущены; проверьте DNS и доступность TCP-порта 80 для выдачи сертификата';
      patch({ status: tls.code === 0 ? 'ready' : 'pending', installStage: tls.code === 0 ? 'ready' : 'tls', step: tls.code === 0 ? 'Конфигурация применена, HTTPS проверен' : tlsPending, appliedRevision: node.revision, appliedRoutes: desired.revision, checkedAt: Date.now(), retryAt: null });
    }
  } catch (error) {
    const message = error.level === 'client-authentication' ? 'Не удалось авторизоваться по SSH' : error.message.slice(-4000);
    const conflict = message.includes(portConflict);
    const logs = node.logs || [];
    patch({ status: 'error', ...(conflict ? { installStage: 'preflight' } : {}),
      step: conflict ? 'Порты заняты. Существующие сервисы не изменены. Подробности в журнале.' : message,
      ...(applied ? { checkedAt: Date.now() } : {}), retryAt: Date.now() + 60000,
      logs: logs.at(-1)?.message === message ? logs : [...logs, { time: Date.now(), message }].slice(-30) });
  } finally { client?.end(); busy.delete(id); }
}
export async function tickCdn() { await Promise.all(nodes.all().map(node => reconcileNode(node.id))); }
export function startCdnWorker() { void tickCdn(); setInterval(() => void tickCdn(), 15000).unref(); }
function haproxyLogsCommand(node, follow = false) {
  const dockerLogs = follow ? 'exec timeout 900 docker logs --follow' : 'docker logs';
  const command = `set -eu
if ! container=$(docker inspect --type container --format '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' node-router-haproxy); then
  exit 3
fi
case "$container" in
  *' node-router-cdn haproxy') ${dockerLogs} --timestamps --tail 100 "\${container%% *}" 2>&1 ;;
  *) exit 4 ;;
esac`;
  return `${sudo(node)}bash -c ${quote(command)}`;
}

export async function readHaproxyLogs(id) {
  const node = nodes.get(id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  let client;
  try {
    ({ client } = await connectNode(node));
    const result = await exec(client, haproxyLogsCommand(node));
    if (result.code === 3) throw new ApiError(502, 'Не удалось найти контейнер HAProxy. Проверьте установку и доступ к Docker.');
    if (result.code === 4) throw new ApiError(409, 'Контейнер HAProxy не принадлежит проекту панели');
    if (result.code !== 0) throw new Error('docker logs failed');
    return { output: result.stdout.trimEnd() };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'Не удалось прочитать журнал HAProxy по SSH');
  } finally { client?.end(); }
}

export async function followHaproxyLogs(node, signal, onChunk) {
  const { client } = await connectNode(node);
  const disconnect = () => client.end();
  try {
    if (signal.aborted) return;
    signal.addEventListener('abort', disconnect, { once: true });
    const code = await new Promise((resolve, reject) => {
      client.once('close', () => resolve(undefined));
      client.exec(haproxyLogsCommand(node, true), (error, channel) => {
        if (error) return reject(error);
        if (signal.aborted) return channel.close();
        channel.setEncoding('utf8');
        channel.on('data', onChunk);
        channel.on('error', reject);
        channel.on('close', resolve);
        channel.end();
      });
    });
    if (signal.aborted) return;
    if (code === 3) throw new ApiError(502, 'Не удалось найти контейнер HAProxy. Проверьте установку и доступ к Docker.');
    if (code === 4) throw new ApiError(409, 'Контейнер HAProxy не принадлежит проекту панели');
    if (code === 124) return 'Сеанс трансляции завершён через 15 минут';
    if (code !== 0) throw new ApiError(502, 'Поток журнала HAProxy прервался');
    return 'Поток журнала HAProxy завершён';
  } finally {
    signal.removeEventListener('abort', disconnect);
    disconnect();
  }
}

export async function setContainersRunning(id, running) {
  const node = nodes.get(id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  if (!node.appliedRevision || busy.has(id) || node.status === 'installing') {
    throw new ApiError(409, 'Дождитесь установки контейнеров и завершения синхронизации');
  }
  busy.add(id);
  let client;
  try {
    ({ client } = await connectNode(node));
    const result = await exec(client, `${sudo(node)}bash -c 'set -eu; exec 9>/run/node-router-cdn.lock; flock -n 9; docker compose -p node-router-cdn -f /opt/node-router-cdn/current/compose.yaml ${running ? 'start' : 'stop'}'`);
    if (result.code !== 0) throw new ApiError(502, result.output.slice(-1000) || 'Не удалось изменить состояние контейнеров');
    const latest = nodes.get(id);
    if (!latest) throw new ApiError(404, 'Сервер не найден');
    const next = { ...latest, enabled: running, containers: { haproxy: running, decoy: running && !latest.reuseCaddy }, status: running ? 'pending' : 'disabled',
      step: running ? 'Контейнеры запущены · проверяем HTTPS' : 'Контейнеры остановлены', checkedAt: null, retryAt: null };
    nodes.set(id, next);
    return nodeView(next);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'Не удалось выполнить команду по SSH');
  } finally { client?.end(); busy.delete(id); }
}
export function removeNode(id) {
  if (busy.has(id)) throw new ApiError(409, 'Дождитесь завершения операции');
  const node = nodes.get(id);
  if (!node) throw new ApiError(404, 'Сервер не найден');
  if (node.deploymentId) throw new ApiError(409, 'Управляйте этой нодой через карточку развёртывания');
  nodes.delete(id);
}
export function attachDeployment(d) {
  if (!isIP(d.ip) || d.ip === '0.0.0.0') return;
  const existing = nodes.get(d.id);
  if (existing) {
    if (existing.host !== d.ip) nodes.set(d.id, { ...existing, host: d.ip, checkedAt: null, retryAt: null });
    return;
  }
  nodes.set(d.id, { id: d.id, ...d.cdn, host: d.ip, login: 'panel', sshPort: 22,
    privateKey: d.keys.privateKey, fingerprint: 'SHA256:' + createHash('sha256').update(Buffer.from(d.keys.hostPublic, 'base64')).digest('base64').replace(/=+$/, ''),
    deploymentId: d.id, enabled: true, revision: 1, status: 'installing', logs: [] });
}
