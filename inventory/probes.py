"""Read-only Linux inventory. No input from the client is interpolated into commands."""
import asyncio
import re
import json
from pathlib import Path
from web_probe import DOMAIN, ENDPOINT
import asyncssh

COMMANDS = {
    'web': "python3 -IB - <<'NR_WEB'\n" + Path(__file__).with_name('web_probe.py').read_text() + "\nNR_WEB",
    'os': """sed -n 's/^PRETTY_NAME=//p' /etc/os-release | tr -d '"' | head -1""",
    'cpu': 'getconf _NPROCESSORS_ONLN',
    'ram': """awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo""",
    'disk': """df -Pk -l | awk 'NR>1 && $1 ~ /^\\/dev\\// {print $6,$2,$3}' | head -40""",
    'ports': """ss -ltnH | awk '{print $4}' | head -300""",
    'units': 'systemctl list-units --type=service --all --plain --no-legend --no-pager',
    'docker': """docker ps -a --format '{{.Names}} {{.Image}} {{.State}}'""",
    # Only emit recognised routing signals. Never collect environment files, URLs or keys.
    'routes': r"""
for f in /opt/node-router-remna/*/Caddyfile /etc/caddy/Caddyfile /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /opt/node-router-cdn/current/haproxy/haproxy.cfg /etc/haproxy/haproxy.cfg; do
  [ -f "$f" ] && [ -r "$f" ] || continue
  case "$f" in
    *Caddyfile) kind=Caddy ;;
    *haproxy.cfg) kind=HAProxy ;;
    *) kind=Nginx ;;
  esac
  awk -v k="$kind" '
    /^[[:space:]]*#/ {next}
    /header Upgrade websocket|proxy_set_header Upgrade .*upgrade/ {ws=1}
    /reverse_proxy 127[.]0[.]0[.]1:|proxy_pass http:\/\/127[.]0[.]0[.]1:/ {
      split($0,a,"127[.]0[.]0[.]1:"); port=int(a[2])
    }
    /listen .*443 .*ssl|^https:\/\/[^: ]+ *[{]/ {tls=1}
    /bind 127[.]0[.]0[.]1|listen 127[.]0[.]0[.]1:/ {localbind=1}
    /proxy_protocol/ {proxy=1}
    /req[.]ssl_sni/ {sni=1}
    $1=="use_backend" && $5=="req.ssl_sni" && $6=="-i" {domain[$2]=$7}
    $1=="backend" {backend=$2}
    k=="HAProxy" && $1=="server" && $2=="origin" && domain[backend] {
      print k,"sni",domain[backend],$3; found=1
    }
    END {
      if(ws && tls && port>0 && port<65536) print k,"ws",port
      if(localbind && proxy) print k,"fallback"
      if(sni && !found && k=="HAProxy") print k,"sni"
    }' "$f"
done
""",
}


class Pinned(asyncssh.SSHClient):
    def __init__(self, fingerprint):
        self.fingerprint = fingerprint

    def validate_host_public_key(self, host, addr, port, key):
        return key.get_fingerprint() == self.fingerprint


def parse(output):
    def lines(name):
        return (output.get(name) or '').splitlines()

    units = [p[:4] for line in lines('units') if len(p := line.split()) >= 4 and p[0].endswith('.service')]
    containers = [p for line in lines('docker') if len(p := line.split()) == 3]
    ports = sorted({int(p) for line in lines('ports') if (p := line.split(':')[-1]).isdigit() and len(p) <= 5})
    disks = [p for line in lines('disk') if len(p := line.split()) == 3 and all(v.isdigit() for v in p[1:])]
    running = ' '.join([p[0] for p in units if p[2] == 'active'] +
                       [' '.join(p[:2]) for p in containers if p[2] == 'running']).lower()
    services = [s for s in ('Nginx', 'Caddy', 'HAProxy', 'Docker', 'Remnanode', 'Xray')
                if s.lower() in running or (s == 'Remnanode' and 'remnawave/node' in running)]
    if any('remnawave/backend' in p[1].lower() or p[0].lower() in ('remnawave','remnawave-backend') for p in containers):
        services.append('Панель Remnawave')
    for name in ('Apache','Traefik'):
        if name.lower() in running or (name=='Apache' and 'httpd' in running):
            services.append(name)
    try:
        web = json.loads(output.get('web') or '{}')
        sites = []
        for file in web.get('files', []):
            for item in file['sites']:
                for domain in item['domains']:
                    if DOMAIN.fullmatch(domain) and type(item['port']) is int and 0 < item['port'] <= 65535:
                        sites.append(dict(domain=domain, kind=file['kind'], source=file['source'],
                                          port=item['port'], tls=item['tls'], local=item['local'],
                                          rules=item['rules'], sha=file['sha']))
        installed = sorted(set(web.get('installed', [])) | {s['kind'] for s in sites} |
                           set(services).intersection(['Caddy','Nginx','HAProxy','Apache','Traefik']))
    except (ValueError,KeyError,TypeError,AttributeError):
        sites, installed = [], []
        output['web'] = None
    signals = []
    for line in sorted(set(lines('routes')))[:100]:
        if re.fullmatch(r'(Caddy|Nginx) (ws [0-9]{1,5}|fallback)|HAProxy sni(?: [a-zA-Z0-9.-]{1,253} [a-zA-Z0-9.-]{1,253}:[0-9]{1,5})?', line):
            signals.append(line)
    return dict(os=output.get('os'), cpu=output.get('cpu'), ram=output.get('ram'),
                disks=disks, ports=ports, units=units, containers=containers,
                services=services, sites=sites, installed=installed, signals=sorted(signals),
                unavailable=[k for k in COMMANDS if output.get(k) is None])


def connect(server):
    key = server['authType'] == 'key'
    keys = [asyncssh.import_private_key(server['credential'], server.get('passphrase') or None)] if key else []
    return asyncssh.connect(
            server['host'], server['sshPort'], username=server['login'], config=None,
            client_factory=lambda: Pinned(server['fingerprint']), known_hosts=([], [], []),
            agent_path=None, client_keys=keys or None, password=None if key else server['credential'],
            server_host_key_algs=['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384',
                                  'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'],
            connect_timeout=10, login_timeout=10, encoding=None,
        )


async def collect(server):
    async with asyncio.timeout(30):
        async with connect(server) as conn:
            async def probe(cmd):
                try:
                    async with asyncio.timeout(8):
                        async with conn.create_process(cmd, stderr=asyncssh.DEVNULL) as proc:
                            data = bytearray()
                            while chunk := await proc.stdout.read(8192):
                                data.extend(chunk)
                                if len(data) > 65536:
                                    return None
                            await proc.wait_closed()
                            if proc.exit_status == 0:
                                return data.decode(errors='replace').strip()
                except (TimeoutError, asyncssh.Error, OSError):
                    return None
            results = await asyncio.gather(*(probe(c) for c in COMMANDS.values()))
            if not any(results):
                raise OSError('no inventory')
            facts = parse(dict(zip(COMMANDS, results)))
    async def resolve(name):
        try:
            async with asyncio.timeout(3):
                return {r[4][0] for r in await asyncio.get_running_loop().getaddrinfo(name, None)}
        except (OSError, TimeoutError):
            return set()
    domains = list(dict.fromkeys(s['domain'] for s in facts['sites']))[:40]
    addresses = await asyncio.gather(*(resolve(n) for n in [server['host'], *domains]))
    for site in facts['sites']:
        ips = addresses[domains.index(site['domain'])+1] if site['domain'] in domains else set()
        site['dns'] = bool(ips & addresses[0]) if ips and addresses[0] else None
    return facts
