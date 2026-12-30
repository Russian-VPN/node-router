import { migrate } from './migrations/index.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const directory = process.env.DATA_DIR || './data';
const keyText = process.env.ENCRYPTION_KEY || '';
if (!/^[a-fA-F0-9]{64}$/.test(keyText)) throw new Error('ENCRYPTION_KEY must contain 64 hexadecimal characters');
const key = Buffer.from(keyText, 'hex');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(directory, 'panel.sqlite'));
export const closeStore = () => db.close();
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
for (const table of ['config', 'accounts', 'deployments', 'passkeys', 'sessions', 'nodes', 'remna_nodes']) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
}

export const box = {
  seal(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  },
  open(value) {
    const data = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
  },
};

function collection(table, mapPrefix) {
  const select = db.prepare(`SELECT data FROM ${table} WHERE id = ?`);
  const list = db.prepare(`SELECT data FROM ${table} ORDER BY rowid DESC`);
  const write = db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`);
  const remove = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
  return {
    get: id => { const row = select.get(id); return row ? JSON.parse(row.data) : null; },
    all: () => list.all().map(row => JSON.parse(row.data)),
    set: (id, data) => write.run(id, JSON.stringify(data)),
    delete: id => {
      const result = remove.run(id);
      if (mapPrefix && result.changes) config.delete('map-location:' + mapPrefix + '-' + id);
      return result;
    },
  };
}

export const config = collection('config');
export const nodeHealthInterval = () => (config.get('node-health-settings')?.minutes ?? 15) * 60000;
export const accounts = collection('accounts');
export const deployments = collection('deployments', 'deployments');
export const passkeys = collection('passkeys');
export const sessions = collection('sessions');
export const nodes = collection('nodes', 'cdn');
export const remnaNodes = collection('remna_nodes', 'remna');

const accountApiLogLimit = 200;
db.exec(`
  CREATE TABLE IF NOT EXISTS account_api_logs (id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS account_api_logs_account ON account_api_logs (account_id, id DESC);
`);
const insertApiLog = db.prepare('INSERT INTO account_api_logs (account_id, data) SELECT id, ? FROM accounts WHERE id = ?');
const pruneApiLogs = db.prepare(`DELETE FROM account_api_logs WHERE account_id = ? AND id <= (
  SELECT id FROM account_api_logs WHERE account_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
)`);
const listApiLogs = db.prepare('SELECT id, data FROM account_api_logs WHERE account_id = ? ORDER BY id DESC LIMIT ?');
const deleteApiLogs = db.prepare('DELETE FROM account_api_logs WHERE account_id = ?');

export function recordAccountApiLog(accountId, entry) {
  if (insertApiLog.run(JSON.stringify(entry), accountId).changes) {
    pruneApiLogs.run(accountId, accountId, accountApiLogLimit);
  }
}

export function accountApiLogs(accountId) {
  return listApiLogs.all(accountId, accountApiLogLimit).map(row => ({ ...JSON.parse(row.data), id: row.id }));
}

export function deleteAccountData(accountId) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const d of deployments.all().filter(d => d.accountId === accountId)) {
      config.delete(`deployment:${d.id}`);
      nodes.delete(d.id);
      remnaNodes.delete(d.id);
      deployments.delete(d.id);
    }
    db.prepare("DELETE FROM config WHERE substr(id, 1, ?) = ?").run(`instance:${accountId}:`.length, `instance:${accountId}:`);
    deleteApiLogs.run(accountId);
    accounts.delete(accountId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const check = config.get('encryption');
if (check) {
  if (box.open(check.value) !== 'panel') throw new Error('Invalid encryption key');
} else config.set('encryption', { value: box.seal('panel') });

await migrate(db);
