import { incomingLinks, matches, blockBinding } from './flow-remnawave.js';
import { useEffect, useId, useState } from 'react';
import { fixed, kinds } from '../shared/flow.js';
import { Action, Modal, useDialogs } from './ui.jsx';
import { removalMessage, removeBlock } from './flow-data.js';
import { Icon } from './flow-icons.jsx';
import { RemoteEditor, useFlowPanel } from './remnawave.jsx';
import { RemoteFields } from './flow-remnawave-fields.jsx';
import { blockTabs, inspectBlock, sections } from './flow-block.js';
import './flow-block.css';

const hints = {
  general: 'Укажите название и параметры блока на схеме.',
  config: 'Полный JSON профиля Xray. Изменения затронут все ноды с этим профилем.',
  connection: 'Проверьте адрес, порт и параметры подключения.',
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

function NodePicker({ panel, host, block, bound, change }) {
  if (!host) return <small className="fb-warn">Сервер отсутствует в разделе «Серверы».</small>;
  if (!panel.nodes.length) return <small>В подключённой панели Remnawave нет доступных нод.</small>;
  const { remnaId: selected, remnaAddress } = block;
  const address = remnaAddress || host;
  const automatic = !selected && bound;
  const label = node => node.name + ' · ' + node.address;
  return <>
    <label>IP или домен ноды
      <input value={remnaAddress || ''} placeholder={selected ? 'Нода выбрана вручную' : 'Автоматически · ' + host}
        maxLength={253} autoCapitalize="none" spellCheck={false}
        onChange={e => change({ remnaAddress: e.target.value.trim(), remnaId: '' })} />
    </label>
    <label>Нода Remnawave
      <select value={selected || ''} onChange={e => change({ remnaId: e.target.value, remnaAddress: '' })}>
        <option value="">Автоматически по адресу{automatic && ' · ' + label(automatic)}</option>
        {selected && !bound && <option value={selected} disabled>Нода недоступна</option>}
        {panel.nodes.map(n => <option key={n.uuid} value={n.uuid}>{label(n)}</option>)}
      </select>
    </label>
    {!bound && <small className="fb-warn">{selected ? 'Сохранённая нода недоступна.'
      : panel.nodes.some(n => matches(n, address)) ? 'Этому адресу соответствуют несколько нод.'
      : 'В Remnawave нет ноды с адресом ' + address + '.'} Выберите ноду вручную.</small>}
    {bound && !matches(bound, host) && <small className="fb-warn">
      Адрес ноды отличается от адреса VPS ({host}). Проверьте выбор перед изменением профиля.
    </small>}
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
  const tabs = blockTabs(node.kind);
  const box = graph.nodes.find(n => n.id === node.parent);
  const server = servers.find(s => s.id === box?.serverId);
  const host = server?.host;
  const [tab, setTab] = useState(tabs[0]);
  function go(next) {
    report('');
    setTab(next);
  }
  const edit = graph.nodes.some(n => n.id === node.id);
  const change = patch => {
    report('');
    set({ ...node, ...patch });
  };
  const result = inspectBlock(graph, node, servers, ready);
  const { issues } = result;
  const isNode = node.kind === 'remna';
  const bound = ready && isNode ? blockBinding(ready, graph, node, servers) : {};
  const input = (key, label, placeholder) => <label>{label}
    <input value={node[key] ?? ''} maxLength={key === 'name' ? 64 : 253}
      placeholder={placeholder} onChange={e => change({ [key]: e.target.value })} /></label>;
  const settings = ready
    ? <RemoteFields {...{ json, tab, bound, servers, graph, change, open, go, selection, select }} block={node} panel={ready} />
    : <div className="fb-selection"><p>{error || panel?.error ||
      (demo ? 'В примере используются вымышленные серверы. Настройки Xray доступны в рабочей схеме.'
        : panel?.connected ? 'Загрузка данных панели…' : 'Для работы с профилями и хостами подключите API-токен в разделе «Remnawave».')}</p></div>;
  const title = kinds[node.kind];
  const hint = isNode && tab === 'general' ? 'Выберите вход из профиля или укажите тег и порт вручную.'
    : isNode && tab === 'hosts' ? 'Хосты выбранного входа Remnawave.' : hints[tab];
  const serverLabel = server?.name && server.name !== host ? server.name + ' · ' + host : host || 'Нет в реестре';
  const heading = <div className="fb-heading">
    <i><Icon name={node.kind} /></i>
    <div><h2>{title}</h2><p>{box ? 'Сервер · ' + serverLabel : 'Настройте параметры и проверьте связи блока.'}</p></div>
  </div>;
  return <Modal wide title={title} heading={heading} close={() => finish(close)}>
    <div className="studio-form fb-editor" inert={saving}>
      <div className="fb-work">
        <Tabs {...{ tab, tabs, go, issues, id }} />
        <div role="tabpanel" id={id + '-body'} aria-labelledby={id + tab} tabIndex={0} key={tab} className="fb-content">
          <div className="fb-intro"><h3>{sections[tab]}</h3><p>{hint}</p></div>
          {message && <small role="status" className="good">{message}</small>}
          {issues.filter(i => i.tab === tab).map((issue, i) => <p key={i} className={issue.blocking ? 'bad' : 'fb-warn'}>{issue.message}</p>)}
          {tab === tabs[0] && <>
            {input('name', 'Название')}
            {isNode && ready && <NodePicker panel={ready} host={host} block={node} bound={bound.node} change={change} />}
            {node.kind === 'gateway' && <p>Начало схемы. Сервер выбирается в приложении клиента.</p>}
            {'host' in node && <button type="button" onClick={() => go('connection')}>Публичный адрес и порт · {node.host || 'Указать адрес'}:{node.port || '—'}</button>}
            {!isNode && 'tag' in node && <>
              {input('tag', 'Тег выхода Xray · outboundTag')}
              {ready && settings}
            </>}
          </>}
          {(tab === 'connection' || (isNode && tab === 'general')) && <>
            {isNode && settings}
            <div className="cols">
              {'host' in node ? input('host', 'Публичный адрес', 'edge.example.org') : input('inbound', 'Тег входа Xray · inboundTag')}
              <label>Порт<input type="number" value={node.port || ''} min="1" max="65535" onChange={e => change({ port: Number(e.target.value) })} /></label>
            </div>
            {'host' in node && <p>Возьмите адрес и порт из подписки на вкладке «Хосты». SNI для HAProxy задаётся на связи.</p>}
          </>}
          {isNode && tab === 'general' && <>
            {(block.tag !== 'transit' || incomingLinks(graph, node).some(e => graph.nodes.find(n => n.id === e.source)?.kind === 'remna')) &&
              input('tag', 'Тег выхода на предыдущей ноде · outboundTag')}
          </>}
          {(tab === 'config' || tab === 'hosts') && settings}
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
