import { readFileSync } from 'node:fs';
import { command, usingSSH } from './ssh.js';
import { Problem } from './problem.js';

export const probe = readFileSync(new URL('resources.sh', import.meta.url), 'utf8');

function counters(rows) {
  const devices = new Map();
  for (const row of rows) {
    const match = /^(\S+) (\d{1,20}) (\d{1,20})$/.exec(row);
    if (!match || devices.has(match[1])) return null;
    // Linux byte counters can exceed the precision of Number.
    devices.set(match[1], { rx: BigInt(match[2]), tx: BigInt(match[3]) });
  }
  return devices;
}

// Rates are bytes per second. Interface changes and counter resets invalidate the sample.
function networkRates(before, after, elapsed) {
  const missing = { rxBps: null, txBps: null };
  if (!(elapsed > 0) || !before?.size || before.size !== after?.size) return missing;
  let rx = 0n, tx = 0n;
  for (const [device, end] of after) {
    const start = before.get(device);
    if (!start || end.rx < start.rx || end.tx < start.tx) return missing;
    rx += end.rx - start.rx;
    tx += end.tx - start.tx;
  }
  const rxBps = Math.round(Number(rx) / elapsed), txBps = Math.round(Number(tx) / elapsed);
  return Number.isSafeInteger(rxBps) && Number.isSafeInteger(txBps) ? { rxBps, txBps } : missing;
}

export function resources(raw = '') {
  const lines = raw.split(/\r?\n/);
  const all = (key) =>
    lines.filter((line) => line.startsWith(key + ' ')).map((line) => line.slice(key.length + 1).trim());
  const one = (key) => all(key)[0] || null;
  const times = all('uptime').map(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value) ? Number(value) : NaN);
  const elapsed = times.length === 2 ? Math.round((times[1] - times[0]) * 100) / 100 : 0;
  const [a, b, c, d] = (one('ticks') || '').split(' ').map(Number);
  const cpuLoad = c > a && d >= b ? Math.max(0, Math.round(100 * (1 - (d - b) / (c - a)))) : null;
  const gpus = all('gpu').map((line) => {
    const [model, load] = line.split(/,\s*(?=[^,]*$)/);
    return { model, load: /^\d+$/.test(load) && +load <= 100 ? +load : null };
  });
  return {
    ...networkRates(counters(all('net0')), counters(all('net1')), elapsed),
    uptimeSeconds: Number.isFinite(times.at(-1)) ? Math.floor(times.at(-1)) : null,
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
  const start = performance.now();
  return usingSSH(server, async (client) => {
    // Authentication and connection setup only. The resource probe sleeps.
    const sshMs = Math.round(performance.now() - start);
    const result = await command(client, probe).catch(() => null);
    if (result?.code !== 0) throw new Problem('Не удалось прочитать показатели сервера');
    return { ...resources(result.stdout), sshMs, sampledAt: Date.now() };
  });
}
