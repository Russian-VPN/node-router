export const name = '002-vps';

export async function up({ context: db }) {
  const row = db.prepare("SELECT data FROM config WHERE id = 'flow-studio'").get();
  const state = JSON.parse(row.data);
  for (const node of state.graph.nodes) {
    delete node.positioned;
    if (node.kind === 'remna') {
      delete node.servers;
      delete node.sni;
      delete node.backend;
    }
    if (node.kind === 'haproxy') delete node.address;
  }
  db.prepare("UPDATE config SET data = ? WHERE id = 'flow-studio'").run(JSON.stringify(state));
}
