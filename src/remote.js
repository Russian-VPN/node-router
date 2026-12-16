import { timingSafeEqual } from 'node:crypto';
import { isIPv4 } from 'node:net';
import ssh2 from 'ssh2';
import { box } from './store.js';
import { hfToken } from './providers.js';

const { Client, utils } = ssh2;
export function remoteKeys() {
  const access = utils.generateKeyPairSync('ed25519');
  const host = utils.generateKeyPairSync('ed25519');
  return {
    publicKey: access.public, privateKey: box.seal(access.private),
    hostKey: box.seal(host.private), hostPublic: host.public.split(' ')[1],
  };
}

export function userData(deployment) {
  const host = Buffer.from(box.open(deployment.keys.hostKey)).toString('base64');
  return Buffer.from(`#cloud-config
users:
  - default
  - name: panel
    shell: /bin/bash
    lock_passwd: true
    sudo: 'ALL=(ALL) NOPASSWD:ALL'
    ssh_authorized_keys:
      - ${deployment.keys.publicKey.trim()}
ssh_pwauth: false
write_files:
  - path: /etc/ssh/panel_host_ed25519_key
    permissions: '0600'
    encoding: b64
    content: ${host}
  - path: /etc/ssh/sshd_config.d/00-panel-host.conf
    permissions: '0644'
    content: |
      HostKey /etc/ssh/panel_host_ed25519_key
  - path: /usr/local/sbin/panel-bootstrap
    permissions: '0755'
    content: |
      #!/bin/bash
      set -euo pipefail
      trap 'touch /var/lib/panel-bootstrap-failed' ERR
      export DEBIAN_FRONTEND=noninteractive
      apt-get -o Acquire::Retries=3 update
      apt-get -o Acquire::Retries=3 install -y ca-certificates curl zstd pciutils
      if ! nvidia-smi >/dev/null 2>&1; then
        if test -x /opt/nvidia/install.sh; then
          apt-get install -y dkms
          /opt/nvidia/install.sh
        else
          apt-get install -y ubuntu-drivers-common
          ubuntu-drivers install --gpgpu
        fi
        touch /var/lib/panel-reboot
      fi
      curl -fsSL --retry 3 --connect-timeout 15 https://ollama.com/install.sh -o /run/panel-ollama-install.sh
      sh /run/panel-ollama-install.sh
      mkdir -p /etc/systemd/system/ollama.service.d
      printf '[Service]\\nEnvironment="OLLAMA_HOST=127.0.0.1:11434"\\nEnvironment="OLLAMA_CONTEXT_LENGTH=8192"\\nEnvironment="OLLAMA_NO_CLOUD=1"\\n' > /etc/systemd/system/ollama.service.d/panel.conf
      systemctl daemon-reload
      systemctl enable --now ollama
      systemctl restart ollama
      touch /var/lib/panel-bootstrap-ready
runcmd:
  - [systemctl, restart, ssh.service]
  - [/usr/local/sbin/panel-bootstrap]
  - [bash, -c, 'if test -f /var/lib/panel-reboot; then rm /var/lib/panel-reboot; shutdown -r +1; fi']
`).toString('base64');
}

export function cdnUserData(deployment) {
  const data = Buffer.from(userData(deployment), 'base64').toString('utf8');
  const start = data.indexOf('  - path: /usr/local/sbin/panel-bootstrap');
  return Buffer.from(data.slice(0, start) + `runcmd:\n  - [systemctl, restart, ssh.service]\n`).toString('base64');
}

export function connect(deployment) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.on('error', reject);
    client.once('close', () => reject(new Error('SSH-соединение закрыто до авторизации')));
    client.once('ready', () => resolve(client));
    const expected = Buffer.from(deployment.keys.hostPublic, 'base64');
    if (!isIPv4(deployment.ip) || deployment.ip === '0.0.0.0') return reject(new Error('IPv4 ещё не назначен'));
    client.connect({
      host: deployment.ip, username: 'panel', privateKey: box.open(deployment.keys.privateKey),
      readyTimeout: 9000, keepaliveInterval: 15000, keepaliveCountMax: 3,
      algorithms: { serverHostKey: ['ssh-ed25519'] },
      hostVerifier: actual => actual.length === expected.length && timingSafeEqual(actual, expected),
    });
  });
}

export function exec(client, command, input, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stream;
    let settled = false;
    const timeout = setTimeout(() => {
      settled = true;
      stream?.close();
      reject(new Error('Истекло время ожидания SSH-команды'));
    }, timeoutMs);
    client.exec(command, (error, channel) => {
      if (settled) { channel?.close(); return; }
      if (error) { clearTimeout(timeout); reject(error); return; }
      stream = channel;
      let stdout = '';
      let stderr = '';
      channel.setEncoding('utf8');
      channel.stderr.setEncoding('utf8');
      channel.on('data', data => { stdout = (stdout + data).slice(-24000); });
      channel.stderr.on('data', data => { stderr = (stderr + data).slice(-12000); });
      channel.on('error', error => { clearTimeout(timeout); reject(error); });
      channel.on('close', code => {
        clearTimeout(timeout);
        resolve({ code, stdout, output: [stdout, stderr].filter(Boolean).join('\n').slice(-24000) });
      });
      channel.end(input);
    });
  });
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
export function modelScript(model, directory = '/var/lib/panel-model') {
  const lines = ['#!/bin/bash', 'set -euo pipefail', 'umask 077',
    // A transient systemd service running as root may not inherit HOME.
    `export HOME=${quote(directory)}`,
    'export OLLAMA_HOST=http://127.0.0.1:11434', `cd ${quote(directory)}`,
    'trap \'rm -f download.conf weights.gguf Modelfile install.sh\' EXIT', 'echo "Preparing model"'];
  if (model.source === 'ollama') {
    const source = model.baseName || model.name;
    lines.push(`for attempt in 1 2 3; do\n  if ollama pull ${quote(source)}; then break; fi\n  if [ "$attempt" -eq 3 ]; then exit 1; fi\n  sleep 15\ndone`);
    if (model.context) {
      lines.push(`printf '%s\\n' ${quote(`FROM ${source}`)} ${quote(`PARAMETER num_ctx ${model.context.tokens}`)} > Modelfile`,
        `ollama create ${quote(model.name)} -f Modelfile`);
    }
  } else {
    if (model.useToken) {
      const token = hfToken();
      if (!/^hf_[a-zA-Z0-9]+$/.test(token)) throw new Error('Требуется действующий токен Hugging Face');
      lines.push(`printf '%s\\n' ${quote(`header = "Authorization: Bearer ${token}"`)} >download.conf`);
    }
    lines.push(`curl -fLsS --retry 3 --proto '=https' --proto-redir '=https' ${model.useToken ? '--config download.conf' : ''} ${quote(model.url)} -o weights.gguf`, 'rm -f download.conf');
    if (model.sha256) lines.push(`printf '%s  weights.gguf\\n' ${quote(model.sha256)} | sha256sum -c -`);
    lines.push('printf "FROM ./weights.gguf\\n" > Modelfile');
    if (model.context) lines.push(`printf '%s\\n' ${quote(`PARAMETER num_ctx ${model.context.tokens}`)} >> Modelfile`);
    lines.push(`ollama create ${quote(model.name)} -f Modelfile`);
  }
  lines.push(`touch ${quote(`${directory}/ready`)}`);
  return lines.join('\n') + '\n';
}

export async function switchRemoteModel(deployment, timeoutSeconds) {
  const { id, model } = deployment.modelChange;
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid model change ID');
  const directory = `/var/lib/panel-model/${id}`;
  const unit = `panel-model-${id}`;
  const client = await connect(deployment);
  try {
    const probe = await exec(client, `sudo bash -c '
      if test -f ${directory}/ready; then echo ready;
      elif systemctl is-failed --quiet ${unit}; then echo failed; journalctl -u ${unit} -n 20 --no-pager -o cat | tail -c 4000;
      elif case "$(systemctl show -p ActiveState --value ${unit})" in active|activating) true;; *) false;; esac; then echo pulling;
      else echo install; fi'`);
    if (probe.code !== 0) throw new Error('Не удалось проверить статус установки модели');
    const [state, ...details] = probe.stdout.trim().split('\n');
    if (state !== 'install') return { state, diagnostic: details.join('\n') };
    let script;
    try { script = modelScript(model, directory); }
    catch (error) { return { state: 'failed', diagnostic: error.message }; }
    const remaining = Math.floor((deployment.modelChange.startedAt + timeoutSeconds * 1000 - Date.now()) / 1000);
    if (remaining < 1) return { state: 'failed', diagnostic: 'Истёк тайм-аут установки' };
    const result = await exec(client, `sudo bash -c 'set -eu; umask 077; install -d -m700 ${directory}; cat > ${directory}/install.sh; systemd-run --unit=${unit} --property=RemainAfterExit=yes --property=RuntimeMaxSec=${remaining} /bin/bash ${directory}/install.sh'`, script);
    return result.code === 0 ? { state: 'pulling' } : { state: 'failed', diagnostic: result.output };
  } finally { client.end(); }
}

const installCommand = `sudo bash -c 'set -eu; umask 077; install -d -m700 /var/lib/panel-model; cd /var/lib/panel-model; if test -f ready || systemctl is-active --quiet panel-model || systemctl is-failed --quiet panel-model; then exit 0; fi; cat > install.sh; systemd-run --unit=panel-model --property=RemainAfterExit=yes /bin/bash /var/lib/panel-model/install.sh'`;

export async function provisionRemote(deployment) {
  const client = await connect(deployment);
  try {
    const status = await exec(client, `sudo bash -c '
      if systemctl is-failed --quiet panel-model; then
        echo failed
        journalctl -u panel-model -n 35 --no-pager -o cat | tail -c 12000 || true
      elif test -f /var/lib/panel-bootstrap-failed; then
        echo bootstrap_failed
        tail -c 12000 /var/log/cloud-init-output.log || true
      elif ! test -f /var/lib/panel-bootstrap-ready || ! nvidia-smi >/dev/null 2>&1 || ! curl -fsS --max-time 3 http://127.0.0.1:11434/api/version >/dev/null; then
        echo boot
      elif test -f /var/lib/panel-model/ready; then
        echo ready
      elif systemctl is-active --quiet panel-model; then
        echo pulling
      else
        echo install
      fi'`);
    if (status.code !== 0) return { state: 'boot', diagnostic: status.output };
    const [rawState, ...diagnostic] = status.stdout.trim().split('\n');
    const state = rawState.trim();
    if (state !== 'install') {
      return { state, diagnostic: ['failed', 'bootstrap_failed'].includes(state) ? diagnostic.join('\n').slice(-6000) : '' };
    }
    let script;
    try {
      script = modelScript(deployment.model);
    } catch (error) {
      return { state: 'failed', diagnostic: error.message };
    }
    const result = await exec(client, installCommand, script);
    return { state: result.code === 0 ? 'pulling' : 'install_error', diagnostic: result.code === 0 ? '' : result.output.slice(-6000) };
  } finally { client.end(); }
}

export async function remoteLogs(deployment) {
  const client = await connect(deployment);
  try {
    return (await exec(client, 'sudo tail -n 70 /var/log/cloud-init-output.log; sudo journalctl -u ollama -u panel-model -n 100 --no-pager')).output.replace(/hf_[a-zA-Z0-9]+/g, '[скрытый токен]');
  } finally { client.end(); }
}

export function ollamaChannel(client) {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new Error('Истекло время ожидания SSH-туннеля'));
    }, 9000);
    client.forwardOut('127.0.0.1', 0, '127.0.0.1', 11434, (error, channel) => {
      clearTimeout(timer);
      if (expired) channel?.destroy();
      else if (error) reject(error);
      else resolve(channel);
    });
  });
}
