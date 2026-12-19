import { setTimeout as delay } from 'node:timers/promises';
import { ApiError } from '../providers.js';
import { quote as q } from './shell.js';
import { configureSite } from './site.js';

const dir = '/var/lib/node-router';
const record = dir + '/managed.json';
const root = '/opt/remnanode';
const env = root + '/node.env';
const compose = root + '/compose.yaml';
const rules = '/etc/node-router-guard.nft';
const guard = '/etc/systemd/system/node-router-guard.service';
const jail = '/etc/fail2ban/jail.d/node-router.local';
const running = 'docker compose -p nr-managed -f ' + compose + ' ps -q --status running';
const timer = (name) => 'systemctl is-active --quiet nr-' + name + '-undo.timer';

export async function runAction(data, log, send, openLock) {
  const { action, token, owner } = data;
  function check(ok, message = 'conflict') {
    if (ok) return;
    log(message);
    throw new ApiError(422, 'Шаг не завершён. Проверьте зависимости и права на сервере.');
  }
  async function run(script, message) {
    const result = await send(script);
    check(result.code === 0, message);
    return result.stdout;
  }
  const test = async (script) => (await send(script)).code === 0;
  const read = (path) => run('cat -- ' + q(path));
  const exists = (path) => test('test -e ' + q(path));
  async function stage(name) {
    const flag = q(dir + '/cancel-' + token);
    const status = await run(`if test -f ${flag}; then rm -- ${flag}; echo cancelled; fi`);
    if (status) {
      log('cancelled');
      throw new ApiError(409, 'Операция отменена. Уже выполненные шаги сохранены.');
    }
    log(name);
  }
  async function packages(...names) {
    await stage('packages');
    await run(`apt-get update >/dev/null
apt-get install -y ${names.map(q).join(' ')} >/dev/null`);
  }
  async function atomic(path, content, mode = '600') {
    await run(`tmp=$(mktemp -- ${q(path + '.XXXXXX')})
trap 'rm -f -- "$tmp"' EXIT
printf %s ${q(content)} > "$tmp"
chmod ${mode} "$tmp"
mv -fT -- "$tmp" ${q(path)}`);
  }
  async function digest(path) {
    const file = q(path);
    const sum = await run(`test ! -L ${file}
if test -e ${file}; then test -f ${file}; sha256sum -- ${file}; fi`);
    return sum ? sum.split(' ')[0] : null;
  }
  async function owned(...paths) {
    for (const path of paths) check((await digest(path)) === (state[path] ?? null));
  }
  async function save(...paths) {
    for (const path of paths) state[path] = await digest(path);
    await atomic(record, JSON.stringify(state));
  }
  async function free(port) {
    check(!(await run('ss -ltnH ' + q('sport = :' + port))).trim(), 'occupied');
  }

  log('preflight');
  await run(
    `test "$(id -u)" = 0
grep -Fq 'Ubuntu 24.04' /etc/os-release
mkdir -p -m 700 ${dir}
test ! -L ${dir}
test "$(stat -c %u:%a ${dir})" = 0:700
test ! -L ${dir}/lock`,
    'ubuntu',
  );
  openLock();
  await run('flock -n 9');
  const state = (await exists(record)) ? JSON.parse(await read(record)) : { owner };
  check(state.owner === owner);
  if (state.port != null) check(Number.isInteger(state.port) && state.port > 0 && state.port <= 65535);
  const ctx = { data, state, check, run, test, read, exists, stage, packages, atomic, owned, save, free };
  if (action === 'confirmJail') {
    check((await read(dir + '/jail-token')) === token);
    await run(timer('jail') + '\nsystemctl stop nr-jail-undo.timer');
    await save(jail);
  } else if (action === 'confirm') {
    await confirm(ctx);
  } else {
    for (const name of ['guard', 'jail']) check(!(await test(timer(name))));
    if (['create', 'port', 'key', 'start', 'stop', 'restart'].includes(action)) await node(ctx);
    else if (['firewall', 'restoreFirewall'].includes(action)) await network(ctx);
    else if (['site', 'disableSite', 'enableSite', 'restoreSite', 'deleteSite'].includes(action))
      await configureSite(ctx);
    else await system(ctx);
  }
  log('done');
}

async function node({ data, state, stage, owned, run, check, atomic, save, free, test }) {
  const { action, port, secret, panel } = data;
  await stage('compose');
  await owned(compose, env);
  await run(`test ! -L ${root}
test ! -e ${root}/.env
docker compose version >/dev/null
docker info >/dev/null`);
  const dc = 'cd ' + root + '\ndocker compose -p nr-managed -f ' + compose + ' ';
  if (action === 'create') {
    check(!state.port);
    await run(`mkdir -p ${root}
test "$(stat -c %u ${root})" = 0
unsafe=$(find ${root} -maxdepth 0 -perm /022 -print)
test -z "$unsafe"
entries=$(ls -A ${root})
test -z "$entries"`);
    for (const filter of ['label=com.docker.compose.project=nr-managed', 'ancestor=remnawave/node:latest'])
      check(!(await run('docker ps -a --filter ' + filter + ' -q')).trim());
    await free(port);
    await run('mkdir ' + root + '/logs');
    await atomic(env, `NODE_PORT=${port}\nSECRET_KEY=${secret}\n`);
    try {
      await atomic(
        compose,
        `services:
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
`,
      );
      await run(dc + 'config --quiet');
    } catch (error) {
      await run(`rm -f ${env} ${compose}\nrmdir ${root}/logs`);
      throw error;
    }
    state.port = port;
    return save(compose, env);
  }
  check(state.port && state[compose] && state[env]);
  const active = Boolean((await run(running)).trim());
  if (action === 'port' || action === 'key') {
    check(!active, 'stopfirst');
    if (action === 'port') await free(port);
    const line = action === 'port' ? 'NODE_PORT=' + port : 'SECRET_KEY=' + secret;
    const index = action === 'port' ? 1 : 2;
    // Keep the old secret on the server. printf is a bash builtin.
    await run(`tmp=$(mktemp ${env}.XXXXXX)
trap 'rm -f "$tmp"' EXIT
{
  ${index === 1 ? 'printf "%s\\n" ' + q(line) : 'head -n1 ' + env}
  ${index === 2 ? 'printf "%s\\n" ' + q(line) : 'tail -n1 ' + env}
} > "$tmp"
mv -fT "$tmp" ${env}`);
    if (action === 'port') state.port = port;
    return save(env);
  }
  if (action === 'stop') {
    await run(dc + 'stop remnanode');
    return check(!(await run(running)).trim());
  }
  await stage('guard');
  await owned(rules, guard);
  check(state[guard] && state[rules] && state.guard?.[0] === panel && state.guard[1] === state.port, 'guard');
  await run('systemctl is-enabled --quiet node-router-guard.service', 'guard');
  check((await run('nft list table inet nr_guard')).trim() === state.activeRules, 'guard');
  check(active === (action === 'restart'));
  if (!active) await free(state.port);
  await stage('start');
  await run(dc + 'up -d --force-recreate remnanode');
  for (let i = 0; i < 30; i++) {
    if ((await run(running)).trim() && (await run('ss -ltnH ' + q('sport = :' + state.port))).trim()) return;
    await delay(1000);
  }
  check(false, 'noport');
}

async function network({ data, state, check, stage, owned, packages, run, test, read, atomic }) {
  const { panel, ssh, token, action } = data;
  const { port } = state;
  await stage('guard');
  check(port && port !== ssh && panel, 'guard');
  await owned(rules, guard);
  if (!(await test('command -v nft'))) await packages('nftables');
  const old = await run('nft list table inet nr_guard || true');
  check(old.trim() === (state.activeRules ?? ''));
  let content = `table inet nr_guard
delete table inet nr_guard
table inet nr_guard {
 chain input {
  type filter hook input priority -12; policy accept;
  ip saddr ${panel} tcp dport ${port} accept
  tcp dport ${port} drop
 }
}
`;
  if (action === 'restoreFirewall') {
    content = await read(dir + '/previous.nft');
    check(content, 'noBackup');
    check(content.includes(`tcp dport ${port} drop`) || !(await run(running)).trim());
  }
  await atomic(dir + '/pending.nft', content);
  await run('nft -c -f ' + dir + '/pending.nft');
  await atomic(
    dir + '/undo.nft',
    state[rules] ? await read(rules) : 'table inet nr_guard\ndelete table inet nr_guard\n',
  );
  await atomic(dir + '/token', token);
  await run(`systemd-run --unit=nr-guard-undo --on-active=120s --collect /usr/sbin/nft -f ${dir}/undo.nft
nft -f ${dir}/pending.nft`);
}

async function confirm({ data, state, check, owned, run, read, atomic, save }) {
  check((await read(dir + '/token')) === data.token);
  await run(timer('guard'));
  const content = await read(dir + '/pending.nft');
  check(content.includes(`tcp dport ${state.port} drop`) || !(await run(running)).trim());
  const active = (await run('nft list table inet nr_guard')).trim();
  const panel = content.match(/ip saddr (\S+)/)?.[1];
  check(panel && active.includes(panel));
  await owned(rules, guard);
  await atomic(dir + '/previous.nft', state[rules] ? await read(rules) : '');
  await atomic(rules, content);
  await atomic(
    guard,
    `[Unit]
After=nftables.service ufw.service
Before=docker.service
[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/node-router-guard.nft
[Install]
WantedBy=multi-user.target
`,
    '644',
  );
  await run(`systemctl daemon-reload
systemctl enable node-router-guard.service
${timer('guard')}
systemctl stop nr-guard-undo.timer`);
  state.guard = [panel, state.port];
  state.activeRules = active;
  await save(guard, rules);
}

async function system({ data, state, stage, run, check, test, packages, owned, atomic, save, read }) {
  const { action, ssh, attempts, keep, token } = data;
  await stage('system');
  if (action === 'docker') {
    if (!(await test('command -v docker'))) await packages('docker.io');
    if (!(await test('docker compose version'))) await packages('docker-compose-v2');
    return run('systemctl enable --now docker\ndocker compose version\ndocker info >/dev/null');
  }
  if (action === 'bbr' || action === 'undoBbr') {
    const path = '/etc/sysctl.d/90-node-router-tcp.conf';
    await owned(path);
    const current = (await run('sysctl -n net.ipv4.tcp_congestion_control')).trim();
    if (action === 'bbr') {
      check(current && current !== 'bbr' && !state[path]);
      await test('modprobe tcp_bbr');
      check((await run('sysctl -n net.ipv4.tcp_available_congestion_control')).split(/\s+/).includes('bbr'));
      state.beforeTcp = current;
      await run('sysctl -w net.ipv4.tcp_congestion_control=bbr');
      await atomic(path, 'net.ipv4.tcp_congestion_control = bbr\n');
    } else {
      check(current === 'bbr' && state[path] && state.beforeTcp);
      await run('sysctl -w ' + q('net.ipv4.tcp_congestion_control=' + state.beforeTcp));
      await run('rm ' + path);
      delete state.beforeTcp;
    }
    return save(path);
  }
  const logs = ['rotate', 'undoRotate'].includes(action);
  check(logs || ['ban', 'undoBan'].includes(action));
  if (logs) {
    check(state.port && (await test('test -d ' + root + '/logs')));
    if (!(await test('command -v logrotate'))) await packages('logrotate');
  } else if (!(await test('command -v fail2ban-client'))) await packages('fail2ban');
  const path = logs ? '/etc/logrotate.d/node-router' : jail;
  const content = logs
    ? `/opt/remnanode/logs/*.log {
    daily
    rotate ${keep}
    compress
    missingok
    notifempty
    copytruncate
}
`
    : `[sshd]
enabled = true
port = ${ssh}
backend = systemd
maxretry = ${attempts}
findtime = 600
bantime = 3600
`;
  await owned(path);
  const old = state[path] ? await read(path) : null;
  const undo = action.startsWith('undo');
  if (undo) check(old, 'noBackup');
  if (!logs) {
    const backup = dir + '/previous-jail';
    if (old !== null) await atomic(backup, old);
    const restore = old !== null ? '/bin/cp ' + backup + ' ' + jail : '/bin/rm -f ' + jail;
    await atomic(dir + '/restore-jail', '#!/bin/sh\n' + restore + '\n/usr/bin/fail2ban-client reload\n', '700');
    await run('systemd-run --unit=nr-jail-undo --on-active=120s --collect /bin/sh ' + dir + '/restore-jail');
    await atomic(dir + '/jail-token', token);
  }
  if (undo) await run('rm ' + path);
  else await atomic(path, content, '644');
  try {
    if (logs) await run('logrotate -d /etc/logrotate.conf');
    else await run('fail2ban-client -t\nsystemctl enable --now fail2ban\nfail2ban-client reload');
  } catch (error) {
    if (old === null) await run('rm -f ' + path);
    else await atomic(path, old, '644');
    throw error;
  }
  if (logs) await save(path);
}
