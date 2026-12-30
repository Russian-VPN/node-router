import { hostsForProxy } from './flow-remnawave.js';
import { HostFields } from './flow-remnawave-fields.jsx';
import { RemoteEditor, useFlowPanel } from './remnawave.jsx';
import { useEffect, useState } from 'react';
import { Handle, Position } from '@xyflow/react';
import { kinds } from '../shared/flow.js';
import { services, members } from '../shared/flow-servers.js';
import { Action, Form, Modal, useDialogs } from './ui.jsx';
import { Icon } from './flow-icons.jsx';
import { replaceBlock, removalMessage, removeBlock } from './flow-data.js';
import { removeServer, serviceBlock } from './flow-servers.js';
import './flow-servers.css';

export function ServerNode({ data }) {
  const { node, host, children, toggle, edit, add } = data;
  const count = children.length;
  const serviceCount = new Intl.PluralRules('ru').select(count);
  const unit = { one: 'сервис', few: 'сервиса', many: 'сервисов' }[serviceCount];
  return <div className={data.raised ? 'vps-box vps-raised' : 'vps-box'}>
    <Handle type="target" position={Position.Left}
      className={!node.collapsed && count && !data.boundary ? 'vps-unused-input' : undefined} />
    <div className="vps-head">
      <button className="vps-toggle" aria-expanded={!node.collapsed} onClick={toggle}>
        <Icon name="server" />
        <span><strong title={node.name}>{node.name}</strong><small>{host !== node.name && (host || 'Нет в реестре') + ' · '}{count} {unit}</small></span>
        <b aria-hidden="true">{node.collapsed ? '＋' : '−'}</b>
      </button>
      <button className="nodrag vps-settings" aria-label={'Настройки сервера ' + node.name}
        title="Настройки сервера" onClick={edit}>⚙</button>
    </div>
    {!node.collapsed && <button className="nodrag vps-add" onClick={add}>＋ Добавить сервис</button>}
    <Handle type="source" position={Position.Right} isConnectable={false} style={{visibility: node.collapsed ? 'visible' : 'hidden'}} />
  </div>;
}

export function ServicePicker({ graph, box: selected, kind, open, close }) {
  const box = graph.nodes.find(n => n.id === selected?.id);
  const boxes = graph.nodes.filter(n => n.kind === 'server');
  return <Modal title={box ? 'Добавить сервис · ' + box.name : 'Выберите сервер'} close={close}>
    <div className="studio-list">
      {box ? services.map(k => <button key={k} onClick={() => open({ block: serviceBlock(graph, box, k) })}>
        <Icon name={k} />{kinds[k]}</button>) : boxes.map(n => <button key={n.id}
          onClick={() => open({ block: serviceBlock(graph, n, kind) })}><Icon name="server" />{n.name}</button>)}
      {!boxes.length && <p>Сначала добавьте «Сервер» из палитры, затем перетащите сервис внутрь него.</p>}
    </div>
  </Modal>;
}

function ServerConfig({ serverId, configs, haproxy }) {
  const service = haproxy ? 'HAProxy' : 'Nginx';
  const [result, setResult] = useState(() => configs.peek(serverId));
  const [loading, setLoading] = useState(true);
  const [error, fail] = useState('');
  const [request, refresh] = useState(0);
  const [path, select] = useState('');
  useEffect(() => {
    let active = true;
    configs.read(serverId, request > 0)
      .then(data => { if (active) setResult(data); })
      .catch(e => { if (active) { setResult(null); fail(e.message); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [serverId, request, configs]);
  const file = result?.files.find(f => f.path === path) || result?.files[0];
  return <section className="ha-config" aria-label={'Конфигурация ' + service}>
    <div className="row between">
      <strong>Конфигурация на сервере</strong>
      <button type="button" disabled={loading} onClick={() => {
        setLoading(true); fail(''); refresh(n => n + 1);
      }}>{loading && file ? 'Обновляем…' : 'Обновить'}</button>
    </div>
    {loading && !file && <p role="status">Читаем конфигурацию {service} по SSH…</p>}
    {error && <p role="alert" className="bad">{error}</p>}
    {file && <>
      <div className="ha-file">
        {result.files.length > 1 ? <select aria-label="Файл конфигурации" value={file.path} onChange={e => select(e.target.value)}>
          {result.files.map(item => <option key={item.path}>{item.path}</option>)}
        </select> : <code>{file.path}</code>}
        <small>Только чтение · {new Date(result.readAt).toLocaleTimeString('ru-RU')}</small>
      </div>
      {file.content ? <pre key={file.path} tabIndex={0} aria-label={'Содержимое ' + file.path.split('/').at(-1)}>{
        !haproxy || file.content.length > 65536 ? file.content : file.content
          .split(/^((?:global|defaults|frontend|backend|listen|resolvers|userlist|peers|cache|program|mailers|ring|log-forward)\b.*)$/m)
          .map((text, i) => i % 2 ? <strong key={i}>{text}</strong> : text)
      }</pre> : <p>Файл пуст.</p>}
    </>}
  </section>;
}

export function ServerDialog({ block, graph, servers, update, close, demo, configs }) {
  const { ask } = useDialogs();
  const [value, set] = useState(block);
  const { panel, accept, error } = useFlowPanel();
  const [remote, open] = useState(null);
  const [selection, select] = useState('');
  const box = value.kind === 'server';
  const edit = graph.nodes.find(n => n.id === block.id);
  const available = servers.filter(s => !graph.nodes.some(n => n.serverId === s.id && n.id !== block.id));
  const parent = graph.nodes.find(n => n.id === value.parent);
  const conflict = parent && members(graph, parent.id).find(n => n.id !== value.id && n.port === value.port);
  if (box && edit) {
    const server = servers.find(s => s.id === block.serverId);
    return <Modal title={kinds.server} close={close}>
      <div className="stack">
        <strong>{edit.name}</strong>
        {server?.name && server.name !== server.host && <span>{server.host}</span>}
        <small>{server ? 'Изменить имя можно в разделе «Серверы».' : 'Нет в реестре'}</small>
        <div className="row actions">
          <Action className="danger" onClick={async () => {
            if (await ask('Удалить со схемы сервер, все его сервисы и связи? Запись в реестре останется.'))
              update(removeServer(graph, block.id));
          }}>Удалить</Action>
          <button type="button" onClick={close}>Готово</button>
        </div>
      </div>
    </Modal>;
  }
  const haproxy = value.kind === 'haproxy';
  const viewer = haproxy ? 'haproxy' : value.kind === 'web' && value.engine === 'nginx' ? 'nginx' : null;
  const server = servers.find(s => s.id === parent?.serverId);
  return <Modal title={kinds[value.kind]} wide={!!viewer} close={close}>
    <Form className={viewer ? 'stack ha-form' : undefined} onSave={() => {
      if (edit && value === block) return close();
      update(replaceBlock(graph, value));
    }}>
      {box ? <>
        <label>Сервер из реестра<select required value={value.serverId}
          onChange={e => set({ ...value, serverId: e.target.value })}><option disabled value="">Выберите сервер</option>
          {available.map(s => <option key={s.id} value={s.id}>{s.name && s.name !== s.host ? s.name + ' · ' : ''}{s.host}</option>)}</select></label>
        {!available.length && <p>Добавьте сервер в разделе «Серверы» или выберите уже размещённый на схеме.</p>}
      </> : <small>Сервер · {parent?.name}</small>}
      {!box && <div className={viewer ? 'cols' : 'stack'}>
        <label>Название<input required maxLength={64} value={value.name} onChange={e => set({ ...value, name: e.target.value })}/></label>
        {value.kind === 'web' && <label>Программа<select value={value.engine} onChange={e => set({ ...value, engine: e.target.value })}>
          <option value="nginx">Nginx</option><option value="caddy">Caddy</option></select></label>}
        <label>Порт прослушивания<input type="number" min="1" max="65535" required value={value.port || ''}
          onChange={e => set({ ...value, port: Number(e.target.value) })} /></label>
      </div>}
      {conflict && <p className="fb-warn">Этот порт также указан у «{conflict.name}».</p>}
      {haproxy && panel?.syncedAt && !error && !panel.error && <details className="studio-profile">
        <summary>Хосты Remnawave</summary>
        <HostFields {...{ panel, block, selection, select, open }} hosts={hostsForProxy(panel, graph, block, servers)} />
      </details>}
      {viewer && (demo || !server || server.legacy
        ? <small>{demo ? 'В примере нет доступа к файлам сервера.' : 'Для просмотра конфигурации нужен сервер с SSH-подключением в реестре.'}</small>
        : <ServerConfig haproxy={haproxy} configs={configs[viewer]} key={viewer + server.id} serverId={server.id} />)}
      <small>{haproxy ? 'Правила SNI задаются на исходящих связях. Кнопка «Готово» сохраняет только схему.' :
        'Изменения сохраняются только на схеме.'}</small>
      <div className="row actions">
        {edit && <Action className="danger" onClick={async () => {
          if (await ask(removalMessage(graph, block))) update(removeBlock(graph, value.id));
        }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button><button className="primary">Готово</button>
      </div>
    </Form>
    <RemoteEditor modal={remote} close={() => open(null)} saved={value => { accept(value); open(null); }} />
  </Modal>;
}
