import { quote as q } from './shell.js';

const conf = '/etc/nginx/sites-available/node-router';
const enabledDir = '/etc/nginx/sites-enabled';
const link = enabledDir + '/node-router';
const defaultSite = enabledDir + '/default';
const backup = '/etc/nginx/node-router-default';
const base = '/var/www/node-router';

function config({ domain, mode, path }, root) {
  const ws = mode === 'websocket';
  const listen = ws ? '443 ssl http2' : '127.0.0.1:9000 ssl http2 proxy_protocol';
  const route = ws
    ? `location ${path} {
  if ($http_upgrade != websocket) { return 404; }
  proxy_pass http://127.0.0.1:9000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
 }`
    : `real_ip_header proxy_protocol;
 set_real_ip_from 127.0.0.1;`;
  return `server {
 listen 80;
 server_name ${domain};
 return 301 https://${domain}$request_uri;
}
server {
 listen ${listen};
 server_name ${domain};
 ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
 root ${root};
 index index.html;
 location / { try_files $uri $uri/ =404; }
 ${route}
}
`;
}

async function install({ data, state, run, check, stage, free, test, packages, atomic }, old) {
  const { mode, domain, token, template, path } = data;
  const ws = mode === 'websocket';
  if (!old || state.site?.mode !== mode) {
    await free(ws ? 443 : 9000);
    if (!(await test('command -v nginx'))) {
      await free(80);
      await free(443);
    }
  }
  const clean = `if test -d ${enabledDir}; then
  extra=$(find ${enabledDir} -mindepth 1 -maxdepth 1 ! -name default ! -name node-router -print -quit)
  test -z "$extra"
fi
if test -d /etc/nginx/conf.d; then
  extra=$(find /etc/nginx/conf.d -maxdepth 1 -name '*.conf' -print -quit)
  test -z "$extra"
fi`;
  await run(clean);
  await packages('nginx', 'certbot', 'python3-certbot-nginx', 'git');
  await run(clean);
  if (await test('test -L ' + defaultSite)) {
    await run(`file=$(readlink -f ${defaultSite})
test "$file" = /etc/nginx/sites-available/default
test ! -L ${backup}
test ! -e ${backup}
sum=$(md5sum "$file" | cut -d' ' -f1)
dpkg-query -W '-f=\${Conffiles}' nginx-common | grep -F "$file $sum" >/dev/null
mv -T ${defaultSite} ${backup}`);
    state.default = true;
  } else check(!(await test('test -e ' + defaultSite)));
  await stage('cert');
  await run(
    `certbot certonly --nginx -d ${q(domain)} --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring`,
  );
  await stage('files');
  const root = base + '/' + token;
  await run(`test ! -L ${base}
mkdir -p -m 755 ${base}
test "$(stat -c %u ${base})" = 0
unsafe=$(find ${base} -maxdepth 0 -perm /022 -print)
test -z "$unsafe"
chmod 755 ${base}
mkdir ${q(root)}`);
  if (ws) {
    await atomic(root + '/index.html', data.html, '644');
  } else {
    await run(`tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
git init -q
git fetch --depth=1 https://github.com/learning-zone/website-templates.git 7bf31e9646a6b5f51c2e55b2557787310436989f
git checkout -q FETCH_HEAD
export LC_ALL=C
choices=()
for item in *; do
  if [[ -d "$item" && ! -L "$item" && -f "$item/index.html" ]]; then choices+=("$item"); fi
done
count=\${#choices[@]}
test "$count" -gt 0
chosen="./\${choices[${Number(template)} % count]}"
links=$(find "$chosen" -type l -print -quit)
test -z "$links"
cp -R "$chosen/." ${q(root)}`);
  }
  await run(`find ${q(root)} -type d -exec chmod 755 {} +
find ${q(root)} -type f -exec chmod 644 {} +`);
  if (old) state.previousSite = [old, state.site];
  state.site = { domain, mode, path, template };
  await atomic(conf, config(data, root));
}

export async function configureSite(ctx) {
  const {
    data: { action },
    state,
    run,
    test,
    stage,
    check,
    atomic,
    read,
    owned,
    save,
  } = ctx;
  await stage('site');
  await owned(conf);
  const enabled = await test('test -L ' + link);
  if (enabled) check(state.site && (await run('readlink ' + link)).trim() === conf);
  else await run('test ! -e ' + link);
  const old = state[conf] ? await read(conf) : null;
  try {
    if (action === 'site') await install(ctx, old);
    else {
      check(old && state.site);
      if (action === 'restoreSite') {
        check(state.previousSite, 'noBackup');
        await atomic(conf, state.previousSite[0]);
        state.site = state.previousSite[1];
        delete state.previousSite;
      }
    }
    if (action === 'disableSite' || action === 'deleteSite') await run('rm -f ' + link);
    else if (!enabled) await run(`ln -s ${conf} ${link}`);
    await stage('reload');
    await run('nginx -t\nsystemctl reload nginx');
    if (action === 'deleteSite') {
      await run('rm ' + conf);
      delete state.site;
      delete state.previousSite;
    }
    await save(conf);
  } catch (error) {
    if (!enabled) await run(`if test -L ${link}; then rm ${link}; fi`);
    if (old) {
      await atomic(conf, old);
      if (enabled) await run(`if test ! -L ${link}; then ln -s ${conf} ${link}; fi`);
    } else {
      await run('rm -f ' + conf);
      if (state.default) await run(`if test -L ${backup}; then mv -T ${backup} ${defaultSite}; fi`);
    }
    await test('nginx -t && systemctl reload nginx');
    throw error;
  }
}
