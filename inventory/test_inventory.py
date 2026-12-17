import os
import tempfile
import unittest
import subprocess
from pathlib import Path
from unittest.mock import patch
import asyncssh
from probes import COMMANDS


class LocalSSH(asyncssh.SSHServer):
    def begin_auth(self, username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        return username == 'fixture' and password == 'fixture-pass'


def process(channel):
    outputs = dict(web='{}',os='Ubuntu', cpu='4', ram='4096', disk='/ 200000 50000',
                   ports='0.0.0.0:443\n127.0.0.1:9000', units='nginx.service loaded active running',
                   docker='remnanode remnawave/node:latest running', routes='Nginx ws 9000')
    for name, cmd in COMMANDS.items():
        if channel.command == cmd:
            channel.stdout.write(outputs[name]+'\n')
            channel.exit(0)
            return
    channel.exit(1)


class InventoryTest(unittest.IsolatedAsyncioTestCase):
    def test_config_signals(self):
        with tempfile.TemporaryDirectory() as directory:
            samples = {
                'Caddyfile': 'https://vpn.example.org {\n header Upgrade websocket\n reverse_proxy 127.0.0.1:9010\n}',
                'nginx.conf': 'listen 127.0.0.1:9000 ssl proxy_protocol;',
                'haproxy.cfg': 'use_backend route_0 if { req.ssl_sni -i vpn.example.org }\nbackend route_0\n server origin 192.0.2.3:443',
            }
            for name, content in samples.items():
                (Path(directory)/name).write_text(content)
            cmd = 'for f in "'+directory+'"/*; do'+COMMANDS['routes'].split('; do',1)[1]
            lines = subprocess.check_output(['sh','-c',cmd], text=True).splitlines()
            self.assertCountEqual(lines,['Caddy ws 9010','Nginx fallback','HAProxy sni vpn.example.org 192.0.2.3:443'])

    async def test_lifecycle(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, DATA_DIR=folder, ENCRYPTION_KEY=os.urandom(32).hex()):
            import worker
            self.addCleanup(worker.db.close)
            host_key = asyncssh.generate_private_key('ssh-ed25519')
            async with asyncssh.listen('127.0.0.1', 0, server_factory=LocalSSH, server_host_keys=[host_key],
                                       process_factory=process) as listener:
                body = dict(host='127.0.0.1', sshPort=listener.get_port(), login='fixture',
                            authType='password', credential='fixture-pass', name='demo',
                            fingerprint='SHA256:'+'x'*43)
                with self.assertRaisesRegex(worker.Problem,'Отпечаток'):
                    await worker.dispatch('add',None,body)
                body['fingerprint'] = host_key.get_fingerprint()
                uid = (await worker.dispatch('add', None, body))['id']
                with self.assertRaisesRegex(worker.Problem, 'только для чтения'):
                    await worker.dispatch('install_connection', uid, {})
                await worker.dispatch('edit',uid,dict(name='demo',readOnly=False))
                self.assertEqual((await worker.dispatch('install_connection',uid,{}))['host'],'127.0.0.1')
                item = worker.listing()[0]
                self.assertEqual(item['facts']['signals'], ['Nginx ws 9000'])
                self.assertEqual(item['facts']['ports'], [443,9000])
                self.assertIn('Remnanode', item['facts']['services'])
                self.assertNotIn('fixture-pass',str(item))
                self.assertNotIn(b'fixture-pass',worker.db.execute('SELECT secret FROM servers').fetchone()[0])
                await worker.dispatch('refresh',uid,{})
                await worker.dispatch('edit',uid,dict(name='changed',tags='edge'))
                self.assertEqual(worker.listing()[0]['tags'],'edge')
            await worker.dispatch('refresh',uid,{})
            self.assertTrue(worker.listing()[0]['error'])
            self.assertEqual(len(await worker.dispatch('history',uid,{})),2)
            await worker.dispatch('remove',uid,{})
            self.assertEqual(worker.listing(),[])
            self.assertEqual(worker.db.execute('SELECT count(*) FROM snapshots').fetchone()[0],0)


if __name__ == '__main__':
    unittest.main()
