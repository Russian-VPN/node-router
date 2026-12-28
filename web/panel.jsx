import { Domains } from './domains.jsx';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Accounts } from './accounts.jsx';
import { DeploymentEditor, Deployments } from './deployments.jsx';
import { Cdn, Remnawave } from './nodes.jsx';
import { Settings } from './settings.jsx';
import { Diagnostics } from './diagnostics.jsx';
import { Action, DialogProvider, Form, Modal, Submit, api } from './ui.jsx';

import { FlowStudio } from './flow-studio.jsx';
import { NetworkMap } from './network-map.jsx';
import { Servers } from './servers.jsx';

const navigation = [
  ['servers','Серверы','M3 3h18v7H3z M3 14h18v7H3z M6 6h2 M6 17h2'],
  ['domains', 'Домены', 'M4 5h16v5H4z M4 14h16v5H4z M7 7.5h2 M7 16.5h2 M12 10v4'],
  ['map', 'Карта сети', 'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18z M3 12h18 M12 3c-5 4-5 14 0 18 5-4 5-14 0-18z'],
  ['flow', 'Flow Studio', 'M3 9h6v6H3z M15 3h6v6h-6z M15 15h6v6h-6z M9 12h3V6h3 M12 12v6h3'],
  ['deployments', 'Развёртывания', 'M4 4h16v6H4z M4 14h16v6H4z M7 7h2 M7 17h2'],
  ['accounts', 'Аккаунты', 'M3 7l9-4 9 4-9 4-9-4z M3 12l9 4 9-4 M3 17l9 4 9-4'],
  ['cdn', 'Серверы / CDN', 'M3 12h18 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M12 3c-5 4-5 14 0 18 5-4 5-14 0-18z'],
  ['remna', 'Remnawave', 'M3 3h6v6H3z M15 3h6v6h-6z M9 15h6v6H9z M6 9v3h12V9 M12 12v3'],
  ['settings', 'Настройки', 'M4 7h5m6 0h5 M4 17h10m6 0h1 M15 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0z M20 17a3 3 0 1 0-6 0 3 3 0 0 0 6 0z'],
];

const primary = ['servers', 'map', 'flow', 'domains', 'remna', 'settings'];
// Older bookmarks should open the editor with its existing draft.
if (location.hash === '#/flow/remnawave') history.replaceState(null, '', '#/flow');
const linkedPage = () => ({ '#/map': 'map', '#/flow': 'flow', '#/domains': 'domains', '#/remna': 'remna' })[location.hash];

function Panel() {
  const [user, setUser] = useState(null);
  const [page, setPage] = useState(linkedPage() || 'servers');
  const [savingFlow, setSavingFlow] = useState(false);
  const [target, setTarget] = useState(null);
  const [tools, toggle] = useState(false);
  function navigate(id, server = null) {
    if (['servers', 'map', 'flow', 'domains', 'remna'].includes(id)) location.hash = '#/' + id;
    else if (linkedPage()) history.replaceState(null, '', location.pathname + location.search);
    setTarget(server);
    setPage(id);
    setError('');
    toggle(!primary.includes(id));
  }
  useEffect(() => {
    const followHash = () => {
      if (linkedPage() || ['map', 'flow', 'domains', 'remna'].includes(page)) {
        setPage(linkedPage() || 'servers');
        setError('');
        toggle(false);
      }
    };
    window.addEventListener('hashchange', followHash);
    return () => window.removeEventListener('hashchange', followHash);
  }, [page]);
  const [overview, setOverview] = useState({ deployments: [], nodes: [] });
  const [modal, setModal] = useState(null);
  const [error, setError] = useState('');
  async function refreshDeployments() { setOverview(await api('/deployments/overview')); }

  useEffect(() => {
    const loadSession = () => api('/auth/session').then(setUser).catch(failure => setError(failure.message));
    const onShow = event => { if (event.persisted) void loadSession(); };
    void loadSession();
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);
  useEffect(() => {
    if (!user || page !== 'deployments') return;
    const refresh = () => refreshDeployments().catch(failure => setError(failure.message));
    void refresh();
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [user, page]);

  const close = () => setModal(null);
  const addDeployment = account => setModal({ kind: 'deployment', account });
  const editNote = (path, note, refresh) => setModal({ kind: 'note', path, note, refresh });
  const showDetails = (title, content) => setModal({ kind: 'details', title, content });
  const openDiagnostics = (serverKind, id, name) => setModal({ kind: 'diagnostics', serverKind, id, name });

  if (!user) return <main><p role="status">{error || 'Загрузка панели…'}</p></main>;
  return <div id="shell">
    <aside><div className="brand"><span className="mark" aria-hidden="true">NR</span><div>Node Router</div></div>
      <nav aria-label="Разделы">{navigation.filter(([id]) => tools || primary.includes(id)).map(([id, label, icon]) => <button type="button" key={id} className={page === id ? 'selected' : undefined} aria-current={page === id ? 'page' : undefined} onClick={() => navigate(id)}>
        <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d={icon} /></svg>{label}
      </button>)}<button aria-expanded={tools} onClick={() => toggle(!tools)}>{tools ? "▾" : "▸"}　Инструменты</button></nav>
      <div className="account-footer">
        <div className="account-identity">
          <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round">
            <circle cx="12" cy="8" r="3.5" />
            <path d="M5 20v-1a7 7 0 0 1 14 0v1" />
          </svg>
          <span>{user.login}</span>
        </div>
        <Action onClick={async () => { await api('/auth/logout', 'POST'); location.replace('/login'); }}>Выйти</Action>
      </div>
    </aside>
    <main className={page === 'map' ? 'map-main' : page === 'flow' ? 'studio-main' : undefined}>
      {page === 'domains' && (savingFlow ? <p>Дождитесь сохранения схемы в <a href="#/flow">Flow Studio</a>.</p> : <Domains />)}
      {page === 'map' && <NetworkMap />}
      {(page === 'flow' || savingFlow) && <div hidden={page !== 'flow'}><FlowStudio onPending={setSavingFlow} /></div>}
      {error && <p role="alert" className="bad">{error}</p>}
      {page === 'servers' && <Servers navigate={navigate} />}
      {page === 'deployments' && <Deployments data={overview.deployments} nodes={overview.nodes} refresh={refreshDeployments} add={addDeployment} changeModel={target => setModal({ kind:'deployment', target })} editNote={editNote} openCdn={() => setPage('cdn')} openRemna={() => setPage('remna')} showDetails={showDetails} openDiagnostics={openDiagnostics} />}
      {page === 'accounts' && <Accounts addDeployment={addDeployment} editNote={editNote} deploymentsChanged={refreshDeployments} />}
      {page === 'cdn' && <Cdn target={target} back={() => navigate("servers")} showDetails={showDetails} />}
      {page === 'remna' && <Remnawave target={target} back={() => navigate("servers")} showDetails={showDetails} />}
      {page === 'settings' && <Settings />}
    </main>
    {modal?.kind === 'deployment' && <DeploymentEditor account={modal.account} target={modal.target} close={close} onSaved={async () => { await refreshDeployments(); setPage('deployments'); }} />}
    {modal?.kind === 'note' && <Modal title="Заметка к инстансу" close={close}><Form onSave={async ({ note }) => { await api(modal.path, 'PUT', { note }); close(); await modal.refresh(); }}>
      <label>Заметка<textarea name="note" rows="5" maxLength="2000" defaultValue={modal.note || ''} /></label><Submit />
    </Form></Modal>}
    {modal?.kind === 'details' && <Modal title={modal.title} close={close} wide><div id="details" className="stack">{modal.content}</div></Modal>}
    {modal?.kind === 'diagnostics' && <Diagnostics kind={modal.serverKind} id={modal.id} name={modal.name} close={close} />}
  </div>;
}

createRoot(document.getElementById('root')).render(<DialogProvider><Panel /></DialogProvider>);
