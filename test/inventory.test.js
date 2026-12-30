import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import ssh from 'ssh2';
import { nginxCommand } from '../src/inventory/nginx.js';
import { configCommand } from '../src/inventory/haproxy.js';
import { Inventory } from '../src/inventory/service.js';
import { COMMANDS, parseWeb, shellQuote } from '../src/inventory/probes.js';
import { Problem, render } from '../src/inventory/plans.js';

const key = Buffer.from('ab'.repeat(32), 'hex');
const { Server, utils } = ssh;
const stubFacts = { units: [['nginx.service', 'loaded', 'active', 'running']], sites: [], containers: [], services: [] };
const writing = { name: 'edge', readOnly: false };
const body = { ...writing, host: '127.0.0.1', sshPort: 22, login: 'fixture', authType: 'password',
  credential: 'fixture-pass', fingerprint: 'SHA256:' + 'x'.repeat(43) };
const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'nr-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('reads legacy rows, AES-GCM credentials, snapshots, templates and versions without rewriting secrets', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE servers(id TEXT PRIMARY KEY,host TEXT COLLATE NOCASE,port INTEGER,metadata TEXT,secret BLOB,checked INTEGER DEFAULT 0,error TEXT,UNIQUE(host,port)); CREATE TABLE snapshots(n INTEGER PRIMARY KEY,server TEXT REFERENCES servers(id) ON DELETE CASCADE,created INTEGER,facts TEXT); CREATE TABLE templates(name TEXT PRIMARY KEY,body TEXT); CREATE TABLE web_versions(id INTEGER PRIMARY KEY,server TEXT,created INTEGER,actor TEXT,before TEXT,after TEXT,status TEXT,operation TEXT);");
  // Golden blob from the previous worker's AESGCM implementation, using fixture credentials.
  const blob = Buffer.from('000102030405060708090a0b5b796e313d634762640d35ec1efb4ddb8b860d2ab30515f6842ab9f943eb2d8651c6659def7206ccda90c303024a811a1ad91625409a495feaa02bdd17c90e3164cf54a3cb022889ed77442a5fb56086df3b8e54386f6e6ae2e700b1871fab62db00d287e2301cee40feca90e0cb2c64ab74db1c25fbd7d085a5f3859349ff8b38a68f179db70c3f641257943cb48f275c52ed949cafb15440d8eab8bbe6fa40bb1888c87ac9bc79bdd99f076252c6509b68e8c06e65f63dc01ab11acd08c3b24b00ecccdf02f5bc93b78c', 'hex');
  const insert = db.prepare('INSERT INTO servers VALUES(?,?,?,?,?,100,NULL)');
  insert.run('legacy', 'legacy.example.org', 22, JSON.stringify(writing), blob);
  insert.run('protected', 'old-panel.example.org', 22, JSON.stringify(writing), blob);
  db.prepare('INSERT INTO snapshots(server,created,facts) VALUES(?,100,?)').run('legacy', JSON.stringify(stubFacts));
  db.prepare('INSERT INTO snapshots(server,created,facts) VALUES(?,100,?)').run('protected', '{"services":["Панель Remnawave"]}');
  db.exec("INSERT INTO templates VALUES('old','{\"kind\":\"gzip\",\"domain\":\"\",\"target\":\"\"}'); INSERT INTO web_versions VALUES(1,'legacy',100,'Администратор',NULL,'example','running','apply');");
  const inventory = new Inventory(db, key);
  assert.equal((await inventory.dispatch('install_connection', 'legacy')).credential, 'old-fixture');
  assert.deepEqual(Buffer.from(inventory.row('legacy').secret), blob);
  assert.equal(inventory.list()[0].protected, true);
  assert.equal(inventory.list()[0].readOnly, true);
  assert.equal(inventory.latest('legacy').created, 100);
  assert.equal(inventory.plans.templates({})[0].name, 'old');
  assert.equal(inventory.plans.history('legacy')[0].status, 'unknown');
  assert.doesNotMatch(JSON.stringify(inventory.list()), /credential|old-fixture/);
  await assert.rejects(inventory.dispatch('remove', 'protected'), Problem);
});

test('one HAProxy command preserves line breaks and separates missing, denied and managed files', t => {
  const directory = realpathSync(temp(t));
  const system = join(directory, 'system.cfg'), managed = join(directory, 'managed.cfg');
  const script = configCommand.replaceAll('/etc/haproxy/haproxy.cfg', system)
    .replaceAll('/opt/node-router-cdn/current/haproxy/haproxy.cfg', managed);
  const run = () => execFileSync('sh', ['-c', script], { encoding:'utf8' });
  writeFileSync(system, 'global\n  log stdout');
  assert.equal(run(), 'ok:global\n  log stdout\0missing\0');
  writeFileSync(managed, 'defaults\n\n');
  assert.equal(run(), 'ok:global\n  log stdout\0ok:defaults\n\n\0');
  unlinkSync(system);
  symlinkSync(managed, system);
  assert.equal(run(), 'denied\0ok:defaults\n\n\0');
});

test('Nginx reader only reads configured locations and permits conventional site symlinks', t => {
  const root = realpathSync(temp(t));
  for (const dir of ['conf.d', 'sites-enabled', 'sites-available', 'stream.d']) mkdirSync(join(root, dir));
  const run = () => execFileSync('sh', ['-c', nginxCommand.replaceAll('/etc/nginx', root)], { encoding:'utf8' });
  assert.equal(run(), '');
  const main = join(root, 'nginx.conf'), site = join(root, 'sites-enabled', 'default');
  const http = join(root, 'conf.d', 'demo.conf'), stream = join(root, 'stream.d', 'tcp.conf');
  writeFileSync(main, 'http {\n    include conf.d/*.conf;\n}\n');
  writeFileSync(http, 'server {}');
  writeFileSync(stream, '');
  writeFileSync(join(root, 'conf.d', 'private.key'), 'not a configuration file');
  writeFileSync(join(root, 'sites-available', 'default'), '# тест\n');
  symlinkSync('../sites-available/default', site);
  assert.equal(run(), [main, 'http {\n    include conf.d/*.conf;\n}\n', http, 'server {}', site, '# тест\n', stream, '', ''].join('\0'));
  unlinkSync(site);
  symlinkSync('../conf.d/private.key', site);
  assert.throws(run, { status: 3 });
});

test('real ssh2 fixture: rejects unpinned host before auth, collects inventory, and keeps the last good snapshot', async t => {
  const pair = utils.generateKeyPairSync('ed25519');
  const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(pair.public.split(/\s+/)[1], 'base64')).digest('base64').replace(/=+$/, '');
  let authentication = 0;
  const files = new Map();
  let configReads = 0;
  let nginxOutput = '', nginxStatus = 0;
  const outputs = { web: '', os: 'Ubuntu', cpu: '4', ram: '4096', disk: '/ 200000 50000',
    ports: '0.0.0.0:443\n127.0.0.1:9000', units: 'nginx.service loaded active running',
    docker: 'remnanode remnawave/node:latest running', routes: 'Nginx ws 9000' };
  const server = new Server({ hostKeys: [pair.private] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      authentication++;
      if (ctx.method === 'password' && ctx.username === 'fixture' && ctx.password === 'fixture-pass') ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => client.on('session', accept => accept().on('exec', (open, _deny, info) => {
      const stream = open();
      stream.resume();
      if (info.command === nginxCommand) {
        stream.exit(nginxStatus);
        stream.end(nginxOutput);
        return;
      }
      if (info.command === configCommand) {
        configReads++;
        const output = [path, managed].map(name => {
          const file = files.get(name);
          return !file ? 'missing' : file.code === 3 ? 'denied' : 'ok:' + file.content;
        });
        stream.exit(0);
        stream.end(output.join('\0') + '\0');
        return;
      }
      const match = Object.entries(COMMANDS).find(([, cmd]) => cmd === info.command)?.[0];
      stream.exit(match ? 0 : 1);
      stream.end(match ? outputs[match] + '\n' : '');
    })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let closed = false;
  const close = () => { if (closed) return; closed = true; return new Promise(resolve => server.close(resolve)); };
  t.after(close);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const inventory = new Inventory(db, key);
  const sshBody = { ...body, sshPort: server.address().port, readOnly: true };
  await assert.rejects(inventory.add(sshBody), /Отпечаток SSH/);
  assert.equal(authentication, 0);
  const { id } = await inventory.add({ ...sshBody, fingerprint });
  await assert.rejects(inventory.dispatch('install_connection', id), /только для чтения/);
  assert.equal(configReads, 0);
  const path = '/etc/haproxy/haproxy.cfg';
  const managed = '/opt/node-router-cdn/current/haproxy/haproxy.cfg';
  const content = '# тест <script>\nfrontend public\n    bind *:443\n';
  files.set(path, { code:0, content });
  const read = () => inventory.dispatch('haproxy_config', id, { path:'/etc/passwd' });
  assert.deepEqual((await read()).files, [{ path, content }]);
  assert.equal(configReads, 1);
  files.set(managed, { code:0, content:'defaults\n' });
  assert.deepEqual((await read()).files, [{ path, content }, { path:managed, content:'defaults\n' }]);
  assert.ok(!JSON.stringify(inventory.list()).includes('frontend public'));
  files.clear();
  await assert.rejects(read(), /не найден/);
  files.set(path, { code:3, content:'hidden error' });
  await assert.rejects(read(), /Нет доступа/);
  files.set(path, { code:0, content:'x'.repeat(512 * 1024 + 1) });
  await assert.rejects(read(), /512 КиБ/);
  await assert.rejects(inventory.dispatch('haproxy_config', 'missing'), /не найдено/);
  const nginx = () => inventory.dispatch('nginx_config', id, { path: '/etc/passwd' });
  await assert.rejects(nginx(), /не найдена/);
  nginxOutput = '/etc/nginx/nginx.conf\0http {}\n\0/etc/nginx/sites-enabled/example\0# тест <script>\0';
  assert.deepEqual((await nginx()).files, [
    { path: '/etc/nginx/nginx.conf', content: 'http {}\n' },
    { path: '/etc/nginx/sites-enabled/example', content: '# тест <script>' },
  ]);
  assert.ok(!JSON.stringify(inventory.list()).includes('http {}'));
  nginxOutput = '/etc/nginx/nginx.conf\0partial';
  await assert.rejects(nginx(), /Не удалось/);
  nginxOutput = '/etc/nginx/nginx.conf\0' + 'x'.repeat(512 * 1024 + 1) + '\0';
  await assert.rejects(nginx(), /512 КиБ/);
  nginxStatus = 3;
  nginxOutput = '';
  await assert.rejects(nginx(), /Нет доступа/);
  await assert.rejects(inventory.dispatch('nginx_config', 'missing'), /не найдено/);
  await inventory.dispatch('edit', id, writing);
  assert.equal((await inventory.dispatch('install_connection', id)).host, body.host);
  assert.deepEqual(inventory.list()[0].facts.ports, [443, 9000]);
  assert.deepEqual(inventory.list()[0].facts.signals, ['Nginx ws 9000']);
  assert.ok(inventory.list()[0].facts.services.includes('Remnanode'));
  assert.doesNotMatch(JSON.stringify(inventory.list()), /fixture-pass/);
  assert.equal(Buffer.from(inventory.row(id).secret).includes('fixture-pass'), false);
  await inventory.dispatch('refresh', id);
  await close();
  await inventory.dispatch('refresh', id);
  assert.ok(inventory.list()[0].error);
  assert.equal(db.prepare('SELECT count(*) AS n FROM current_facts').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM snapshots').get().n, 0);
  await inventory.dispatch('remove', id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM snapshots').get().n, 0);
});

test('Nginx previews, confirms, applies and rolls back in order; protected hosts never get SSH calls', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const writes = [];
  const contents = new Map();
  const reads = [];
  const transport = {
    read: async s => { reads.push(s.host); return contents.get(s.host) ?? null; },
    write: async (s, before, after) => {
      assert.equal(contents.get(s.host) ?? null, before);
      contents.set(s.host, after);
      writes.push(s.host);
      return 'applied';
    },
  };
  const inventory = new Inventory(db, key, async s => s.host === 'panel.example.org'
    ? { ...stubFacts, services: ['Панель Remnawave'] } : stubFacts, transport);
  const add = async (host, readOnly = false) => (await inventory.add({ ...body, host, readOnly })).id;
  const ids = await Promise.all(['a.example.org', 'b.example.org'].map(host => add(host)));
  const protectedId = await add('panel.example.org'), readOnlyId = await add('read.example.org', true);
  const policy = { kind: 'proxy', domain: 'example.org', target: '127.0.0.1:3000', ids };
  assert.throws(() => inventory.plans.templates({ ...policy, name: 'bad', target: 'host:80; include file' }), Problem);
  assert.deepEqual(inventory.plans.templates({ ...policy, name: 'proxy' }), inventory.plans.templates({}));
  for (const id of [protectedId, readOnlyId])
    await assert.rejects(inventory.plans.preview({ ...policy, ids: [id] }), /только для чтения/);
  assert.deepEqual(reads, []);
  const plan = await inventory.plans.preview(policy);
  assert.match(plan.entries[0].diff, /\+    listen 80;/);
  assert.equal(writes.length, 0);
  await assert.rejects(inventory.plans.apply(plan, 'test'), /подтверждение/);
  await inventory.plans.apply({ token: plan.token, confirm: true }, 'test');
  assert.deepEqual(writes, ['a.example.org', 'b.example.org']);
  assert.equal(contents.get('b.example.org'), render(policy));
  await assert.rejects(inventory.plans.apply({ token: plan.token, confirm: true }, 'test'), /предпросмотр/);
  const rollback = await inventory.plans.preview({ ids: [ids[0]], rollback: inventory.plans.history(ids[0])[0].id });
  await inventory.plans.apply({ token: rollback.token, confirm: true }, 'test');
  assert.equal(contents.get('a.example.org'), null);
  assert.equal(contents.get('b.example.org'), render(policy));
  contents.set('b.example.org', 'external edit');
  await assert.rejects(inventory.plans.preview(policy), /изменено вне панели/);
});

test('Caddy and Nginx probes emit sanitized sites, and routing signals stay compatible', t => {
  const dir = temp(t);
  const parser = readFileSync(new URL('../src/inventory/web-probe.awk', import.meta.url), 'utf8');
  const caddy = join(dir, 'Caddyfile'), nginx = join(dir, 'nginx.conf'), haproxy = join(dir, 'haproxy.cfg');
  writeFileSync(caddy, 'https://vpn.example.org {\n handle /private-token {\n header Upgrade websocket\n reverse_proxy 127.0.0.1:9010\n }\n handle /api/* {\n reverse_proxy backend:3000\n }\n handle {\n root * /srv/private-directory\n file_server\n }\n}');
  writeFileSync(nginx, render({ kind: 'proxy', domain: 'example.org', target: '127.0.0.1:3000' }));
  const awk = (kind, file) => execFileSync('awk', ['-v', 'kind=' + kind, parser, file], { encoding: 'utf8' });
  const digest = createHash('sha256').update(readFileSync(caddy)).digest('hex');
  const report = 'F\tCaddy\tHost\t' + digest + '\n' + awk('Caddy', caddy) + 'F\tNginx\tDocker\t' + digest + '\n' + awk('Nginx', nginx);
  assert.doesNotMatch(report, /private-token|private-directory/);
  const [a, b] = parseWeb(report).sites;
  assert.equal(a.domain, 'vpn.example.org');
  assert.equal(a.port, 443);
  assert.equal(a.rules[0].path, 'Отдельный путь');
  assert.deepEqual(a.rules[1], { path: '/api/*', action: 'Прокси', target: 'backend:3000' });
  assert.equal(a.rules[2].action, 'Сайт');
  assert.equal(b.source, 'Docker');
  assert.equal(b.rules[0].target, '127.0.0.1:3000');
  writeFileSync(nginx, 'listen 127.0.0.1:9000 ssl proxy_protocol;\n');
  writeFileSync(haproxy, 'use_backend route_0 if { req.ssl_sni -i vpn.example.org }\nbackend route_0\n server origin 192.0.2.3:443\n');
  const signals = execFileSync('sh', ['-c', 'for f in ' + shellQuote(dir) + '/*; do' + COMMANDS.routes.split('; do')[1]], { encoding: 'utf8' });
  assert.deepEqual(signals.trim().split('\n').sort(), ['Caddy ws 9010', 'HAProxy sni vpn.example.org 192.0.2.3:443', 'Nginx fallback']);
});

test('remote Nginx script refuses conflicts and symlinks, writes atomically and restores on failed validation', t => {
  const dir = temp(t), file = join(dir, 'nginx.conf'), bin = join(dir, 'bin');
  mkdirSync(bin);
  const script = readFileSync(new URL('../src/inventory/apply-nginx.sh', import.meta.url), 'utf8')
    .replace('/etc/nginx/conf.d/90-node-router.conf', shellQuote(file)).replace('/run/node-router-web.lock', shellQuote(join(dir, 'lock')));
  function mock(name, body) { writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 }); }
  mock('nginx', '! grep -qx invalid ' + shellQuote(file) + ' 2>/dev/null');
  mock('systemctl', 'test "$*" = "reload nginx"');
  // Darwin does not ship the GNU command variants used on the Linux target.
  if (process.platform === 'darwin') {
    mock('timeout', 'shift; exec "$@"');
    mock('flock', 'exit 0');
    mock('sync', 'exit 0');
    mock('mv', 'shift; exec /bin/mv -f "$@"');
  }
  const input = v => v === null ? '-' : '+' + Buffer.from(v).toString('base64');
  const apply = (before, after) => execFileSync('bash', ['-c', script], {
    input: input(before) + '\n' + input(after) + '\n', encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH },
  }).trim();
  writeFileSync(file, 'old\n');
  assert.equal(apply(null, 'new\n'), 'conflict');
  assert.equal(apply('old\n', 'invalid\n'), 'restored');
  assert.equal(readFileSync(file, 'utf8'), 'old\n');
  assert.equal(apply('old\n', 'old\n'), 'unchanged');
  assert.equal(apply('old\n', 'new\n'), 'applied');
  assert.equal(apply('new\n', null), 'applied');
  assert.equal(existsSync(file), false);
  const other = join(dir, 'other');
  writeFileSync(other, 'external\n');
  symlinkSync(other, file);
  assert.equal(apply('external\n', 'unsafe\n'), 'conflict');
  assert.equal(readFileSync(other, 'utf8'), 'external\n');
  unlinkSync(file);
});

test('web probe discovers host files and Docker mounts without transmitting raw config or mount paths', t => {
  const dir = temp(t), bin = join(dir, 'bin'), mounted = join(dir, 'private mount');
  mkdirSync(bin);
  mkdirSync(mounted);
  mkdirSync(join(dir, 'etc/nginx/conf.d'), { recursive: true });
  writeFileSync(join(dir, 'etc/nginx/conf.d/host.conf'), 'server {\n listen 80;\n server_name host.example.org;\n root /srv/private-file-path;\n}\n');
  writeFileSync(join(mounted, 'Caddyfile'), 'docker.example.org {\n reverse_proxy app:9000\n}\n');
  const mock = (name, contents) => writeFileSync(join(bin, name), '#!/bin/sh\n' + contents + '\n', { mode: 0o755 });
  mock('nginx', 'exit 0');
  mock('docker', 'if [ "$1" = ps ]; then echo "aaaa caddy:2"; else printf "/etc/caddy\\t%s\\n" ' + shellQuote(mounted) + '; fi');
  if (process.platform === 'darwin') {
    mock('sha256sum', 'exec shasum -a 256 "$@"');
    mock('timeout', 'shift; exec "$@"');
  }
  const useFixturePaths = COMMANDS.web.replaceAll('/etc/', dir + '/etc/').replaceAll('/opt/', dir + '/opt/')
    .replace(/case "\$dest" in[\s\S]*?esac/, value => value.replaceAll(dir + '/etc/', '/etc/'));
  const raw = execFileSync('sh', ['-c', useFixturePaths], { encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
  assert.doesNotMatch(raw, /private|\/srv/);
  assert.deepEqual(parseWeb(raw).sites.map(s => [s.domain, s.source]), [['host.example.org', 'Хост'], ['docker.example.org', 'Docker']]);
});
