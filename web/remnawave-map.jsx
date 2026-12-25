import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, Handle, Position, ReactFlow } from '@xyflow/react';
import { Action, api, date } from './ui.jsx';
import { Icon } from './flow-icons.jsx';
import { openProfile, RemoteEditor, useFlowPanel } from './remnawave.jsx';
import { remnawaveGraph, remnawaveGroups } from './remnawave-map.js';

const Edit = createContext(null);
const layout = { padding: 0.055, maxZoom: 1.15 };
const icons = { host: 'ingress', profile: 'gateway', node: 'transit' };

function Resource({ kind, item, profile, compact }) {
  const edit = useContext(Edit);
  const host = kind === 'host', node = kind === 'node';
  const inactive = host ? item.isDisabled : node && (item.disabled || !item.connected);
  const tag = profile?.inbounds.find(i => i.uuid === item.inboundId)?.tag;
  const label = host ? item.remark : item.name;
  const detail = host ? item.address + ':' + item.port : node ? item.address :
    'Входы ' + item.inbounds.length + ' · Выходы ' + item.outbounds.length;
  const note = host ? [tag, item.sni && item.sni !== item.address && item.sni].filter(Boolean).join(' · ') :
    node ? item.inbounds.map(i => i.tag).filter(Boolean).join(', ') : 'Ноды ' + item.nodes.length + ' · Открыть JSON';
  const status = inactive ? item.disabled || item.isDisabled ? (node ? 'Отключена' : 'Отключён') : 'Офлайн' : '';
  const summary = kind === 'profile' ? 'Ноды ' + item.nodes.length + ' · Входы ' + item.inbounds.length + ' · JSON'
    : [status, detail, node && note].filter(Boolean).join(' · ');
  return <Action className={'rw-resource rw-' + kind} data-inactive={inactive || undefined}
    title={[label, detail, note, status].filter(Boolean).join(' · ')} onClick={() => edit(kind, item)}>
    <Icon name={icons[kind]} />
    <span><strong>{label}</strong><small>{compact ? summary : detail}</small>
      {!compact && <small>{[status, note || (profile ? 'Без активного входа' : 'Без профиля')].filter(Boolean).join(' · ')}</small>}
    </span>
  </Action>;
}

function ResourceNode({ data }) {
  return <div className="rw-map-block">
    {data.kind !== 'host' && <Handle type="target" position={Position.Left} />}
    <Resource {...data} compact />
    {data.kind !== 'node' && <Handle type="source" position={Position.Right} />}
  </div>;
}
const types = { resource: ResourceNode };

function AssignmentGraph({ groups }) {
  const ref = useRef(null), instance = useRef(null);
  const graph = useMemo(() => remnawaveGraph(groups), [groups]);
  const shape = graph.nodes.map(n => n.id + '/' + n.position.y).join('|');
  useEffect(() => {
    const fit = () => instance.current?.fitView(layout);
    const observer = new ResizeObserver(fit);
    observer.observe(ref.current);
    const timer = setTimeout(fit, 70);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [shape]);
  return <div className="studio-canvas rw-map-graph" ref={ref}>
    <ReactFlow colorMode="dark" nodes={graph.nodes} edges={graph.edges} nodeTypes={types}
      nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} nodesFocusable={false}
      edgesFocusable={false} deleteKeyCode={null} onInit={flow => { instance.current = flow; }}
      fitView fitViewOptions={layout} minZoom={0.2} maxZoom={2.5} attributionPosition="bottom-right">
      <Background gap={22} size={1.15} color="#3b485e" />
      <Controls showInteractive={false} fitViewOptions={layout} />
    </ReactFlow>
  </div>;
}

function AssignmentList({ groups }) {
  return <div className="rw-assignment-list">
    {groups.map(({ profile, hosts, nodes }) => <section key={profile?.uuid || 'other'}>
      {profile ? <Resource kind="profile" item={profile} /> : <h2>Без профиля</h2>}
      {hosts.length > 0 && <h2>Хосты · {hosts.length}</h2>}
      {hosts.map(item => <Resource key={item.uuid} kind="host" item={item} profile={profile} />)}
      {nodes.length > 0 && <h2>Ноды · {nodes.length}</h2>}
      {nodes.map(item => <Resource key={item.uuid} kind="node" item={item} profile={profile} />)}
    </section>)}
  </div>;
}

export function FlowViews({ live }) {
  const { panel, error } = useFlowPanel();
  return <div className="rw-views" role="group" aria-label="Вид Flow Studio">
    <button aria-pressed={!live} onClick={() => { location.hash = '#/flow'; }}>Редактор</button>
    <button aria-pressed={live} onClick={() => { location.hash = '#/flow/remnawave'; }}>Remnawave
      {panel?.nodes && <span className={error || panel.error ? 'bad' : 'good'}>{panel.nodes.length}</span>}
    </button>
  </div>;
}

export function RemoteActions() {
  const { panel, accept } = useFlowPanel();
  return panel?.connected ? <Action onClick={async () => accept(await api('/remnawave/panel/sync', 'POST', { id: panel.id }))}>
    Синхронизировать
  </Action> : null;
}

export function RemnawaveMap({ fullscreen }) {
  const { panel, accept, error } = useFlowPanel();
  const [query, search] = useState('');
  const [list, toggle] = useState(false);
  const [modal, open] = useState(null);
  const [message, report] = useState('');
  const [small, narrow] = useState(window.innerWidth < 800);
  useEffect(() => {
    const resize = () => narrow(window.innerWidth < 800);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const groups = useMemo(() => panel?.syncedAt ? remnawaveGroups(panel, query) : [], [panel, query]);
  function edit(kind, item) {
    report('');
    if (kind === 'profile') return openProfile(panel, item.uuid, open);
    open({ panel, [kind]: item });
  }
  if (!panel?.syncedAt) return <div className="empty">
    {error || panel?.error || (panel?.connected === false ?
      <a href="#/remna">Подключите Remnawave, чтобы увидеть хосты, профили и ноды</a> : 'Загрузка данных Remnawave…')}
  </div>;
  return <Edit.Provider value={edit}>
    <div className="studio-toolbar rw-map-controls">
      <span>Хосты {panel.hosts.length}　→　Профили {panel.profiles.length}　→　Ноды {panel.nodes.length}</span>
      <input type="search" aria-label="Поиск по Remnawave" value={query} placeholder="Имя, адрес или тег" onChange={e => search(e.target.value)} />
      {!small && <button aria-pressed={list} onClick={() => toggle(!list)}>{list ? 'На холст' : 'Список'}</button>}
      {fullscreen}
    </div>
    <div className="rw-map-info">
      <small>Назначения профилей · нажмите блок для настройки</small>
      <small>{message && <strong className="good">{message} · </strong>}Обновлено {date(panel.syncedAt)}</small>
    </div>
    {(error || panel.error || panel.hostsError) && <p role="alert" className="bad">{error || panel.error || panel.hostsError}</p>}
    {!groups.length ? <p className="empty">{query ? 'Совпадений нет' : 'Панель пока пустая'}</p> :
      list || small ? <AssignmentList groups={groups} /> : <AssignmentGraph groups={groups} />}
    <RemoteEditor modal={modal} close={() => open(null)} saved={value => {
      open(null);
      accept(value);
      report('Сохранено в Remnawave');
    }} />
  </Edit.Provider>;
}
