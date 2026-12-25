import { useState } from 'react';
import { Form, Modal, api, useDialogs, withFingerprint } from './ui.jsx';
import { bindSSH, sshTargets } from './flow-data.js';

export function SSHDialog({ saved, onSaved, close }) {
  const { ask } = useDialogs();
  const [busy, setBusy] = useState(false);
  const [targets] = useState(() => sshTargets(saved.graph, saved.servers));
  const remaining = sshTargets(saved.graph, saved.servers);
  async function connect(target, data) {
    if (busy) return;
    setBusy(true);
    try {
      let id = target.server?.id;
      if (!id) {
        const connection = await withFingerprint({ host: target.host, login: data.login,
          credential: data.credential, name: target.names[0], readOnly: true }, ask);
        if (!connection) return;
        id = (await api('/servers', 'POST', connection)).id;
      }
      const current = await api('/flow');
      const server = current.servers.find(s => s.id === id && s.host === target.host && s.sshPort === 22);
      if (!server) throw new Error('Обновите список серверов и проверьте адрес SSH.');
      if (current.revision !== saved.revision) throw new Error('Схема изменилась. Обновите страницу, чтобы привязать сервер из реестра.');
      onSaved(current);
      if (target.bind) {
        const graph = bindSSH(current.graph, server);
        const result = await api('/flow', 'PUT', { graph, revision: current.revision });
        onSaved({ ...current, graph, ...result });
      }
    } finally { setBusy(false); }
  }
  return <Modal wide title="Подключение по SSH" close={() => { if (!busy) close(); }}>
    <div className="stack">
      <p>Порт 22 · Только чтение. Сверьте адрес и отпечаток перед подключением. Панель сохранит пароль в зашифрованном виде после успешного входа. HAProxy подключается только для наблюдения.</p>
      {targets.map(({ host, names }) => {
        const target = remaining.find(t => t.host === host);
        const done = !target || (target.server && !target.bind);
        return <div className="studio-summary" key={host}>
          <strong>{names.join(', ')} · {host}</strong>
          {done ? <p>✓ В реестре SSH</p> :
            <Form key={target.server?.id || 'new'} onSave={data => connect(target, data)}>
              {!target.server && <div className="cols">
                <label>Логин<input name="login" defaultValue="root" autoComplete="off" required disabled={busy} /></label>
                <label>Пароль SSH<input type="password" name="credential" autoComplete="new-password" required disabled={busy} /></label>
              </div>}
              <button className="primary" disabled={busy}>{target.server ? 'Привязать из реестра' : 'Подключить по SSH'}</button>
            </Form>}
        </div>;
      })}
    </div>
  </Modal>;
}
