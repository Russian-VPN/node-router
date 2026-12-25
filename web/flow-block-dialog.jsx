import { useEffect, useId, useState } from 'react';
import { byPriority, fields, fixed, kinds } from '../shared/flow.js';
import { networks, xhttpModes, applyTransport } from '../shared/flow-transport.js';
import { inboundSection } from './flow-block.js';
import { readProfile } from './remnawave.jsx';
import { Action, Modal, api, useDialogs } from './ui.jsx';
import { removeBlock } from './flow-data.js';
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
  preview: '«Готово» сохранит блок в черновике. Публикация правил и изменения в Remnawave подтверждаются отдельно.',
  check: 'Проверка полей блока и его связей выполняется локально. Доступность серверов не проверяется.',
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
  const entry = block.kind === 'entry';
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
    if (entry && server && block.servers.length) return change({ servers: [...block.servers, server.id] });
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
      <strong>{entry ? 'Привязка к входным нодам' : 'Хост транзитной ноды'}</strong>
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
    {entry && cards.some(c => !c.server) && <small>Ноду без SSH можно выбрать только отдельно. Она заменит текущий выбор.</small>}
  </>;
}

function TransportFields({ node, change, refs, panel, open }) {
  const settings = node.transport;
  const update = patch => change({ transport: { ...settings, ...patch } });
  const targets = refs.filter(ref => ref.inbound && ref.profile).filter((ref, i, list) =>
    list.findIndex(other => other.profile.uuid === ref.profile.uuid && other.inbound.tag === ref.inbound.tag) === i);
  return <div className="fb-selection">
    <label>Транспорт входа<select value={settings?.network || ''} onChange={event => {
      const network = event.target.value;
      change({ transport: network === 'grpc' ? { network, serviceName: 'grpc' } :
        network ? { network, path: '/', ...(network === 'xhttp' && { mode: 'auto' }) } : undefined });
    }}>
      <option value="">Использовать профиль</option>
      {networks.map(network => <option key={network} value={network}>{network === 'ws' ? 'WebSocket' : network}</option>)}
    </select></label>
    {settings && (settings.network === 'grpc'
      ? <label>Имя службы gRPC<input value={settings.serviceName} onChange={e => update({ serviceName: e.target.value })} /></label>
      : <label>Путь транспорта<input value={settings.path} onChange={e => update({ path: e.target.value })} /></label>)}
    {settings?.network === 'xhttp' && <label>Режим XHTTP<select value={settings.mode} onChange={e => update({ mode: e.target.value })}>
      {xhttpModes.map(mode => <option key={mode}>{mode}</option>)}
    </select></label>}
    {settings && targets.map(({ profile, inbound }) => <Action key={profile.uuid + inbound.tag} onClick={async () => {
      const current = await readProfile(panel, profile.uuid);
      const fragment = inboundSection(current.config, inbound.tag, 'protection');
      const initial = applyTransport(fragment.original, settings);
      open({ panel, profile: current, initial, fragment: { ...fragment, title: 'Транспорт · ' + inbound.tag } });
    }}>Сверить с профилем · {profile.name} · {inbound.tag}</Action>)}
  </div>;
}

function Traffic({ graph, block }) {
  const incoming = graph.edges.filter(e => e.target === block.id);
  const outgoing = graph.edges.filter(e => e.source === block.id).sort(byPriority);
  const get = id => graph.nodes.find(n => n.id === id);
  return <>
    {!!incoming.length && <div className="fb-selection"><strong>Откуда приходит трафик</strong>
      <div className="rw-tags">{incoming.map(e => <span key={e.source}>{get(e.source).name}</span>)}</div>
    </div>}
    {outgoing.map(e => <div className="fb-selection" key={e.target}>
      <div className="fb-pair"><strong>{get(e.target).name}</strong>
        <small>{block.kind === 'haproxy' ? get(e.target).sni || 'Без SNI' : e.priority ? 'Приоритет ' + e.priority : 'Основной'}</small></div>
      {e.conditions.map(c => <small key={c.type}>{fields[c.type]} · {c.values.join(', ')}</small>)}
    </div>)}
    <p>{block.kind === 'gateway' ? 'Соедините шлюз со входными нодами напрямую или через HAProxy, CDN и внешние входы.'
      : 'Чтобы изменить условия маршрута, нажмите на линию связи на схеме.'}</p>
  </>;
}

function Preview({ block, result, servers }) {
  if (!result.next) return <p className="bad">{result.issues[0].message}</p>;
  const node = result.next.nodes.find(n => n.id === block.id);
  const rows = [
    ['Название', node.name], ['Серверы', node.backend || node.servers?.map(id => servers.find(s => s.id === id)?.host || 'удалён').join(', ')],
    ['Транспорт', node.transport?.network], ['Путь', node.transport?.path], ['Режим XHTTP', node.transport?.mode], ['Служба gRPC', node.transport?.serviceName],
    ['Адрес', node.address || node.host], ['Порт', node.port], ['SNI', node.sni],
    ['Вход Xray', node.inbound], ['Выход Xray', node.tag], ['Прямой выход', node.directTag],
  ];
  return <>
    {rows.filter(([, v]) => v).map(([title, value]) => <div className="fb-pair" key={title}><small>{title}</small><strong>{value}</strong></div>)}
    {result.routes.map((r, i) => <div key={i} className="fb-selection">{r.sni || 'Без SNI'} → {r.target || 'Нет сервера'}:{r.port}</div>)}
    {!!result.rules.length && <div className="studio-profile"><strong>Правила Xray</strong><pre>{JSON.stringify(result.rules, null, 2)}</pre></div>}
    {!result.rules.length && !result.routes.length && <Traffic graph={result.next} block={node} />}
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
  const [query, search] = useState('');
  const tabs = blockTabs(node.kind);
  const [tab, go] = useState(tabs[0]);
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
  const direct = graph.edges.some(e => e.source === node.id && e.target === 'internet');
  const input = (key, label, placeholder) => <label>{label}
    <input value={node[key] ?? ''} maxLength={key === 'name' ? 64 : 253}
      placeholder={placeholder} onChange={e => change({ [key]: e.target.value })} /></label>;
  const settings = ready
    ? <RemoteFields {...{ tab, refs, servers, graph, change, open, go, selection, select }} block={node} panel={ready} />
    : tab === 'traffic' ? null : <div className="fb-selection"><p>{error || panel?.error ||
      (demo ? 'В примере используются вымышленные серверы. Настройки Xray доступны в рабочей схеме.'
        : panel?.connected ? 'Загрузка данных панели…' : 'Для работы с профилями и хостами подключите API-токен в разделе «Remnawave».')}</p></div>;
  const title = 'Flow Studio · ' + kinds[node.kind];
  const heading = <div className="fb-heading">
    <i><Icon name={node.kind} /></i>
    <div><h2>{title}</h2><p>{node.servers ? 'Настройте сервер, подключение, защиту и маршруты ноды.' : 'Настройте параметры и проверьте связи блока.'}</p></div>
  </div>;
  return <Modal wide title={title} heading={heading} close={close}>
    <div className="studio-form fb-editor">
      {panel?.connected && <div className="fb-sync">
        <div><strong>{refs[0]?.profile && refs.length === 1 ? 'Профиль Xray · ' + refs[0].profile.name : 'Синхронизация с Remnawave'}</strong>
          {message ? <small role="status" className="good">{message}</small>
            : <small className={error || panel.error ? 'bad' : ''}>{error || panel.error ||
              (node.servers ? 'Параметры блока сохраняются в черновике. Изменения профиля требуют подтверждения.' : 'Синхронизация сохраняет ваши правки на схеме.')}</small>}
        </div>
        <Action onClick={async () => { accept(await api('/remnawave/panel/sync', 'POST', { id: panel.id })); report('Данные обновлены.'); }}>Обновить</Action>
      </div>}
      <div className="fb-work">
        <Tabs {...{ tab, tabs, go, issues, id }} />
        <div role="tabpanel" id={id + '-body'} aria-labelledby={id + tab} tabIndex={0} key={tab} className="fb-content">
          <div className="fb-intro"><h3>{sections[tab]}</h3><p>{hints[tab]}</p></div>
          {issues.filter(i => i.tab === tab).map((issue, i) => <p key={i} className={issue.blocking ? 'bad' : 'fb-warn'}>{issue.message}</p>)}
          {tab === tabs[0] && <>
            <div className="cols">
              <label>Сегмент<input readOnly value={kinds[node.kind]} /></label>
              {input('name', 'Название')}
            </div>
            {node.servers && <ServerPicker {...{ graph, servers, change, input, query, search }} block={node} panel={ready} />}
            {node.kind === 'haproxy' && <>
              {input('address', 'Адрес HAProxy на схеме', 'proxy.example.org')}
              <p>Адрес служит подписью. После подтверждения маршруты синхронизируются на всех включённых HAProxy.</p>
            </>}
            {node.kind === 'gateway' && <p>Точка входа для клиентов. Выбор сервера на стороне клиента настраивается отдельно.</p>}
            {'host' in node && <button type="button" onClick={() => go('connection')}>Публичный адрес и порт · {node.host || 'Указать адрес'}:{node.port || '—'}</button>}
            {'tag' in node && <button type="button" onClick={() => go('traffic')}>Тег выхода Xray · {node.tag || 'Указать тег'}</button>}
          </>}
          {tab === 'mode' && <>
            <div className="cols studio-modes">
              <button type="button" disabled={!ready} onClick={() => {
                if (!refs.some(r => r.node)) return go('servers');
                if (active) change({ inbound: active.tag, port: active.port || node.port });
                go('connection');
              }}>Из профиля Remnawave<small>{active ? 'Взять вход ' + active.tag + ' и его порт' : 'Выбрать активный вход ноды'}</small></button>
              <button type="button" onClick={() => go('connection')}>Вручную<small>Указать тег и порт в черновике</small></button>
            </div>
            {settings}
          </>}
          {tab === 'connection' && <>
            {node.servers && <>{settings}<TransportFields {...{ node, change, refs, panel: ready, open }} /></>}
            <div className="cols">
              {'host' in node ? input('host', 'Публичный адрес', 'edge.example.org') : input('inbound', 'Тег входа Xray · inboundTag')}
              <label>Порт<input type="number" value={node.port || ''} min="1" max="65535" onChange={e => change({ port: Number(e.target.value) })} /></label>
            </div>
            {'host' in node && <p>Внешний вход настраивается у провайдера. Выбрать публичный адрес из панели можно в разделе «Хосты».</p>}
          </>}
          {tab === 'protection' && input('sni', 'SNI · для HAProxy', 'vpn.example.org')}
          {tab === 'network' && <>
            {node.backend && <div className="fb-selection">{node.backend} · без SSH</div>}
            {node.servers.map(serverId => {
              const s = servers.find(s => s.id === serverId);
              return <div className="fb-selection" key={serverId}>{s ? s.host + ' · SSH ' + (s.sshPort || 22) + ' · Xray ' + node.port : 'Сервер удалён'}</div>;
            })}
            <button type="button" onClick={() => go('servers')}>Изменить привязку к серверам</button>
          </>}
          {['protection', 'sniffing', 'network', 'fallbacks', 'hosts'].includes(tab) && settings}
          {tab === 'traffic' && <>
            {'tag' in node && input('tag', 'Тег выхода Xray · outboundTag')}
            {node.servers && direct && input('directTag', 'Тег прямого выхода для этой ноды', graph.nodes.find(n => n.kind === 'internet').tag)}
            {settings}
            <Traffic graph={graph} block={node} />
          </>}
          {tab === 'preview' && <Preview block={node} result={result} servers={servers} />}
          {tab === 'check' && <>
            {!issues.length && <div className="fb-selection good">Проблем с настройками блока не найдено.</div>}
            {issues.map((item, i) => <button key={i} type="button" className="fb-issue" onClick={() => go(item.tab)}>
              <strong className={item.blocking ? 'bad' : 'fb-warn'}>{sections[item.tab]} →</strong>{item.message}
            </button>)}
            <p>Ошибки нужно исправить до сохранения. Предупреждения позволяют продолжить сборку схемы.</p>
          </>}
        </div>
      </div>
      <div className="actions fb-footer">
        <button type="button" className="fb-status" onClick={() => go('check')}>
          {result.next ? issues.length ? <span className="fb-warn">Предупреждения · {issues.length}</span>
            : <span className="good">✓ Конфигурация верна</span> : <span className="bad">Ошибки · {issues.length}</span>}
        </button>
        {edit && !fixed(node.kind) && <Action className="danger" onClick={async () => {
          if (await ask('Убрать блок и все его связи со схемы? Сервер останется в реестре.')) update(removeBlock(graph, node.id));
        }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button>
        <button type="button" className="primary" disabled={!result.next} onClick={() => update(result.next)}>Готово</button>
      </div>
    </div>
    <RemoteEditor modal={remote} close={() => open(null)} saved={value => {
      accept(value);
      report('Изменения сохранены в Remnawave. Сверьте поля черновика.');
      open(null);
    }} />
  </Modal>;
}
