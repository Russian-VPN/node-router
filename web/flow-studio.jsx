import { useEffect, useRef, useState } from 'react';
import { Background, Controls, Handle, MiniMap, Position, ReactFlow, useNodesState } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './flow.css';
import { canLink, fixed, front, kinds, newBlock, parseGraph, planRouting, router } from '../shared/flow.js';
import { Action, api, useDialogs } from './ui.jsx';
import { arrange, link, sampleGraph, sampleServers, saveFile } from './flow-data.js';
import { BlockDialog, EdgeDialog, ListDialog, PlanDialog } from './flow-dialogs.jsx';
import { Icon } from './flow-icons.jsx';
import { FlowPanelProvider, RemoteStatus } from './remnawave.jsx';
import { FlowViews, RemoteActions, RemnawaveMap } from './remnawave-map.jsx';

const colors = {
  gateway: '#ffb778', internet: '#54d5e3', entry: '#78e5b2', transit: '#7fbaff', ingress: '#60d4db',
  haproxy: '#799dff', external: '#ff899b', warp: '#c49aff', proxy: '#eb88ca', cdn: '#ffb65e',
  block: '#f28887', openflux: '#61dbcc',
};
const fit = { padding: 0.12, maxZoom: 1.2 };
const mime = 'application/node-router-block';

function StudioNode({ data }) {
  const { node, note, edit } = data;
  return <div className="studio-node" style={{ '--tint': colors[node.kind] }}>
    {node.kind !== 'gateway' && <Handle type="target" position={Position.Left} />}
    <button type="button" title={node.name + ' · ' + note} onClick={edit}>
      <i><Icon name={node.kind} /></i><span><strong>{node.name}</strong><small>{note}</small>
        {data.address && <RemoteStatus address={data.address} tag={node.inbound} />}</span>
    </button>
    {!['internet','block'].includes(node.kind) && <Handle type="source" position={Position.Right} />}
  </div>;
}
const nodeTypes = { studio: StudioNode };

function StudioCanvas({ graph, servers, update, open, demo, sample, fitKey }) {
  const instance = useRef(null);
  const canvas = useRef(null);
  useEffect(() => {
    const observer = new ResizeObserver(() => instance.current?.fitView(fit));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);
  const { notify } = useDialogs();
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const get = id => graph.nodes.find(n => n.id === id);
  useEffect(() => {
    setNodes(graph.nodes.map(node => {
      let note = node.tag || 'Общие маршруты', address;
      if (node.kind === 'gateway') note = 'Точка входа';
      if (node.kind === 'haproxy') note = (node.address || 'HAProxy') + ' · ' + graph.edges.filter(e => e.source === node.id).length + ' SNI';
      if (node.host) note = node.host + ':' + node.port;
      if (node.servers) {
        const server = servers.find(s => s.id === node.servers[0]);
        address = node.backend || (node.servers.length === 1 ? server?.host : null);
        note = !node.servers.length ? node.backend || 'Выберите сервер' : server ? (server.name && server.name !== node.name ? server.name : server.host)
          + (node.servers.length > 1 ? ' +' + (node.servers.length - 1) : '') : 'Сервер удалён';
      }
      return { id: node.id, type: 'studio', position: { x: node.x, y: node.y },
        data: { node, note, address, edit: () => open({ block: node }) } };
    }));
  }, [graph, servers]);
  useEffect(() => {
    const timer = setTimeout(() => instance.current?.fitView(fit), 65);
    return () => clearTimeout(timer);
  }, [fitKey]);
  function move(changes) {
    const next = graph.nodes.map(node => {
      const change = changes.find(n => n.id === node.id);
      return change ? { ...node, x: Math.round(change.position.x), y: Math.round(change.position.y) } : node;
    });
    if (next.some((n, i) => n.x !== graph.nodes[i].x || n.y !== graph.nodes[i].y)) update({ ...graph, nodes: next });
  }
  const edges = graph.edges.map(edge => ({
    id: edge.source + ':' + edge.target, ...edge, animated: true, interactionWidth: 26,
    style: { stroke: edge.priority ? colors.warp : '#8faac9', strokeWidth: 2 },
    label: edge.priority ? '#' + edge.priority : '', labelStyle: { fill: '#dcc6ff', fontSize: 12 },
    labelBgStyle: { fill: '#35274c' }, labelBgBorderRadius: 5,
  }));
  function place(kind, point) {
    if (!Object.hasOwn(kinds, kind) || fixed(kind)) return;
    if (graph.nodes.length >= 80) return notify('В схеме уже 80 блоков');
    const same = graph.nodes.filter(n => n.kind === kind);
    const block = newBlock(kind, crypto.randomUUID(), Math.round(point.x) - 105, Math.round(point.y) - 35);
    if (same.length) {
      const suffix = '-' + (same.length + 1);
      block.name += ' ' + (same.length + 1);
      if (block.tag) block.tag += suffix;
      if (block.inbound) block.inbound += suffix;
    }
    open({ block });
  }
  function add(kind) {
    const x = kind === 'entry' ? 305 : front(kind) ? 225 : 615;
    let y = 0;
    while (graph.nodes.some(n => Math.abs(n.x - x) < 222 && Math.abs(n.y - y) < 95)) y += 128;
    place(kind, { x: x + 105, y: y + 35 });
  }
  function connect({ source, target }) {
    const existing = graph.edges.find(e => e.source === source && e.target === target);
    if (existing) return open({ edge: existing });
    if (!canLink(get(source)?.kind, get(target)?.kind) || source === target)
      return notify('Эти блоки нельзя соединить в таком направлении.');
    const edge = link(source, target);
    if (router(get(source).kind)) {
      if (graph.edges.some(e => e.source === source && !e.priority)) edge.priority = 100;
      open({ edge });
    } else {
      try { update(parseGraph({ ...graph, edges: graph.edges.concat(edge) })); }
      catch (error) { notify(error.message); }
    }
  }
  return <div className="studio-work">
    <div className="studio-palette">
      <h2>Палитра</h2><p>Нажмите или перетащите</p>
      {Object.keys(kinds).filter(kind => !fixed(kind)).map(kind =>
        <button key={kind} draggable onDragStart={e => { e.dataTransfer.setData(mime, kind); e.dataTransfer.effectAllowed = 'copy'; }}
          onClick={() => add(kind)} style={{ '--tint': colors[kind] }}>
          <Icon name={kind} />{kinds[kind]}
        </button>)}
    </div>
    <div className="studio-canvas" ref={canvas}>
      <ReactFlow colorMode="dark" nodes={nodes} edges={edges} nodeTypes={nodeTypes}
        onInit={flow => { instance.current = flow; }}
        onNodesChange={changes => {
          onNodesChange(changes);
          const keyboard = changes.filter(c => c.type === 'position' && c.position && c.dragging === undefined);
          if (keyboard.length) move(keyboard);
        }}
        onNodeDragStop={(_event, _node, moved) => move(moved)}
        onDrop={event => {
          event.preventDefault();
          place(event.dataTransfer.getData(mime), instance.current.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
        }}
        onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
        onConnect={connect} onEdgeClick={(_, edge) => open({ edge })}
        deleteKeyCode={null} edgesReconnectable={false}
        fitView fitViewOptions={fit} minZoom={0.18} maxZoom={2.5} nodeExtent={[[-99999, -99999],[99999, 99999]]}
        attributionPosition="bottom-center">
        <Background gap={22} size={1.15} color="#3b485e" />
        <Controls showInteractive={false} fitViewOptions={fit} />
        <MiniMap pannable zoomable nodeColor={n => colors[n.data.node.kind]} nodeBorderRadius={8} />
      </ReactFlow>
      {!demo && graph.nodes.length === 2 && <div className="studio-hint">
        <strong>Соберите маршрут</strong>
        <p>Добавьте входную ноду и соедините цветные точки слева направо.</p>
        <button onClick={sample}>Открыть схему из видео</button>
      </div>}
    </div>
  </div>;
}

function Editor({ initial, onPending }) {
  const { ask } = useDialogs();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial.graph);
  const [example, setExample] = useState(null);
  const [past, undo] = useState([]);
  const [fitKey, fitView] = useState(0);
  const [modal, open] = useState(null);
  const [error, fail] = useState('');
  const [busy, saving] = useState(false);
  const [full, expand] = useState(false);
  const [remote, showRemote] = useState(location.hash === '#/flow/remnawave');
  const live = remote && !example;
  useEffect(() => {
    const changeView = () => {
      showRemote(location.hash === '#/flow/remnawave');
      open(null);
    };
    window.addEventListener('hashchange', changeView);
    return () => window.removeEventListener('hashchange', changeView);
  }, []);
  const lock = useRef(false);
  const graph = example || draft;
  const servers = example ? sampleServers : saved.servers;
  const dirty = draft !== saved.graph;
  const close = () => open(null);
  const refit = () => fitView(n => n + 1);
  function update(next, fit = false) {
    undo(stack => stack.slice(-19).concat(graph));
    if (example) setExample(next);
    else setDraft(next);
    close();
    if (fit) refit();
  }
  function sample(next) {
    close();
    undo([]);
    setExample(next);
    refit();
  }
  async function save() {
    if (lock.current || !dirty) return;
    lock.current = true;
    saving(true);
    try {
      const result = await api('/flow', 'PUT', { graph: draft, revision: saved.revision });
      setSaved({ ...saved, graph: draft, ...result });
      fail('');
    } catch (failure) { fail(failure.message); }
    finally { lock.current = false; saving(false); }
  }
  useEffect(() => {
    onPending(dirty || busy);
    if (!dirty && !busy) return;
    const leave = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', leave);
    const timer = !error && !busy ? setTimeout(save, 1000) : null;
    return () => { clearTimeout(timer); window.removeEventListener('beforeunload', leave); };
  }, [draft, busy, dirty, error]);
  useEffect(() => {
    const escape = e => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { expand(false); refit(); }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  const edit = id => open({ block: graph.nodes.find(n => n.id === id) });
  const fullscreen = <button title="На весь экран" aria-label="На весь экран" aria-pressed={full} onClick={() => { expand(!full); refit(); }}><Icon name="full" /></button>;
  return <FlowPanelProvider demo={!!example}><section className={'studio' + (full ? ' studio-full' : '')}>
    <div className="studio-head">
      <div><h1>Flow Studio</h1><p>{live ? 'Конфигурация панели' : 'Блоки ' + graph.nodes.length + ' · Связи ' + graph.edges.length}</p></div>
      {!example && <FlowViews live={live} />}
      {live ? <RemoteActions /> : <div className="studio-actions">
        {example ? <>
          <button onClick={() => sample(null)}>Выйти из примера</button>
          <Action onClick={async () => {
            if (!await ask('Заменить вашу схему примером? Вымышленные серверы будут отвязаны.')) return;
            const nodes = graph.nodes.map(n => n.servers ? { ...n, servers: [] } : n);
            sample(null);
            setDraft({ ...graph, nodes });
          }}>Взять за основу</Action>
        </> : <>
          <small role="status">{busy ? 'Сохраняю…' : dirty ? 'Не сохранено' : saved.revision ? 'Сохранено · №' + saved.revision : 'Новая схема'}</small>
          <button disabled={!dirty || busy} onClick={save}><Icon name="save" />Сохранить</button>
        </>}
        <Action className="primary" disabled={!example && (busy || dirty)} onClick={async () => {
          const plan = example ? planRouting(graph, servers) : await api('/flow/preview', 'POST', { revision: saved.revision });
          open({ plan });
        }}><Icon name="check" />Проверить</Action>
      </div>}
    </div>
    {error && <p role="alert" className="bad">{error} <button onClick={() => saveFile('flow-backup.json', draft)}>Скачать правки</button></p>}
    {live ? <RemnawaveMap fullscreen={fullscreen} /> : <>
      <div className="studio-toolbar">
        <span>{example ? 'Пример из видео · изменения не сохраняются' : 'Черновик · без изменений на серверах'}</span>
        <button title="Отменить" aria-label="Отменить" disabled={!past.length} onClick={() => {
          (example ? setExample : setDraft)(past.at(-1)); undo(past.slice(0,-1)); refit();
        }}><Icon name="undo" /></button>
        <button onClick={() => open({ list: true })}>Список</button>
        <button onClick={() => open({ edge: link('', '') })}><Icon name="link" />Связать</button>
        <button onClick={() => update(arrange(graph), true)}><Icon name="arrange" />Упорядочить</button>
        {fullscreen}
      </div>
      <StudioCanvas graph={graph} servers={servers} update={update} open={open} demo={!!example} sample={() => sample(sampleGraph())} fitKey={fitKey} />
      {modal?.block && <BlockDialog demo={!!example} graph={graph} servers={servers} block={modal.block} close={close}
        update={next => update(next, next.nodes.length !== graph.nodes.length)} />}
      {modal?.edge && <EdgeDialog graph={graph} edge={modal.edge} close={close} update={update} />}
      {modal?.list && <ListDialog graph={graph} close={close} open={open} />}
      {modal?.plan && <PlanDialog plan={modal.plan} revision={saved.revision} close={close} edit={edit} demo={!!example} />}
    </>}
  </section></FlowPanelProvider>;
}

export function FlowStudio({ onPending }) {
  const [initial, load] = useState(null);
  const [error, fail] = useState('');
  const reload = () => api('/flow').then(load).catch(e => fail(e.message));
  useEffect(() => { void reload(); }, []);
  if (!initial) return error ? <p role="alert">{error} <button onClick={reload}>Повторить</button></p> : <p>Загрузка схемы…</p>;
  return <Editor initial={initial} onPending={onPending} />;
}
