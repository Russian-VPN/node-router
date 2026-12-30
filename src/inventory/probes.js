import { probe, resources } from './resources.js';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { usingSSH, command } from './ssh.js';
import { Problem } from './problem.js';

export const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}$/i;
const ENDPOINT = /^[a-zA-Z0-9_.-]{1,253}(?::[0-9]{1,5})?$/;
const kinds = ['Caddy', 'Nginx', 'HAProxy', 'Apache', 'Traefik'];
const actions = { fastcgi: 'FastCGI', proxy: 'Прокси', site: 'Сайт', https: 'Переход на HTTPS' };
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
export const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const web = 'parser=' + shellQuote(read('./web-probe.awk')) + '\n' + read('./web-probe.sh');
export const COMMANDS = {
  web,
  resources: probe,
  os: "sed -n 's/^PRETTY_NAME=//p' /etc/os-release | tr -d '\"' | head -1",
  cpu: 'getconf _NPROCESSORS_ONLN',
  ram: "awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo",
  disk: "df -Pk -l | awk 'NR>1 && $1 ~ /^\\/dev\\// {print $6,$2,$3}' | head -40",
  ports: "ss -ltnH | awk '{print $4}' | head -300",
  units: 'systemctl list-units --type=service --all --plain --no-legend --no-pager',
  docker: "docker ps -a --format '{{.Names}} {{.Image}} {{.State}}'",
  routes: read('./routes-probe.sh'),
};

export function parseWeb(raw) {
  const sites = [], installed = new Set();
  let file, current;
  for (const line of raw.split('\n')) {
    const [type, ...values] = line.split('\t');
    if (type === 'I') {
      if (kinds.includes(values[0])) installed.add(values[0]);
    } else if (type === 'F') {
      const [kind, source, sha] = values;
      file = ['Nginx', 'Caddy'].includes(kind) && ['Host', 'Docker'].includes(source) && /^[a-f0-9]{64}$/.test(sha)
        ? { kind, source: source === 'Host' ? 'Хост' : 'Docker', sha } : null;
      current = null;
    } else if (type === 'S') {
      const [p, tls, local, ...domains] = values;
      current = null;
      if (!file || !/^[0-9]{1,5}$/.test(p) || +p < 1 || +p > 65535) continue;
      const rules = [];
      current = rules;
      for (const domain of domains.filter(value => DOMAIN.test(value))) {
        sites.push({ domain, ...file, port: +p, tls: tls === '1', local: local === '1', rules });
        installed.add(file.kind);
      }
    } else if (type === 'R' && current) {
      const [label, action, target = ''] = values;
      if (Object.hasOwn(actions, action) && (!target || ENDPOINT.test(target))) {
        const visiblePath = /^\/(?:(?:api|assets|static|docs|health|ws|sub|cabinet|auth|admin|web)(?:\/\*?|\*)?)?$/.test(label)
          ? label : 'Отдельный путь';
        current.push({ path: visiblePath, action: actions[action], target });
      }
    }
  }
  return { sites, installed: [...installed] };
}

export function parse(output) {
  const lines = name => (output[name] || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const fields = name => lines(name).map(line => line.split(/\s+/));
  const units = fields('units').filter(p => p.length >= 4 && p[0].endsWith('.service')).map(p => p.slice(0, 4));
  const containers = fields('docker').filter(p => p.length === 3);
  const ports = [...new Set(lines('ports').map(line => line.split(':').at(-1)).filter(p => /^\d{1,5}$/.test(p)).map(Number))].sort((a, b) => a - b);
  const disks = fields('disk').filter(p => p.length === 3 && p.slice(1).every(v => /^\d+$/.test(v)));
  const running = [...units.filter(p => p[2] === 'active').map(p => p[0]),
    ...containers.filter(p => p[2] === 'running').map(p => p.slice(0, 2).join(' '))].join(' ').toLowerCase();
  const services = ['Nginx', 'Caddy', 'HAProxy', 'Docker', 'Remnanode', 'Xray'].filter(name =>
    running.includes(name.toLowerCase()) || (name === 'Remnanode' && running.includes('remnawave/node')));
  if (containers.some(([name, image]) => image.toLowerCase().includes('remnawave/backend') ||
      ['remnawave', 'remnawave-backend'].includes(name.toLowerCase()))) services.push('Панель Remnawave');
  if (/apache|httpd/.test(running)) services.push('Apache');
  if (running.includes('traefik')) services.push('Traefik');
  const { sites, installed } = parseWeb(output.web ?? '');
  const signals = [...new Set(lines('routes'))].sort().slice(0, 100).filter(line =>
    /^(?:(?:Caddy|Nginx) (?:ws [0-9]{1,5}|fallback)|HAProxy sni(?: [a-zA-Z0-9.-]{1,253} [a-zA-Z0-9.-]{1,253}:[0-9]{1,5})?)$/.test(line));
  return { resources: resources(output.resources || undefined), os: output.os ?? null, cpu: output.cpu ?? null, ram: output.ram ?? null, disks, ports, units, containers, services,
    sites, installed: [...new Set([...installed, ...services.filter(s => kinds.includes(s))])].sort(), signals,
    unavailable: Object.keys(COMMANDS).filter(k => output[k] == null) };
}

export async function resolveHost(host) {
  let timer;
  try {
    return await Promise.race([
      lookup(host, { all: true }).then(records => new Set(records.map(r => r.address))).catch(() => new Set()),
      new Promise(resolve => { timer = setTimeout(() => resolve(new Set()), 3000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function collect(server) {
  const facts = await usingSSH(server, async client => {
    const output = Object.fromEntries(await Promise.all(Object.entries(COMMANDS).map(async ([name, cmd]) => {
      try {
        const result = await command(client, cmd);
        return [name, result.code === 0 ? result.stdout.trimEnd() : null];
      } catch {
        return [name, null];
      }
    })));
    if (!Object.values(output).some(Boolean))
      throw new Problem('Не удалось получить данные по SSH. Проверьте адрес, порт и права.');
    return parse(output);
  });
  const domains = [...new Set(facts.sites.map(s => s.domain))].slice(0, 40);
  const [hostAddresses, ...addresses] = await Promise.all([server.host, ...domains].map(resolveHost));
  const byDomain = new Map(domains.map((domain, i) => [domain, addresses[i]]));
  for (const site of facts.sites) {
    const ips = byDomain.get(site.domain);
    site.dns = ips?.size && hostAddresses.size ? [...ips].some(address => hostAddresses.has(address)) : null;
  }
  return facts;
}
