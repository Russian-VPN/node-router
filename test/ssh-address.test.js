import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSshAddress } from '../web/ssh-address.js';

test('SSH address uses port 22 by default and accepts custom ports', () => {
  assert.deepEqual(parseSshAddress(' 192.0.2.10 '), {host:'192.0.2.10',sshPort:22});
  assert.deepEqual(parseSshAddress('192.0.2.10:2222'), {host:'192.0.2.10',sshPort:2222});
  assert.deepEqual(parseSshAddress('node.example.org:65535'), {host:'node.example.org',sshPort:65535});
});
test('SSH address rejects malformed or out-of-range ports before probing', () => {
  for (const input of ['host:', 'host:0', 'host:65536','host:22:23','host:1e3',':22','ssh://host']) {
    assert.throws(() => parseSshAddress(input));
  }
});
