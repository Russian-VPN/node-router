import * as vps from './002-vps.js';
import { Umzug } from 'umzug';
import * as flow from './001-flow.js';

export async function migrate(db) {
  const runner = new Umzug({
    context: db, migrations: [flow, vps],
    storage: {
      executed: async () => db.prepare('SELECT name FROM migrations ORDER BY name').all().map(r => r.name),
      logMigration: async ({ name }) => db.prepare('INSERT INTO migrations(name) VALUES (?)').run(name),
      unlogMigration: async () => { throw new Error('Forward-only migrations'); },
    },
  });
  // Serialize startup and commit the migration log together with the data.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)');
    await runner.up();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
