import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DOMAIN, shellQuote } from './probes.js';
import { usingSSH, command } from './ssh.js';
import { Problem } from './problem.js';
export { Problem } from './problem.js';

const readScript = 'f=/etc/nginx/conf.d/90-node-router.conf\n' +
  'test -d /etc/nginx/conf.d && test ! -L "$f" && command -v nginx >/dev/null || exit 2\n' +
  'if test -e "$f"; then test -f "$f" && printf "present:" && head -c 16385 "$f"; else printf "absent"; fi';
const writeScript = 'bash -c ' + shellQuote(readFileSync(new URL('./apply-nginx.sh', import.meta.url), 'utf8'));
const statuses = new Set(['applied', 'conflict', 'restored', 'unchanged']);
const mark = '# Node Router managed v1\n';
const encode = value => value === null ? '-' : '+' + Buffer.from(value).toString('base64');
const transport = {
  read: server => usingSSH(server, async client => {
    const result = await command(client, readScript, { timeout: 6000, limit: 16393 });
    if (result.code !== 0) throw new Problem('Не удалось прочитать каталог конфигурации Nginx');
    if (result.stdout === 'absent') return null;
    if (!result.stdout.startsWith('present:') || Buffer.byteLength(result.stdout.slice(8)) > 16384)
      throw new Problem('Не удалось проверить файл');
    return result.stdout.slice(8);
  }),
  write: (server, before, after) => usingSSH(server, async client => {
    const result = await command(client, writeScript, { input: encode(before) + '\n' + encode(after) + '\n', timeout: 58000, limit: 64 });
    const status = result.stdout.trim();
    return result.code === 0 && statuses.has(status) ? status : 'unknown';
  }),
};

export function render(data) {
  const { kind } = data;
  if (kind === 'gzip') return mark + 'gzip_vary on;\ngzip_min_length 1024;\n';
  const domain = typeof data.domain === 'string' ? data.domain.trim().toLowerCase() : '';
  if (!DOMAIN.test(domain)) throw new Problem('Укажите домен без схемы и пути');
  let action;
  if (kind === 'redirect') action = 'return 301 https://$host$request_uri;';
  else if (kind === 'proxy') {
    const target = typeof data.target === 'string' ? data.target.trim().toLowerCase() : '';
    if (!/^[a-z0-9][a-z0-9.-]{0,252}:[0-9]{1,5}$/.test(target) || +target.split(':')[1] < 1 || +target.split(':')[1] > 65535)
      throw new Problem('Укажите адрес приложения и порт');
    action = 'location / {\n        proxy_pass http://' + target + ';\n        proxy_set_header Host $host;\n    }';
  } else throw new Problem('Выберите шаблон');
  return mark + 'server {\n    listen 80;\n    server_name ' + domain + ';\n    ' + action + '\n}\n';
}

function unified(before, after) {
  if (before === after || (!before && !after)) return '';
  const lines = text => (text || '').match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const old = lines(before), next = lines(after);
  // Managed files are small. Retain common prefix/suffix and show one unified hunk.
  let start = 0, end = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  while (end < old.length - start && end < next.length - start && old.at(-1-end) === next.at(-1-end)) end++;
  const at = Math.max(0, start - 3), context = Math.min(3, end);
  const oldStop = old.length - end, nextStop = next.length - end;
  const range = (position, size) => (size ? position + 1 : position) + (size === 1 ? '' : ',' + size);
  const format = (list, prefix) => list.map(line => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');
  return '--- до\n+++ после\n@@ -' + range(at, oldStop-at+context) + ' +' + range(at, nextStop-at+context) + ' @@\n' +
    format(old.slice(at, start), ' ') + format(old.slice(start, oldStop), '-') + format(next.slice(start, nextStop), '+') +
    format(old.slice(oldStop, oldStop+context), ' ');
}

export class Plans {
  #pending = new Map();
  constructor(inventory, ssh = transport) {
    this.inventory = inventory;
    this.db = inventory.db;
    this.ssh = ssh;
    this.db.exec("CREATE TABLE IF NOT EXISTS web_versions(id INTEGER PRIMARY KEY, server TEXT, created INTEGER, actor TEXT, before TEXT, after TEXT, status TEXT, operation TEXT); CREATE TABLE IF NOT EXISTS templates(name TEXT PRIMARY KEY, body TEXT); UPDATE web_versions SET status='unknown' WHERE status='running';");
  }

  eligible(id) {
    const row = this.inventory.row(id);
    if (!row || row.error || JSON.parse(row.metadata).readOnly !== false || row.protected)
      throw new Problem('Сервер защищён, недоступен или открыт только для чтения');
    const last = this.inventory.latest(id);
    const facts = last ? JSON.parse(last.facts) : {};
    if (!facts.units?.some(u => u[0] === 'nginx.service' && u[2] === 'active'))
      throw new Problem('Требуется активный системный Nginx');
    return { row, facts };
  }

  history(id) { return this.db.prepare('SELECT * FROM web_versions WHERE server=? ORDER BY id DESC LIMIT 100').all(id); }

  templates(data) {
    if (Object.keys(data).length) {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name || [...name].length > 80) throw new Problem('Укажите имя шаблона');
      const body = { kind: data.kind ?? '', domain: data.domain ?? '', target: data.target ?? '' };
      render(body);
      if (body.kind !== 'proxy') body.target = '';
      if (body.kind === 'gzip') body.domain = '';
      this.db.prepare('INSERT INTO templates VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body').run(name, JSON.stringify(body));
    }
    return this.db.prepare('SELECT * FROM templates ORDER BY name').all().map(record => ({ name: record.name, ...JSON.parse(record.body) }));
  }

  async preview(data) {
    const { ids, rollback } = data;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 30 || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length)
      throw new Problem('Выберите от 1 до 30 серверов');
    let after = rollback ? null : render(data);
    const entries = [];
    for (const id of ids) {
      const { row, facts } = this.eligible(id);
      const latest = this.db.prepare("SELECT * FROM web_versions WHERE server=? AND status='applied' ORDER BY id DESC LIMIT 1").get(id);
      const before = latest?.after ?? null;
      if (rollback) {
        if (ids.length !== 1 || !latest || latest.id !== rollback)
          throw new Problem('Откат доступен только для последней применённой версии');
        after = latest.before;
      }
      const domain = /server_name ([^;]+);/.exec(after ?? '');
      if (domain && !before?.includes(domain[0]) && facts.sites?.some(site => site.domain === domain[1] && site.port === 80))
        throw new Problem('Этот домен уже обслуживается на порту 80');
      let current;
      try { current = await this.ssh.read(this.inventory.connection(row)); }
      catch { throw new Problem('Нет доступа к конфигурации Nginx'); }
      if (current !== before) throw new Problem('Содержимое файла изменено вне панели. Перезапись запрещена.');
      entries.push({ id, name: JSON.parse(row.metadata).name, before, after, diff: unified(before, after) });
    }
    for (const [token, plan] of this.#pending) if (plan.until <= performance.now()) this.#pending.delete(token);
    if (this.#pending.size >= 100) throw new Problem('Слишком много черновиков');
    const token = randomBytes(24).toString('base64url');
    this.#pending.set(token, { until: performance.now() + 300000, entries, operation: rollback ? 'rollback' : 'apply' });
    return { token, entries };
  }

  async apply(data, actor) {
    if (data.confirm !== true) throw new Problem('Требуется подтверждение');
    const plan = this.#pending.get(data.token);
    this.#pending.delete(data.token);
    if (!plan || plan.until <= performance.now()) throw new Problem('Повторите предпросмотр');
    const results = [];
    for (const { id, before, after } of plan.entries) {
      let row;
      try {
        ({ row } = this.eligible(id));
        if (this.inventory.busy.has(id)) throw new Problem('Сервер занят');
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        results.push({ id, status: 'blocked' });
        break;
      }
      this.inventory.busy.add(id);
      let status = 'unknown';
      try {
        const version = this.db.prepare("INSERT INTO web_versions(server,created,actor,before,after,status,operation) VALUES(?,?,?,?,?,'running',?)")
          .run(id, Date.now(), actor, before, after, plan.operation).lastInsertRowid;
        try { status = await this.ssh.write(this.inventory.connection(row), before, after); }
        catch { /* Transport failure: remote result is unknown. Never retry a write. */ }
        this.db.prepare('UPDATE web_versions SET status=? WHERE id=?').run(status, version);
        results.push({ id, status });
      } finally {
        this.inventory.busy.delete(id);
      }
      if (!['applied', 'unchanged'].includes(status)) break;
      await this.inventory.refresh(row);
    }
    return results;
  }
}
