import { randomUUID } from 'node:crypto';

export const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";

// One shell owns the lock for the entire operation. Each command runs in a
// subshell with stdin closed, so tools cannot consume subsequent commands.
export function withShell(client, root, operation) {
  return new Promise((resolve, reject) => {
    let channel,
      pending,
      closed = false;
    const timer = setTimeout(() => finish(new Error('SSH action timed out')), 900000);
    const disconnected = () => finish(new Error('SSH disconnected'));
    function finish(error, value) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      client.off('close', disconnected);
      pending?.reject(error);
      channel?.end();
      if (error) reject(error);
      else resolve(value);
    }
    client.once('close', disconnected);
    client.exec((root ? '' : 'sudo -n ') + '/bin/bash --noprofile --norc -s', (error, stream) => {
      if (closed) return stream?.close();
      if (error) return finish(error);
      channel = stream;
      stream.stderr.resume();
      stream.once('error', finish);
      stream.once('close', disconnected);
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (!pending || closed) return;
        pending.output += chunk;
        if (pending.output.length > 1048576) return finish(new Error('SSH output limit'));
        if (!pending.output.endsWith('\n')) return;
        const index = pending.output.lastIndexOf(pending.marker);
        if (index < 0) return;
        const code = pending.output.slice(index + pending.marker.length, -1);
        if (!/^\d+$/.test(code)) return;
        const { resolve, output } = pending;
        pending = null;
        resolve({ code: Number(code), stdout: output.slice(0, index) });
      });
      const send = (script) =>
        new Promise((resolve, reject) => {
          if (closed || pending) return reject(new Error('SSH channel unavailable'));
          const marker = '\n' + randomUUID() + ':';
          pending = { resolve, reject, marker, output: '' };
          stream.write(`( set -eo pipefail\n${script}\n) </dev/null\nprintf '${marker}%d\\n' "$?"\n`);
        });
      // Keep fd 9 in the parent shell, including between requests.
      stream.write(`export PATH=/usr/sbin:/usr/bin:/sbin:/bin DEBIAN_FRONTEND=noninteractive
umask 077
cd / || exit 1
`);
      operation(send, () => stream.write('exec 9>>/var/lib/node-router/lock || exit 1\n')).then(
        (value) => finish(null, value),
        finish,
      );
    });
  });
}
