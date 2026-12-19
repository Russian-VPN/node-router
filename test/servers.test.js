import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Inventory } from '../src/inventory/service.js';
import { resources } from '../src/inventory/resources.js';
import { discoveredRemnaNodes, matches, route, visibleServices } from '../web/registry.js';

test('registry filters address, name and domains only, without selecting the first match', () => {
  const server = {
    host: '192.0.2.16',
    name: 'Frankfurt',
    sshPort: 2222,
    managed: [{ domain: 'edge.example.org' }],
    facts: { services: ['nginx'], sites: [{ domain: 'shop.example.org' }] },
  };
  for (const term of ['frank', '192.0', 'EDGE', 'shop', '']) assert.ok(matches(server, term));
  for (const term of ['2222', 'nginx', 'cdn']) assert.equal(matches(server, term), false);
  assert.equal(route('#/servers?q=frank').id, undefined);
  const parsed = route('#/servers/a/diagnostics?q=frank');
  assert.equal(parsed.id, 'a');
  assert.equal(parsed.tab, 'diagnostics');
  assert.equal(parsed.params.get('q'), 'frank');
  assert.deepEqual(visibleServices, ['Remnanode', 'Xray', 'Nginx', 'Caddy', 'HAProxy']);
});

test('resource counters use deltas and distinguish missing data from idle hardware', () => {
  const m = resources('ticks 100 20 200 60\ngpu A, 0\ngpu B, 93\ngpu C, N/A\ndisk / 1024 256');
  assert.equal(m.cpuLoad, 60);
  assert.deepEqual(
    m.gpus.map((g) => g.load),
    [0, 93, null],
  );
  assert.deepEqual(m.disks, [['/', '1024', '256']]);
  assert.equal(resources().cpuLoad, null);
  assert.equal(resources().gpus, null);
  assert.deepEqual(resources('pci checked').gpus, []);
});

test('name is optional and successful refresh replaces current facts without adding history', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let count = 0;
  const registry = new Inventory(db, Buffer.alloc(32), async () => ({ services: [], cpu: ++count }));
  const { id } = await registry.add({
    host: '192.0.2.5',
    sshPort: 22,
    login: 'root',
    authType: 'password',
    credential: 'fixture',
    fingerprint: 'SHA256:' + 'x'.repeat(43),
  });
  await registry.dispatch('edit', id, { name: '   ' });
  await registry.dispatch('refresh', id);
  const [row] = registry.list();
  assert.equal(row.name, '');
  assert.equal(row.facts.cpu, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM snapshots').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM current_facts').get().n, 1);
  await assert.rejects(registry.dispatch('history', id));
});

test('new actions use pinned SSH, enforce read-only mode, stream safe stages and deduplicate requests', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { once } = await import('node:events');
  const { createHash, randomUUID } = await import('node:crypto');
  const { Server, utils } = (await import('ssh2')).default;
  const directory = mkdtempSync(join(tmpdir(), 'server-actions-'));
  process.env.DATA_DIR = directory;
  process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
  process.env.ADMIN_PASSWORD = 'fixture-only-password';
  const { actionRoutes } = await import('../src/actions/index.js');
  const { closeStore } = await import('../src/store.js');
  const db = new DatabaseSync(':memory:');
  const service = new Inventory(db, Buffer.alloc(32), async () => ({ services: [] }));
  const pair = utils.generateKeyPairSync('ed25519');
  const fingerprint =
    'SHA256:' +
    createHash('sha256')
      .update(Buffer.from(pair.public.split(' ')[1], 'base64'))
      .digest('base64')
      .replace(/=+$/, '');
  let runs = 0;
  const server = new Server({ hostKeys: [pair.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () =>
      client.on('session', (accept) =>
        accept().on('exec', (open, deny, info) => {
          if (info.command === '( ss -lntup ) 2>&1') {
            const stream = open();
            stream.write('LISTEN :443');
            stream.exit(0);
            stream.end();
            return;
          }
          assert.equal(info.command, 'sudo -n /bin/bash --noprofile --norc -s');
          runs++;
          const stream = open();
          let program = '';
          stream.on('data', chunk => {
            program += chunk.toString();
            assert.ok(!program.includes('sensitive-password'));
            const marker = program.match(/\nprintf '\n([a-f0-9-]+):%d\\n' "\$\?"\n$/);
            if (!marker) return;
            let code = 0, output = '';
            if (/systemctl is-active|test -e /.test(program) && !program.includes('sha256sum')) code = 1;
            if (program.includes('sysctl -n net.ipv4.tcp_congestion_control')) output = 'reno';
            if (program.includes('sysctl -n net.ipv4.tcp_available')) output = 'reno bbr';
            if (program.includes('modprobe')) output = 'not-safe-for-log';
            program = '';
            stream.write(output + '\n' + marker[1] + ':' + code + '\n');
          });
        }),
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
    closeStore();
    rmSync(directory, { recursive: true, force: true });
  });
  const { id } = await service.add({
    host: '127.0.0.1',
    sshPort: server.address().port,
    login: 'fixture',
    credential: 'sensitive-password',
    authType: 'password',
    fingerprint,
  });
  await assert.rejects(service.dispatch('diagnostics', id, { check: 'ports; id' }), /Неизвестная проверка/);
  const [, report] = await Promise.all([
    service.dispatch('refresh', id),
    service.dispatch('diagnostics', id, { check: 'ports', command: 'id' }),
  ]);
  assert.equal(report.output, 'LISTEN :443');
  assert.equal(report.code, 0);
  assert.equal(service.busy.has(id), false);
  const routes = {};
  actionRoutes(
    { post: (path, fn) => (routes['POST ' + path] = fn), get: (path, fn) => (routes['GET ' + path] = fn) },
    () => service,
  );
  const req = { params: { id }, body: { action: 'bbr', requestId: randomUUID() } };
  let result;
  const res = {
    status(n) {
      assert.equal(n, 202);
      return this;
    },
    json(value) {
      result = value;
    },
  };
  const submit = () => routes['POST /servers/:id/actions'](req, res);
  await assert.rejects(submit, { status: 403 });
  await service.dispatch('edit', id, { readOnly: false, group: 'EU' });
  await service.dispatch('edit', id, { name: 'New name' });
  assert.equal(service.list()[0].name, 'New name');
  assert.equal(service.list()[0].group, 'EU');
  await submit();
  const job = result.id;
  await submit();
  assert.equal(job, result.id);
  assert.equal(runs, 1);
  routes['GET /servers/:id/actions'](req, res);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.settings.bbr, true);
  assert.doesNotMatch(JSON.stringify(result), /sensitive-password|not-safe-for-log/);
  assert.ok(result.events.some((e) => e.message === 'Системные настройки'));
});

test('Remnawave includes SSH discoveries once and excludes panel-only hosts', () => {
  const node = { id: 'ssh', readOnly: true, facts: { services: ['Docker', 'Remnanode'] } };
  const installed = { id: 'installed', facts: { installed: ['Remnanode'] } };
  assert.deepEqual(discoveredRemnaNodes([
    node, installed,
    { ...node, id: 'managed', managed: [{ kind: 'remna' }] },
    { facts: { services: ['Панель Remnawave'] } },
    { legacy: true },
  ]), [node, installed]);
});

test('poll retries SSH errors after 30 seconds and healthy servers after a minute', async t => {
  const { Problem } = await import('../src/inventory/problem.js');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  let calls = 0;
  const registry = new Inventory(db, Buffer.alloc(32), async () => {
    if (++calls === 2) throw new Problem('SSH unavailable');
    return { services: [], cpu: calls };
  });
  await registry.add({
    host: '192.0.2.5', sshPort: 22, login: 'root', authType: 'password',
    credential: 'fixture', fingerprint: 'SHA256:' + 'x'.repeat(43),
  });
  t.mock.timers.tick(59999);
  await registry.poll();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await registry.poll();
  assert.equal(registry.list()[0].error, 'SSH unavailable');
  t.mock.timers.tick(29999);
  await registry.poll();
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  await registry.poll();
  assert.equal(registry.list()[0].error, null);
  assert.equal(registry.list()[0].facts.cpu, 3);
});
