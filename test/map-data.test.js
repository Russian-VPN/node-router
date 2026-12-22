import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRoutes, demoLocations, demoMetrics, demoRoutes, demoServers, statusOf } from '../web/map-data.js';

const edge = { id: 'edge', host: '192.0.2.1', managed: [{ kind: 'cdn', nodeId: 'n1' }] };
const vpn = { id: 'vpn', host: '192.0.2.2', managed: [{ kind: 'remna' }] };

test('map links configured SNI and web proxy targets using only unique confirmed host identities', () => {
  const web = { id: 'web', host: '192.0.2.3', facts: { sites: [{ domain: 'www.example.com', dns: true }] } };
  const first = { ...edge, facts: {
    signals: ['HAProxy sni example.com 192.0.2.2:443', 'HAProxy sni test.example.com 192.0.2.2:9443'],
    sites: [{ kind: 'Caddy', rules: [
      { action: 'Прокси', target: 'WWW.Example.com.:443' },
      { action: 'Прокси', target: '192.0.2.1:9000' },
    ] }],
  } };
  const links = buildRoutes([first, vpn, web]);
  assert.deepEqual(links, [
    { from: 'edge', to: 'vpn', kind: 'HAProxy', vpn: true },
    { from: 'edge', to: 'web', kind: 'Caddy', vpn: false },
  ]);
  assert.deepEqual(buildRoutes([first, vpn, web, { ...vpn, id: 'other' }, { ...web, id: 'also-web' }]), []);
});

test('map excludes roles, SNI selectors, local upstreams and unverified domains as evidence of a connection', () => {
  const first = { ...edge, facts: {
    signals: ['HAProxy sni', 'HAProxy sni vpn.example.org elsewhere.example.org:443', 'Nginx fallback'],
    sites: [{ kind: 'Nginx', rules: [
      { action: 'Прокси', target: 'vpn.example.org:443' },
      { action: 'Прокси', target: 'localhost:8443' },
      { action: 'Прокси', target: '127.0.0.1:9000' },
    ] }],
  } };
  assert.deepEqual(buildRoutes([
    first, { ...vpn, facts: { sites: [{ domain: 'vpn.example.org', dns: false }] } },
    { id: 'local', host: 'localhost' }, { id: 'loopback', host: '127.0.0.1' },
    { id: 'panel', host: '192.0.2.9', protected: true },
  ]), []);
});

test('CDN links require the current deployed settings and route revision on this exact node', () => {
  const node = { id: 'n1', enabled: true, appliedRevision: 5, revision: 5, appliedRoutes: 3 };
  const routes = overrides => buildRoutes([edge, vpn], {
    nodes: [{ ...node, ...overrides }], revision: 3, routes: [{ target: vpn.host, port: 443 }],
  });
  assert.deepEqual(routes({}), [{ from: edge.id, to: vpn.id, kind: 'CDN', vpn: true }]);
  for (const overrides of [{ id: 'n2' }, { enabled: false }, { appliedRoutes: 2 }, { revision: 6 }, { containers: { haproxy: false } }])
    assert.deepEqual(routes(overrides), []);
});

test('map status respects SSH checks, managed service health and high CPU or RAM', () => {
  assert.equal(statusOf({}), 'unknown');
  assert.equal(statusOf({ checked: 20 }), 'online');
  assert.equal(statusOf({ checked: 20, error: 'No SSH' }, { cpuLoad: 98 }), 'offline');
  assert.equal(statusOf({ managed: [{ status: 'ready' }] }), 'unknown');
  assert.equal(statusOf({ managed: [{ status: 'installing' }] }), 'working');
  assert.equal(statusOf({ managed: [{ health: { state: 'offline' } }] }), 'offline');
  assert.equal(statusOf({ managed: [{ health: { state: 'error' } }] }), 'warning');
  assert.equal(statusOf({ managed: [{ health: { state: 'online' } }] }), 'online');
  assert.equal(statusOf({}, { cpuLoad: 0, total: '100', available: null }), 'online');
  assert.equal(statusOf({}, { cpuLoad: 90 }), 'warning');
  assert.equal(statusOf({}, { total: '100', available: '10' }), 'warning');
});

test('demo locations, samples and routes are self-contained and never supply data for real IDs', () => {
  assert.equal(demoMetrics('real-id'), null);
  assert.equal(demoServers.filter(server => statusOf(server) === 'warning').length, 1);
  for (const server of demoServers) {
    assert.equal(server.demo, true);
    assert.ok(demoLocations[server.id]);
    assert.notEqual(demoMetrics(server.id, 0).rxBps, demoMetrics(server.id, 5000).rxBps);
  }
  for (const { from, to } of demoRoutes) assert.ok(demoLocations[from] && demoLocations[to] && from !== to);
});
