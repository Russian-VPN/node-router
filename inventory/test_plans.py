import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from apply_nginx import update
from plans import Plans, Problem, render
from web_probe import parse_config


class PlanTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        db=sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.row_factory=sqlite3.Row
        db.executescript("""
            CREATE TABLE servers(id TEXT,metadata TEXT,protected INTEGER,error TEXT);
            CREATE TABLE snapshots(n INTEGER,server TEXT,facts TEXT);
        """)
        for uid in ['a','b','panel','ro']:
            db.execute('INSERT INTO servers VALUES (?,?,?,NULL)',(uid,json.dumps(dict(name=uid,readOnly=uid=='ro')),uid=='panel'))
            db.execute('INSERT INTO snapshots VALUES(1,?,?)',(uid,json.dumps(dict(units=[['nginx.service','loaded','active']]))))
        self.plans=Plans(db,lambda r:r['id'],AsyncMock(),set())
        self.body=dict(kind='proxy',domain='example.org',target='127.0.0.1:3000',ids=['a','b'])

    async def test_bulk_and_rollback(self):
        files={'a':None,'b':None}
        async def write(uid,old,new):
            self.assertEqual(files[uid],old)
            files[uid]=new
            return 'applied'
        with patch('plans.read_current',side_effect=files.get),patch('plans.write_current',side_effect=write):
            plan=await self.plans.preview(self.body)
            self.assertIn('+    listen 80;',plan['entries'][0]['diff'])
            self.assertEqual(files['a'],None)
            with self.assertRaises(Problem):
                await self.plans.apply(plan,'test')
            plan['confirm']=True
            await self.plans.apply(plan,'test')
            self.assertEqual(files['b'],render(self.body))
            with self.assertRaises(Problem):
                await self.plans.apply(plan,'test')
            undo=await self.plans.preview(dict(ids=['a'],rollback=self.plans.history('a')[0]['id']))
            await self.plans.apply(dict(undo,confirm=True),'test')
            self.assertIsNone(files['a'])
            self.assertEqual(files['b'],render(self.body))
            files['b']='external edit'
            with self.assertRaises(Problem):
                await self.plans.preview(self.body)

    async def test_locked(self):
        with patch('plans.read_current') as read:
            for uid in ['ro','panel']:
                with self.assertRaises(Problem):
                    await self.plans.preview(dict(self.body,ids=[uid]))
            read.assert_not_awaited()

    def test_atomic_restore(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'nginx.conf'
            path.write_text('old')
            def check(_):
                if path.exists() and path.read_text()=='invalid':
                    raise ValueError()
            self.assertEqual(update(path,'old','invalid',check),'restored')
            self.assertEqual(path.read_text(),'old')
            self.assertEqual(update(path,None,'new',check),'conflict')
            self.assertEqual(update(path,'old','new',check),'applied')
            self.assertEqual(update(path,'new',None,check),'applied')
            self.assertFalse(path.exists())

    def test_templates(self):
        with self.assertRaises(Problem):
            render(dict(self.body,target='host:80; include file'))
        stored=self.plans.templates(dict(self.body,name='demo'))
        self.assertEqual(stored,self.plans.templates({}))
        self.assertNotIn('ids',stored[0])

    def test_domain_and_target(self):
        conf='''example.org {
 handle /api/* {
 reverse_proxy backend:3000
 }
 handle {
 root * /srv
 file_server
 }
}
'''
        site=parse_config(conf,'Caddy')[0]
        self.assertEqual(site['rules'][0],dict(path='/api/*',action='Прокси',target='backend:3000'))
        self.assertEqual(site['rules'][1]['action'],'Сайт')
        nginx=parse_config(render(self.body),'Nginx')[0]
        self.assertEqual(nginx['domains'],['example.org'])
        self.assertEqual(nginx['rules'][0]['target'],'127.0.0.1:3000')
