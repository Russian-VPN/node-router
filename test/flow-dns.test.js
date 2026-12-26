import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupDns } from '../src/flow-dns.js';
import { dnsStatus } from '../shared/flow-dns.js';
import { newBlock, emptyGraph, parseGraph, planRouting } from '../shared/flow.js';
import { link } from '../web/flow-data.js';

test('DNS lookup normalizes names, compares both IP families and separates missing records from failures', async () => {
  const dns = { resolve4: async () => ['192.0.2.10'], resolve6: async () => ['2001:db8::1'] };
  const records = await lookupDns('VPN.Example.org.', dns);
  assert.equal(records.domain, 'vpn.example.org');
  assert.equal(dnsStatus('2001:0db8::1', records)[0], 'good');
  assert.equal(dnsStatus('192.0.2.10', records)[0], 'good');
  assert.equal(dnsStatus('192.0.2.15', records)[0], 'fb-warn');
  const missing = async () => { throw Object.assign(new Error(), { code: 'ENODATA' }); };
  const empty = await lookupDns('vpn.example.org', { resolve4: missing, resolve6: missing });
  assert.equal(dnsStatus('', empty)[0], 'bad');
  assert.equal(empty.error, undefined);
  const failed = await lookupDns('vpn.example.org', { ...dns, resolve4: async () => { throw new Error(); } });
  assert.equal(failed.error, true);
  await assert.rejects(lookupDns('https://example.org', dns), /домен/);
});

test('client port and DNS host are independent of HAProxy SNI and backend port', () => {
  const graph = emptyGraph();
  const dns = { ...newBlock('dns', 'name', 100, 0), domain: 'vpn.example.org', ip: '192.0.2.10' };
  graph.nodes.push(dns, newBlock('haproxy', 'proxy', 200, 0),
    { ...newBlock('entry', 'node', 300, 0), backend: '192.0.2.20', sni: 'tls.example.org', port: 9000 });
  graph.edges.push({ ...link('gateway', 'name'), port: 8443 }, link('name','proxy'), link('proxy','node'), link('node','internet'));
  const saved = parseGraph(graph);
  assert.deepEqual(parseGraph(saved), saved);
  const plan = planRouting(saved, []);
  assert.deepEqual(plan.issues, []);
  assert.deepEqual(plan.endpoints, [{ name: 'DNS', host: dns.domain, port: 8443 }]);
  assert.equal(plan.additions[0].sni, 'tls.example.org');
  assert.equal(plan.additions[0].port, 9000);
  dns.ip = '300.10.1.2';
  assert.throws(() => parseGraph(graph), /IPv4/);
  dns.ip = '';
  graph.edges[0].port = 0;
  assert.throws(() => parseGraph(graph), /порт/);
});
