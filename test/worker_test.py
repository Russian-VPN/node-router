"""Exercise the remote worker without SSH, root privileges or real system commands."""
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main, mock
import contextlib
import io
import json
import os
import subprocess

SOURCE = (Path(__file__).parents[1]/'src/actions/worker.py').read_text()


class WorkerTest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.calls = []
        self.rules = ''
        self.algorithm = 'reno'
        for directory in ['opt', 'var/lib', 'etc/systemd/system', 'etc/sysctl.d',
                          'etc/logrotate.d', 'etc/nginx/sites-available',
                          'etc/nginx/sites-enabled', 'var/www']:
            (self.root/directory).mkdir(parents=True,exist_ok=True)
        (self.root/'etc/os-release').write_text('Ubuntu 24.04')
        self.request = dict(port=2222, ssh=22, panel='198.51.100.1', owner='server',
                            token='fixture', secret='fixture-secret', keep=7)

    def command(self, args, **kwargs):
        self.calls.append(args)
        stdout=''
        if args[0]=='sysctl':
            if args[1]=='-w':
                self.algorithm=args[2].split('=')[1]
            elif 'available' in args[2]:
                stdout='reno cubic bbr'
            else:
                stdout=self.algorithm
        if args[:2]==('nft','list'):
            stdout=self.rules
        if args[:2]==('nft','-f'):
            self.rules=Path(args[2]).read_text()
        return subprocess.CompletedProcess(args, int(args[:2]==('systemctl','is-active') and
                                           self.request['action']!='confirm'), stdout)

    def execute(self,action):
        self.request['action']=action
        def path(name):
            return self.root/str(name).lstrip('/')
        with mock.patch('os.chdir'), mock.patch('os.umask'), mock.patch('os.getuid',return_value=0), \
             mock.patch('os.environ',os.environ.copy()), mock.patch('shutil.which',return_value=True), \
             mock.patch('subprocess.run',side_effect=self.command), contextlib.redirect_stdout(io.StringIO()):
            # Redirect every absolute Path constant to a private temporary directory.
            code=SOURCE.replace('Path(\'/','sandbox(\'/').replace('st_uid == 0','st_uid == uid').replace('st_uid==0','st_uid==uid')
            scope=dict(request=self.request,sandbox=path,uid=self.root.stat().st_uid)
            try:
                exec(compile(code,'worker.py','exec'),scope)
            finally:
                if 'lock' in scope:
                    scope['lock'].close()

    def test_create_and_guard(self):
        self.execute('create')
        self.assertFalse(any('up' in cmd for cmd in self.calls))
        env=self.root/'opt/remnanode/node.env'
        self.assertEqual(env.read_text(),'NODE_PORT=2222\nSECRET_KEY=fixture-secret\n')
        self.execute('firewall')
        names=[c[0] for c in self.calls]
        self.assertLess(names.index('systemd-run'),len(names)-1)
        self.assertIn('tcp dport 2222 drop',self.rules)
        self.execute('confirm')
        self.assertEqual((self.root/'etc/node-router-guard.nft').read_text(),self.rules)
        env.write_text('manual')
        with self.assertRaises(SystemExit):
            self.execute('key')
        self.assertEqual(env.read_text(),'manual')

    def test_undo_bbr(self):
        self.execute('bbr')
        self.assertEqual(self.algorithm,'bbr')
        self.execute('undoBbr')
        self.assertEqual(self.algorithm,'reno')

    def test_site_and_conflict(self):
        self.request.update(mode='websocket',domain='hel.example.org',path='/media/live/frag-1.ts',template=1,html='hello')
        self.execute('site')
        link=self.root/'etc/nginx/sites-enabled/node-router'
        self.assertIn('location /media/live/frag-1.ts',link.read_text())
        self.execute('disableSite')
        self.assertFalse(link.exists())
        self.execute('enableSite')
        link.write_text('manual')
        with self.assertRaises(SystemExit):
            self.execute('deleteSite')
        self.assertEqual(link.read_text(),'manual')


if __name__ == '__main__':
    main()
