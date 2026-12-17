"""Private newline-delimited RPC over inherited pipes. No listening socket."""
import asyncio
import json
import os
import re
import sqlite3
import sys
import time
import uuid

import asyncssh
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from probes import collect
from plans import Plans, Problem

os.umask(0o077)
db = sqlite3.connect(os.path.join(os.getenv('DATA_DIR', './data'), 'inventory.sqlite'))
db.row_factory = sqlite3.Row
db.executescript("""
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS servers(
 id TEXT PRIMARY KEY, host TEXT COLLATE NOCASE, port INTEGER, metadata TEXT,
 secret BLOB, checked INTEGER DEFAULT 0, error TEXT, UNIQUE(host,port));
CREATE TABLE IF NOT EXISTS snapshots(
 n INTEGER PRIMARY KEY, server TEXT REFERENCES servers(id) ON DELETE CASCADE,
 created INTEGER, facts TEXT);
CREATE INDEX IF NOT EXISTS by_server ON snapshots(server,n DESC);
""")
cipher = AESGCM(bytes.fromhex(os.environ['ENCRYPTION_KEY']))
slots = asyncio.Semaphore(5)
busy = set()


def is_panel(facts):
    return 'Панель Remnawave' in facts.get('services', []) or any(
        'remnawave/backend' in c[1].lower() or c[0].lower() in ('remnawave','remnawave-backend')
        for c in facts.get('containers', []))


if 'protected' not in [r[1] for r in db.execute('PRAGMA table_info(servers)')]:
    with db:
        db.execute('ALTER TABLE servers ADD COLUMN protected INTEGER NOT NULL DEFAULT 0')
        for row in db.execute('SELECT server,facts FROM snapshots'):
            if is_panel(json.loads(row['facts'])):
                db.execute('UPDATE servers SET protected=1 WHERE id=?',(row['server'],))



def now():
    return int(time.time() * 1000)


def metadata(data):
    if any(not isinstance(data.get(k, ''), str) or len(data.get(k, '')) > lim
           for k, lim in [('name', 120), ('group', 80), ('tags', 300)]):
        raise Problem('Проверьте длину названия, группы и тегов')
    if not data.get('name', '').strip():
        raise Problem('Укажите название')
    return dict({k: data.get(k, '').strip() for k in ('name', 'group', 'tags')},
                readOnly=data.get('readOnly') is not False)


def connection(row):
    secret = row['secret']
    return json.loads(cipher.decrypt(secret[:12], secret[12:], row['id'].encode()))


def save_snapshot(uid, facts):
    if is_panel(facts):
        db.execute('UPDATE servers SET protected=1 WHERE id=?',(uid,))
    db.execute('INSERT INTO snapshots(server,created,facts) VALUES(?,?,?)', (uid, now(), json.dumps(facts)))
    db.execute('DELETE FROM snapshots WHERE server=? AND n NOT IN (SELECT n FROM snapshots WHERE server=? ORDER BY n DESC LIMIT 48)', (uid, uid))


def listing():
    items = []
    for row in db.execute('SELECT * FROM servers ORDER BY rowid DESC'):
        last = db.execute('SELECT created,facts FROM snapshots WHERE server=? ORDER BY n DESC LIMIT 1', (row['id'],)).fetchone()
        meta=json.loads(row['metadata'])
        if row['protected']:
            meta['readOnly']=True
        items.append(dict(**meta, protected=bool(row['protected']), id=row['id'], host=row['host'], sshPort=row['port'],
                          checked=row['checked'], error=row['error'], facts=json.loads(last['facts']) if last else None,
                          captured=last['created'] if last else None))
    return items


async def inspect(server):
    try:
        async with slots:
            return await collect(server)
    except asyncssh.HostKeyNotVerifiable:
        raise Problem('Отпечаток SSH не совпадает. Подключение остановлено.')
    except asyncssh.PermissionDenied:
        raise Problem('Сервер отклонил вход по SSH.')
    except (ValueError, asyncssh.KeyImportError):
        raise Problem('Проверьте формат ключа и парольную фразу.')
    except (OSError, TimeoutError, asyncssh.Error) as exc:
        print('SSH error', type(exc).__name__, getattr(exc, 'errno', None), file=sys.stderr)
        raise Problem('Не удалось получить данные по SSH. Проверьте адрес, порт и права.')


async def refresh(row):
    uid = row['id']
    if uid in busy:
        raise Problem('Опрос уже выполняется')
    busy.add(uid)
    try:
        try:
            facts = await inspect(connection(row))
            error = None
        except Problem as e:
            error = str(e)
        with db:
            if db.execute('UPDATE servers SET checked=?,error=? WHERE id=?', (now(), error, uid)).rowcount and not error:
                save_snapshot(uid, facts)
    finally:
        busy.discard(uid)


plans=Plans(db,connection,refresh,busy)


async def dispatch(op, uid, data):
    if op=='templates':
        return plans.templates(data)
    if op=='preview':
        return await plans.preview(data)
    if op=='apply':
        return await plans.apply(data,'Администратор')
    if op=='versions':
        return plans.history(uid)
    if op == 'list':
        return listing()
    if op == 'add':
        meta = metadata(data)
        host = data['host'].strip().lower()
        port = int(data['sshPort'])
        if not (re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', host) and 0 < port < 65536
                and re.fullmatch(r'[a-zA-Z_][a-zA-Z0-9_-]{0,63}', data['login'])
                and re.fullmatch(r'SHA256:[a-zA-Z0-9+/]{43}', data['fingerprint'])
                and data['authType'] == 'password' and isinstance(data['credential'], str)
                and 0 < len(data['credential']) <= 20000 and 'passphrase' not in data
                and 'privateKey' not in data
                and not re.search(r'-----BEGIN [^-]*PRIVATE KEY-----|PuTTY-User-Key-File-', data['credential'], re.I)):
            raise Problem('Проверьте параметры подключения')
        if db.execute('SELECT 1 FROM servers WHERE host=? AND port=?', (host, port)).fetchone():
            raise Problem('Это подключение уже есть в реестре')
        server = {k: data.get(k, '') for k in ('login','authType','credential','fingerprint')}
        server.update(host=host, sshPort=port)
        facts = await inspect(server)
        uid = str(uuid.uuid4())
        nonce = os.urandom(12)
        secret = nonce + cipher.encrypt(nonce, json.dumps(server).encode(), uid.encode())
        with db:
            db.execute('INSERT INTO servers(id,host,port,metadata,secret,checked,error) VALUES(?,?,?,?,?,?,NULL)', (uid, host, port, json.dumps(meta), secret, now()))
            save_snapshot(uid, facts)
        return {'id': uid}
    row = db.execute('SELECT * FROM servers WHERE id=?', (uid,)).fetchone()
    if not row:
        raise Problem('Подключение не найдено')
    if op == 'refresh':
        await refresh(row)
    elif op == 'history':
        return [dict(created=r[0], facts=json.loads(r[1])) for r in db.execute(
            'SELECT created,facts FROM snapshots WHERE server=? ORDER BY n DESC LIMIT 48', (uid,))]
    elif op in ('edit','remove','install_connection') and (row['protected'] or uid in busy):
        raise Problem('Сервер панели защищён или выполняется операция')
    elif op == 'edit':
        with db:
            db.execute('UPDATE servers SET metadata=? WHERE id=?', (json.dumps(metadata(data)), uid))
    elif op == 'remove':
        with db:
            db.execute('DELETE FROM servers WHERE id=?', (uid,))
    elif op == 'install_connection':
        if json.loads(row['metadata']).get('readOnly', True):
            raise Problem('Подключение доступно только для чтения')
        return connection(row)
    else:
        raise Problem('Неизвестная операция')
    return {'ok': True}


async def poll():
    while True:
        due = list(db.execute('''SELECT * FROM servers WHERE checked < ?
            OR (error IS NULL AND (SELECT json_type(facts,'$.sites') FROM snapshots
            WHERE server=servers.id ORDER BY n DESC LIMIT 1) IS NULL)''', (now()-900000,)))
        await asyncio.gather(*(refresh(row) for row in due), return_exceptions=True)
        await asyncio.sleep(60)


async def respond(req):
    try:
        result = dict(data=await dispatch(req['op'], req.get('uid'), req.get('data') or {}))
    except Problem as e:
        result = dict(error=str(e))
    except (ValueError, KeyError, TypeError, AttributeError, sqlite3.IntegrityError):
        result = dict(error='Некорректные параметры или повторное подключение')
    except Exception as e:
        print(type(e).__name__, file=sys.stderr)
        result = dict(error='Ошибка инвентаризации')
    print(json.dumps(dict(seq=req['seq'], **result), ensure_ascii=False), flush=True)


async def main():
    tasks = {asyncio.create_task(poll())}
    while line := await asyncio.to_thread(sys.stdin.buffer.readline):
        task = asyncio.create_task(respond(json.loads(line)))
        tasks.add(task)
        task.add_done_callback(tasks.discard)


if __name__ == '__main__':
    asyncio.run(main())
