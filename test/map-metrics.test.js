import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ssh from 'ssh2';
import { probe, resources } from '../src/inventory/resources.js';
import { Inventory } from '../src/inventory/service.js';

test('Linux probe samples unique default interfaces, preserving 64-bit byte counters', t => {
  const cwd = mkdtempSync('./map-probe-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Exercise the actual shell with a small /proc fixture. Advance counters and
  // the monotonic clock when the probe reaches its existing CPU sampling delay.
  const end = probe.indexOf('echo "ticks ');
  assert.ok(end > 0);
  const sampler = probe.slice(0, end).replaceAll('/proc/', './');
  const raw = execFileSync('sh', ['-c', `
    mkdir net
    echo 'cpu 10 20 30 40 50 60 70 80' > stat
    echo '100.80 320.01' > uptime
    echo 'eth0 00000000 0100000A 0003 0 0 1 00000000
docker0 000011AC 00000000 0001 0 0 0 0000FFFF' > net/route
    echo '00000000000000000000000000000000 00 0 00 0 1 0 0 3 eth0
00000000000000000000000000000000 00 0 00 0 1 0 0 3 eth1
00000000000000000000000000000000 00 0 00 0 1 0 0 0 lo' > net/ipv6_route
    echo 'eth0:9007199254740993 0 0 0 0 0 0 0 100
  eth1: 0 0 0 0 0 0 0 0 0
  lo: 0 0 0 0 0 0 0 0 0
docker0: 0 0 0 0 0 0 0 0 0' > net/dev
    sleep() {
      echo '101.30 322.50' > uptime
      echo 'eth1: 100 0 0 0 0 0 0 0 200
  eth0: 9007199254740994 0 0 0 0 0 0 0 120
  lo: 900 0 0 0 0 0 0 0 900
docker0: 900 0 0 0 0 0 0 0 900' > net/dev
    }
    ${sampler}
  `], { cwd, encoding: 'utf8' });
  const metrics = resources(raw);
  assert.equal(metrics.uptimeSeconds, 101);
  assert.equal(metrics.rxBps, 202);
  assert.equal(metrics.txBps, 440);
  assert.doesNotMatch(JSON.stringify(metrics), /eth0|eth1|9007199/);
});

test('idle traffic is zero, missing or inconsistent samples are unavailable', () => {
  const first = 'uptime 1.00\nnet0 eth0 10 20\n';
  const idle = resources(first + 'uptime 1.40\nnet1 eth0 10 20');
  assert.equal(idle.rxBps, 0);
  assert.equal(idle.txBps, 0);
  assert.equal(resources().uptimeSeconds, null);
  for (const second of ['', 'uptime 1.00\nnet1 eth0 20 30', 'uptime 1.40\nnet1 eth1 10 20',
    'uptime 1.40\nnet1 eth0 9 22', 'uptime 1.40\nnet1 eth0 15 bad']) {
    const metrics = resources(first + second);
    assert.equal(metrics.rxBps, null);
    assert.equal(metrics.txBps, null);
  }
});

test('parallel metrics requests share one authenticated probe and timestamp', async t => {
  const pair = ssh.utils.generateKeyPairSync('ed25519');
  const fingerprint = 'SHA256:' + createHash('sha256')
    .update(Buffer.from(pair.public.split(/\s+/)[1], 'base64')).digest('base64').replace(/=+$/, '');
  let connections = 0, probes = 0;
  const server = new ssh.Server({ hostKeys: [pair.private] }, client => {
    connections++;
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.accept());
    client.on('ready', () => client.on('session', accept => accept().on('exec', (open, deny, info) => {
      assert.equal(info.command, probe);
      probes++;
      const stream = open();
      stream.resume();
      stream.exit(0);
      stream.end('uptime 60.00\nnet0 eth0 100 200\nuptime 60.40\nnet1 eth0 160 240\n');
    })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const db = new DatabaseSync(':memory:');
  t.after(() => { server.close(); db.close(); });
  const inventory = new Inventory(db, Buffer.alloc(32), async () => ({}));
  const { id } = await inventory.add({ host: '127.0.0.1', sshPort: server.address().port,
    login: 'fixture', credential: 'fixture', authType: 'password', fingerprint });
  const start = Date.now();
  const [a, b] = await Promise.all([inventory.dispatch('metrics', id), inventory.dispatch('metrics', id)]);
  assert.deepEqual(a, b);
  assert.equal(a.rxBps, 150);
  assert.equal(a.txBps, 100);
  assert.equal(a.uptimeSeconds, 60);
  assert.ok(Number.isInteger(a.sshMs) && a.sshMs >= 0);
  assert.ok(a.sampledAt >= start && a.sampledAt <= Date.now());
  assert.equal(connections, 1);
  assert.equal(probes, 1);
});
