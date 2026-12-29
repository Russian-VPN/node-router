import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupDns } from '../src/flow-dns.js';
import { dnsStatus } from '../shared/flow-dns.js';
import { newBlock, emptyGraph, parseGraph, planRouting } from '../shared/flow.js';
import { changeDomain, domainChecks, edgeLabel } from '../shared/flow-domains.js';
import { link, removeBlock, replaceBlock } from '../web/flow-data.js';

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

const servers = [{ id:'s', host:'192.0.2.18' }, { id:'front', host:'192.0.2.1' }];
function diagram() {
  const graph = emptyGraph();
  graph.domains = [{ domain:'vpn.example.org', ip:'192.0.2.1' }];
  graph.nodes.push({ ...newBlock('server','front',0,0), serverId:'front' },
    { ...newBlock('haproxy','proxy',38,96), parent:'front' },
    { ...newBlock('server','box',0,0), serverId:'s' },
    { ...newBlock('remna','app',0,0), parent:'box', port:9000 });
  graph.edges.push({ ...link('gateway','front'), endpoints:[
    { host:'vpn.example.org',port:8443 }, { host:'other.example.org',port:443 }] },
    { ...link('proxy','box'), domain:'origin.example.org', sni:'hello.example.org', port:9000 }, link('app','internet'));
  return parseGraph(graph);
}

test('registry changes all connections, never SNI, and prevents deleting referenced domains', () => {
  const graph = diagram();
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
  const graph = diagram();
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
  const graph = diagram();
  graph.edges = [{...link('gateway','box'), endpoints:[{host:'vpn.example.org',port:443},{host:'192.0.2.2',port:9000}]},link('app','internet')];
  const plan = planRouting(parseGraph(graph),servers);
  assert.ok(plan.issues.some(i=>i.message.includes('443')));
  assert.deepEqual(plan.endpoints.map(n=>n.port),[443,9000]);
});
