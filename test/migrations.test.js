import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/migrations/index.js';
import { emptyGraph } from '../shared/flow.js';
import { sampleGraph } from '../web/flow-data.js';

test('Umzug seeds a new database or keeps the current diagram, once and atomically', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE config(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const read = () => JSON.parse(db.prepare("SELECT data FROM config WHERE id='flow-studio'").get().data);
  await migrate(db);
  assert.deepEqual(read(), { revision: 0, graph: emptyGraph() });
  db.exec('DELETE FROM migrations');
  const current = { revision: 42, graph: sampleGraph() };
  const old = { ...structuredClone(current), history: [{ revision: 41, graph: emptyGraph() }] };
  Object.assign(old.graph.nodes.find(n => n.kind === 'remna'), { positioned:true, servers:['sample-a'], sni:'example.org' });
  db.prepare('UPDATE config SET data=?').run(JSON.stringify(old));
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON migrations BEGIN SELECT RAISE(ABORT, 'fail'); END");
  await assert.rejects(migrate(db));
  assert.deepEqual(read(), old);
  db.exec('DROP TRIGGER fail');
  await migrate(db);
  await migrate(db);
  assert.deepEqual(read(), current);
  assert.equal(db.prepare('SELECT count(*) AS n FROM migrations').get().n, 2);
});
