import assert from 'node:assert/strict';
import { binding } from '../web/flow-remnawave.js';
import { after, beforeEach, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'nr-remnawave-'));
process.env.DATA_DIR = directory;
process.env.ENCRYPTION_KEY = 'de'.repeat(32);
const { config, closeStore } = await import('../src/store.js');
const { remnawaveRoutes, matchRegistryDomains } = await import('../src/remnawave-api.js');
const original = globalThis.fetch;
beforeEach(() => {
  config.delete('remnawave-api');
  config.delete('flow-studio');
});
after(() => {
  globalThis.fetch = original;
  closeStore();
  rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const p = '00000000-0000-4000-8000-000000000001', n = '00000000-0000-4000-8000-000000000002';
  const inbounds = ['VLESS_REALITY', 'CDN'].map((tag, i) => ({
    tag, port: 443 + i, uuid: '00000000-0000-4000-8000-00000000000' + (3 + i), type: 'vless', network: 'tcp',
    rawInbound: { privateKey: 'hidden' },
  }));
  const profile = {
    uuid: p, name: 'Production', nodes: [{ uuid: n, name: 'Frankfurt' }], inbounds,
    config: {
      inbounds: inbounds.map(({ tag, port }) => ({ tag, port, protocol: 'vless' })),
      outbounds: [{ tag: 'direct', protocol: 'freedom' }],
      routing: { rules: [{ type: 'field', ip: ['geoip:private'], outboundTag: 'direct' }] },
      extra: { privateKey: 'hidden' },
    },
  };
  const node = { uuid: n, name: 'Frankfurt', address: '192.0.2.18', isConnected: true, proxyUrl: 'hidden',
    configProfile: { activeConfigProfileUuid: p, activeInbounds: [inbounds[0]] } };
  const host = { uuid: '00000000-0000-4000-8000-000000000005', address: 'edge.example.org', port: 443,
    remark: 'Frankfurt', isDisabled: false, sni: null, path: null, xhttpExtraParams: 'hidden',
    inbound: { configProfileUuid: p, configProfileInboundUuid: inbounds[0].uuid } };
  const writes = [];
  const state = { profile, host, node, writes, total: 1 };
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer fixture-api-token');
    assert.ok(url.startsWith('https://panel.example.org/api/'));
    const path = url.slice('https://panel.example.org/api/'.length);
    if (state.pause) await state.pause;
    if (state.error || (state.noHosts && path === 'hosts'))
      return new Response('hidden upstream error', { status: state.error || 403 });
    const item = { 'config-profiles': profile, nodes: node, hosts: host }[path];
    if (init.method === 'PATCH') {
      if (state.noWrite) return new Response('hidden upstream error', { status: 403 });
      const patch = JSON.parse(init.body);
      writes.push([path, structuredClone(patch)]);
      if (!state.ignore) {
        Object.assign(item, patch);
        if (path === 'nodes') node.configProfile.activeInbounds = inbounds.filter(i => patch.configProfile.activeInbounds.includes(i.uuid));
      }
      if (state.lost) throw new Error('lost response');
      return Response.json({ response: item });
    }
    assert.equal(init.method, 'GET');
    const response = {
      'config-profiles': { total: state.total, configProfiles: [profile] },
      ['config-profiles/' + p]: profile, nodes: [node], hosts: [host],
    }[path];
    assert.ok(response);
    return Response.json({ response });
  };
  return state;
}

function routes() {
  const handlers = {};
  const register = method => (path, callback) => { handlers[method + path] = callback; };
  const start = remnawaveRoutes({ get: register('GET'), put: register('PUT'), post: register('POST'), delete: register('DELETE') });
  const run = async (path, body, uuid) => handlers[path]({ body, params: { uuid }, query: body }, { json: value => value });
  return {
    start,
    read: () => run('GET/remnawave/panel'),
    connect: extra => run('PUT/remnawave/panel', { url: 'https://panel.example.org/api/', token: 'Bearer fixture-api-token', ...extra }),
    disconnect: id => run('DELETE/remnawave/panel', { id }),
    sync: id => run('POST/remnawave/panel/sync', { id }),
    profile: (id, uuid) => run('GET/remnawave/panel/profiles/:uuid', { id }, uuid),
    save: (id, kind, item, values) => run('PUT/remnawave/panel/' + kind + '/:uuid',
      { id, revision: item.revision, confirm: true, ...values }, item.uuid),
  };
}

test('sync stores an encrypted token, strips sensitive fields and survives a restart', async () => {
  const remote = fixture(), api = routes();
  const state = await api.connect();
  assert.equal(state.url, 'https://panel.example.org');
  assert.doesNotMatch(JSON.stringify(state), /fixture-api-token|hidden|privateKey/);
  assert.doesNotMatch(JSON.stringify(config.get('remnawave-api')), /fixture-api-token|hidden/);
  assert.equal(state.profiles[0].nodes[0].name, 'Frankfurt');
  assert.equal(state.nodes[0].profileId, state.profiles[0].uuid);
  assert.equal(state.hosts[0].inboundId, state.nodes[0].inbounds[0].uuid);
  const restarted = routes();
  remote.node.isConnected = false;
  assert.equal((await restarted.sync(state.id)).nodes[0].connected, false);
  assert.equal((await restarted.profile(state.id, remote.profile.uuid)).config.extra.privateKey, 'hidden');
  assert.equal((await restarted.disconnect(state.id)).connected, false);
  assert.equal(config.get('remnawave-api'), null);
  await assert.rejects(restarted.sync(state.id), { status: 409 });
  assert.deepEqual(remote.writes, []);
});

test('reject invalid destinations and do not replace a working connection on auth failure', async () => {
  const remote = fixture(), api = routes();
  for (const url of ['http://host.example.org', 'https://u:p@host.org', 'https://host.example.org/x', 'https://host.example.org/?api=1'])
    await assert.rejects(api.connect({ url }), { status: 400 });
  await assert.rejects(api.connect({ token: 'a\nb' }), { status: 400 });
  const { id } = await api.connect();
  remote.error = 401;
  await assert.rejects(api.connect({ id }), e => e.status === 502 && /401/.test(e.message) && !/hidden/.test(e.message));
  assert.equal((await api.read()).id, id);
  remote.error = null;
  const replacement = await api.connect({ id });
  assert.notEqual(replacement.id, id);
  await assert.rejects(api.disconnect(id), { status: 409 });
  await assert.rejects(api.profile(id, remote.profile.uuid), { status: 409 });
  await assert.rejects(api.profile(replacement.id, '../nodes'), { status: 400 });
});

test('sync retains the last complete snapshot on failure and reports missing host access', async () => {
  const remote = fixture(), api = routes();
  const state = await api.connect();
  remote.total = 3;
  remote.node.name = 'Changed';
  const stale = await api.sync(state.id);
  assert.ok(stale.error);
  assert.equal(stale.nodes[0].name, 'Frankfurt');
  assert.equal(stale.syncedAt, state.syncedAt);
  remote.total = 1;
  remote.noHosts = true;
  const fresh = await api.sync(state.id);
  assert.equal(fresh.error, '');
  assert.match(fresh.hostsError, /403/);
  assert.equal(fresh.nodes[0].name, 'Changed');
  assert.deepEqual(fresh.hosts, []);
});

test('protect inbounds, old Flow revisions, stale profiles and assignments before publishing', async () => {
  const remote = fixture(), api = routes();
  const { id } = await api.connect();
  const profile = await api.profile(id, remote.profile.uuid);
  const next = { ...profile.config, log: { loglevel: 'info' } };
  const save = params => api.save(id, 'profiles', profile, { config: next, ...params });
  await assert.rejects(save({ confirm: false }), { status: 400 });
  await assert.rejects(save({ config: { ...next, inbounds: [] } }), { status: 400 });
  await assert.rejects(save({ config: { ...next, routing: { rules: 'x' } } }), { status: 400 });
  await assert.rejects(save({ flowRevision: 9 }), { status: 409 });
  remote.profile.config.log = { loglevel: 'debug' };
  await assert.rejects(save(), { status: 409 });
  delete remote.profile.config.log;
  remote.profile.nodes = [];
  await assert.rejects(save(), { status: 409 });
  assert.deepEqual(remote.writes, []);
  remote.profile.nodes = profile.nodes;
  config.set('flow-studio', { revision: 9 });
  await save({ flowRevision: 9 });
  assert.deepEqual(remote.writes, [['config-profiles', { uuid: profile.uuid, config: next }]]);
  assert.equal((await api.profile(id, profile.uuid)).config.log.loglevel, 'info');
});

test('node changes use only inbounds from a fresh target and preserve unrelated fields', async () => {
  const remote = fixture(), api = routes();
  const { id, profiles: [profile], nodes: [node] } = await api.connect();
  const ids = profile.inbounds.map(i => i.uuid);
  const save = patch => api.save(id, 'nodes', node, { profileId: profile.uuid, profileRevision: profile.revision, inbounds: ids, ...patch });
  await assert.rejects(save({ inbounds: [node.uuid] }), { status: 400 });
  await assert.rejects(save({ profileRevision: 'old' }), { status: 409 });
  const response = await save({ address: 'changed.example.org' });
  assert.equal(response.nodes[0].inbounds.length, 2);
  assert.deepEqual(remote.writes, [['nodes', { uuid: node.uuid, configProfile: { activeConfigProfileUuid: profile.uuid, activeInbounds: ids } }]]);
  await assert.rejects(save(), { status: 409 });
});

test('only changed host fields are sent and lost replies are verified without retrying writes', async () => {
  const remote = fixture(), api = routes();
  const { id, hosts: [host] } = await api.connect();
  remote.lost = true;
  const save = values => api.save(id, 'hosts', host, { ...host, ...values });
  await assert.rejects(save({ port: -1 }), { status: 400 });
  const state = await save({ port: 8443, nodes: [], proxyUrl: 'forbidden' });
  assert.equal(state.hosts[0].port, 8443);
  assert.deepEqual(remote.writes, [['hosts', { uuid: host.uuid, port: 8443 }]]);
  await assert.rejects(save({ port: 80 }), { status: 409 });
  remote.lost = false;
  remote.ignore = true;
  await assert.rejects(api.save(id, 'hosts', state.hosts[0], { ...state.hosts[0], port: 90 }), /не подтверждён/);
  assert.equal(remote.writes.length, 2);
});

test('a refresh cannot race a connection change or publish', async () => {
  const remote = fixture(), api = routes();
  const { id } = await api.connect();
  let release;
  remote.pause = new Promise(resolve => { release = resolve; });
  const running = api.sync(id);
  await assert.rejects(api.disconnect(id), { status: 409 });
  await assert.rejects(api.connect({ id }), { status: 409 });
  release();
  assert.equal((await running).id, id);
});

test('starting the background worker reads the stored panel without publishing', async () => {
  const remote = fixture();
  await routes().connect();
  remote.host.remark = 'Changed upstream';
  const restarted = routes();
  const timer = restarted.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    const state = await restarted.read();
    assert.equal(state.hosts[0].remark, 'Changed upstream');
    assert.deepEqual(remote.writes, []);
  } finally { clearInterval(timer); }
});

test('a read-only token cannot publish and upstream details are not reflected', async () => {
  const remote = fixture(), api = routes();
  remote.noWrite = true;
  const { id, hosts: [host] } = await api.connect();
  await assert.rejects(api.save(id, 'hosts', host, { ...host, port: 8443 }),
    e => e.status === 502 && /403/.test(e.message) && !/hidden/.test(e.message));
  assert.deepEqual(remote.writes, []);
  assert.equal((await api.sync(id)).hosts[0].port, host.port);
});

test('match single-IP SSH domains and keep shared IPs ambiguous', async () => {
  const nodes = [
    { uuid: 'a', address: '192.0.2.10', ips: ['192.0.2.30'] },
    { uuid: 'b', address: '192.0.2.20', ips: ['192.0.2.30'] },
  ];
  const answers = { 'vpn.example': ['192.0.2.10'], 'shared.example': ['192.0.2.30'],
    'multi.example': ['192.0.2.10', '192.0.2.20'], 'unknown.example': [] };
  const servers = ['VPN.EXAMPLE', 'vpn.example', '192.0.2.10', 'shared.example', 'multi.example', 'unknown.example'].map(host => ({ host }));
  const seen = [];
  const result = await matchRegistryDomains(nodes, servers, async host => {
    seen.push(host);
    return new Set(answers[host]);
  });
  assert.deepEqual(seen, Object.keys(answers));
  assert.deepEqual(result.map(n => n.aliases), [['shared.example', 'vpn.example'], ['shared.example']]);
  assert.equal(nodes[0].aliases, undefined);
  assert.equal(servers[0].host, 'VPN.EXAMPLE');
  assert.deepEqual((await matchRegistryDomains(nodes, servers, async () => new Set())).map(n => n.aliases), [[], []]);
});

test('Remnawave domains match VPS IPs without changing either address or guessing between nodes', async () => {
  const ip = '192.0.2.18';
  const servers = [{ host: ip }];
  const node = { uuid: 'a', address: 'NODE.example', ips: [] };
  const resolve = async () => new Set([ip]);
  const nodes = await matchRegistryDomains([node], servers, resolve);
  const panel = { nodes, profiles: [] };
  assert.equal(binding(panel, ip).node.address, node.address);
  assert.equal(servers[0].host, ip);
  assert.deepEqual((await matchRegistryDomains([node], servers, async () => new Set()))[0].aliases, []);
  assert.deepEqual((await matchRegistryDomains([node], servers, async () => new Set([ip, '192.0.2.19'])))[0].aliases, []);

  panel.nodes = await matchRegistryDomains([node, { ...node, uuid: 'b', address: 'other.example' }], servers, resolve);
  assert.deepEqual(binding(panel, ip), {});
  assert.equal(binding(panel, ip, '', 'b').node.uuid, 'b');
});
