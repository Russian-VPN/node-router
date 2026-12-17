import test from 'node:test';
import assert from 'node:assert/strict';
import { traffic } from '../web/traffic.js';

test('container presence alone is not a VPN route', () => {
  assert.equal(traffic({facts:{services:['Remnanode','Caddy']}})[0].mode, 'Маршрут неизвестен');
});
test('Self-SNI keeps the web fallback out of the VPN path', () => {
  const [path] = traffic({facts:{signals:['Nginx fallback']}});
  assert.ok(!path.nodes.some(([title])=>title==='Nginx'));
  assert.match(path.extra,/Nginx/);
});
test('WebSocket uses observed port, never the management port', () => {
  const [path] = traffic({facts:{signals:['Caddy ws 9080'],ports:[443,9080],services:['Caddy']}});
  assert.equal(path.nodes[2][1],'WS · 9080');
  assert.equal(path.nodes[3][2],true);
  assert.equal(path.nodes[4][2],true);
});
test('planned state remains distinct from observed routing', () => {
  const managed=[{kind:'remna',mode:'websocket'}];
  assert.match(traffic({managed})[0].mode,/план/);
  assert.equal(traffic({managed,facts:{signals:['Nginx fallback']}})[0].mode,'Вероятный Self-SNI');
});
test('HAProxy matches each configured SNI with its own backend', () => {
  const paths=traffic({facts:{signals:['HAProxy sni vpn.example.org 192.0.2.40:443','HAProxy sni eu.example.org 192.0.2.41:8443']}});
  assert.equal(paths[1].label,'eu.example.org');
  assert.equal(paths[1].nodes.at(-1)[0],'192.0.2.41:8443');
});
