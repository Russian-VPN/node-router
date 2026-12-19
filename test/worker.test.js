import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { withShell, quote } from '../src/actions/shell.js';

const dir = mkdtempSync(join(tmpdir(), 'actions-'));
process.env.DATA_DIR = dir;
process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.ADMIN_PASSWORD = 'fixture-only-password';
const { runAction } = await import('../src/actions/worker.js');
const { closeStore } = await import('../src/store.js');
after(() => {
  closeStore();
  rmSync(dir, { recursive: true, force: true });
});

test('shell preserves multiline data, separates failures and keeps stdin private', async () => {
  const client = new EventEmitter();
  client.exec = (cmd, ready) => {
    assert.equal(cmd, '/bin/bash --noprofile --norc -s');
    const proc = spawn('/bin/bash', ['--noprofile', '--norc', '-s']);
    const stream = Duplex.from({ readable: proc.stdout, writable: proc.stdin });
    stream.stderr = proc.stderr;
    ready(null, stream);
  };
  await withShell(client, true, async (send) => {
    const content = "a'b\n$HOME $(echo no)\n";
    assert.deepEqual(await send('cat; printf %s ' + quote(content)), { code: 0, stdout: content });
    assert.equal((await send('false\necho unexpected')).code, 1);
    assert.equal((await send('echo done')).stdout, 'done\n');
  });
});

// Only filesystem utilities are on PATH. Service commands are shell stubs.
function fixture() {
  const root = mkdtempSync(join(dir, 'root-'));
  for (const path of [
    'bin',
    'opt',
    'var/lib/node-router',
    'var/www',
    'etc/sysctl.d',
    'etc/systemd/system',
    'etc/nginx/sites-available',
    'etc/nginx/sites-enabled',
    'etc/logrotate.d',
    'etc/fail2ban/jail.d',
  ])
    mkdirSync(join(root, path), { recursive: true });
  for (const cmd of [
    'cat',
    'chmod',
    'find',
    'head',
    'tail',
    'ln',
    'ls',
    'mkdir',
    'mktemp',
    'mv',
    'readlink',
    'rm',
    'rmdir',
    'sha256sum',
  ]) {
    const file = ['/usr/bin/', '/bin/', '/sbin/'].map((prefix) => prefix + cmd).find(existsSync);
    if (file) symlinkSync(file, root + '/bin/' + cmd);
  }
  const file = (path) => root + path;
  const read = (path) => readFileSync(file(path), 'utf8');
  const write = (path, value) => writeFileSync(file(path), value);
  const data = {
    owner: 'fixture',
    token: 'token',
    secret: 'fixture-secret',
    panel: '198.51.100.1',
    ssh: 22,
    port: 2222,
    keep: 7,
    attempts: 5,
    mode: 'websocket',
    domain: 'hel.example.org',
    path: '/media/live/frag-1.ts',
    template: 1,
    html: "hello 'world'",
  };
  const calls = [];
  write('/algorithm', 'reno');
  function execute(action, overrides = {}) {
    return runAction(
      { ...data, action, ...overrides },
      () => {},
      async (script) => {
        calls.push(script);
        if (script.includes('/etc/os-release') || script === 'flock -n 9') return { code: 0, stdout: '' };
        // Rewrite absolute filesystem operands, leaving persisted JSON intact.
        const local = script
          .replace(/\/(etc|opt|var)\//g, root + '/$1/')
          .replaceAll('mv -fT ', 'mv -f ')
          .replaceAll('-perm /022', '-perm -022');
        const result = spawnSync(
          '/bin/bash',
          [
            '-eo',
            'pipefail',
            '-c',
            `
        umask 077
        stat() { echo 0; }
        systemctl() { if [[ $1 == is-active ]]; then [[ $ACTION == confirm* ]]; fi; }
        systemd-run() { :; }
        docker() { :; }
        modprobe() { :; }
        ss() { :; }
        nginx() { test ! -e fail-nginx; }
        certbot() { :; }
        apt-get() { :; }
        logrotate() { :; }
        fail2ban-client() { :; }
        sysctl() {
          if [[ $1 == -w ]]; then printf %s "\${2#*=}" > algorithm
          elif [[ $2 == *available* ]]; then echo 'reno cubic bbr'
          else cat algorithm; fi
        }
        nft() {
          if [[ $1 == list ]]; then cat rules
          elif [[ $1 == -f ]]; then cat "$2" > rules; fi
        }
        ${local}
      `,
          ],
          { cwd: root, env: { PATH: root + '/bin', ACTION: action }, encoding: 'utf8' },
        );
        if (result.error) throw result.error;
        if (result.stderr && !script.startsWith('nft list')) throw new Error(result.stderr + script);
        return { code: result.status, stdout: result.stdout.replaceAll(root + '/', '/') };
      },
      () => {},
    );
  }
  return { execute, read, write, file, calls };
}

test('create does not start a node, guard schedules rollback, manual changes block edits', async () => {
  const { execute, read, write, calls } = fixture();
  await execute('create');
  assert.ok(!calls.some((c) => c.includes('up -d')));
  const env = '/opt/remnanode/node.env';
  assert.equal(read(env), 'NODE_PORT=2222\nSECRET_KEY=fixture-secret\n');
  await execute('firewall');
  assert.ok(calls.findIndex((c) => c.startsWith('systemd-run')) >= 0);
  assert.match(read('/rules'), /tcp dport 2222 drop/);
  await assert.rejects(execute('confirm', { token: 'wrong' }));
  await execute('confirm');
  assert.equal(read('/etc/node-router-guard.nft'), read('/rules'));
  await execute('port', { port: 3333 });
  await execute('key', { secret: 'changed' });
  assert.equal(read(env), 'NODE_PORT=3333\nSECRET_KEY=changed\n');
  await assert.rejects(execute('start', { port: 3333 }));
  write(env, 'manual');
  await assert.rejects(execute('key'));
  assert.equal(read(env), 'manual');
});

test('BBR remembers the original algorithm and checks server ownership', async () => {
  const { execute, read } = fixture();
  await execute('bbr');
  assert.equal(read('/algorithm'), 'bbr');
  await assert.rejects(execute('undoBbr', { owner: 'other' }));
  await execute('undoBbr');
  assert.equal(read('/algorithm'), 'reno');
});

test('site toggles, rolls back failed reload and preserves manual edits', async () => {
  const { execute, read, write, file } = fixture();
  const link = '/etc/nginx/sites-enabled/node-router';
  await execute('site');
  assert.ok(read(link).includes('location /media/live/frag-1.ts'));
  assert.equal(read('/var/www/node-router/token/index.html'), "hello 'world'");
  await execute('disableSite');
  assert.ok(!existsSync(file(link)));
  await execute('enableSite');
  write('/fail-nginx', '');
  await assert.rejects(execute('disableSite'));
  assert.ok(existsSync(file(link)));
  write(link, 'manual');
  await assert.rejects(execute('deleteSite'));
  assert.equal(read(link), 'manual');
});

test('cancellation stops before system changes', async () => {
  const { execute, write, read } = fixture();
  write('/var/lib/node-router/cancel-token', '');
  await assert.rejects(execute('bbr'), { status: 409 });
  assert.equal(read('/algorithm'), 'reno');
});

test('rotation and SSH jail support undo and require confirmation of jail changes', async () => {
  const { execute, read, file } = fixture();
  await execute('create');
  await execute('rotate');
  const logs = '/etc/logrotate.d/node-router';
  assert.match(read(logs), /rotate 7/);
  await execute('undoRotate');
  assert.ok(!existsSync(file(logs)));
  const jail = '/etc/fail2ban/jail.d/node-router.local';
  await execute('ban');
  assert.match(read(jail), /maxretry = 5/);
  await assert.rejects(execute('confirmJail', { token: 'other' }));
  await execute('confirmJail');
  await execute('undoBan');
  await execute('confirmJail');
  assert.ok(!existsSync(file(jail)));
});
