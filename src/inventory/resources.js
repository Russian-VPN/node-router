import { readFileSync } from 'node:fs';
import { command, usingSSH } from './ssh.js';
import { Problem } from './problem.js';

export const probe = readFileSync(new URL('resources.sh', import.meta.url), 'utf8');

export function resources(raw = '') {
  const lines = raw.split(/\r?\n/);
  const all = (key) =>
    lines.filter((line) => line.startsWith(key + ' ')).map((line) => line.slice(key.length + 1).trim());
  const one = (key) => all(key)[0] || null;
  const [a, b, c, d] = (one('ticks') || '').split(' ').map(Number);
  const cpuLoad = c > a && d >= b ? Math.max(0, Math.round(100 * (1 - (d - b) / (c - a)))) : null;
  const gpus = all('gpu').map((line) => {
    const [model, load] = line.split(/,\s*(?=[^,]*$)/);
    return { model, load: /^\d+$/.test(load) && +load <= 100 ? +load : null };
  });
  return {
    cpuLoad,
    platform: one('platform'),
    model: one('model'),
    cores: one('cores'),
    kernel: one('kernel'),
    user: one('user'),
    total: one('total'),
    available: one('available'),
    tcp: one('tcp'),
    fail2ban: one('fail2ban'),
    engine: one('engine'),
    compose: one('compose'),
    gpus: gpus.length || one('pci') ? gpus : null,
    disks: all('disk')
      .map((line) => line.split(/\s+/))
      .filter((row) => row.length === 3 && +row[1] > 0 && +row[2] >= 0),
  };
}

export async function sample(server) {
  return usingSSH(server, async (client) => {
    const result = await command(client, probe).catch(() => null);
    if (result?.code !== 0) throw new Problem('Не удалось прочитать показатели сервера');
    return resources(result.stdout);
  });
}
