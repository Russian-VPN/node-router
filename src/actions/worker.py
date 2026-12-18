"""Run via pinned SSH, with the request prefixed as a JSON literal by the panel."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

os.environ.update(PATH='/usr/sbin:/usr/bin:/sbin:/bin', DEBIAN_FRONTEND='noninteractive')
os.umask(0o077)
os.chdir('/')
ROOT = Path('/opt/remnanode')
STATE = Path('/var/lib/node-router')
ENV = ROOT / 'node.env'
COMPOSE = ROOT / 'compose.yaml'
ACTION = request['action']
PORT = request['port']
PANEL = request['panel']
SSH = request['ssh']
RULES = Path('/etc/node-router-guard.nft')
GUARD = Path('/etc/systemd/system/node-router-guard.service')


def stage(name):
    # Check cancellation only between operations, never interrupt apt or a file swap.
    if name in ('packages','compose','system','site','files','cert','reload','start','guard'):
        flag = STATE / ('cancel-' + request['token'])
        if flag.is_file():
            flag.unlink()
            print('cancelled', flush=True)
            raise SystemExit(3)
    print(name, flush=True)


def check(ok, message='conflict'):
    if not ok:
        stage(message)
        raise SystemExit(2)


def run(*args, capture=False, optional=False, cwd='/'):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                            text=True, cwd=cwd)
    if not optional:
        result.check_returncode()
    return result.stdout.strip() if capture else result.returncode == 0


def packages(*names):
    stage('packages')
    run('apt-get', 'update')
    run('apt-get', 'install', '-y', *names)


def atomic(path, content, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(content.encode())
        os.fchmod(tmp.fileno(), mode)
    os.replace(tmp.name, path)


def digest(path):
    check(not path.is_symlink())
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def owned(path):
    check(digest(path) == state.get(str(path)))


def save(*paths):
    for path in paths:
        state[str(path)] = digest(path)
    atomic(record, json.dumps(state))


def free(port):
    check(not run('ss','-ltnH',f'sport = :{port}',capture=True), 'occupied')


def compose(*args, capture=False):
    return run('docker','compose','-p','nr-managed','-f',str(COMPOSE),*args,cwd=ROOT,capture=capture)


def node():
    stage('compose')
    owned(COMPOSE)
    owned(ENV)
    check(not ROOT.is_symlink() and not (ROOT/'.env').exists())
    run('docker','compose','version')
    run('docker','info')
    if ACTION == 'create':
        check(not state.get('port') and (not ROOT.exists() or not any(ROOT.iterdir())))
        check(not run('docker','ps','-a','--filter','label=com.docker.compose.project=nr-managed','-q',capture=True))
        check(not run('docker','ps','-a','--filter','ancestor=remnawave/node:latest','-q',capture=True))
        free(PORT)
        ROOT.mkdir(exist_ok=True)
        check(ROOT.stat().st_uid == 0 and ROOT.stat().st_mode & 0o022 == 0)
        (ROOT/'logs').mkdir(exist_ok=True)
        atomic(ENV, f"NODE_PORT={PORT}\nSECRET_KEY={request['secret']}\n")
        atomic(COMPOSE, """services:
  remnanode:
    image: remnawave/node:latest
    network_mode: host
    restart: unless-stopped
    env_file: node.env
    logging:
      driver: json-file
      options: { max-size: '20m', max-file: '3' }
    ulimits:
      nofile: { soft: 1048576, hard: 1048576 }
    volumes:
      - ./logs:/var/log/remnanode
""")
        try:
            compose('config','--quiet')
        except Exception:
            ENV.unlink()
            COMPOSE.unlink()
            raise
        state['port'] = PORT
        save(COMPOSE, ENV)
        return
    check(state.get('port') and COMPOSE.exists() and ENV.exists())
    running = bool(compose('ps','-q','--status','running',capture=True))
    if ACTION in ('port','key'):
        check(not running,'stopfirst')
        lines = ENV.read_text().splitlines()
        if ACTION == 'port':
            free(PORT)
            lines[0] = f'NODE_PORT={PORT}'
            state['port'] = PORT
        else:
            lines[1] = 'SECRET_KEY=' + request['secret']
        atomic(ENV, '\n'.join(lines)+'\n')
        save(ENV)
    elif ACTION == 'stop':
        compose('stop','remnanode')
        check(not compose('ps','-q','--status','running',capture=True))
    else:
        stage('guard')
        owned(RULES)
        owned(GUARD)
        check(GUARD.is_file() and run('systemctl','is-enabled','--quiet','node-router-guard.service',optional=True),'guard')
        check(RULES.is_file() and state.get('guard') == [PANEL, state['port']], 'guard')
        check(run('nft','list','table','inet','nr_guard',capture=True)==state['activeRules'],'guard')
        if ACTION == 'start':
            check(not running)
        else:
            check(running)
        if not running:
            free(state['port'])
        stage('start')
        compose('up','-d','--force-recreate','remnanode')
        for _ in range(30):
            if compose('ps','-q','--status','running',capture=True) and run(
                    'ss','-ltnH',f"sport = :{state['port']}",capture=True):
                return
            time.sleep(1)
        check(False,'noport')


def network():
    # Only our own nftables table. Never flush unrelated rules or change UFW.
    stage('guard')
    port = state.get('port')
    check(port and port != SSH and PANEL, 'guard')
    owned(RULES)
    owned(GUARD)
    if not shutil.which('nft'):
        packages('nftables')
    old = run('nft','list','table','inet','nr_guard',capture=True,optional=True)
    check(old == state.get('activeRules',''))
    previous = STATE/'previous.nft'
    if ACTION == 'restoreFirewall':
        check(previous.exists() and previous.read_text(), 'noBackup')
        content = previous.read_text()
        check(f'tcp dport {port} drop' in content or not compose('ps','-q','--status','running',capture=True))
    else:
        content = f"""table inet nr_guard
delete table inet nr_guard
table inet nr_guard {{
 chain input {{
  type filter hook input priority -12; policy accept;
  ip saddr {PANEL} tcp dport {port} accept
  tcp dport {port} drop
 }}
}}
"""
    pending = STATE/'pending.nft'
    atomic(pending,content)
    run('nft','-c','-f',str(pending))
    backup = STATE/'undo.nft'
    atomic(backup,RULES.read_text() if RULES.exists() else 'table inet nr_guard\ndelete table inet nr_guard\n')
    atomic(STATE/'token',request['token'])
    run('systemd-run','--unit=nr-guard-undo','--on-active=120s','--collect',
        '/usr/sbin/nft','-f',str(backup))
    run('nft','-f',str(pending))


def confirm():
    check((STATE/'token').read_text()==request['token'])
    run('systemctl','is-active','--quiet','nr-guard-undo.timer')
    content = (STATE/'pending.nft').read_text()
    check(f"tcp dport {state['port']} drop" in content or not compose('ps','-q','--status','running',capture=True))
    active = run('nft','list','table','inet','nr_guard',capture=True)
    check(content.split('ip saddr ')[1].split()[0] in active)
    owned(RULES)
    owned(GUARD)
    atomic(STATE/'previous.nft', RULES.read_text() if RULES.exists() else '')
    atomic(RULES,content)
    atomic(GUARD, """[Unit]
After=nftables.service ufw.service
Before=docker.service
[Service]
Type=oneshot
ExecStart=/usr/sbin/nft -f /etc/node-router-guard.nft
[Install]
WantedBy=multi-user.target
""",0o644)
    run('systemctl','daemon-reload')
    run('systemctl','enable','node-router-guard.service')
    run('systemctl','stop','nr-guard-undo.timer')
    state['guard'] = [content.split('ip saddr ')[1].split()[0],state['port']]
    state['activeRules'] = active
    save(GUARD,RULES)


def system():
    stage('system')
    if ACTION == 'docker':
        if not shutil.which('docker'):
            packages('docker.io')
        if not run('docker','compose','version',optional=True):
            packages('docker-compose-v2')
        run('systemctl','enable','--now','docker')
        run('docker','compose','version')
        run('docker','info')
        return
    if ACTION in ('bbr','undoBbr'):
        path = Path('/etc/sysctl.d/90-node-router-tcp.conf')
        owned(path)
        current = run('sysctl','-n','net.ipv4.tcp_congestion_control',capture=True)
        if ACTION == 'bbr':
            check(current!='bbr' and not path.exists())
            run('modprobe','tcp_bbr',optional=True)
            check('bbr' in run('sysctl','-n','net.ipv4.tcp_available_congestion_control',capture=True).split())
            state['beforeTcp'] = current
            target = 'bbr'
        else:
            check(current=='bbr' and path.exists() and state.get('beforeTcp'))
            target = state.pop('beforeTcp')
        run('sysctl','-w','net.ipv4.tcp_congestion_control='+target)
        if ACTION=='bbr':
            atomic(path,'net.ipv4.tcp_congestion_control = bbr\n')
        else:
            path.unlink()
        save(path)
        return
    logs = ACTION in ('rotate','undoRotate')
    if logs:
        check(state.get('port') and (ROOT/'logs').is_dir())
        if not shutil.which('logrotate'):
            packages('logrotate')
        path = Path('/etc/logrotate.d/node-router')
        content = f"""/opt/remnanode/logs/*.log {{
    daily
    rotate {request['keep']}
    compress
    missingok
    notifempty
    copytruncate
}}
"""
    else:
        if not shutil.which('fail2ban-client'):
            packages('fail2ban')
        path = Path('/etc/fail2ban/jail.d/node-router.local')
        content = f"""[sshd]
enabled = true
port = {SSH}
backend = systemd
maxretry = {request['attempts']}
findtime = 600
bantime = 3600
"""
    owned(path)
    old = path.read_text() if path.exists() else None
    if not logs:
        # A separate systemd timer repairs our SSH jail if a new login fails.
        restore = STATE/'restore-jail'
        backup = STATE/'previous-jail'
        if old is not None:
            atomic(backup,old)
        undo = f'/bin/cp {backup} {path}' if old is not None else f'/bin/rm -f {path}'
        atomic(restore,'#!/bin/sh\n'+undo+'\n/usr/bin/fail2ban-client reload\n',0o700)
        run('systemd-run','--unit=nr-jail-undo','--on-active=120s','--collect','/bin/sh',str(restore))
        atomic(STATE/'jail-token',request['token'])
    if ACTION.startswith('undo'):
        check(old,'noBackup')
        path.unlink()
    else:
        atomic(path,content,0o644)
    try:
        if logs:
            run('logrotate','-d','/etc/logrotate.conf')
        else:
            run('fail2ban-client','-t')
            run('systemctl','enable','--now','fail2ban')
            run('fail2ban-client','reload')
    except Exception:
        if old is None:
            path.unlink(missing_ok=True)
        else:
            atomic(path,old,0o644)
        raise
    if logs:
        save(path)


def site():
    stage('site')
    conf = Path('/etc/nginx/sites-available/node-router')
    link = Path('/etc/nginx/sites-enabled/node-router')
    owned(conf)
    check(not link.is_symlink() or (link.readlink()==conf and state.get('site')))
    check(link.is_symlink() or not link.exists())
    old = conf.read_text() if conf.exists() else None
    enabled = link.is_symlink()
    default = link.parent/'default'
    try:
        if ACTION == 'site':
            domain = request['domain']
            ws = request['mode']=='websocket'
            if not old or state.get('site',{}).get('mode')!=request['mode']:
                free(443 if ws else 9000)
                if not shutil.which('nginx'):
                    free(80)
                    free(443)
            if link.parent.exists():
                check(all(item in (default,link) for item in link.parent.iterdir()))
            check(not any(Path('/etc/nginx/conf.d').glob('*.conf')))
            packages('nginx','certbot','python3-certbot-nginx','git')
            check(all(item in (default,link) for item in link.parent.iterdir()))
            if default.is_symlink():
                check(default.resolve()==Path('/etc/nginx/sites-available/default'))
                check(not (default.parent.parent/'node-router-default').is_symlink())
                check(not (default.parent.parent/'node-router-default').exists())
                checksums = run('dpkg-query','-W','-f=${Conffiles}','nginx-common',capture=True)
                check(str(default.resolve())+' '+hashlib.md5(default.read_bytes()).hexdigest() in checksums)
                default.rename(default.parent.parent/'node-router-default')
                state['default']=True
            elif default.exists():
                check(False)
            stage('cert')
            run('certbot','certonly','--nginx','-d',domain,'--non-interactive',
                '--agree-tos','--register-unsafely-without-email','--keep-until-expiring')
            stage('files')
            base = Path('/var/www/node-router')
            check(not base.is_symlink())
            base.mkdir(mode=0o755,exist_ok=True)
            check(base.stat().st_uid == 0 and base.stat().st_mode & 0o022 == 0)
            base.chmod(0o755)
            root = base/request['token']
            if ws:
                root.mkdir()
                atomic(root/'index.html',request['html'],0o644)
            else:
                with tempfile.TemporaryDirectory() as temp:
                    run('git','init','-q',temp)
                    run('git','fetch','--depth=1','https://github.com/learning-zone/website-templates.git',
                        '7bf31e9646a6b5f51c2e55b2557787310436989f',cwd=temp)
                    run('git','checkout','-q','FETCH_HEAD',cwd=temp)
                    choices = sorted(d for d in Path(temp).iterdir() if not d.name.startswith('.')
                                     and d.is_dir() and not d.is_symlink() and (d/'index.html').is_file())
                    check(choices)
                    chosen = choices[request['template'] % len(choices)]
                    check(not any(p.is_symlink() for p in chosen.rglob('*')))
                    shutil.copytree(chosen,root)
            for file in [root,*root.rglob('*')]:
                file.chmod(0o755 if file.is_dir() else 0o644)
            listen = '443 ssl http2' if ws else '127.0.0.1:9000 ssl http2 proxy_protocol'
            route = """real_ip_header proxy_protocol;
 set_real_ip_from 127.0.0.1;"""
            if ws:
                route = f"""location {request['path']} {{
  if ($http_upgrade != websocket) {{ return 404; }}
  proxy_pass http://127.0.0.1:9000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
 }}"""
            content = f"""server {{
 listen 80;
 server_name {domain};
 return 301 https://{domain}$request_uri;
}}
server {{
 listen {listen};
 server_name {domain};
 ssl_certificate /etc/letsencrypt/live/{domain}/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/{domain}/privkey.pem;
 root {root};
 index index.html;
 location / {{ try_files $uri $uri/ =404; }}
 {route}
}}
"""
            if old:
                state['previousSite'] = [old,state['site']]
            state['site'] = {k:request[k] for k in ('domain','mode','path','template')}
            atomic(conf,content)
        else:
            check(old and state.get('site'))
            if ACTION=='restoreSite':
                check(state.get('previousSite'),'noBackup')
                content,previous=state.pop('previousSite')
                atomic(conf,content)
                state['site']=previous
        if ACTION in ('disableSite','deleteSite'):
            link.unlink(missing_ok=True)
        elif not enabled:
            link.symlink_to(conf)
        stage('reload')
        run('nginx','-t')
        run('systemctl','reload','nginx')
        if ACTION=='deleteSite':
            conf.unlink()
            state.pop('site')
            state.pop('previousSite',None)
        save(conf)
    except (Exception,SystemExit):
        if not enabled and link.is_symlink():
            link.unlink()
        if old:
            atomic(conf,old)
            if enabled and not link.exists():
                link.symlink_to(conf)
        elif conf.exists():
            conf.unlink()
        backup=default.parent.parent/'node-router-default'
        if state.get('default') and not old and backup.is_symlink():
            backup.rename(default)
        if shutil.which('nginx') and run('nginx','-t',optional=True):
            run('systemctl','reload','nginx',optional=True)
        raise


stage('preflight')
check(os.getuid()==0 and 'Ubuntu 24.04' in Path('/etc/os-release').read_text(),'ubuntu')
STATE.mkdir(mode=0o700,exist_ok=True)
check(not STATE.is_symlink() and STATE.stat().st_uid==0 and STATE.stat().st_mode & 0o077==0)
lock=(STATE/'lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
record=STATE/'managed.json'
state=json.loads(record.read_text()) if record.exists() else {}
if state:
    check(state.get('owner')==request['owner'])
else:
    state['owner']=request['owner']
if ACTION=='confirmJail':
    check((STATE/'jail-token').read_text()==request['token'])
    run('systemctl','is-active','--quiet','nr-jail-undo.timer')
    run('systemctl','stop','nr-jail-undo.timer')
    save(Path('/etc/fail2ban/jail.d/node-router.local'))
elif ACTION=='confirm':
    confirm()
else:
    for timer in ('nr-guard-undo.timer','nr-jail-undo.timer'):
        check(not run('systemctl','is-active','--quiet',timer,optional=True))
    if ACTION in ('create','port','key','start','stop','restart'):
        node()
    elif ACTION in ('firewall','restoreFirewall'):
        network()
    elif ACTION in ('site','disableSite','enableSite','restoreSite','deleteSite'):
        site()
    else:
        system()
stage('done')
