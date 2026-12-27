import { useState } from 'react';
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
    <Handle type="target" position={Position.Left} style={{top: node.collapsed || !count ? '50%' : 113 + (count-1)*45}} />
    <div className="vps-head">
      <button className="vps-toggle" aria-expanded={!node.collapsed} onClick={toggle}>
        <Icon name="server" />
        <span><strong>{node.name}</strong><small>{host || 'Нет в реестре'} · {count} {unit}</small></span>
        <b aria-hidden="true">{node.collapsed ? '＋' : '−'}</b>
      </button>
      <button className="nodrag vps-settings" aria-label={'Настройки сервера ' + node.name}
        title="Настройки сервера" onClick={edit}>⚙</button>
    </div>
    {!node.collapsed && <>
      {!!count && <div className="vps-bus" style={{height: (count - 1) * 90 + 1}} />}
      {children.map((child, index) => <div className="vps-port" key={child.id} style={{top: 113 + index * 90}}>
        <span className={children.some(n => n.id !== child.id && n.port === child.port) ? 'bad' : ''}>:{child.port}</span>
      </div>)}
      <button className="nodrag vps-add" onClick={add}>＋ Добавить сервис</button>
    </>}
    <Handle type="source" position={Position.Right} isConnectable={false} style={{visibility: node.collapsed ? 'visible' : 'hidden'}} />
  </div>;
}

export function ServicePicker({ graph, box, kind, open, close }) {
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

export function ServerDialog({ block, graph, servers, update, close }) {
  const { ask } = useDialogs();
  const [value, set] = useState(block);
  const box = value.kind === 'server';
  const edit = graph.nodes.some(n => n.id === block.id);
  const available = servers.filter(s => !graph.nodes.some(n => n.serverId === s.id && n.id !== block.id));
  const parent = graph.nodes.find(n => n.id === value.parent);
  const conflict = parent && members(graph, parent.id).find(n => n.id !== value.id && n.port === value.port);
  return <Modal title={kinds[value.kind]} close={close}>
    <Form onSave={() => update(replaceBlock(graph, value))}>
      {box ? <>
        <label>Сервер из реестра<select required disabled={edit} value={value.serverId} onChange={e => {
          const selected = servers.find(s => s.id === e.target.value);
          set({ ...value, serverId: selected.id, name: (selected.name || selected.host).slice(0,64) });
        }}><option disabled value="">Выберите сервер</option>
          {available.map(s => <option key={s.id} value={s.id}>{s.name} · {s.host}</option>)}</select></label>
        {!available.length && <p>Добавьте сервер в разделе «Серверы» или выберите уже размещённый на схеме.</p>}
      </> : <small>Сервер · {parent?.name}</small>}
      <label>Название<input required maxLength={64} value={value.name} onChange={e => set({ ...value, name: e.target.value })}/></label>
      {value.kind === 'web' && <label>Программа<select value={value.engine} onChange={e => set({ ...value, engine: e.target.value })}>
        <option value="nginx">Nginx</option><option value="caddy">Caddy</option></select></label>}
      {!box && <label>Порт прослушивания<input type="number" min="1" max="65535" required value={value.port || ''}
        onChange={e => set({ ...value, port: Number(e.target.value) })} /></label>}
      {conflict && <p className="fb-warn">Этот порт также указан у «{conflict.name}».</p>}
      <small>{value.kind === 'haproxy' ? 'Правила SNI задаются на исходящих связях. Публикация общая для всех включённых HAProxy.' :
        'Изменения сохраняются только на схеме.'}</small>
      <div className="row actions">
        {edit && <Action className="danger" onClick={async () => {
          if (await ask(box ? 'Удалить со схемы сервер, все его сервисы и связи? Запись в реестре останется.' : removalMessage(graph, block)))
            update((box ? removeServer : removeBlock)(graph, value.id));
        }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button><button className="primary">Готово</button>
      </div>
    </Form>
  </Modal>;
}
