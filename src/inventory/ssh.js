import { createHash, timingSafeEqual } from 'node:crypto';
import ssh from 'ssh2';
import { Problem } from './problem.js';

const { Client } = ssh;
export async function usingSSH(server, run) {
  const client = new Client();
  try {
    await new Promise((resolve, reject) => {
      let mismatch = false;
      const timer = setTimeout(() => {
        reject(new Problem('Не удалось получить данные по SSH. Проверьте адрес, порт и права.'));
        client.destroy();
      }, 10000);
      client.on('error', error => {
        clearTimeout(timer);
        if (mismatch) reject(new Problem('Отпечаток SSH не совпадает. Подключение остановлено.'));
        else if (error.level === 'client-authentication') reject(new Problem('Сервер отклонил вход по SSH.'));
        else reject(new Problem('Не удалось получить данные по SSH. Проверьте адрес, порт и права.'));
      });
      client.once('close', () => {
        clearTimeout(timer);
        reject(new Problem('Не удалось получить данные по SSH. Проверьте адрес, порт и права.'));
      });
      client.once('ready', () => { clearTimeout(timer); resolve(); });
      try {
        client.connect({
          host: server.host, port: server.sshPort, username: server.login, readyTimeout: 10000,
          ...(server.authType === 'key' ? { privateKey: server.credential, passphrase: server.passphrase || undefined } : { password: server.credential }),
          algorithms: { serverHostKey: ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'] },
          hostVerifier(key) {
            const actual = Buffer.from('SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, ''));
            const expected = Buffer.from(server.fingerprint);
            mismatch = expected.length !== actual.length || !timingSafeEqual(expected, actual);
            return !mismatch;
          },
        });
      } catch {
        clearTimeout(timer);
        reject(new Problem('Проверьте формат ключа и парольную фразу.'));
      }
    });
    return await run(client);
  } finally {
    client.destroy();
  }
}

export function command(client, text, { input, onChunk, timeout = 8000, limit = 65536 } = {}) {
  return new Promise((resolve, reject) => {
    let channel, done = false, bytes = 0;
    const chunks = [];
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.off('close', disconnected);
      if (error) {
        reject(error);
        channel?.close();
      } else resolve(value);
    };
    const disconnected = () => finish(new Error('SSH disconnected'));
    const timer = setTimeout(() => finish(new Error('SSH command timed out')), timeout);
    client.once('close', disconnected);
    client.exec(text, (error, stream) => {
      if (done) { stream?.close(); return; }
      if (error) { finish(error); return; }
      channel = stream;
      stream.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) finish(new Error('SSH output limit'));
        else { chunks.push(chunk); onChunk?.(chunk); }
      });
      stream.stderr.resume();
      stream.on('error', finish);
      stream.once('close', code => finish(null, { code, stdout: Buffer.concat(chunks).toString('utf8') }));
      stream.end(input);
    });
  });
}
