import { visualLink } from '../shared/flow-servers.js';
import { incomingLinks, matches } from './flow-remnawave.js';
import { useEffect, useId, useState } from 'react';
import { byPriority, fields, fixed, kinds } from '../shared/flow.js';
import { Action, Modal, useDialogs } from './ui.jsx';
import { removalMessage, removeBlock } from './flow-data.js';
import { Icon } from './flow-icons.jsx';
import { RemoteEditor, useFlowPanel } from './remnawave.jsx';
import { blockBindings, chooseNode } from './flow-remnawave.js';
import { RemoteFields } from './flow-remnawave-fields.jsx';
import { blockTabs, inspectBlock, sections, serverCards } from './flow-block.js';
import './flow-block.css';

const hints = {
  servers: 'Выберите физические серверы, на которых будет работать этот участок Flow.',
  general: 'Укажите название и параметры блока на схеме.',
  mode: 'Используйте параметры активного входа или задайте тег и порт вручную.',
  connection: 'Проверьте адрес, порт и параметры подключения.',
  protection: 'Укажите имя для маршрутизации HAProxy и сверьте настройки защиты входа Xray.',
  sniffing: 'Xray может определить домен из трафика и использовать его в правилах маршрутизации.',
  traffic: 'Условные маршруты проверяются по убыванию приоритета. Основной маршрут идёт последним.',
  fallbacks: 'Запасные маршруты входа Xray определяют, куда направлять соединения, которые не прошли обработку протоколом.',
  network: 'Сверьте адреса серверов и сетевые параметры входа Xray.',
  hosts: 'Проверьте публичные адреса, порты и хосты в Remnawave.',
};

function Tabs({ tabs, tab, go, issues, id }) {
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width:780px)').matches);
  useEffect(() => {
    const query = matchMedia('(max-width:780px)');
    const resize = () => setNarrow(query.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  useEffect(() => {
    document.getElementById(id + tab)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [id, tab, narrow]);
  function navigate(event, index) {
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowRight: index + 1,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const i = (next + tabs.length) % tabs.length;
    go(tabs[i]);
    event.currentTarget.parentElement.children[i].focus();
  }
  return <div className="fb-tabs" role="tablist" aria-label="Настройки блока" aria-orientation={narrow ? 'horizontal' : 'vertical'}>
    {tabs.map((key, i) => {
      const errors = issues.filter(item => item.tab === key);
      return <button type="button" key={key} id={id + key} role="tab" aria-controls={id + '-body'}
        aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
        onKeyDown={e => navigate(e, i)} onClick={() => go(key)}>
        {sections[key]}{!!errors.length && <span aria-hidden="true" className={errors.some(e => e.blocking) ? 'bad' : 'fb-warn'}>{errors.length}</span>}
      </button>;
    })}
  </div>;
}

function ServerPicker({ block, panel, servers, graph, change, input, query, search }) {
  const cards = serverCards(panel, servers);
  const missing = block.servers.filter(id => !servers.some(s => s.id === id));
  const visible = cards.filter(({ server, node }) => [server?.name, server?.host, node?.name, node?.address]
    .some(v => v?.toLowerCase().includes(query.trim().toLowerCase())));
  const templates = graph.nodes.filter(n => n.kind === block.kind && n.id !== block.id);
  const assigned = block.servers.map(id => servers.find(s => s.id === id)).map(s => s?.name || s?.host || 'Сервер удалён');
  if (block.backend) assigned.push(block.backend);
  function toggle(server, node) {
    if (server && block.servers.includes(server.id))
      return change({ servers: block.servers.filter(id => id !== server.id) });
    if (!server && block.backend === node.address) return change({ backend: '' });
    if (server && block.servers.length) return change({ servers: [...block.servers, server.id] });
    if (!node) return change({ backend: '', servers: [server.id] });
    const patch = chooseNode(panel, node, servers, block);
    if (block.name === kinds[block.kind]) patch.name = node.name.slice(0, 64);
    change(patch);
  }
  return <>
    {!!templates.length && <details className="studio-profile">
      <summary>Скопировать настройки подключения из другого блока</summary>
      <p>Порт, тег входа и SNI будут заменены в черновике. Серверы и маршруты останутся прежними.</p>
      <div className="rw-tags">{templates.map(n => <button key={n.id} type="button"
        onClick={() => change({ inbound: n.inbound, port: n.port, sni: n.sni })}>{n.name}</button>)}</div>
    </details>}
    <div className="fb-selection">
      <div className="fb-pair"><strong>Применяется к нодам</strong><small>Выбрано · {assigned.length}</small></div>
      {assigned.length ? <div className="rw-tags">{assigned.map((name, i) => <span key={i}>{name}</span>)}</div>
        : <small>Выберите сервер или введите адрес вручную.</small>}
      {!!missing.length && <button type="button" className="danger" onClick={() => change({ servers: block.servers.filter(id => !missing.includes(id)) })}>Убрать отсутствующие серверы</button>}
    </div>
    <div className="fb-pair">
      <strong>Привязка к нодам Remnawave</strong>
      {cards.length > 4 && <input type="search" value={query} aria-label="Поиск серверов" onChange={e => search(e.target.value)} placeholder="Имя или адрес" />}
    </div>
    <div className="fb-cards">
      {visible.map(({ server, node }) => {
        const active = server ? block.servers.includes(server.id) : block.backend === node.address;
        const shared = graph.nodes.filter(n => n.id !== block.id && (server ? n.servers?.includes(server.id) : n.backend === node.address));
        return <button type="button" key={server ? 'ssh-' + server.id : node.uuid} aria-pressed={!!active}
          onClick={() => toggle(server, node)}>
          <strong>{node?.name || server?.name || server?.host}</strong>
          <small>{server?.host || node.address}{server?.readOnly && ' · только чтение'}</small>
          <small>{server ? 'SSH' : 'Без SSH'}{node && ' · Remnawave ' + (node.disabled ? 'отключена' : node.connected ? 'онлайн' : 'офлайн')}</small>
          {!!shared.length && <span title={shared.map(n => n.name).join(', ')}>общая</span>}
        </button>;
      })}
    </div>
    {!visible.length && <p>{cards.length ? 'Совпадений нет.' : 'Добавьте сервер в разделе «Серверы» или укажите адрес ниже.'}</p>}
    {!block.servers.length && input('backend', 'Адрес ноды без SSH · домен или IPv4', 'node.example.org')}
    {cards.some(c => !c.server) && <small>Ноду без SSH можно выбрать только отдельно. Она заменит текущий выбор.</small>}
  </>;
}

function Traffic({ graph, block }) {
  const incoming = incomingLinks(graph, block);
  const outgoing = graph.edges.filter(e => e.source === block.id).sort(byPriority);
  const get = id => graph.nodes.find(n => n.id === id);
  return <>
    {!!incoming.length && <div className="fb-selection"><strong>Откуда приходит трафик</strong>
      <div className="rw-tags">{incoming.map(e => <span key={e.source}>{get(e.source).name}</span>)}</div>
    </div>}
    {outgoing.map(e => <div className="fb-selection" key={e.target}>
      <div className="fb-pair"><strong>{get(e.target).name}</strong>
        <small>{visualLink(block, get(e.target)) ? 'Только на схеме' : block.kind === 'haproxy' ? e.sni || get(e.target).sni || 'Без SNI' : e.priority ? 'Приоритет ' + e.priority : 'Основной'}</small></div>
      {e.conditions.map(c => <small key={c.type}>{fields[c.type]} · {c.values.join(', ')}</small>)}
    </div>)}
    <p>{block.kind === 'gateway' ? 'Нажмите на линию от клиента, чтобы указать адрес и порт из подписки.'
      : 'Чтобы изменить условия маршрута, нажмите на линию связи на схеме.'}</p>
  </>;
}

export function BlockDialog({ graph, block, servers, close, update, demo }) {
  const id = useId();
  const { ask } = useDialogs();
  const { panel, accept, error } = useFlowPanel();
  const ready = panel?.connected && panel.syncedAt && !panel.error && !error ? panel : null;
  const [node, set] = useState(block);
  const [remote, open] = useState(null);
  const [selection, select] = useState('');
  const [message, report] = useState('');
  const [drafts, setDrafts] = useState({});
  const [saving, setSaving] = useState(false);
  const dirty = Object.keys(drafts).length > 0;
  const finish = async action => {
    if (!saving && (!dirty || await ask('В карточке есть изменения JSON, не отправленные в Remnawave. Отбросить их?'))) action();
  };
  const saved = value => {
    accept(value);
    report('Изменения сохранены в Remnawave. Сверьте поля черновика.');
    open(null);
  };
  const json = { drafts, setDrafts, setSaving, saved };
  const [query, search] = useState('');
  const tabs = blockTabs(node.kind, node.parent);
  const box = graph.nodes.find(n => n.id === node.parent);
  const host = servers.find(s => s.id === box?.serverId)?.host;
  const candidates = host ? ready?.nodes.filter(n => matches(n, host)) || [] : [];
  const [tab, setTab] = useState(tabs[0]);
  function go(next) {
    report('');
    setTab(next);
  }
  const edit = graph.nodes.some(n => n.id === node.id);
  const change = patch => {
    if ('servers' in patch || 'inbound' in patch || 'backend' in patch) select('');
    report('');
    set({ ...node, ...patch });
  };
  const result = inspectBlock(graph, node, servers, ready);
  const { issues } = result;
  const refs = ready ? blockBindings(ready, node, servers) : [];
  const active = refs.length === 1 && refs[0].inbounds?.length === 1 ? refs[0].inbounds[0] : null;
  const input = (key, label, placeholder) => <label>{label}
    <input value={node[key] ?? ''} maxLength={key === 'name' ? 64 : 253}
      placeholder={placeholder} onChange={e => change({ [key]: e.target.value })} /></label>;
  const settings = ready
    ? <RemoteFields {...{ json, tab, refs, servers, graph, change, open, go, selection, select }} block={node} panel={ready} />
    : tab === 'traffic' ? null : <div className="fb-selection"><p>{error || panel?.error ||
      (demo ? 'В примере используются вымышленные серверы. Настройки Xray доступны в рабочей схеме.'
        : panel?.connected ? 'Загрузка данных панели…' : 'Для работы с профилями и хостами подключите API-токен в разделе «Remnawave».')}</p></div>;
  const title = kinds[node.kind];
  const heading = <div className="fb-heading">
    <i><Icon name={node.kind} /></i>
    <div><h2>{title}</h2><p>{box ? 'Сервер · ' + box.name : node.servers ? 'Настройте сервер, подключение, защиту и маршруты ноды.' : 'Настройте параметры и проверьте связи блока.'}</p></div>
  </div>;
  return <Modal wide title={title} heading={heading} close={() => finish(close)}>
    <div className="studio-form fb-editor" inert={saving}>
      <div className="fb-work">
        <Tabs {...{ tab, tabs, go, issues, id }} />
        <div role="tabpanel" id={id + '-body'} aria-labelledby={id + tab} tabIndex={0} key={tab} className="fb-content">
          <div className="fb-intro"><h3>{sections[tab]}</h3><p>{box && tab === 'protection' ? 'Параметры защиты входа Xray. SNI для HAProxy задаётся на связи.' : hints[tab]}</p></div>
          {message && <small role="status" className="good">{message}</small>}
          {issues.filter(i => i.tab === tab).map((issue, i) => <p key={i} className={issue.blocking ? 'bad' : 'fb-warn'}>{issue.message}</p>)}
          {tab === tabs[0] && <>
            {input('name', 'Название')}
            {box && <div className="fb-selection">Сервер · {box.name} · {host || 'Нет в реестре'}</div>}
            {box && candidates.length > 1 && <label>Нода Remnawave<select value={node.remnaId || ''} onChange={e => change({ remnaId: e.target.value })}>
              <option value="">Выберите ноду</option>
              {candidates.map(n => <option key={n.uuid} value={n.uuid}>{n.name}</option>)}
            </select></label>}
            {!box && node.servers && <ServerPicker {...{ graph, servers, change, input, query, search }} block={node} panel={ready} />}
            {node.kind === 'haproxy' && <>
              {input('address', 'Адрес HAProxy на схеме', 'proxy.example.org')}
              <p>Чтобы увидеть haproxy.cfg по SSH, разместите HAProxy внутри сервера из реестра.</p>
            </>}
            {node.kind === 'gateway' && <p>Начало схемы. Сервер выбирается в приложении клиента.</p>}
            {'host' in node && <button type="button" onClick={() => go('connection')}>Публичный адрес и порт · {node.host || 'Указать адрес'}:{node.port || '—'}</button>}
            {'tag' in node && <button type="button" onClick={() => go('traffic')}>Тег выхода Xray · {node.tag || 'Указать тег'}</button>}
          </>}
          {tab === 'mode' && <>
            <div className="cols studio-modes">
              <button type="button" disabled={!ready} onClick={() => {
                if (!refs.some(r => r.node)) return go(tabs[0]);
                if (active) change({ inbound: active.tag, port: active.port || node.port });
                go('connection');
              }}>Из профиля Remnawave<small>{active ? 'Взять вход ' + active.tag + ' и его порт' : 'Выбрать активный вход ноды'}</small></button>
              <button type="button" onClick={() => go('connection')}>Вручную<small>Указать тег и порт в черновике</small></button>
            </div>
            {settings}
          </>}
          {tab === 'connection' && <>
            {node.servers && settings}
            <div className="cols">
              {'host' in node ? input('host', 'Публичный адрес', 'edge.example.org') : input('inbound', 'Тег входа Xray · inboundTag')}
              <label>Порт<input type="number" value={node.port || ''} min="1" max="65535" onChange={e => change({ port: Number(e.target.value) })} /></label>
            </div>
            {'host' in node && <p>Возьмите адрес и порт из подписки на вкладке «Хосты». SNI задаётся отдельно в Remnawave Node.</p>}
          </>}
          {!box && tab === 'protection' && input('sni', 'SNI · для HAProxy', 'vpn.example.org')}
          {tab === 'network' && <>
            {node.backend && <div className="fb-selection">{node.backend} · без SSH</div>}
            {node.servers.map(serverId => {
              const s = servers.find(s => s.id === serverId);
              return <div className="fb-selection" key={serverId}>{s ? s.host + ' · SSH ' + (s.sshPort || 22) + ' · Xray ' + node.port : 'Сервер удалён'}</div>;
            })}
            {!box && <button type="button" onClick={() => go('servers')}>Изменить привязку к серверам</button>}
          </>}
          {['protection', 'sniffing', 'network', 'fallbacks', 'hosts'].includes(tab) && settings}
          {tab === 'traffic' && <>
            {'tag' in node && input('tag', 'Тег выхода Xray · outboundTag')}
            {settings}
            <Traffic graph={graph} block={node} />
          </>}
        </div>
      </div>
      <div className="actions fb-footer">
        {edit && !fixed(node.kind) && <Action className="danger" onClick={async () => {
          if (await ask(removalMessage(graph, block) + (dirty ? ' Неприменённые изменения JSON будут потеряны.' : ''))) update(removeBlock(graph, node.id));
        }}>Удалить</Action>}
        <button type="button" onClick={() => finish(close)}>Отмена</button>
        <button type="button" className="primary" disabled={!result.next} onClick={() => finish(() => update(result.next))}>Готово</button>
      </div>
    </div>
    <RemoteEditor modal={remote} close={() => open(null)} saved={saved} />
  </Modal>;
}
