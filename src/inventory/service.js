import { checks } from './checks.js';
import { usingSSH, command } from './ssh.js';
import { sample } from './resources.js';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect } from './probes.js';
import { Plans, Problem } from './plans.js';

const keyMaterial = process.env.ENCRYPTION_KEY || '';
const asJSON = value => JSON.parse(value);
const metadata = (data) => {
  const entries = [['name', 120], ['group', 80], ['tags', 300]];
  if (entries.some(([k, max]) => k in data && (typeof data[k] !== 'string' || [...data[k]].length > max))) throw new Problem('Проверьте длину названия, группы и тегов');
  return { ...Object.fromEntries(entries.map(([k]) => [k, (data[k] ?? '').trim()])), readOnly: data.readOnly !== false };
};

function isPanel(facts) {
  return facts.services?.includes('Панель Remnawave') || facts.containers?.some(([name, image]) =>
    image.toLowerCase().includes('remnawave/backend') || ['remnawave', 'remnawave-backend'].includes(name.toLowerCase()));
}

export function openInventory(directory = process.env.DATA_DIR || './data') {
  const file = join(directory, 'inventory.sqlite');
  // Create privately, including when DATA_DIR is an existing Docker volume.
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  return new Inventory(new DatabaseSync(file), Buffer.from(keyMaterial, 'hex'));
}

export class Inventory {
  #key;
  #inspections = 0;
  #waiting = [];
  #adding = new Set();
  #polling = false;
  #refreshes = new Map();

  constructor(db, key, inspect = collect, transport) {
    this.db = db;
    this.#key = key;
    this.inspect = inspect;
    this.busy = new Set();
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    db.exec('CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, host TEXT COLLATE NOCASE, port INTEGER, metadata TEXT, secret BLOB, checked INTEGER DEFAULT 0, error TEXT, UNIQUE(host,port)); CREATE TABLE IF NOT EXISTS snapshots(n INTEGER PRIMARY KEY, server TEXT REFERENCES servers(id) ON DELETE CASCADE, created INTEGER, facts TEXT); CREATE INDEX IF NOT EXISTS by_server ON snapshots(server,n DESC);');
    if (!db.prepare('PRAGMA table_info(servers)').all().some(col => col.name === 'protected')) {
      this.transaction(() => {
        db.exec('ALTER TABLE servers ADD COLUMN protected INTEGER NOT NULL DEFAULT 0');
        const protect = db.prepare('UPDATE servers SET protected=1 WHERE id=?');
        for (const row of db.prepare('SELECT server,facts FROM snapshots').all())
          if (isPanel(asJSON(row.facts))) protect.run(row.server);
      });
    }
    db.exec('CREATE TABLE IF NOT EXISTS current_facts(server TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE, created INTEGER, facts TEXT)');
    this.samples = new Map();
    this.plans = new Plans(this, transport);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Compatible with the existing AESGCM blob: nonce || ciphertext || tag, server ID as AAD.
  #seal(id, value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce).setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, body, cipher.getAuthTag()]);
  }

  connection(row) {
    const secret = Buffer.from(row.secret);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, secret.subarray(0, 12))
      .setAAD(Buffer.from(row.id)).setAuthTag(secret.subarray(-16));
    return asJSON(Buffer.concat([decipher.update(secret.subarray(12, -16)), decipher.final()]));
  }

  row(id) { return this.db.prepare('SELECT * FROM servers WHERE id=?').get(id); }
  latest(id) { return this.db.prepare('SELECT created,facts FROM current_facts WHERE server=?').get(id) ?? this.db.prepare('SELECT created,facts FROM snapshots WHERE server=? ORDER BY n DESC LIMIT 1').get(id); }
  list() {
    return this.db.prepare('SELECT * FROM servers ORDER BY rowid DESC').all().map(row => {
      const last = this.latest(row.id);
      return { ...asJSON(row.metadata), ...(row.protected ? { readOnly: true } : {}), protected: !!row.protected,
        id: row.id, host: row.host, sshPort: row.port, checked: row.checked, error: row.error,
        facts: last ? asJSON(last.facts) : null, captured: last?.created ?? null };
    });
  }
  saveCurrent(id, facts) {
    if (isPanel(facts)) this.db.prepare('UPDATE servers SET protected=1 WHERE id=?').run(id);
    this.db.prepare('INSERT OR REPLACE INTO current_facts(server,created,facts) VALUES(?,?,?)').run(id, Date.now(), JSON.stringify(facts));
    this.samples.delete(id);
  }

  metrics(row) {
    const cached = this.samples.get(row.id);
    if (cached && Date.now() - cached.start < 14000) return cached.promise;
    const promise = sample(this.connection(row));
    this.samples.set(row.id, {start:Date.now(),promise});
    return promise;
  }

  async #inspect(server) {
    if (this.#inspections >= 5) await new Promise(resolve => this.#waiting.push(resolve));
    else this.#inspections++;
    try {
      return await this.inspect(server);
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#inspections--;
    }
  }

  async add(data) {
    const meta = metadata(data);
    const host = typeof data.host === 'string' ? data.host.trim().toLowerCase() : '';
    const port = typeof data.sshPort === 'string' && /^[0-9]{1,5}$/.test(data.sshPort) ? Number(data.sshPort) : data.sshPort;
    const { login, fingerprint, credential, authType } = data;
    if (!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof login !== 'string' || !/^[a-z_][a-z0-9_-]{0,63}$/i.test(login) ||
        typeof fingerprint !== 'string' || !/^SHA256:[a-zA-Z0-9+/]{43}$/.test(fingerprint) ||
        authType !== 'password' || typeof credential !== 'string' || !credential || credential.length > 20000 ||
        'passphrase' in data || 'privateKey' in data || /-----BEGIN [^-]*PRIVATE KEY-----|PuTTY-User-Key-File-/i.test(credential))
      throw new Problem('Проверьте параметры подключения');
    const address = host + ':' + port;
    if (this.#adding.has(address) || this.db.prepare('SELECT 1 FROM servers WHERE host=? AND port=?').get(host, port))
      throw new Problem('Это подключение уже есть в реестре');
    const server = { host, sshPort: port, login, fingerprint, credential, authType };
    this.#adding.add(address);
    try {
      const facts = await this.#inspect(server);
      const id = randomUUID();
      this.transaction(() => {
        this.db.prepare('INSERT INTO servers(id,host,port,metadata,secret,checked,error) VALUES(?,?,?,?,?,?,NULL)')
          .run(id, host, port, JSON.stringify(meta), this.#seal(id, server), Date.now());
        this.saveCurrent(id, facts);
      });
      return { id };
    } finally {
      this.#adding.delete(address);
    }
  }

  async refresh(row) {
    const id = row.id;
    if (this.busy.has(id)) throw new Problem('Опрос уже выполняется');
    this.busy.add(id);
    const finished = Promise.withResolvers();
    this.#refreshes.set(id, finished.promise);
    try {
      let error = null;
      let facts;
      try {
        facts = await this.#inspect(this.connection(row));
      } catch (err) {
        if (!(err instanceof Problem)) throw err;
        error = err.message;
      }
      this.transaction(() => {
        if (this.db.prepare('UPDATE servers SET checked=?,error=? WHERE id=?').run(Date.now(), error, id).changes && !error)
          this.saveCurrent(id, facts);
      });
    } finally {
      this.busy.delete(id);
      this.#refreshes.delete(id);
      finished.resolve();
    }
  }

  async poll() {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const now = Date.now();
      const due = this.db.prepare(`
        SELECT id FROM servers
        WHERE checked <= ?
           OR (error IS NOT NULL AND checked <= ?)
           OR (error IS NULL AND NOT EXISTS (SELECT 1 FROM current_facts WHERE server=servers.id))
        ORDER BY checked
      `).all(now - 60_000, now - 30_000);
      for (let offset = 0; offset < due.length; offset += 5) {
        const batch = due.slice(offset, offset + 5).map(row => this.row(row.id)).filter(Boolean);
        const results = await Promise.allSettled(batch.map(row => this.refresh(row)));
        if (results.some(r => r.status === 'rejected' && !(r.reason instanceof Problem))) console.error('Inventory polling failed for one or more servers');
      }
    } finally {
      this.#polling = false;
    }
  }

  async diagnose(row, key) {
    const check = checks.find(([id]) => id === key);
    if (!check) throw new Problem('Неизвестная проверка');
    this.busy.add(row.id);
    try {
      return await usingSSH(this.connection(row), async client => {
        const { code, stdout } = await command(client, `( ${check[2]} ) 2>&1`);
        return { code: code ?? null, output: stdout.trim(), checked: Date.now() };
      });
    } catch (error) {
      if (error instanceof Problem) throw error;
      if (error.message === 'SSH output limit') throw new Problem('Вывод превышает 64 КиБ');
      if (error.message === 'SSH command timed out') throw new Problem('Команда не завершилась за 8 секунд');
      throw new Problem('Не удалось выполнить команду по SSH');
    } finally {
      this.busy.delete(row.id);
    }
  }

  async dispatch(op, id, data = {}) {
    if (op === 'templates') return this.plans.templates(data);
    if (op === 'preview') return this.plans.preview(data);
    if (op === 'apply') return this.plans.apply(data, 'Администратор');
    if (op === 'versions') return this.plans.history(id);
    if (op === 'list') return this.list();
    if (op === 'add') return this.add(data);
    // Re-read protection flags after the current inspection finishes.
    if (op === 'diagnostics' && this.#refreshes.has(id)) await this.#refreshes.get(id);
    const row = this.row(id);
    if (!row) throw new Problem('Подключение не найдено');
    if (op === 'refresh') await this.refresh(row);
    else if (op === 'metrics') return this.metrics(row);
    else {
      if (row.protected) throw new Problem('Сервер панели защищён');
      if (this.busy.has(id)) throw new Problem('На сервере уже выполняется операция. Повторите позже.');
      if (op === 'diagnostics') return this.diagnose(row, data.check);
      if (op === 'edit') this.db.prepare('UPDATE servers SET metadata=? WHERE id=?').run(JSON.stringify(metadata({ ...asJSON(row.metadata), ...data })), id);
      else if (op === 'remove') { this.samples.delete(id); this.db.prepare('DELETE FROM servers WHERE id=?').run(id); }
      else if (op === 'install_connection') {
        if (asJSON(row.metadata).readOnly !== false) throw new Problem('Подключение доступно только для чтения');
        return this.connection(row);
      } else throw new Problem('Неизвестная операция');
    }
    return { ok: true };
  }
}
