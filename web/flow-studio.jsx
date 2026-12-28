import { domainChecks, domainList, edgeHosts, edgeLabel, targetHost } from '../shared/flow-domains.js';
import { configReader, expandedProxies } from './flow-haproxy.js';
import { ServerNode, ServerDialog, ServicePicker } from './flow-servers.jsx';
import { visibleConnections, groupAssigned, inside, setCollapsed, serverSize, serviceExtent, positionServices, serviceBlock, arrangeServers } from './flow-servers.js';
import { members, services, localLink, visualLink, decorative, withServerNames } from '../shared/flow-servers.js';
import { DnsDialog, checkDns } from './flow-dns.jsx';
import { dnsStatus } from '../shared/flow-dns.js';
import { blockHelp, usePaletteHelp } from './flow-help.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Background, BaseEdge, Controls, getSmoothStepPath, Handle, MarkerType, MiniMap, Position, ReactFlow, useNodesState } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './flow.css';
import { canConnect, front, kinds, newBlock, parseGraph, planRouting, router } from '../shared/flow.js';
import { Action, api, enc, useDialogs } from './ui.jsx';
import { removalMessage, removeBlock, paletteKinds, withCurrentNames, arrange, link, sampleGraph, sampleServers, saveFile } from './flow-data.js';
import { BlockDialog } from './flow-block-dialog.jsx';
import { EdgeDialog, LinkDialog, ListDialog, PlanDialog } from './flow-dialogs.jsx';
import { Icon } from './flow-icons.jsx';
import { FlowPanelProvider, RemoteStatus } from './remnawave.jsx';

const colors = {
  server: '#91c7ff', web: '#66d6ac', panel: '#cfabff', dns: '#62e1d2', gateway: '#ffb778', internet: '#54d5e3', remna: '#78e5b2',
  haproxy: '#799dff', external: '#ff899b', warp: '#c49aff', proxy: '#eb88ca', cdn: '#ffb65e',
  block: '#f28887', openflux: '#61dbcc',
};
const fit = { padding: 0.06, maxZoom: 1.2 };
const mime = 'application/node-router-block';

function StudioNode({ data }) {
  const { node, note, edit } = data;
  if (node.kind === 'internet') return <div className="studio-node" style={{ '--tint': colors.internet }}>
    <Handle type="target" position={Position.Left} />
    <div className="studio-internet"><i><Icon name="internet" /></i><strong>{kinds.internet}</strong></div>
  </div>;
  const status = node.kind === 'dns' && dnsStatus(node.ip, data.records);
  return <div className="studio-node" style={{ '--tint': colors[node.kind] }}>
    {node.kind !== 'gateway' && <Handle type="target" position={Position.Left} />}
    {node.parent && <span className={'service-port' + (data.conflict ? ' bad' : '')}>:{node.port}</span>}
    <button type="button" className={node.parent ? "service-edit" : undefined} onClick={edit}>
      <i><Icon name={node.kind} /></i><span><strong>{status && <b className={'dns-dot ' + status[0]} aria-label={status[1]}>● </b>}{node.name}</strong><small>{note}</small>
        {data.address && <RemoteStatus address={data.address} tag={node.inbound} remnaId={node.remnaId} />}</span>
    </button>
    {node.parent && <Action className="nodrag service-remove" title="Убрать со схемы"
      aria-label={'Убрать со схемы ' + node.name} onClick={data.remove}><Icon name="trash" /></Action>}
    {!['internet','block'].includes(node.kind) && <Handle type="source" position={Position.Right} />}
  </div>;
}
const nodeTypes = { studio: StudioNode, server: ServerNode };

// On a return path in the same row, route below both cards rather than
// through the service names and controls.
function ServiceEdge({ id, sourceX, sourceY, targetX, targetY, style, markerEnd, interactionWidth }) {
  const reverse = targetX < sourceX && Math.abs(sourceY - targetY) < 110;
  const [path] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY,
    sourcePosition: Position.Right, targetPosition: Position.Left, offset: 16,
    centerY: reverse ? Math.max(sourceY, targetY) + 53 : undefined });
  return <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} interactionWidth={interactionWidth} />;
}
const edgeTypes = { service: ServiceEdge };

function StudioCanvas({ raised, raise, dns, graph, servers, update, open, demo, sample, fitKey }) {
  const palette = usePaletteHelp();
  const instance = useRef(null);
  const canvas = useRef(null);
  useEffect(() => {
    const observer = new ResizeObserver(() => instance.current?.fitView(fit));
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);
  const { ask, notify } = useDialogs();
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const connections = useMemo(() => visibleConnections(graph), [graph]);
  const get = id => graph.nodes.find(n => n.id === id);
  useEffect(() => {
    const ordered = [...graph.nodes].sort((a,b) => Number(!!a.parent) - Number(!!b.parent));
    setNodes(ordered.map(node => {
      if (node.kind === 'server') {
        const children = members(graph, node.id);
        const active = raised === node.id && !node.collapsed;
        return { zIndex: active ? 1100 : 0, id: node.id, type: 'server', position: { x: node.x, y: node.y },
          style: serverSize(node, children),
          data: { node, raised: active, children, boundary: connections.some(c => c.target === node.id),
            host: servers.find(s => s.id === node.serverId)?.host,
            edit: () => open({ block: node }), add: () => open({ picker: { box: node } }),
            toggle: () => {
              raise(node.collapsed ? node.id : null);
              update(setCollapsed(graph, node.id, !node.collapsed));
            } } };
      }
      let note = node.tag || 'Общие маршруты', address;
      if (node.kind === 'dns') note = 'DNS · ' + (node.ip || dns[node.domain]?.a[0] || dns[node.domain]?.aaaa[0] || 'Без ожидаемого IP');
      if (node.kind === 'gateway') note = 'Начало подключения';
      if (node.kind === 'haproxy') note = (node.address || 'HAProxy') + ' · ' + graph.edges.filter(e => e.source === node.id && !visualLink(node, get(e.target))).length + ' SNI';
      if (node.host) note = node.host + ':' + node.port;
      if (node.servers) {
        const server = servers.find(s => s.id === node.servers[0]);
        address = node.backend || (node.servers.length === 1 ? server?.host : null);
        note = !node.servers.length ? node.backend || 'Выберите сервер' : server ? (server.name && server.name !== node.name ? server.name : server.host)
          + (node.servers.length > 1 ? ' +' + (node.servers.length - 1) : '') : 'Сервер удалён';
      }
      const parent = get(node.parent);
      if (parent) note = node.engine ? (node.engine === 'nginx' ? 'Nginx' : 'Caddy') :
        node.servers ? 'Xray · ' + node.inbound : node.kind === 'panel' ? 'Только на схеме' : note;
      const siblings = parent && members(graph, parent.id);
      return { id: node.id, type: 'studio', position: { x: node.x, y: node.y },
        ...(parent && { parentId: parent.id, zIndex: raised === parent.id ? 1102 : 1, draggable: true, extent: serviceExtent(parent, siblings),
          hidden: parent.collapsed, selectable: false }),
        data: { node, note, address, conflict: siblings?.some(n => n.id !== node.id && n.port === node.port),
          records: dns[node.domain], edit: () => open({ block: node }),
          remove: async () => {
            if (await ask(removalMessage(graph, node), 'Убрать приложение')) update(removeBlock(graph, node.id));
          } } };
    }));
  }, [graph, servers, dns, raised, connections]);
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
  const checks = domainChecks(graph, servers, dns);
  const edges = connections.map(({ edge, source, target, endpoints, unresolved }) => {
    const from = get(edge.source), to = get(edge.target);
    const visual = visualLink(from, to);
    const local = localLink(from, to);
    const label = edgeLabel(endpoints ? { ...edge, endpoints } : edge, checks, targetHost(graph, servers, edge.target), unresolved);
    const tag = to.kind === 'internet' && router(from.kind) ? edge.outboundTag || 'direct' : '';
    const color = { bad: '#ff8494', 'fb-warn': '#ffcb78', good: '#8de4bd' }[label.status];
    return {
      id: edge.source + ':' + edge.target + ':' + target, ...edge, source, target, data: { original: edge }, animated: !visual,
      zIndex: from.parent || get(target).parent ? 0 : 1, interactionWidth: local ? 16 : 26,
      ...(local && { type: 'service', selectable: false, markerEnd: { type: MarkerType.ArrowClosed, color: '#85d9de' } }),
      style: { strokeDasharray: visual ? '4 6' : undefined, stroke: color || (local ? '#85d9de' : edge.priority ? colors.warp : '#8faac9'), strokeWidth: 2 },
      label: local ? '' : visual ? 'Только на схеме' : label.text || [tag, edge.priority ? '#' + edge.priority : ''].filter(Boolean).join(' · '),
      labelStyle: { fill: color || '#dcc6ff', fontSize: 12 },
      labelBgStyle: { fill: color ? '#142535' : '#35274c' }, labelBgBorderRadius: 5,
    };
  });
  function place(kind, point) {
    if (!paletteKinds.includes(kind)) return;
    if (graph.nodes.length >= 80) return notify('В схеме уже 80 блоков');
    if (services.includes(kind)) {
      const box = inside(graph, point, raised);
      if (box) return open({ block: serviceBlock(graph, box, kind, point) });
      return open({ picker: { kind } });
    }
    const same = graph.nodes.filter(n => n.kind === kind);
    const block = newBlock(kind, crypto.randomUUID(), Math.round(point.x) - 105, Math.round(point.y) - 35);
    if (same.length && kind !== 'server') {
      const suffix = '-' + (same.length + 1);
      block.name += ' ' + (same.length + 1);
      if (block.tag) block.tag += suffix;
      if (block.inbound) block.inbound += suffix;
    }
    open({ block });
  }
  function add(kind) {
    if (services.includes(kind)) return open({ picker: { kind } });
    const x = kind === 'server' ? 390 : front(kind) ? 225 : 615;
    let y = 0;
    while (graph.nodes.some(n => {
      if (n.parent) return false;
      const size = n.kind === 'server' ? serverSize(n, members(graph, n.id)) : { width: 218, height: 74 };
      return n.x < x + 365 && n.x + size.width + 20 > x && n.y < y + 150 && n.y + size.height + 25 > y;
    })) y += 128;
    place(kind, { x: x + 105, y: y + 35 });
  }
  function connect({ source, target }) {
    const service = get(target);
    const external = service?.parent && get(source)?.parent !== service.parent;
    if (external) target = service.parent;
    const existing = graph.edges.find(e => e.source === source && e.target === target);
    if (existing) return open({ edge: existing });
    if (!canConnect(get(source), get(target)))
      return notify('Эти блоки нельзя соединить в таком направлении.');
    const edge = link(source, target);
    const from = get(source), to = get(target);
    if (external) {
      if (from.kind === 'gateway') edge.endpoints = [{ host: targetHost(graph, servers, target), port: service.port }];
      else if (from.kind === 'haproxy' || router(from.kind)) edge.port = service.port;
    }
    if (source === 'gateway' || (from.kind === 'haproxy' && ['server','dns'].includes(to.kind))) return open({ edge });
    if (!localLink(from, to) && router(from.kind)) {
      if (graph.edges.some(e => e.source === source && !e.priority && !visualLink(get(source),get(e.target)))) edge.priority = 100;
      open({ edge });
    } else {
      try { update(parseGraph({ ...graph, edges: graph.edges.concat(edge) })); }
      catch (error) { notify(error.message); }
    }
  }
  return <div className="studio-work">
    <div ref={palette} className="studio-palette">
      <h2>Палитра</h2><p>Сервисы — внутрь VPS</p>
      {paletteKinds.map(kind =>
        <button key={kind} data-help={blockHelp[kind]} draggable onDragStart={e => { e.dataTransfer.setData(mime, kind); e.dataTransfer.effectAllowed = 'copy'; }}
          onClick={() => add(kind)} style={{ '--tint': colors[kind] }}>
          <Icon name={kind} />{kinds[kind]}
        </button>)}
    </div>
    <div className="studio-canvas" ref={canvas}>
      <ReactFlow colorMode="dark" nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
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
        onConnect={connect} onEdgeClick={(_, edge) => open({ edge: edge.data.original })}
        deleteKeyCode={null} edgesReconnectable={false}
        fitView fitViewOptions={fit} minZoom={0.18} maxZoom={2.5} nodeExtent={[[-99999, -99999],[99999, 99999]]}
        attributionPosition="bottom-center">
        <Background gap={22} size={1.15} color="#3b485e" />
        <Controls showInteractive={false} fitViewOptions={fit} />
        <MiniMap pannable zoomable nodeColor={n => colors[n.data.node.kind]} nodeBorderRadius={8} />
      </ReactFlow>
      {!demo && graph.nodes.length === 2 && <div className="studio-hint">
        <strong>Соберите маршрут</strong>
        <p>Добавьте сервер и перетащите внутрь него сервисы.</p>
        <button onClick={sample}>Открыть пример схемы</button>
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
  const [dns, setDns] = useState({});
  const [modal, open] = useState(null);
  const [error, fail] = useState('');
  const [busy, saving] = useState(false);
  const [full, expand] = useState(false);
  const lock = useRef(false);
  const [raised, raise] = useState(null);
  const [inventory, setInventory] = useState(initial.servers);
  const servers = example ? sampleServers : inventory;
  const graph = useMemo(() => withServerNames(example || draft, servers), [example, draft, servers]);
  useEffect(() => {
    let active = true, pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const next = await api('/flow/servers');
        if (active) setInventory(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
      } catch {
        // Keep the last known inventory during a temporary outage.
      } finally { pending = false; }
    }
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 30000);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      clearInterval(timer);
    };
  }, []);
  const [configs] = useState(() => ({
    haproxy: configReader(id => api('/servers/' + enc(id) + '/haproxy-config')),
    nginx: configReader(id => api('/servers/' + enc(id) + '/nginx-config')),
  }));
  useEffect(() => () => {
    configs.haproxy.clear();
    configs.nginx.clear();
  }, [configs]);
  const proxies = example ? '' : expandedProxies(graph, servers).join(',');
  useEffect(() => {
    if (!proxies) return;
    let active = true;
    // Limit speculative reads to one at a time. An explicit click never waits
    // for a different server, and failed preloads can be retried on open.
    async function preload() {
      for (const id of proxies.split(',')) {
        if (!active) break;
        await configs.haproxy.read(id).catch(() => {});
      }
    }
    void preload();
    return () => { active = false; };
  }, [configs, proxies]);
  const dnsNames = example ? '' : [...new Set(graph.edges.flatMap(edgeHosts).filter(Boolean))].sort().join(',');
  useEffect(() => {
    if (!dnsNames) return;
    let active = true;
    checkDns(graph, true).then(records => { if (active) setDns(records); });
    return () => { active = false; };
  }, [dnsNames]);
  const dirty = draft !== saved.graph;
  const close = () => open(null);
  const refit = () => fitView(n => n + 1);
  function update(next, fit = false) {
    if (modal?.block?.parent) {
      fit = false;
      if (next.nodes.length > graph.nodes.length) {
        raise(modal.block.parent);
        next = setCollapsed(next, modal.block.parent, false);
      }
    }
    undo(stack => stack.slice(-19).concat(example || draft));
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
  return <FlowPanelProvider demo={!!example}><section className={'studio' + (full ? ' studio-full' : '')}>
    <div className="studio-head">
      <div><h1>Flow Studio</h1><p>Блоки {graph.nodes.length} · Связи {graph.edges.length}</p></div>
      <div className="studio-actions">
        {example ? <>
          <button onClick={() => sample(null)}>Выйти из примера</button>
          <Action onClick={async () => {
            if (!await ask('Заменить вашу схему примером? Вымышленные серверы будут отвязаны.')) return;
            const nodes = graph.nodes.map(n => n.servers ? { ...n, servers: [] } : n);
            sample(null);
            setDraft({ ...graph, nodes, domains: domainList(draft) });
          }}>Взять за основу</Action>
        </> : <>
          <small role="status">{busy ? 'Сохраняю…' : dirty ? 'Не сохранено' : saved.revision ? 'Сохранено · №' + saved.revision : 'Новая схема'}</small>
          <button disabled={!dirty || busy} onClick={save}><Icon name="save" />Сохранить</button>
        </>}
        <Action className="primary" disabled={!example && (busy || dirty)} onClick={async () => {
          const plan = example ? planRouting(graph, servers) : await api('/flow/preview', 'POST', { revision: saved.revision });
          if (!example) {
            const results = await checkDns(graph);
            setDns(results);
            plan.dns = domainChecks(graph, servers, results).filter(row => row.edges.length);
          }
          open({ plan });
        }}><Icon name="check" />Проверить</Action>
      </div>
    </div>
    {error && <p role="alert" className="bad">{error} <button onClick={() => saveFile('flow-backup.json', draft)}>Скачать правки</button></p>}
    <div className="studio-toolbar">
      <span>{example ? 'Пример · изменения не сохраняются' : 'Черновик · без изменений на серверах'}</span>
      <button title="Отменить" aria-label="Отменить" disabled={!past.length} onClick={() => {
        (example ? setExample : setDraft)(past.at(-1)); undo(past.slice(0,-1)); refit();
      }}><Icon name="undo" /></button>
      {!example && graph.nodes.some(n => !n.parent && (n.servers?.length === 1 || n.kind === 'haproxy' && n.address)) &&
        <Action onClick={async () => {
          const grouped = groupAssigned(graph, servers);
          const count = grouped.nodes.filter(n => n.parent).length - graph.nodes.filter(n => n.parent).length;
          if (await ask('Разместить сервисы по привязкам из реестра (' + count + ')? Раскладка изменится, внутренние связи станут визуальными. Проверьте порты перед публикацией.'))
            update(grouped, true);
        }}>Сгруппировать по серверам</Action>}
      <button onClick={() => open({ list: true })}>Список</button>
      <button onClick={() => open({ link: true })}><Icon name="link" />Связать</button>
      <button onClick={() => update(graph.nodes.some(n => n.kind === 'server') ? arrangeServers(graph) : arrange(graph), true)}><Icon name="arrange" />Упорядочить</button>
      <button title="На весь экран" aria-label="На весь экран" aria-pressed={full} onClick={() => { expand(!full); refit(); }}><Icon name="full" /></button>
    </div>
    <StudioCanvas raised={raised} raise={raise} dns={dns} graph={graph} servers={servers} update={update} open={open} demo={!!example} sample={() => sample(sampleGraph())} fitKey={fitKey} />
    {modal?.picker && <ServicePicker graph={graph} {...modal.picker} open={open} close={close} />}
    {modal?.block && (modal.block.kind === 'server' || decorative(modal.block) || (modal.block.kind === 'haproxy' && modal.block.parent))
      ? <ServerDialog configs={configs} demo={!!example} block={modal.block} graph={graph} servers={servers} close={close}
        update={next => update(next, next.nodes.length !== graph.nodes.length)} />
      : modal?.block?.kind === 'dns' ? <DnsDialog graph={graph} block={modal.block} demo={!!example} close={close}
      remember={data => setDns(prev => ({ ...prev, [data.domain]: data }))}
      update={next => update(next, next.nodes.length !== graph.nodes.length)} /> : modal?.block && modal.block.kind !== 'internet' && <BlockDialog demo={!!example} graph={graph} servers={servers} block={modal.block} close={close}
      update={next => update(next, next.nodes.length !== graph.nodes.length)} />}
    {modal?.link && <LinkDialog {...{ graph, close, open }} />}
    {modal?.edge && <EdgeDialog graph={graph} servers={servers} demo={!!example} edge={modal.edge} close={close} update={update} />}
    {modal?.list && <ListDialog graph={graph} close={close} open={open} />}
    {modal?.plan && <PlanDialog plan={modal.plan} revision={saved.revision} close={close} edit={edit} demo={!!example} />}
  </section></FlowPanelProvider>;
}

export function FlowStudio({ onPending }) {
  const [initial, load] = useState(null);
  const [error, fail] = useState('');
  const reload = () => api('/flow').then(data => load({ ...data, graph: positionServices(withCurrentNames(data.graph)) })).catch(e => fail(e.message));
  useEffect(() => { void reload(); }, []);
  if (!initial) return error ? <p role="alert">{error} <button onClick={reload}>Повторить</button></p> : <p>Загрузка схемы…</p>;
  return <Editor initial={initial} onPending={onPending} />;
}
