// Keep this transform independent of future versions of the editor.
export const name = '001-flow';

export async function up({ context: db }) {
  db.exec(`
    UPDATE config SET data = json_remove(data, '$.history') WHERE id = 'flow-studio';
    INSERT OR IGNORE INTO config (id, data) VALUES ('flow-studio', '{
      "revision":0,"graph":{"nodes":[
        {"id":"gateway","kind":"gateway","name":"Клиент","x":0,"y":0},
        {"id":"internet","kind":"internet","name":"Интернет","x":840,"y":0}
      ],"edges":[]}
    }');
  `);
}
