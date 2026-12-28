import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupDns } from '../src/flow-dns.js';
import { dnsStatus } from '../shared/flow-dns.js';
import { newBlock, emptyGraph, parseGraph, planRouting } from '../shared/flow.js';
import { changeDomain, domainChecks, domainList, edgeLabel, migrateDns } from '../shared/flow-domains.js';
import { link, paletteKinds, removeBlock, replaceBlock } from '../web/flow-data.js';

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
    { ...newBlock('remna', 'node', 300, 0), backend: '192.0.2.20', sni: 'tls.example.org', port: 9000 });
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


function legacy() {
  const graph = emptyGraph();
  graph.nodes.push(
    { ...newBlock('dns','client-name',0,0), domain:'vpn.example.org', ip:'192.0.2.1' },
    { ...newBlock('dns','second-name',0,0), domain:'other.example.org', ip:'' },
    { ...newBlock('dns','origin',0,0), domain:'origin.example.org', ip:'' },
    newBlock('haproxy','proxy',0,0),
    { ...newBlock('server','box',0,0), serverId:'s' },
    { ...newBlock('remna','app',0,0), parent:'box', port:9000 });
  graph.edges.push({ ...link('gateway','client-name'), port:8443 }, link('client-name','proxy'),
    { ...link('gateway','second-name'), port:443 },link('second-name','proxy'),
    { ...link('proxy','origin'), sni:'hello.example.org', port:9000 }, link('origin','box'), link('app','internet'));
  return parseGraph(graph);
}
const servers = [{ id:'s', host:'192.0.2.18' }];

test('migration preserves addresses, SNI and ports and combines client aliases on one line', () => {
  const original = legacy();
  const graph = parseGraph(migrateDns(original));
  assert.ok(!paletteKinds.includes('dns'));
  assert.equal(graph.nodes.some(n => n.kind === 'dns'),false);
  assert.deepEqual(graph.edges.find(e => e.source === 'gateway').endpoints, [
    { host:'vpn.example.org',port:8443 },{ host:'other.example.org',port:443 }]);
  assert.deepEqual(planRouting(graph,servers).additions,planRouting(original,servers).additions);
  assert.equal(graph.domains.length,3);
  assert.equal(domainList(graph)[0].ip,'192.0.2.1');
  assert.deepEqual(migrateDns(graph),graph);
  assert.equal(original.nodes.length,8);
});

test('registry changes all connections, never SNI, and prevents deleting referenced domains', () => {
  const graph = migrateDns(legacy());
  graph.edges.find(e=>e.source==='gateway').endpoints.push({host:'origin.example.org',port:443});
  const updated = parseGraph(changeDomain(graph,'origin.example.org',{domain:'New.Example.org.',ip:'192.0.2.18'}));
  const proxy = updated.edges.find(e=>e.source==='proxy');
  assert.equal(proxy.sni,'hello.example.org');
  assert.equal(proxy.domain,'new.example.org');
  assert.equal(updated.edges.find(e=>e.source==='gateway').endpoints.at(-1).host,proxy.domain);
  assert.throws(()=>changeDomain(updated,proxy.domain,null),/используется/);
  assert.throws(()=>changeDomain(updated,null,{domain:'NEW.example.org',ip:''}),/уже/);
  assert.throws(()=>changeDomain(updated,null,{domain:'bad.example.org',ip:'not-an-ip'}),/IPv4/);
  const extra = changeDomain(updated,null,{domain:'unused.example.org',ip:''});
  const edited = replaceBlock(extra,extra.nodes[0]);
  assert.deepEqual(removeBlock(edited,'app').domains,extra.domains);
  assert.deepEqual(changeDomain(edited,'unused.example.org',null).domains,updated.domains);
});

test('DNS health uses the target IP and reports failures on links with multiple addresses', () => {
  const graph = migrateDns(legacy());
  const client = graph.edges.find(e=>e.source==='gateway');
  const proxy = graph.edges.find(e=>e.source==='proxy');
  const checks = domainChecks(graph,servers,{
    'vpn.example.org':{a:['192.0.2.1'],aaaa:[]},
    'other.example.org':{a:[],aaaa:[]},
    'origin.example.org':{a:['192.0.2.20'],aaaa:[]},
  });
  assert.equal(edgeLabel(client,checks).status,'bad');
  assert.equal(edgeLabel(proxy,checks).status,'fb-warn');
  assert.match(edgeLabel(proxy,checks).text,/origin.example.org:9000/);
  proxy.domain='192.0.2.18';
  assert.equal(planRouting(parseGraph(graph),servers).additions[0].target,proxy.domain);
  proxy.domain='invalid:443';
  assert.throws(()=>parseGraph(graph), /IPv4/);
});

test('a missing listener does not drop subscription addresses or duplicate them for other ports', () => {
  const graph = migrateDns(legacy());
  graph.edges = [{...link('gateway','box'), endpoints:[{host:'vpn.example.org',port:443},{host:'192.0.2.2',port:9000}]},link('app','internet')];
  const plan = planRouting(parseGraph(graph),servers);
  assert.ok(plan.issues.some(i=>i.message.includes('443')));
  assert.deepEqual(plan.endpoints.map(n=>n.port),[443,9000]);
});
