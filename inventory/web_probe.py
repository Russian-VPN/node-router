"""Run via python3 -IB on the host. Emit allowlisted facts only, never file contents."""
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess

DOMAIN = re.compile(r'(?=.{1,253}$)(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}$', re.I)
ENDPOINT = re.compile(r'[A-Za-z0-9_.-]{1,253}(?::[0-9]{1,5})?$')


def path_label(value):
    if value in ('/', '*', '/*', ''):
        return '/'
    if re.fullmatch(r'/(api|assets|static|docs|health|ws|sub|cabinet|auth|admin|web)(/\*?|\*)?', value):
        return value
    return 'Отдельный путь'


def parse_config(text, kind):
    result = []
    depth = 0
    site = None
    route = '/'
    def emit(action, target=''):
        if site is not None:
            rule = dict(path=route, action=action, target=target)
            if rule not in site['rules']:
                site['rules'].append(rule)
    for raw in text.splitlines():
        line = raw.split('#', 1)[0].strip().rstrip(';')
        if not line:
            continue
        words = line.split()
        key = words[0]
        if depth == 0 and line.endswith('{'):
            site = dict(domains=[], rules=[], port=443 if kind=='Caddy' else 80, local=False, tls=kind=='Caddy')
            route = '/'
            if kind == 'Caddy':
                for token in line[:-1].replace(',', ' ').split():
                    if token.startswith('http://'):
                        site.update(port=80,tls=False)
                    addr = token.split('://')[-1].split(':')
                    if DOMAIN.fullmatch(addr[0]):
                        site['domains'].append(addr[0].lower())
                    if len(addr)==2 and addr[1].isdigit():
                        site['port']=int(addr[1])
        if site is not None:
            if key=='server_name':
                site['domains'] += [v.lower() for v in words[1:] if DOMAIN.fullmatch(v)]
            elif key=='listen' and len(words)>1:
                port = words[1].split(':')[-1]
                if port.isdigit() and ('ssl' in words or not site['tls']):
                    site.update(port=int(port), tls='ssl' in words, local=words[1].startswith(('127.', '[::1]')))
            elif key=='bind' and '127.0.0.1' in words:
                site['local']=True
            elif key in ('location','handle','handle_path') and line.endswith('{'):
                route=path_label(words[-2] if len(words)>2 else '/')
            elif key in ('reverse_proxy','proxy_pass','php_fastcgi','fastcgi_pass'):
                for token in words[1:]:
                    addr = re.sub('^https?://','',token).split('/')[0]
                    if ENDPOINT.fullmatch(addr):
                        emit('FastCGI' if 'fastcgi' in key else 'Прокси', addr)
            elif key in ('root','file_server','alias'):
                emit('Сайт')
            elif key in ('return','redir') and 'https://' in line:
                emit('Переход на HTTPS')
        depth += line.count('{') - line.count('}')
        if depth <= 1:
            route='/'
        if depth <= 0:
            depth=0
            if site and site['domains'] and 0 < site['port'] <= 65535:
                result.append(site)
            site=None
    return result


def discover():
    paths = {}
    for pattern,kind in [('/etc/nginx/sites-enabled/*','Nginx'),('/etc/nginx/conf.d/*.conf','Nginx'),
                         ('/etc/caddy/Caddyfile','Caddy'),('/opt/node-router-remna/*/Caddyfile','Caddy'),
                         ('/opt/node-router-cdn/current/caddy/Caddyfile','Caddy')]:
        for f in glob.glob(pattern):
            paths[f]=(kind,'Хост')
    installed=[k for k,cmd in [('Nginx','nginx'),('Caddy','caddy'),('Apache','apache2'),('HAProxy','haproxy'),('Traefik','traefik')] if shutil.which(cmd)]
    if shutil.which('docker'):
        try:
            ids=subprocess.check_output(['docker','ps','--format','{{.ID}} {{.Image}}'],timeout=2,text=True)
            for record in ids.splitlines()[:60]:
                cid, image=record.split(' ',1)
                if not re.fullmatch('[a-f0-9]+',cid) or not re.search('nginx|caddy',image,re.I):
                    continue
                mounts=subprocess.check_output(['docker','inspect','--format','{{json .Mounts}}',cid],timeout=2,text=True)
                for m in json.loads(mounts):
                    dest=m['Destination'].rstrip('/')
                    src=m['Source']
                    if dest in ('/etc/caddy','/etc/caddy/Caddyfile'):
                        paths[os.path.join(src,'Caddyfile') if dest=='/etc/caddy' else src]=('Caddy','Docker')
                    if dest=='/etc/nginx/conf.d':
                        for f in glob.glob(src+'/*.conf'):
                            paths[f]=('Nginx','Docker')
                    elif dest.startswith('/etc/nginx/conf.d/') and dest.endswith('.conf'):
                        paths[src]=('Nginx','Docker')
        except (OSError,ValueError,subprocess.SubprocessError):
            pass
    files=[]
    for filename,(kind,source) in list(paths.items())[:60]:
        try:
            if not os.path.isfile(filename) or os.path.getsize(filename)>512000:
                continue
            with open(filename,'rb') as file:
                data=file.read(512001)
            sites=parse_config(data.decode(errors='replace'),kind)
            files.append(dict(kind=kind,source=source,sha=hashlib.sha256(data).hexdigest(),sites=sites))
        except OSError:
            continue
    return dict(installed=installed,files=files)


if __name__ == '__main__':
    print(json.dumps(discover(), ensure_ascii=False))
