import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';

const directory = mkdtempSync(join(tmpdir(), 'gpu-panel-'));
process.env.DATA_DIR = directory;
process.env.ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.ADMIN_LOGIN = 'test-admin';
process.env.ADMIN_PASSWORD = 'a-local-test-password';
after(async () => {
  const { closeStore } = await import('../src/store.js');
  closeStore();
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
});

test('CDN routes are versioned and fallback pages render only escaped text', async () => {
  const { nodeSettings, buildFiles, installer, saveRoutes, routes } = await import('../src/cdn.js');
  const { config } = await import('../src/store.js');
  const before = config.get('cdn-routes');
  const node = { ...nodeSettings({ domain: 'edge.example.com', title: '<script>alert(1)</script>', accent: 'green' }), id: 'test-node', revision: 3 };
  try {
    const updated = saveRoutes([{ sni: 'app.example.com', target: 'origin.example.com', port: 443 }], routes().revision);
    assert.throws(() => saveRoutes([], updated.revision - 1), { status: 409 });
    assert.throws(() => saveRoutes([{ sni: 'app.example.com', target: 'origin.example.com\nbackend bogus' }], updated.revision), { status: 400 });
    const files = buildFiles(node, updated.routes);
    assert.match(files['haproxy.cfg'], /bind \*:443[\s\S]*req\.ssl_sni -i app\.example\.com[\s\S]*origin\.example\.com:443/);
    assert.match(files['haproxy.cfg'], /set-var\(sess\.sni\) req\.ssl_sni if \{ req_ssl_hello_type 1 \}\n\s+tcp-request content accept/);
    assert.match(files['haproxy.cfg'], /log-format "[^"\n]*sni=%\[var\(sess\.sni\)\]"/);
    assert.match(files['index.html'], /fakeLoginForm/);
    assert.match(files['index.html'], /captcha/);
    assert.match(files.Caddyfile, /bind 127\.0\.0\.1/);
    assert.match(installer(node, updated), new RegExp(`applied-test-node-3-${updated.revision}`));
    const existing = { ...node, reuseCaddy: true };
    const standalone = buildFiles(existing, updated.routes);
    assert.deepEqual(Object.keys(standalone), ['haproxy.cfg', 'compose.yaml']);
    assert.match(standalone['haproxy.cfg'], /server decoy 127\.0\.0\.1:8443/);
    assert.match(standalone['haproxy.cfg'], /user haproxy\n    group haproxy/);
    assert.match(standalone['compose.yaml'], /user: "0:0"\s+cap_drop: \[ALL\]\s+cap_add: \[NET_BIND_SERVICE, SETUID, SETGID\]/);
    const script = installer(existing, updated);
    assert.match(script, /if test -z "\$previous" \|\| ! grep -Fxq '    bind \*:443' "\$previous\/haproxy\/haproxy.cfg"; then/);
    assert.match(script, /readlink -e "\$root\/current"[\s\S]*test -f "\$previous\/compose.yaml"/);
    assert.match(script, /wait_for_listener[\s\S]*ss -ltnH '\( sport = :443 \)'/);
    assert.match(script, /--resolve edge\.example\.com:8443:127\.0\.0\.1/);
    assert.doesNotMatch(script, /node-router-decoy|caddy validate/);
    const managedScript = installer(node, updated);
    assert.match(managedScript, /cmp -s "\$previous\/site\/index.html" "\$stage\/site\/index.html"/);
    assert.match(managedScript, /up -d --no-deps --force-recreate "\$\{services\[@\]\}"/);
  } finally {
    if (before) config.set('cdn-routes', before);
    else config.delete('cdn-routes');
  }
});

for (const type of ['ed25519', 'rsa']) test(`SSH fingerprint discovery supports ${type} without authenticating`, async () => {
  const { Server, utils } = (await import('ssh2')).default;
  const { createHash } = await import('node:crypto');
  const { probeNodeFingerprint } = await import('../src/cdn.js');
  const key = type === 'rsa' ? utils.generateKeyPairSync('rsa', { bits: 2048 }) : utils.generateKeyPairSync(type);
  const publicKey = Buffer.from(key.public.trim().split(/\s+/)[1], 'base64');
  const expected = `SHA256:${createHash('sha256').update(publicKey).digest('base64').replace(/=+$/, '')}`;
  let authAttempted = false;
  let disconnected;
  const closed = new Promise(resolve => { disconnected = resolve; });
  const server = new Server({ hostKeys: [key.private] }, client => {
    client.on('error', () => {});
    client.once('close', disconnected);
    client.on('authentication', ctx => {
      authAttempted = true;
      ctx.reject();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    assert.equal(await probeNodeFingerprint({ host: '127.0.0.1', sshPort: server.address().port }), expected);
    await closed;
    assert.equal(authAttempted, false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Remnawave installer keeps its management secret out of the API and serves a static page on a separate port', async () => {
  const { settings, nodeView, installer, statusPage } = await import('../src/remna.js');
  const input = { name: '<Example>', host: '192.0.2.2', login: 'root', fingerprint: `SHA256:${'A'.repeat(43)}`,
    authType: 'password', credential: 'local-test-password', secretKey: 'local-test-secret-key', pagePort: 8088, panelIp: '198.51.100.4', runContainer: true, firewallConfirmed: true };
  assert.throws(() => settings({ ...input, pagePort: 2222 }), { status: 400 });
  const node = { ...settings(input), id: 'test-remna', attempt: 1 };
  assert.doesNotMatch(JSON.stringify(nodeView(node)), /secretKey|password|privateKey/);
  assert.match(statusPage(node), /&lt;Example&gt;/);
  assert.doesNotMatch(statusPage(node), /<form|<script/);
  assert.match(installer(node), /8088:8080\/tcp/);
  assert.match(installer(node), /set_state ready/);
  const themed = { ...node, ...settings({ ...input, template: 'script-2' }) };
  assert.equal(nodeView(themed).template, 'script-2');
  assert.notEqual(statusPage(themed), statusPage(node));
  assert.ok(installer(themed).includes(Buffer.from(statusPage(themed)).toString('base64')));
  assert.throws(() => settings({ ...input, template: 'unknown' }), { status: 400 });
  const selfSni = installer({ ...node, ...settings({ ...input, mode: 'self-sni', domain: 'node.example.com' }) });
  assert.match(selfSni, /servers 127\.0\.0\.1:9000[\s\S]+proxy_protocol/);
  assert.match(selfSni, /https:\/\/node\.example\.com:9000 \{\n\s+bind 127\.0\.0\.1/);
  assert.doesNotMatch(selfSni, /8088:8080|reverse_proxy/);
  const ws = installer({ ...node, ...settings({ ...input, mode: 'websocket', domain: 'node.example.com', wsPath: '/ws-test' }) });
  assert.match(ws, /https:\/\/node\.example\.com \{/);
  assert.match(ws, /path \/ws-test\n\s+header Upgrade websocket[\s\S]+reverse_proxy 127\.0\.0\.1:9000/);
  assert.doesNotMatch(ws, /8088:8080|proxy_protocol/);
  assert.throws(() => settings({ ...input, mode: 'self-sni', domain: 'node.example.com\n{}' }), { status: 400 });
  assert.throws(() => settings({ ...input, mode: 'websocket', domain: 'node.example.com', wsPath: '/bad*' }), { status: 400 });
});

test('Remnawave firewall rules are global and reject unsafe managed ports', async () => {
  const { config, remnaNodes } = await import('../src/store.js');
  const { updateAllowedPorts, allowedPorts, firewallScript, nodeView, saveFirewallSettings } = await import('../src/remna.js');
  const id = 'firewall-test-node';
  remnaNodes.set(id, { id, status: 'ready', attempt: 1, nodePort: 2222, sshPort: 22 });
  try {
    const policy = updateAllowedPorts([{ port: 80, protocol: 'any' }, { port: 80, protocol: 'tcp' }], '198.51.100.4');
    assert.deepEqual(allowedPorts(), [{ port: 80, protocol: 'tcp' }, { port: 80, protocol: 'udp' }]);
    const node = remnaNodes.get(id);
    assert.equal(node.status, 'ready');
    assert.equal(nodeView(node).firewallPending, true);
    assert.match(firewallScript(node, policy), /ip saddr 198\.51\.100\.4 tcp dport 2222 accept\n    tcp dport 2222 drop/);
    assert.throws(() => updateAllowedPorts([{ port: 22, protocol: 'tcp' }]), { status: 400 });
    assert.throws(() => updateAllowedPorts([{ port: 2222, protocol: 'any' }]), { status: 400 });
    assert.throws(() => updateAllowedPorts([], policy.panelIp, 2222), { status: 400 });
    const custom = updateAllowedPorts([], policy.panelIp, 9443);
    assert.equal(custom.transportPort, 9443);
    const script = firewallScript({ ...node, sshPort: 2202 }, custom);
    for (const port of [22, 9000, 9443, 2202]) assert.match(script, new RegExp(`ufw allow ${port}/tcp`));
    assert.doesNotMatch(script, /ufw (?:--force )?enable|ufw allow 2222\/tcp/);
    const change = { ports: [], panelIp: policy.panelIp, transportPort: 9444, revision: custom.revision };
    assert.throws(() => saveFirewallSettings(change), { status: 409 });
    const confirmed = saveFirewallSettings({ ...change, confirmTransportChange: true });
    assert.equal(confirmed.syncTransport, true);
    assert.equal(nodeView({ ...node, mode: 'self-sni', transportPort: 9000 }).pendingTransportPort, 9444);
    assert.equal(nodeView(node).pendingTransportPort, undefined);
  } finally {
    remnaNodes.delete(id);
    config.delete('remna-firewall');
  }
});

test('a Remnawave Cloud Compute deployment attaches to the installation queue without exposing its key', async () => {
  const { accounts, config, deployments, remnaNodes, box } = await import('../src/store.js');
  const { checkDeployment, deploymentView, idleExpired } = await import('../src/lifecycle.js');
  const { attachCloudDeployment, installer } = await import('../src/remna.js');
  const { remoteKeys, cdnUserData } = await import('../src/remote.js');
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const mock = new MockAgent();
  mock.disableNetConnect();
  const previous = getGlobalDispatcher();
  const id = 'remna-compute-test';
  const accountId = 'remna-compute-account';
  const plan = { id: 'vc2-test', type: 'vc2', ram: 1024, locations: ['fra'] };
  mock.get('https://api.vultr.com').intercept({ path: '/v2/plans?per_page=100' }).reply(200, { plans: [plan] });
  setGlobalDispatcher(mock);
  accounts.set(accountId, { id: accountId, token: box.seal('test-token') });
  config.set('remna-firewall', { panelIp: '198.51.100.4', ports: [], revision: 1 });
  try {
    const checked = await checkDeployment({ accountId, deploymentType: 'remna', region: 'fra', plan: plan.id,
      remna: { name: 'Remna test', secretKey: 'local-test-secret-key', optimizeTcp: true } });
    const deployment = { id, accountId, ...checked, account: undefined, plan: plan.id, keys: remoteKeys(), ip: '192.0.2.20', status: 'ready', lastActivity: 0 };
    assert.doesNotMatch(Buffer.from(cdnUserData(deployment), 'base64').toString(), /ollama|local-test-secret-key/);
    assert.equal(attachCloudDeployment(deployment).deploymentId, id);
    assert.equal(attachCloudDeployment(deployment).attempt, 1);
    assert.match(installer(remnaNodes.get(id)), /tcp_congestion_control = bbr/);
    assert.equal(deploymentView(deployment).model, 'Remna test');
    assert.doesNotMatch(JSON.stringify(deploymentView(deployment)), /secretKey|privateKey/);
    assert.equal(idleExpired(deployment), false);
    mock.assertNoPendingInterceptors();
  } finally {
    remnaNodes.delete(id);
    accounts.delete(accountId);
    config.delete('remna-firewall');
    setGlobalDispatcher(previous);
    await mock.close();
  }
});

test('compatibility estimates disk and VRAM separately', async () => {
  const { compatibility } = await import('../src/providers.js');
  const model = { bytes: 5 * 1024 ** 3, source: 'hf' };
  assert.equal(compatibility({ gpu_vram_gb: 16, disk: 100 }, model).status, 'likely');
  assert.equal(compatibility({ gpu_vram_gb: 4, disk: 100 }, model).status, 'insufficient');
  assert.equal(compatibility({ gpu_vram_gb: 16, disk: 20 }, model).status, 'insufficient');
  assert.equal(compatibility({ disk: 100 }, model).status, 'unknown');
});

test('billing estimates runway from signed balance, unbilled charges and regional rates', async () => {
  const { accountRunway } = await import('../src/providers.js');
  const instances = [{ plan: 'gpu', region: 'ewr', power_status: 'stopped' }, { plan: 'gpu', region: 'fra' }];
  const plans = [{ id: 'gpu', hourly_cost: 0.5, location_cost: { fra: { hourly_cost: 0.75 } } }];
  const account = { balance: '-266.68', pending_charges: '104.40', prepayment_remaining: '204.40' };
  assert.deepEqual(accountRunway(account, instances, plans), {
    balance: -266.68, pendingCharges: 104.4, prepayment: 204.4, hourlyCost: 1.25, unknownRates: 0, estimatedCredit: 162.28, hours: 162.28 / 1.25,
  });
  assert.equal(accountRunway({ ...account, balance: 100 }, instances, plans).hours, 0);
  assert.equal(accountRunway({ ...account, balance: null }, instances, plans).hours, null);
  assert.equal(accountRunway(account, instances, []).hours, null);
});

test('Linode shows remaining bonuses and uses only eligible monthly credit for VPS runway', async () => {
  const { cloudBilling } = await import('../src/cloud.js');
  const { accountRunway } = await import('../src/providers.js');
  const account = { provider: 'linode' };
  const profile = { balance: -5, balance_uninvoiced: 2, active_promotions: [
    { service_type: 'all', credit_remaining: '50.00', this_month_credit_remaining: '10.00' },
    { service_type: 'linode', credit_remaining: '2.00', this_month_credit_remaining: '3.00' },
    { service_type: 'objectstorage', credit_remaining: '8.00', this_month_credit_remaining: '8.00' },
    { service_type: 'all', credit_remaining: '99.00', this_month_credit_remaining: '99.00', expire_dt: '2000-01-01T00:00:00' },
  ] };
  const billing = cloudBilling(account, profile);
  assert.equal(billing.promoCredit, 60);
  assert.equal(billing.promoCreditForInstances, 12);
  const runway = accountRunway(billing, [{ plan: 'test' }], [{ id: 'test', hourly_cost: 0.5 }]);
  assert.equal(runway.estimatedCredit, 15);
  assert.equal(runway.hours, 30);
  assert.equal(cloudBilling(account, { balance: 0, balance_uninvoiced: 0 }).promoCredit, undefined);
});

test('context selection accounts for VRAM and writes the limit into both model sources', async () => {
  const { modelContext } = await import('../src/providers.js');
  const { modelScript } = await import('../src/remote.js');
  const fit = { vram: 16, weights: 10 };
  assert.equal(modelContext(fit).tokens, 8192);
  assert.match(modelContext(fit, 32768).warning, /VRAM/);
  assert.equal(modelContext({}).tokens, 4096);
  assert.throws(() => modelContext(fit, 6316), { status: 400 });
  const context = modelContext(fit);
  const ollama = modelScript({ source: 'ollama', baseName: 'qwen2.5:7b', name: 'panel-test:latest', context });
  assert.match(ollama, /ollama pull 'qwen2\.5:7b'/);
  assert.match(ollama, /'FROM qwen2\.5:7b' 'PARAMETER num_ctx 8192'[\s\S]*ollama create 'panel-test:latest'/);
  const hf = modelScript({ source: 'hf', url: 'https://huggingface.co/example/model', name: 'panel-test:latest', context });
  assert.match(hf, /FROM \.\/weights\.gguf[\s\S]*'PARAMETER num_ctx 8192'[\s\S]*ollama create 'panel-test:latest'/);
});

test('Ollama installer binds to localhost and retries model downloads', async () => {
  const { modelScript } = await import('../src/remote.js');
  const script = modelScript({ source: 'ollama', name: 'qwen2.5:0.5b' });
  assert.match(script, /export HOME='\/var\/lib\/panel-model'[\s\S]*ollama pull/);
  assert.match(script, /OLLAMA_HOST=http:\/\/127\.0\.0\.1:11434/);
  assert.match(script, /ollama pull 'qwen2\.5:0\.5b'/);
  assert.match(script, /for attempt in 1 2 3/);
  assert.match(script, /touch '\/var\/lib\/panel-model\/ready'/);
});

test('SSH warnings do not contaminate the machine-readable provisioning status', async () => {
  const { exec } = await import('../src/remote.js');
  const client = {
    exec(_command, callback) {
      const channel = new PassThrough();
      channel.stderr = new PassThrough();
      callback(null, channel);
      queueMicrotask(() => {
        channel.stderr.write('A warning on stderr');
        channel.emit('data', 'ready\n');
        channel.emit('close', 0);
      });
    },
  };
  const result = await exec(client, 'status');
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), 'ready');
  assert.match(result.output, /A warning on stderr/);
});

test('proxy URLs accept authenticated SOCKS5 and reject malformed credentials', async () => {
  const { proxyAddress } = await import('../src/providers.js');
  assert.equal(proxyAddress('socks5://user:pass@localhost:1080'), 'socks5://user:pass@localhost:1080');
  assert.equal(proxyAddress('user:pass@localhost:1080'), 'socks5://user:pass@localhost:1080');
  assert.equal(proxyAddress('user:pass@localhost:8080', 'http'), 'http://user:pass@localhost:8080/');
  assert.match(proxyAddress('https://user:pass@localhost:8080'), /^https:/);
  for (const address of ['socks4://localhost:1080', 'socks5://localhost/path', 'http://u:%ZZ@localhost:8080']) {
    assert.throws(() => proxyAddress(address), { status: 400 });
  }
});

test('Vultr cache shares concurrent reads, isolates accounts and invalidates instance lists after changes', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { box } = await import('../src/store.js');
  const { vultr, vultrList, invalidateVultrAccount } = await import('../src/providers.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const provider = mock.get('https://api.vultr.com');
  const token = box.seal('cache-test-token');
  const account = { id: 'cache-test', token };
  const other = { id: 'cache-other', token };
  const options = { cacheMs: 30000 };
  const path = '/v2/instances?per_page=100';
  provider.intercept({ path }).reply(200, { instances: [{ id: 'first' }] });
  provider.intercept({ path }).reply(200, { instances: [{ id: 'other' }] });
  provider.intercept({ path }).reply(200, { instances: [{ id: 'fresh' }] });
  provider.intercept({ path: '/v2/instances/fresh', method: 'DELETE' }).reply(204);
  provider.intercept({ path }).reply(200, { instances: [] });
  setGlobalDispatcher(mock);
  const list = (a, opts = options) => vultrList(a, '/instances', 'instances', opts);
  try {
    const [first, concurrent] = await Promise.all([list(account), list(account)]);
    assert.deepEqual(first, [{ id: 'first' }]);
    assert.deepEqual(concurrent, first);
    assert.deepEqual(await list(account), first);
    assert.deepEqual(await list(other), [{ id: 'other' }]);
    assert.deepEqual(await list(account, { ...options, refresh: true }), [{ id: 'fresh' }]);
    await vultr(account, '/instances/fresh', 'DELETE');
    assert.deepEqual(await list(account), []);
    assert.deepEqual(await list(other), [{ id: 'other' }]);
    mock.assertNoPendingInterceptors();
  } finally {
    invalidateVultrAccount(account.id);
    invalidateVultrAccount(other.id);
    setGlobalDispatcher(previous);
    await mock.close();
  }
});


test('Vultr API errors preserve actionable quota details and redact credentials', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { accounts, box } = await import('../src/store.js');
  const { vultr } = await import('../src/providers.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  mock.get('https://api.vultr.com').intercept({ path: '/v2/instances', method: 'POST' })
    .reply(400, { error: `Maximum monthly fee limit reached; ${'x'.repeat(466)} SECRET-NEVER-LOG` });
  setGlobalDispatcher(mock);
  accounts.set('error-account', { id: 'error-account', token: box.seal('SECRET-NEVER-LOG') });
  try {
    await assert.rejects(vultr(accounts.get('error-account'), '/instances', 'POST', { plan: 'test' }), error => {
      assert.equal(error.status, 502);
      assert.equal(error.upstreamStatus, 400);
      assert.match(error.message, /Maximum monthly fee limit reached/);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
    accounts.delete('error-account');
  }
});

test('Ollama catalog extracts model links and local tags while discarding cloud-only tags', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { ollamaCatalog } = await import('../src/providers.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const website = mock.get('https://ollama.com');
  website.intercept({ path: '/search?q=test-model' }).reply(200,
    '<a href="/library/test-model">Model</a><a href="/library/test-model">Duplicate</a><a href="https://other.test/library/ignore">Other</a>');
  website.intercept({ path: '/library/test-model/tags' }).reply(200,
    '<a href="/library/test-model:Q4_K_M">Q4</a><a href="/library/test-model:latest-cloud">Cloud</a><a href="/library/test-model">Model</a>');
  setGlobalDispatcher(mock);
  try {
    assert.deepEqual(await ollamaCatalog('test-model'), ['test-model']);
    assert.deepEqual(await ollamaCatalog('', 'test-model'), ['test-model:Q4_K_M']);
    assert.deepEqual(await ollamaCatalog('test-model'), ['test-model']);
    mock.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
  }
});

test('authenticated SOCKS5 transports HTTP requests through the proxy', async () => {
  const { Socks5ProxyAgent, fetch: proxyFetch } = await import('undici');
  const target = httpServer((_req, res) => res.end('through-socks'));
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  let authenticated = false;
  const proxy = createServer(socket => {
    let pending = Buffer.alloc(0);
    let phase = 'greeting';
    socket.on('data', function consume(data) {
      pending = Buffer.concat([pending, data]);
      if (phase === 'greeting') {
        if (pending.length < 2 + pending[1]) return;
        pending = pending.subarray(2 + pending[1]);
        socket.write(Buffer.from([5, 2]));
        phase = 'auth';
      }
      if (phase === 'auth') {
        if (pending.length < 2) return;
        const passwordOffset = 2 + pending[1];
        if (pending.length < passwordOffset + 1) return;
        const end = passwordOffset + 1 + pending[passwordOffset];
        if (pending.length < end) return;
        authenticated = pending.subarray(2, passwordOffset).toString() === 'test-user'
          && pending.subarray(passwordOffset + 1, end).toString() === 'test-pass';
        socket.write(Buffer.from([1, authenticated ? 0 : 1]));
        pending = pending.subarray(end);
        phase = 'connect';
      }
      if (phase === 'connect' && pending.length >= 4) {
        const length = pending[3] === 1 ? 10 : pending[3] === 3 ? 7 + pending[4] : 22;
        if (pending.length < length) return;
        socket.removeListener('data', consume);
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
          const upstream = netConnect(target.address().port, '127.0.0.1', () => {
            if (pending.length > length) upstream.write(pending.subarray(length));
            socket.pipe(upstream).pipe(socket);
          });
          socket.on('close', () => upstream.destroy());
          upstream.on('error', () => socket.destroy());
      }
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const agent = new Socks5ProxyAgent(`socks5://test-user:test-pass@127.0.0.1:${proxy.address().port}`);
  try {
    const response = await proxyFetch(`http://127.0.0.1:${target.address().port}`, { dispatcher: agent, signal: AbortSignal.timeout(5000) });
    assert.equal(await response.text(), 'through-socks');
    assert.equal(authenticated, true);
  } finally {
    await agent.destroy();
    await Promise.all([new Promise(resolve => target.close(resolve)), new Promise(resolve => proxy.close(resolve))]);
  }
});

test('idle timer ignores active inference and restarts at completion', async () => {
  const { deployments, box } = await import('../src/store.js');
  const { IDLE_MS, idleExpired, acquire, requestDelete } = await import('../src/lifecycle.js');
  const id = 'idle-test';
  const initial = { id, status: 'ready', lastActivity: Date.now(), logs: [] };
  deployments.set(id, initial);
  assert.equal(idleExpired(initial, initial.lastActivity + IDLE_MS - 1), false);
  assert.equal(idleExpired(initial, initial.lastActivity + IDLE_MS), true);
  const finish = acquire(id);
  assert.equal(idleExpired(deployments.get(id), Date.now() + 2 * IDLE_MS), false);
  assert.throws(() => requestDelete(id), { status: 409 });
  finish();
  assert.equal(idleExpired(deployments.get(id), Date.now()), false);
  deployments.delete(id);
  const sealed = box.seal('a secret');
  assert.notEqual(sealed, 'a secret');
  assert.equal(box.open(sealed), 'a secret');
});

test('a model-switch timeout restores the original model and API key without deleting the instance', async () => {
  const { deployments, accounts } = await import('../src/store.js');
  const { reconcileDeployments } = await import('../src/lifecycle.js');
  const id = 'switch-timeout-test';
  const accountId = 'switch-timeout-account';
  const model = { name: 'previous:latest', display: 'Previous' };
  accounts.set(accountId, { id: accountId });
  deployments.set(id, { id, accountId, instanceId: 'unchanged-instance', status: 'switching', model,
    apiKey: 'unchanged-key', logs: [], modelChange: { startedAt: 0, model: { name: 'new:latest' } } });
  try {
    await reconcileDeployments();
    const current = deployments.get(id);
    assert.equal(current.status, 'ready');
    assert.equal(current.modelChange, null);
    assert.deepEqual(current.model, model);
    assert.equal(current.instanceId, 'unchanged-instance');
    assert.equal(current.apiKey, 'unchanged-key');
  } finally {
    deployments.delete(id);
    accounts.delete(accountId);
  }
});

test('worker retries an expired instance deletion without touching a recently used instance', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { deployments, accounts, box } = await import('../src/store.js');
  const { IDLE_MS, reconcileDeployments } = await import('../src/lifecycle.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const vultr = mock.get('https://api.vultr.com');
  vultr.intercept({ path: '/v2/instances/expired-instance' }).reply(200, { instance: { id: 'expired-instance', tags: ['owned-expired'] } }).times(2);
  vultr.intercept({ path: '/v2/instances/expired-instance', method: 'DELETE' }).reply(503, { error: 'retry' });
  vultr.intercept({ path: '/v2/instances/expired-instance', method: 'DELETE' }).reply(204);
  setGlobalDispatcher(mock);
  const base = { status: 'ready', accountId: 'idle-account', lastCheck: Date.now(), logs: [], apiKey: 'encrypted-test-key' };
  accounts.set(base.accountId, { id: base.accountId, token: box.seal('local-test-token') });
  deployments.set('expired', { ...base, id: 'expired', label: 'owned-expired', instanceId: 'expired-instance', lastActivity: Date.now() - IDLE_MS });
  deployments.set('recent', { ...base, id: 'recent', instanceId: 'recent-instance', lastActivity: Date.now() });
  try {
    await reconcileDeployments();
    assert.equal(deployments.get('expired').status, 'deleting');
    assert.match(deployments.get('expired').logs.at(-1).message, /503/);
    await reconcileDeployments();
    assert.equal(deployments.get('expired').status, 'deleted');
    assert.equal(deployments.get('expired').apiKey, base.apiKey);
    assert.equal(deployments.get('recent').status, 'ready');
    assert.deepEqual(deployments.get('recent').logs, []);
    mock.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
    deployments.delete('expired');
    deployments.delete('recent');
    accounts.delete(base.accountId);
  }
});

test('Linode CPU deployment uses regional availability, Metadata, and an ownership tag accepted by Linode', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { accounts, box, deployments, remnaNodes } = await import('../src/store.js');
  const { checkDeployment, launch, reconcileDeployments } = await import('../src/lifecycle.js');
  const accountId = 'linode-test';
  const region = 'de-fra-2';
  const plan = 'g6-nanode-1';
  const mock = new MockAgent();
  mock.disableNetConnect();
  const previous = getGlobalDispatcher();
  const api = mock.get('https://api.linode.com');
  api.intercept({ path: '/v4/linode/types?page_size=100&page=1' }).reply(200, { pages: 1, data: [
    { id: plan, class: 'nanode', memory: 1024, gpus: 0 }, { id: 'gpu', class: 'gpu', memory: 32768, gpus: 1 },
  ] });
  api.intercept({ path: '/v4/regions?page_size=100&page=1' }).reply(200, { pages: 1, data: [
    { id: region, label: 'Frankfurt', country: 'de', status: 'ok', capabilities: ['Linodes', 'Metadata'] },
  ] });
  api.intercept({ path: '/v4/regions/availability?page_size=100&page=1', headers: { 'x-filter': JSON.stringify({ region }) } })
    .reply(200, { pages: 1, data: [{ region, plan, available: true }] });
  api.intercept({ path: '/v4/linode/instances', method: 'POST', body: raw => {
    const payload = JSON.parse(raw);
    assert.equal(payload.type, plan);
    assert.equal(payload.image, 'linode/ubuntu24.04');
    assert.ok(payload.label.length <= 50);
    assert.deepEqual(payload.tags, [payload.label]);
    assert.match(payload.authorized_keys[0], /^ssh-ed25519 /);
    assert.match(Buffer.from(payload.metadata.user_data, 'base64').toString(), /^#cloud-config/);
    return true;
  } }).reply(200, { id: 123, status: 'provisioning' });
  api.intercept({ path: '/v4/linode/instances/123' }).reply(200, { id: 123, status: 'running', ipv4: ['192.0.2.15'] });
  setGlobalDispatcher(mock);
  accounts.set(accountId, { id: accountId, provider: 'linode', token: box.seal('mock-token') });
  let id;
  try {
    const input = { accountId, region, plan, confirmPaid: true };
    await assert.rejects(checkDeployment({ ...input, deploymentType: 'gpu' }), /только на Vultr/);
    ({ id } = await launch({ ...input, deploymentType: 'remna', remna: {
      name: 'Test Linode', mode: 'self-sni', domain: 'node.example.test', panelIp: '192.0.2.10', secretKey: 'mock-remna-secret',
    } }));
    for (let attempt = 0; attempt < 20 && deployments.get(id).status !== 'awaiting_dns'; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(deployments.get(id).status, 'awaiting_dns');
    assert.equal(deployments.get(id).instanceId, '123');
    assert.equal(remnaNodes.get(id).host, '192.0.2.15');
    await reconcileDeployments();
    mock.assertNoPendingInterceptors();
  } finally {
    if (id) { remnaNodes.delete(id); deployments.delete(id); }
    accounts.delete(accountId);
    setGlobalDispatcher(previous);
    await mock.close();
  }
});

test('Vultr authorization failure preserves the instance and stops deletion retries', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { deployments, accounts, box } = await import('../src/store.js');
  const { reconcileDeployments, removeDeployment } = await import('../src/lifecycle.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const id = 'blocked-delete';
  const accountId = 'closed-account';
  let calls = 0;
  mock.get('https://api.vultr.com').intercept({ path: '/v2/instances/blocked-instance' }).reply(() => {
    calls++;
    return { statusCode: 401, data: { error: 'This account is currently closed.' } };
  }).persist();
  setGlobalDispatcher(mock);
  accounts.set(accountId, { id: accountId, token: box.seal('test-token') });
  deployments.set(id, { id, accountId, instanceId: 'blocked-instance', status: 'deleting', deleteRequested: true, logs: [] });
  try {
    await reconcileDeployments();
    await reconcileDeployments();
    assert.equal(calls, 1);
    assert.equal(deployments.get(id).status, 'delete_failed');
    assert.equal(deployments.get(id).instanceId, 'blocked-instance');
    assert.match(deployments.get(id).step, /currently closed/);
    assert.throws(() => removeDeployment(id), { status: 409 });
  } finally {
    deployments.delete(id);
    accounts.delete(accountId);
    setGlobalDispatcher(previous);
    await mock.close();
  }
});

test('Remnawave waits for a matching DNS record before starting the installation timer', async () => {
  const { remnaNodes, deployments } = await import('../src/store.js');
  const { verifyDomain, remove } = await import('../src/remna.js');
  const id = 'remna-awaiting-dns';
  deployments.set(id, { id, status: 'awaiting_dns', provisionStartedAt: 1 });
  remnaNodes.set(id, { id, deploymentId: id, host: '192.0.2.20', domain: 'node.example.com', mode: 'websocket', status: 'awaiting_dns', startedAt: 1 });
  try {
    const wrong = await verifyDomain(id, async () => ['192.0.2.30', '192.0.2.20']);
    assert.equal(wrong.dnsPending, true);
    assert.match(wrong.dnsError, /192\.0\.2\.30/);
    assert.equal(deployments.get(id).provisionStartedAt, 1);
    assert.throws(() => remove(id), { status: 409 });
    const verified = await verifyDomain(id, async name => {
      assert.equal(name, 'node.example.com.');
      return ['192.0.2.20'];
    });
    assert.equal(verified.dnsPending, false);
    assert.equal(verified.status, 'pending');
    assert.equal(deployments.get(id).status, 'provisioning');
    assert.equal(deployments.get(id).provisionStartedAt, remnaNodes.get(id).startedAt);
    assert.ok(deployments.get(id).provisionStartedAt > 1);
  } finally {
    remnaNodes.delete(id);
    deployments.delete(id);
  }
});

test('worker recovers an ambiguous creation by tag without repeating the paid request', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { deployments, accounts, box } = await import('../src/store.js');
  const { reconcileDeployments, requestDelete, logs } = await import('../src/lifecycle.js');
  const { remoteKeys } = await import('../src/remote.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const provider = mock.get('https://api.vultr.com');
  const id = 'creation-test';
  const label = `ollama-panel-${id}`;
  const accountId = 'creation-account';
  provider.intercept({ path: '/v2/instances', method: 'POST', body: body => {
    const data = JSON.parse(body);
    assert.equal(data.region, 'ewr');
    assert.equal(data.plan, 'vcg-a16-6c-60g-16vram');
    assert.deepEqual(data.tags, [label]);
    assert.match(Buffer.from(data.user_data, 'base64').toString('utf8'), /^#cloud-config/);
    return true;
  } }).reply(503, { error: 'response lost' });
  const instance = { id: 'test-instance', tags: [label], label, main_ip: '0.0.0.0', status: 'pending' };
  provider.intercept({ path: `/v2/instances?tag=${label}&per_page=100` }).reply(200, { instances: [instance] });
  provider.intercept({ path: '/v2/instances/test-instance' }).reply(200, { instance }).times(2);
  provider.intercept({ path: '/v2/instances/test-instance', method: 'DELETE' }).reply(204);
  setGlobalDispatcher(mock);
  accounts.set(accountId, { id: accountId, token: box.seal('local-test-token') });
  deployments.set(id, { id, accountId, label, region: 'ewr', plan: 'vcg-a16-6c-60g-16vram', osId: 2284,
    status: 'queued', model: { display: 'Test' }, logs: [], keys: remoteKeys(), createdAt: Date.now() });
  try {
    await reconcileDeployments();
    assert.equal(deployments.get(id).status, 'creating');
    await reconcileDeployments();
    assert.equal(deployments.get(id).status, 'provisioning');
    assert.equal(deployments.get(id).instanceId, instance.id);
    // Queue removal without racing the immediate worker in requestDelete.
    deployments.set(id, { ...deployments.get(id), deleteRequested: true, diagnostic: 'Saved model installer error' });
    await reconcileDeployments();
    assert.equal(deployments.get(id).status, 'deleted');
    assert.equal((await logs(id)).consoleOutput, 'Saved model installer error');
    assert.equal(requestDelete(id).status, 'deleted');
    mock.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
    deployments.delete(id);
    accounts.delete(accountId);
  }
});

test('worker never sends DELETE when an instance is missing the deployment ownership tag', async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { deployments, accounts, box } = await import('../src/store.js');
  const { IDLE_MS, reconcileDeployments } = await import('../src/lifecycle.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const vultr = mock.get('https://api.vultr.com');
  vultr.intercept({ path: '/v2/instances/external' }).reply(200, { instance: { id: 'external', tags: [] } });
  vultr.intercept({ path: '/v2/instances/external', method: 'DELETE' }).reply(204);
  setGlobalDispatcher(mock);
  accounts.set('ownership-account', { id: 'ownership-account', token: box.seal('test-key') });
  deployments.set('ownership-test', { id: 'ownership-test', accountId: 'ownership-account', instanceId: 'external',
    label: 'panel-ownership-test', status: 'ready', lastActivity: Date.now() - IDLE_MS, logs: [] });
  try {
    await reconcileDeployments();
    assert.match(deployments.get('ownership-test').logs.at(-1).message, /Удаление заблокировано/);
    assert.equal(mock.pendingInterceptors().length, 1);
    assert.equal(mock.pendingInterceptors()[0].method, 'DELETE');
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
    deployments.delete('ownership-test');
    accounts.delete('ownership-account');
  }
});

test('restart uses saved settings and preserves the API key without queuing a duplicate instance', { timeout: 5000 }, async () => {
  const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const { deployments, accounts, box } = await import('../src/store.js');
  const { restartDeployment } = await import('../src/lifecycle.js');
  const previous = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  const provider = mock.get('https://api.vultr.com');
  const saved = { id: 'restart-test', accountId: 'restart-account', label: 'old-label', instanceId: 'old-instance',
    status: 'deleted', region: 'ewr', plan: 'vcg-a16-6c-60g-16vram', osId: 2284, deleteRequested: true,
    model: { name: 'qwen2.5:0.5b', display: 'Qwen' }, apiKey: box.seal('same-api-key'), logs: [] };
  provider.intercept({ path: '/v2/plans?per_page=100' }).reply(200, { plans: [{ id: saved.plan, locations: [saved.region] }] });
  provider.intercept({ path: '/v2/regions/ewr/availability' }).reply(200, { available_plans: [saved.plan] });
  provider.intercept({ path: '/v2/instances', method: 'POST', body: body => {
    const payload = JSON.parse(body);
    assert.equal(payload.plan, saved.plan);
    assert.equal(payload.region, saved.region);
    assert.equal(payload.os_id, saved.osId);
    assert.notEqual(payload.label, saved.label);
    assert.deepEqual(payload.tags, [payload.label]);
    return true;
  } }).reply(202, { instance: { id: 'new-instance' } });
  provider.intercept({ path: '/v2/instances/new-instance' }).reply(200, { instance: { id: 'new-instance', status: 'pending' } });
  setGlobalDispatcher(mock);
  accounts.set(saved.accountId, { id: saved.accountId, token: box.seal('test-key') });
  deployments.set(saved.id, saved);
  try {
    const attempt = restartDeployment(saved.id);
    await assert.rejects(restartDeployment(saved.id), { status: 409 });
    assert.equal((await attempt).id, saved.id);
    for (let i = 0; i < 100 && !deployments.get(saved.id).lastCheck; i++) await delay(10);
    const current = deployments.get(saved.id);
    assert.ok(current.lastCheck, 'worker completed the initial Vultr status check');
    assert.equal(current.instanceId, 'new-instance');
    assert.equal(current.apiKey, saved.apiKey);
    assert.deepEqual(current.model, saved.model);
    assert.equal(current.deleteRequested, false);
    mock.assertNoPendingInterceptors();
  } finally {
    setGlobalDispatcher(previous);
    await mock.close();
    deployments.delete(saved.id);
    accounts.delete(saved.accountId);
  }
});

test('account removal waits for managed nodes to stop and only removes that account’s local data', async () => {
  const { accounts, deployments, config } = await import('../src/store.js');
  const { removeAccount } = await import('../src/lifecycle.js');
  const id = 'account-removal-test';
  const other = 'account-removal-other';
  const node = { id: 'account-removal-node', accountId: id, status: 'provisioning' };
  const deploymentNote = `deployment:${node.id}`;
  const instanceNote = `instance:${id}:external`;
  const otherNote = `instance:${other}:external`;
  accounts.set(id, { id });
  deployments.set(node.id, node);
  for (const key of [deploymentNote, instanceNote, otherNote]) config.set(key, { text: key });
  try {
    assert.throws(() => removeAccount(id), { status: 409 });
    assert.ok(accounts.get(id));
    assert.deepEqual(deployments.get(node.id), node);
    deployments.set(node.id, { ...node, status: 'deleted' });
    removeAccount(id);
    assert.equal(accounts.get(id), null);
    assert.equal(deployments.get(node.id), null);
    assert.equal(config.get(deploymentNote), null);
    assert.equal(config.get(instanceNote), null);
    assert.deepEqual(config.get(otherNote), { text: otherNote });
  } finally {
    accounts.delete(id);
    deployments.delete(node.id);
    for (const key of [deploymentNote, instanceNote, otherNote]) config.delete(key);
  }
});

test('the standard removal deletes an unavailable account and its local data', async () => {
  const { accounts, deployments, nodes, remnaNodes, accountApiLogs, recordAccountApiLog } = await import('../src/store.js');
  const { removeAccount } = await import('../src/lifecycle.js');
  const id = 'closed-account-removal';
  const node = { id: 'blocked-node-removal', accountId: id, status: 'delete_failed', instanceId: 'external-vps',
    step: 'Vultr: HTTP 401 — This account is currently closed.' };
  accounts.set(id, { id, provider: 'vultr', statusSnapshot: { status: 'online', updatedAt: 10 } });
  deployments.set(node.id, { ...node, logs: [{ time: 5, message: node.step }] });
  try {
    assert.throws(() => removeAccount(id), { status: 409 });
    accounts.set(id, { id, provider: 'vultr', statusSnapshot: { status: 'error', error: node.step } });
    deployments.set(node.id, node);
    nodes.set(node.id, { id: node.id, deploymentId: node.id });
    remnaNodes.set(node.id, { id: node.id, deploymentId: node.id });
    recordAccountApiLog(id, { status: 401 });
    removeAccount(id);
    assert.equal(accounts.get(id), null);
    assert.equal(deployments.get(node.id), null);
    assert.equal(nodes.get(node.id), null);
    assert.equal(remnaNodes.get(node.id), null);
    assert.deepEqual(accountApiLogs(id), []);
  } finally {
    deployments.delete(node.id);
    nodes.delete(node.id);
    remnaNodes.delete(node.id);
    accounts.delete(id);
  }
});

test('permanent removal deletes stopped cards and notes while preserving running nodes', async () => {
  const { deployments, config } = await import('../src/store.js');
  const { removeDeployment } = await import('../src/lifecycle.js');
  const id = 'permanent-removal-test';
  const running = { id, status: 'ready', model: { name: 'test:latest' } };
  deployments.set(id, running);
  config.set(`deployment:${id}`, { text: 'test note' });
  try {
    assert.throws(() => removeDeployment(id), { status: 409 });
    assert.deepEqual(deployments.get(id), running);
    assert.equal(config.get(`deployment:${id}`).text, 'test note');
    for (const status of ['deleted', 'create_failed']) {
      deployments.set(id, { ...running, status, apiKey: 'old-key', logs: [{ message: 'history' }] });
      config.set(`deployment:${id}`, { text: 'test note' });
      removeDeployment(id);
      assert.equal(deployments.get(id), null);
      assert.equal(config.get(`deployment:${id}`), null);
    }
    assert.throws(() => removeDeployment(id), { status: 404 });
  } finally {
    deployments.delete(id);
    config.delete(`deployment:${id}`);
  }
});

test('panel serves UI, enforces authentication and origin, and generates passkey options', async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://localhost:${port}`;
  const setup = `import { MockAgent, setGlobalDispatcher } from 'undici';
    const agent = new MockAgent();
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
    const vultr = agent.get('https://api.vultr.com');
    let calls = 0;
    vultr.intercept({ path: '/v2/account' }).reply(() => ({ statusCode: 200, data: { account: { balance: ++calls, pending_charges: 0 } } })).persist();
    vultr.intercept({ path: '/v2/instances?per_page=100' }).reply(() => { calls++; return { statusCode: 200, data: { instances: [] } }; }).persist();
    await import('./src/server.js');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', setup], {
    env: { ...process.env, PANEL_ORIGIN: origin, PORT: String(port), BIND_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      exited.then(([code]) => { throw new Error(`Server exited (${code})`); }),
    ]);
    const request = (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options);
    assert.equal((await request('/healthz')).status, 200);
    const loginPage = await (await request('/')).text();
    assert.match(loginPage, /Node Router/);
    assert.match(loginPage, /rel="icon" href="\/favicon\.svg"/);
    assert.match((await request('/favicon.svg')).headers.get('content-type'), /^image\/svg\+xml/);
    assert.doesNotMatch(loginPage, /id="shell"|data-page|deploy-dialog|account-dialog|panel\.js/);
    assert.equal((await request('/panel.js')).status, 401);
    assert.equal((await request('/map-globe.js')).status, 401);
    assert.equal((await request('/panel.css')).status, 401);
    assert.equal((await request('/api/flow')).status, 401);
    assert.equal((await request('/api/remnawave/panel')).status, 401);
    assert.equal((await request('/api/remnawave/panel/profiles/invalid')).status, 401);
    assert.equal((await request('/api/map/locations')).status, 401);
    assert.equal((await request('/private/panel.html')).status, 404);
    assert.equal((await request('/vendor/webauthn.js')).status, 200);
    assert.equal((await request('/vendor/flags/flags/4x3/de.svg')).status, 200);
    assert.match(await (await request('/vendor/flags/css/flag-icons.min.css')).text(), /fi-zw/);
    assert.equal((await request('/api/deployments')).status, 401);
    assert.equal((await request('/api/deployments/overview')).status, 401);
    const body = JSON.stringify({ login: process.env.ADMIN_LOGIN, password: process.env.ADMIN_PASSWORD });
    const login = headers => request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
    assert.equal((await login({ Origin: 'https://wrong.example' })).status, 403);
    const signedIn = await login({ Origin: origin });
    assert.equal(signedIn.status, 200);
    const Cookie = signedIn.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/api/servers')).status, 401);
    const registry = await request('/api/servers', { headers: { Cookie } });
    assert.equal(registry.status, 200);
    assert.equal((await request('/map-globe.js', { headers: { Cookie } })).status, 200);
    assert.equal((await request('/api/map/locations', { headers: { Cookie } })).status, 200);
    assert.equal((await request('/api/map/locations/not-found', { method: 'PUT', headers: { Cookie } })).status, 403);
    assert.ok(Array.isArray(await registry.json()));
    assert.equal((await request('/api/servers', { method: 'POST', headers: { Cookie } })).status, 403);
    assert.equal((await request('/panel.css', { headers: { Cookie } })).status, 200);
    assert.equal((await request('/api/flow', { headers: { Cookie } })).status, 200);
    assert.equal((await (await request('/api/remnawave/panel', { headers: { Cookie } })).json()).connected, false);
    for (const method of ['PUT', 'DELETE'])
      assert.equal((await request('/api/remnawave/panel', { method, headers: { Cookie } })).status, 403);
    assert.equal((await request('/api/flow', { method: 'PUT', headers: { Cookie } })).status, 403);
    assert.equal((await request('/api/flow/apply-cdn', { method: 'POST', headers: { Cookie } })).status, 403);
    const templatePath = '/api/automation/templates';
    assert.equal((await request(templatePath)).status, 401);
    const configHeaders = { Cookie, Origin: origin, 'Content-Type': 'application/json' };
    const template = { name: 'gzip fixture', kind: 'gzip', domain: '', target: '' };
    const savedTemplate = await request(templatePath, { method: 'POST', headers: configHeaders, body: JSON.stringify(template) });
    assert.equal(savedTemplate.status, 200);
    assert.deepEqual(await savedTemplate.json(), [template]);
    assert.deepEqual(await (await request(templatePath, { headers: { Cookie } })).json(), [template]);
    const healthPath = '/api/settings/node-health';
    const healthHeaders = { Cookie, Origin: origin, 'Content-Type': 'application/json' };
    for (const path of ['/api/servers', '/api/cdn/nodes', '/api/remnawave/nodes']) {
      for (const input of [{ authType:'key' }, {privateKey:'blocked'}, {passphrase:'blocked'},
        {authType:'password', credential:'-----BEGIN OPENSSH PRIVATE KEY-----'}]) {
        const response = await request(path, { method:'POST', headers:healthHeaders, body:JSON.stringify(input) });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error, /используйте пароль/);
      }
    }
    const { config: settingsStore } = await import('../src/store.js');
    try {
      assert.deepEqual(await (await request(healthPath, { headers: { Cookie } })).json(), { minutes: 15 });
      assert.equal((await request(healthPath, { method: 'PUT', headers: healthHeaders, body: '{"minutes":14}' })).status, 400);
      const saved = await request(healthPath, { method: 'PUT', headers: healthHeaders, body: '{"minutes":30}' });
      assert.equal(saved.status, 200);
      assert.deepEqual(await saved.json(), { minutes: 30 });
      assert.deepEqual(settingsStore.get('node-health-settings'), { minutes: 30 });
    } finally {
      settingsStore.delete('node-health-settings');
    }
    const panelPage = await (await request('/', { headers: { Cookie } })).text();
    assert.match(panelPage, /id="root"/);
    assert.match(panelPage, /rel="icon" href="\/favicon\.svg"/);
    assert.match(panelPage, /src="\/panel\.js"/);
    assert.match(loginPage, /src="\/login\.js"/);
    assert.equal((await request('/login.js')).status, 200);
    const panelScript = await request('/panel.js', { headers: { Cookie } });
    assert.equal(panelScript.status, 200);
    assert.match(await panelScript.text(), /createRoot/);
    assert.deepEqual(await (await request('/api/accounts', { headers: { Cookie } })).json(), []);
    const { accounts, box, deployments, nodes, remnaNodes } = await import('../src/store.js');
    const manualId = 'overview-manual';
    const linkedId = 'overview-linked';
    nodes.set(manualId, { id: manualId, name: 'Manual CDN', host: '192.0.2.1', status: 'disabled', privateKey: 'not-for-client' });
    deployments.set(linkedId, { id: linkedId, accountId: 'missing-account', deploymentType: 'remna', status: 'deleted', remna: { name: 'Cloud Remnawave' } });
    remnaNodes.set(linkedId, { id: linkedId, deploymentId: linkedId, name: 'Cloud Remnawave', host: '192.0.2.2', status: 'ready', privateKey: 'not-for-client' });
    try {
      const response = await request('/api/deployments/overview', { headers: { Cookie } });
      assert.equal(response.status, 200);
      const overview = await response.json();
      assert.deepEqual(overview.nodes.filter(node => [manualId, linkedId].includes(node.id)), [
        { id: manualId, kind: 'cdn', name: 'Manual CDN', host: '192.0.2.1', status: 'disabled', stopped: true },
      ]);
      assert.deepEqual(overview.deployments.find(d => d.id === linkedId)?.node,
        { id: linkedId, deploymentId: linkedId, kind: 'remna', name: 'Cloud Remnawave', host: '192.0.2.2', status: 'ready' });
    } finally {
      nodes.delete(manualId);
      deployments.delete(linkedId);
      remnaNodes.delete(linkedId);
    }
    const accountId = 'saved-status-test';
    accounts.set(accountId, { id: accountId, name: 'Local snapshot', token: box.seal('unused'),
      statusSnapshot: { status: 'online', updatedAt: 1, balance: 25 } });
    try {
      const saved = await request(`/api/accounts/${accountId}/status`, { headers: { Cookie } });
      assert.equal(saved.status, 200);
      const snapshot = await saved.json();
      assert.equal(snapshot.updatedAt, 1);
      assert.equal(snapshot.balance, 25);
      assert.equal(snapshot.updating, false);
      const overview = await request('/api/accounts/overview', { headers: { Cookie } });
      assert.deepEqual(await overview.json(), [snapshot]);
      const refreshed = await request('/api/accounts/refresh', { method: 'POST', headers: { Cookie, Origin: origin } });
      assert.equal(refreshed.status, 200);
      const [current] = await refreshed.json();
      assert.equal(current.status, 'online');
      assert.equal(current.balance, 1);
      assert.equal(current.instancesKnown, true);
      const second = await request('/api/accounts/refresh', { method: 'POST', headers: { Cookie, Origin: origin } });
      assert.equal((await second.json())[0].balance, 3);
      const logsPath = `/api/accounts/${accountId}/logs`;
      assert.equal((await request(logsPath)).status, 401);
      const response = await request(logsPath, { headers: { Cookie } });
      assert.equal(response.status, 200);
      const entries = await response.json();
      assert.ok(entries.length >= 4);
      assert.ok(entries.some(entry => entry.path === '/instances'));
      assert.ok(entries.every(entry => entry.method === 'GET' && entry.status === 200 && !entry.path.includes('?')));
      assert.doesNotMatch(JSON.stringify(entries), /unused|Authorization/);
    } finally {
      accounts.delete(accountId);
    }
    for (const [path, payload, expected] of [
      ['/api/deployments/check', { deploymentType: 'haproxy' }, 400],
      ['/api/deployments/check', { accountId: {} }, 404],
      ['/api/deployments', { accountId: 'missing' }, 400],
      ['/api/diagnostics/cdn/missing', {}, 404],
      ['/api/diagnostics/cdn/missing/fix', { fix: 'bbr' }, 400],
      ['/api/diagnostics/cdn/missing/fix', { confirm: true, fix: 'unknown' }, 400],
      ['/api/diagnostics/cdn/missing/fix', { confirm: true, fix: 'bbr' }, 404],
    ]) {
      const invalid = await request(path, { method: 'POST', headers: { Cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      assert.equal(invalid.status, expected);
    }
    const result = await request('/api/passkeys/options', { method: 'POST', headers: { Cookie, Origin: origin } });
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).options.rp, { name: 'Node Router', id: 'localhost' });
    assert.equal((await request('/inference/unknown/api/chat', { method: 'POST' })).status, 401);
    const browserRequest = await request('/inference/unknown/api/generate');
    assert.equal(browserRequest.status, 405);
    assert.equal(browserRequest.headers.get('allow'), 'POST');
    assert.match((await browserRequest.json()).error, /POST/);
    assert.equal((await request('/api/auth/logout', { method: 'POST', headers: { Cookie, Origin: origin } })).status, 200);
    assert.equal((await request('/api/accounts', { headers: { Cookie } })).status, 401);
    assert.doesNotMatch(await (await request('/', { headers: { Cookie } })).text(), /id="shell"|data-page/);
  } finally {
    child.kill();
    await exited;
  }
});

test('domain sets HTTPS origin and passkey relying party', async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "const {origin}=await import('./src/auth.js'); console.log(origin.origin)"], {
    env: { ...process.env, PANEL_DOMAIN: 'panel.example.com', PANEL_ORIGIN: 'http://localhost:3000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(output.trim(), 'https://panel.example.com');
});

test('inference forwards JSON and NDJSON through a pinned SSH connection', { timeout: 15000 }, async () => {
  const { Server } = (await import('ssh2')).default;
  const { box, deployments } = await import('../src/store.js');
  const { remoteKeys } = await import('../src/remote.js');
  const keys = remoteKeys();
  const guest = httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/api/show') {
      res.end(JSON.stringify({ model: payload.model, capabilities: ['completion'] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`data: ${JSON.stringify({ model: payload.model })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const result = { model: payload.model, context: payload.options.num_ctx, done: true };
    if (payload.stream) {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ done: false }) + '\n');
      res.end(JSON.stringify(result) + '\n');
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    }
  });
  guest.listen(0, '127.0.0.1');
  await once(guest, 'listening');
  const clients = new Set();
  const ssh = new Server({ hostKeys: [box.open(keys.hostKey)] }, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', ctx => ctx.username === 'panel' && ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey']));
    client.on('tcpip', (accept, reject, info) => {
      if (info.destIP !== '127.0.0.1' || info.destPort !== 11434) return reject();
      const channel = accept();
      const socket = netConnect(guest.address().port, '127.0.0.1');
      socket.on('error', () => channel.destroy());
      channel.on('close', () => socket.destroy());
      channel.pipe(socket).pipe(channel);
    });
  });
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const id = 'local-inference';
  const now = Date.now();
  deployments.set(id, { id, status: 'ready', ip: '127.0.0.1', keys, model: { name: 'test-model' },
    apiKey: box.seal('test-bearer'), lastActivity: now, lastCheck: now, logs: [] });
  // Redirect only the test client's default SSH port to an ephemeral local server.
  const setup = `import net from 'node:net'; import {syncBuiltinESMExports} from 'node:module';
    const original = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      if (args[0]?.port === 22 && args[0].host === '127.0.0.1') args[0].port = ${ssh.address().port};
      return original.apply(this, args);
    };
    syncBuiltinESMExports(); await import('./src/server.js');`;
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', setup], {
    env: { ...process.env, PANEL_DOMAIN: '', PANEL_ORIGIN: origin, PORT: String(port), BIND_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  try {
    await Promise.race([once(child.stdout, 'data'), exited.then(([code]) => { throw new Error(`Server exited (${code})`); })]);
    const endpoint = `${origin}/inference/${id}`;
    const headers = { Authorization: 'Bearer test-bearer', 'Content-Type': 'application/json' };
    const tags = await fetch(`${endpoint}/api/tags`, { headers });
    assert.deepEqual(await tags.json(), { models: [{ name: 'test-model', model: 'test-model' }] });
    const show = await fetch(`${endpoint}/api/show`, { method: 'POST', headers, body: JSON.stringify({ model: 'ignored' }) });
    assert.deepEqual(await show.json(), { model: 'test-model', capabilities: ['completion'] });
    assert.equal(deployments.get(id).lastActivity, now);
    const compatible = await fetch(`${endpoint}/v1/chat/completions`, {
      method: 'POST', headers, body: JSON.stringify({ model: 'ignored', stream: true, messages: [] }),
    });
    assert.equal(compatible.status, 200);
    assert.match(compatible.headers.get('content-type'), /text\/event-stream/);
    assert.match(await compatible.text(), /test-model[\s\S]*\[DONE\]/);
    for (const stream of [false, true]) {
      const response = await fetch(`${origin}/inference/${id}/api/chat`, {
        method: 'POST', headers: { Authorization: 'Bearer test-bearer', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'ignored', stream, options: { num_ctx: 512 } }), signal: AbortSignal.timeout(5000),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const lines = text.trim().split('\n').map(JSON.parse);
      assert.equal(lines.length, stream ? 2 : 1);
      assert.deepEqual(lines.at(-1), { model: 'test-model', context: 512, done: true });
    }
  } finally {
    child.kill();
    await exited;
    for (const client of clients) client.end();
    await Promise.all([new Promise(resolve => guest.close(resolve)), new Promise(resolve => ssh.close(resolve))]);
    deployments.delete(id);
  }
});

test('server operations validate ports, secrets and site input, without forwarding SSH fields', async () => {
  const { parameters } = await import('../src/actions/index.js');
  const { config } = await import('../src/store.js');
  const original = config.get('remna-firewall');
  config.set('remna-firewall', {panelIp:'198.51.100.8',ports:[]});
  try {
    const build = body => parameters(body, {host:'192.0.2.22',sshPort:2200}, 'server-id', {});
    for (const action of ['restore','delete','shell','confirm','__proto__'])
      assert.throws(()=>build({action}),{status:400});
    for (const port of [2200,22,443,9000,80,0,65536,'abc'])
      assert.throws(()=>build({action:'port',port}),{status:400});
    assert.throws(()=>build({action:'key',secret:'bad\nvalue'}),{status:400});
    const plan=build({action:'create',secret:'a'.repeat(20),host:'example.org',panel:'192.0.2.66',credential:'invalid'});
    assert.equal(plan.panel,'198.51.100.8');
    assert.equal(plan.port,2222);
    assert.equal(plan.credential,undefined);
    assert.equal(plan.host,undefined);
    assert.throws(()=>build({action:'site',domain:'evil.invalid; echo',mode:'websocket'}),{status:400});
    const site=build({action:'site',domain:'EDGE.example.org',mode:'websocket'});
    assert.equal(site.domain,'edge.example.org');
    assert.match(site.path,/^\/[a-z]+\/[a-z]+\/[a-z]+-\d+\.ts$/);
    assert.match(site.html,/<!doctype html>/i);
  } finally {
    if (original) config.set('remna-firewall',original);
    else config.delete('remna-firewall');
  }
});
