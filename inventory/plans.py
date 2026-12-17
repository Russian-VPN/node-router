import asyncio
import difflib
import json
from pathlib import Path
import re
import secrets
import time

from probes import connect
from web_probe import DOMAIN

SOURCE = Path(__file__).with_name('apply_nginx.py').read_text()
READ = """f=/etc/nginx/conf.d/90-node-router.conf
test -d /etc/nginx/conf.d && test ! -L "$f" && command -v nginx >/dev/null || exit 2
if test -e "$f"; then test -f "$f" && printf 'present:' && head -c 16385 "$f"; else printf 'absent'; fi"""
MARK = '# Node Router managed v1\n'


class Problem(Exception):
    pass


def render(data):
    kind = data.get('kind')
    if kind == 'gzip':
        return MARK + 'gzip_vary on;\ngzip_min_length 1024;\n'
    domain = data.get('domain','').strip().lower()
    if not DOMAIN.fullmatch(domain):
        raise Problem('Укажите домен без схемы и пути')
    if kind == 'redirect':
        action = 'return 301 https://$host$request_uri;'
    elif kind == 'proxy':
        target = data.get('target','').strip().lower()
        if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}:[0-9]{1,5}',target) or not 0 < int(target.split(':')[1]) <= 65535:
            raise Problem('Укажите адрес приложения и порт')
        action = 'location / {\n        proxy_pass http://' + target + ';\n        proxy_set_header Host $host;\n    }'
    else:
        raise Problem('Выберите шаблон')
    return MARK + 'server {\n    listen 80;\n    server_name '+domain+';\n    '+action+'\n}\n'


async def read_current(server):
    async with asyncio.timeout(18):
        async with connect(server) as conn:
            result = await conn.run(READ,timeout=6)
            if result.exit_status:
                raise Problem('Не удалось прочитать каталог конфигурации Nginx')
            value=result.stdout.decode()
            if value=='absent':
                return None
            if not value.startswith('present:'):
                raise Problem('Не удалось проверить файл')
            return value[8:]


async def write_current(server, before, after):
    program = SOURCE + '\nexecute(' + repr(before) + ', ' + repr(after) + ')\n'
    async with asyncio.timeout(70):
        async with connect(server) as conn:
            result = await conn.run('python3 -IB -', input=program.encode(), timeout=58)
            status=result.stdout.decode().strip()
            return status if status in ('applied','conflict','restored','unchanged') else 'unknown'


class Plans:
    def __init__(self, db, get_server, refresh, busy):
        self.db, self.get_server, self.refresh, self.busy = db, get_server, refresh, busy
        self.pending = {}
        db.executescript("""
        CREATE TABLE IF NOT EXISTS web_versions(
          id INTEGER PRIMARY KEY, server TEXT, created INTEGER, actor TEXT,
          before TEXT, after TEXT, status TEXT, operation TEXT);
        CREATE TABLE IF NOT EXISTS templates(name TEXT PRIMARY KEY, body TEXT);
        UPDATE web_versions SET status='unknown' WHERE status='running';
        """)

    def eligible(self, uid):
        row = self.db.execute('SELECT * FROM servers WHERE id=?',(uid,)).fetchone()
        if not row or row['error'] or json.loads(row['metadata']).get('readOnly',True) or row['protected']:
            raise Problem('Сервер защищён, недоступен или открыт только для чтения')
        last = self.db.execute('SELECT facts FROM snapshots WHERE server=? ORDER BY n DESC LIMIT 1',(uid,)).fetchone()
        facts = json.loads(last[0]) if last else {}
        if not any(u[0]=='nginx.service' and u[2]=='active' for u in facts.get('units',[])):
            raise Problem('Требуется активный системный Nginx')
        return row, facts

    def history(self, uid):
        return [dict(r) for r in self.db.execute('SELECT * FROM web_versions WHERE server=? ORDER BY id DESC LIMIT 100',(uid,))]

    def templates(self, data):
        if data:
            name=data.get('name','').strip()
            if not 0 < len(name) <= 80:
                raise Problem('Укажите имя шаблона')
            body={k:data.get(k,'') for k in ('kind','domain','target')}
            render(body)
            if body['kind']!='proxy':
                body['target']=''
            if body['kind']=='gzip':
                body['domain']=''
            with self.db:
                self.db.execute('INSERT INTO templates VALUES(?,?) ON CONFLICT(name) DO UPDATE SET body=excluded.body',(name,json.dumps(body)))
        return [dict(name=r[0],**json.loads(r[1])) for r in self.db.execute('SELECT * FROM templates ORDER BY name')]

    async def preview(self, data):
        ids=data.get('ids')
        if not isinstance(ids,list) or not 1<=len(ids)<=30 or len(set(ids))!=len(ids):
            raise Problem('Выберите от 1 до 30 серверов')
        revert=data.get('rollback')
        after=render(data) if not revert else None
        entries=[]
        for uid in ids:
            row,facts=self.eligible(uid)
            latest=self.db.execute("SELECT * FROM web_versions WHERE server=? AND status='applied' ORDER BY id DESC LIMIT 1",(uid,)).fetchone()
            before=latest['after'] if latest else None
            if revert:
                if len(ids)!=1 or not latest or latest['id']!=revert:
                    raise Problem('Откат доступен только для последней применённой версии')
                after=latest['before']
            domain=re.search(r'server_name ([^;]+);',after or '')
            if domain and (not before or domain[0] not in before) and any(s['domain']==domain[1] and s['port']==80 for s in facts.get('sites',[])):
                raise Problem('Этот домен уже обслуживается на порту 80')
            try:
                current=await read_current(self.get_server(row))
            except Exception:
                raise Problem('Нет доступа к конфигурации Nginx')
            if current!=before:
                raise Problem('Содержимое файла изменено вне панели. Перезапись запрещена.')
            diff=''.join(difflib.unified_diff((before or '').splitlines(True),(after or '').splitlines(True),'до','после'))
            entries.append(dict(id=uid,name=json.loads(row['metadata'])['name'],before=before,after=after,diff=diff))
        self.pending={k:v for k,v in self.pending.items() if v[0]>time.monotonic()}
        if len(self.pending)>=100:
            raise Problem('Слишком много черновиков')
        token=secrets.token_urlsafe(24)
        self.pending[token]=(time.monotonic()+300,entries,'rollback' if revert else 'apply')
        return dict(token=token,entries=entries)

    async def apply(self, data, actor):
        if data.get('confirm') is not True:
            raise Problem('Требуется подтверждение')
        plan=self.pending.pop(data.get('token'),None)
        if not plan or plan[0]<time.monotonic():
            raise Problem('Повторите предпросмотр')
        results=[]
        for entry in plan[1]:
            uid=entry['id']
            try:
                row,_=self.eligible(uid)
                if uid in self.busy:
                    raise Problem('Сервер занят')
            except Problem:
                results.append(dict(id=uid,status='blocked'))
                break
            self.busy.add(uid)
            try:
                with self.db:
                    version=self.db.execute("INSERT INTO web_versions(server,created,actor,before,after,status,operation) VALUES(?,?,?,?,?,'running',?)",
                        (uid,int(time.time()*1000),actor,entry['before'],entry['after'],plan[2])).lastrowid
                try:
                    status=await write_current(self.get_server(row),entry['before'],entry['after'])
                except Exception:
                    status='unknown'
                with self.db:
                    self.db.execute('UPDATE web_versions SET status=? WHERE id=?',(status,version))
                results.append(dict(id=uid,status=status))
            finally:
                self.busy.discard(uid)
            if status not in ('applied','unchanged'):
                break
            await self.refresh(row)
        return results
