import { useEffect, useRef, useState } from 'react';
import { Action, Badge, Card, Form, JsonPreview, Modal, NodeStatus, PageTemplates, SshFields, Submit, api, date, enc, nodeHealthState, useDialogs, withFingerprint } from './ui.jsx';
import { DomainCheck, RemnaDeploymentFields } from './deployments.jsx';
import { discoveredRemnaNodes } from './registry.js';
import { InstallStages } from './diagnostics.jsx';

const labels = { ready: 'Готова', awaiting_dns: 'Ожидает DNS', pending: 'В очереди', installing: 'Установка', error: 'Ошибка', disabled: 'Синхронизация выключена', prepared: 'Подготовлена' };

function useNodes(path, load = api) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  async function reload() {
    setData(await load(path));
    setError('');
  }
  useEffect(() => {
    const refresh = () => reload().catch(failure => setError(failure.message));
    void refresh();
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [path, load]);
  return { data, error, reload, setError };
}

function RouteEditor({ initial, reload, revision: initialRevision }) {
  const { ask } = useDialogs();
  const [revision] = useState(initialRevision);
  const [rows, setRows] = useState(() => initial.map(route => ({ ...route, key: crypto.randomUUID() })));
  const update = (key, change) => setRows(current => current.map(row => row.key === key ? { ...row, ...change } : row));
  return <Card>
    <h2>Общие маршруты</h2>
    <p>Клиент может использовать один адрес HAProxy для всех маршрутов. HAProxy выбирает конечную ноду по TLS SNI, который клиент передаёт отдельно от адреса подключения.</p>
    <p>Например, SNI и адрес конечной ноды могут оба быть <code>de.neso.host</code>, если этот домен указывает на конечную ноду. Изменения применяются к нодам с включённой синхронизацией.</p>
    <Form onSave={async () => {
      if (!await ask('Применить общие маршруты ко всем включённым нодам?')) return;
      await api('/cdn/routes', 'PUT', { revision, routes: rows.map(({ sni, target, port }) => ({ sni:sni.trim(), target:target.trim(), port:Number(port) })) });
      await reload();
    }}>
      {rows.map(({ key, sni, target, port }) => <div key={key} className="cdn-route instance">
        <label>TLS SNI клиента<input value={sni} required onChange={event => update(key, { sni:event.target.value })} /></label>
        <label>Адрес конечной ноды (домен или IPv4)<input value={target} required onChange={event => update(key, { target:event.target.value })} /></label>
        <label>Порт конечной ноды<input type="number" min="1" max="65535" value={port} required onChange={event => update(key, { port:event.target.value })} /></label>
        <Action className="danger" onClick={() => setRows(current => current.filter(row => row.key !== key))}>Убрать</Action>
      </div>)}
      <div className="row"><Action onClick={() => setRows(current => [...current, { key:crypto.randomUUID(), sni:'', target:'', port:443 }])}>+ Маршрут</Action><button className="primary">Сохранить и применить ко всем</button></div>
    </Form>
  </Card>;
}

async function confirmSetup(target, values, ask) {
  if (!await ask(`Настроить ${target.name} (${target.host}:${target.sshPort})? Установщик может менять пакеты, контейнеры и правила сети. Для управления сервисом сохранится отдельная копия доступа SSH.`, 'Разрешить изменения на сервере?')) return null;
  return { ...values, serverId: target.id, confirmInstall: true };
}

export function Cdn({ showDetails, target, back }) {
  const { ask } = useDialogs();
  const { data, reload, error, setError } = useNodes('/cdn');
  const [editing, setEditing] = useState(target ? 'new' : null);
  const [reuseCaddy, setReuseCaddy] = useState(false);
  const [logNodeId, setLogNodeId] = useState(null);
  const [routeVersion, setRouteVersion] = useState(0);
  const logNode = data?.nodes.find(node => node.id === logNodeId);
  function openSettings(node) {
    setReuseCaddy(node.reuseCaddy === true);
    setEditing(node);
  }
  async function save(values) {
    if (editing === 'new' || (!editing.appliedRevision && editing.status !== 'installing')) {
      values.reuseCaddy = reuseCaddy;
    }
    if (editing === 'new') {
      const connection = target ? await confirmSetup(target, values, ask) : await withFingerprint(values, ask);
      if (!connection) return;
      await api('/cdn/nodes', 'POST', connection);
    } else await api(`/cdn/nodes/${enc(editing.id)}`, 'PATCH', values);
    setEditing(null);
    await reload();
  }
  return <section className="page">
    <header><div><div className="eyebrow">ИНФРАСТРУКТУРА</div><h1>Серверы / CDN</h1><p>HAProxy, домены, маршруты и резервные страницы.</p></div><Action className="primary" onClick={back}>К серверам</Action></header>
    {error && <p className="bad" role="alert">{error}</p>}
    {data && <RouteEditor key={routeVersion} initial={data.routes} revision={data.revision} reload={async () => { await reload(); setRouteVersion(n => n + 1); }} />}
    <div className="section-heading"><h2>Серверы</h2><Action onClick={async () => { await reload(); setRouteVersion(n => n + 1); }} onError={setError}>Обновить</Action></div>
    <div className="stack">{data?.nodes.length ? data.nodes.map(node => {
      const path = `/cdn/nodes/${enc(node.id)}`;
      const running = node.containers?.haproxy || node.containers?.decoy;
      const change = async (suffix, method, body) => { await api(`${path}${suffix}`, method, body); await reload(); };
      return <Card key={node.id} className={`node-card node-${nodeHealthState(node)}`}>
        <div className="node-card-heading"><h2>{node.name}</h2><NodeStatus node={node} label={labels[node.status]} /></div>
        {!node.enabled && running && <div><Badge color="node-stopped">Синхронизация на паузе</Badge></div>}
        <p>{node.domain} · HAProxy TCP {node.listenPort} · SSH {node.host}:{node.sshPort}</p>
        <p className="meta">{node.step} · {node.appliedRoutes === data.revision ? 'Маршруты применены' : 'Маршруты ещё не применены'}</p>
        <InstallStages kind="cdn" node={node} />
        {node.containers && <p>HAProxy: {node.containers.haproxy ? 'работает' : 'остановлен'} · Caddy: {node.reuseCaddy ? 'существующий сервис' : node.containers.decoy ? 'работает' : 'остановлен'}</p>}
        <div className="row">
          <Action onClick={() => openSettings(node)}>{node.reuseCaddy ? 'Настройки' : 'Настройки и заглушка'}</Action>
          {!node.reuseCaddy && <Action onClick={() => showDetails(node.domain, <JsonPreview src={`${path}/preview`} title="Предпросмотр резервной страницы" />)}>Предпросмотр</Action>}
          <Action onClick={() => setLogNodeId(node.id)}>Журнал</Action>
          <Action onClick={async () => {
            if (!node.enabled && !await ask(`Установить и синхронизировать HAProxy на ${node.host}?`)) return;
            await change('', 'PATCH', { enabled:!node.enabled, confirmFingerprint:node.fingerprint });
          }} title={node.enabled ? 'Приостанавливает обновление конфигурации. Контейнеры продолжат работать.' : undefined}>{node.enabled ? 'Приостановить синхронизацию' : 'Включить синхронизацию'}</Action>
          {node.enabled && node.status !== 'installing' && <Action onClick={async () => { if (await ask('Проверить конфигурацию и обновить изменённые компоненты?')) await change('', 'PATCH', {}); }}>Применить заново</Action>}
          {node.appliedRevision && node.containers && node.status !== 'installing' && <Action onClick={async () => {
            if (!running || await ask('Остановить контейнеры? Трафик прервётся.')) await change(`/containers/${running ? 'stop' : 'start'}`, 'POST');
          }}>{running ? 'Остановить контейнеры' : 'Запустить контейнеры'}</Action>}
          {!node.deploymentId && <Action className="danger" onClick={async () => { if (await ask('Убрать сервер из панели? Контейнеры останутся.')) await change('', 'DELETE'); }}>Убрать из панели</Action>}
        </div>
      </Card>;
    }) : <p className="empty">Добавьте сервер по SSH или создайте ноду в разделе «Развёртывания».</p>}</div>
    {logNode && <CdnLog key={logNode.id} node={logNode} close={() => setLogNodeId(null)} />}
    {editing && <Modal title={editing === 'new' ? (target ? 'HAProxy · ' + target.name : 'Добавить сервер по SSH') : 'Настройки сервера'} close={() => target && editing === 'new' ? back() : setEditing(null)}>
      <Form onSave={save}>
        <label>Название<input name="name" maxLength="120" required defaultValue={editing.name || target?.name} /></label>
        {editing === 'new' && (target ? <p>{target.host} · Ubuntu 24.04 · требуется root или sudo</p> : <SshFields />)}
        <div className="cols"><label>Домен заглушки<input name="domain" required defaultValue={editing.domain} /></label><label>Порт HAProxy<input type="number" name="listenPort" min="1" max="65535" required defaultValue={editing.listenPort ?? 443} /></label></div>
        <label className="check"><input type="checkbox" checked={reuseCaddy} onChange={event => setReuseCaddy(event.target.checked)} disabled={Boolean(editing.appliedRevision) || editing.status === 'installing'} /> Использовать существующий Caddy на 127.0.0.1:8443</label>
        {reuseCaddy ? <p className="meta">Заглушку обслуживает существующий Caddy. Страница меняется в его настройках на сервере.</p> : <>
          <p className="meta">При первой установке панель создаст свой контейнер Caddy. Для этого порты 80 и 8443 должны быть свободны.</p>
          <PageTemplates value={editing.template} />
        </>}
        <Submit />
      </Form>
    </Modal>}
  </section>;
}

function Log({ entries }) {
  return <pre>{entries?.map(entry => `${date(entry.time)} · ${entry.message}`).join('\n\n') || 'Нет событий'}</pre>;
}

function CdnLog({ node, close }) {
  const [tab, setTab] = useState('errors');
  return <Modal title={`Журнал: ${node.name}`} close={close} wide>
    <div className="stack">
      <div className="row" role="group" aria-label="Разделы журнала">
        <Action aria-pressed={tab === 'errors'} className={tab === 'errors' ? 'primary' : undefined} onClick={() => setTab('errors')}>Ошибки</Action>
        <Action aria-pressed={tab === 'haproxy'} className={tab === 'haproxy' ? 'primary' : undefined} onClick={() => setTab('haproxy')}>HAProxy</Action>
      </div>
      {tab === 'errors' ? <Log entries={node.logs} /> : <HaproxyLog path={`/cdn/nodes/${enc(node.id)}/haproxy-logs`} />}
    </div>
  </Modal>;
}

function HaproxyLog({ path }) {
  const [output, setOutput] = useState(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('connecting');
  const following = status === 'live' || status === 'connecting';
  const log = useRef(null);
  const atEnd = useRef(true);

  useEffect(() => {
    if (!following) return;
    const stream = new EventSource(`/api${path}/stream`);
    let received = false;
    stream.onopen = () => setStatus('live');
    stream.addEventListener('log', event => {
      const chunk = JSON.parse(event.data);
      const first = !received;
      received = true;
      setOutput(previous => ((first ? '' : previous ?? '') + chunk).slice(-48000));
    });
    stream.addEventListener('finished', event => {
      stream.close();
      setError(JSON.parse(event.data));
      setStatus('finished');
    });
    stream.onerror = () => {
      stream.close();
      setError('Соединение с трансляцией потеряно');
      setStatus('finished');
    };
    return () => stream.close();
  }, [path, following]);

  useEffect(() => {
    if (log.current && atEnd.current) log.current.scrollTop = log.current.scrollHeight;
  }, [output]);

  return <>
    <div className="row">
      <Action onClick={() => {
        if (following) return setStatus('paused');
        setError('');
        setStatus('connecting');
      }}>{following ? 'Пауза' : 'Возобновить'}</Action>
      <span role="status" className="meta">{({ connecting: 'Подключаемся…', live: 'В эфире', paused: 'На паузе', finished: 'Трансляция завершена' })[status]}</span>
    </div>
    {error && <p className="bad" role="alert">{error}</p>}
    <pre ref={log} tabIndex={0} onScroll={event => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      atEnd.current = scrollHeight - scrollTop - clientHeight < 8;
    }}>{output || 'Ожидаем записи HAProxy…'}</pre>
  </>;
}

async function loadRemnawave(path) {
  const [managed, registry] = await Promise.allSettled([api(path), api('/servers')]);
  return {
    nodes: managed.value?.nodes ?? [],
    discovered: discoveredRemnaNodes(registry.value ?? []),
    warning: [managed, registry].filter(result => result.status === 'rejected')
      .map(result => result.reason.message).join(' '),
  };
}

export function Remnawave({ showDetails, target, back, openServer }) {
  const { ask } = useDialogs();
  const { data, error, reload, setError } = useNodes('/remnawave', loadRemnawave);
  const [adding, setAdding] = useState(Boolean(target));
  const [editingPage, setEditingPage] = useState(null);
  async function save(values, fields) {
    const connection = target ? await confirmSetup(target, values, ask) : await withFingerprint(values, ask);
    if (!connection) return;
    await api('/remnawave/nodes', 'POST', { ...connection, secretKey:values.secretKey.trim(), mode: values.remnaMode, domain: values.remnaDomain,
      protectSsh:fields.has('protectSsh'), optimizeTcp:fields.has('optimizeTcp'), runContainer:fields.has('runContainer') });
    setAdding(false);
    await reload();
  }
  return <section className="page">
    <header><div><div className="eyebrow">ИНФРАСТРУКТУРА</div><h1>Remnawave</h1><p>Установка и управление нодами Remnawave.</p></div><Action className="primary" onClick={back}>К серверам</Action></header>
    <div className="section-heading"><h2>Ноды Remnawave</h2><Action onClick={reload} onError={setError}>Обновить</Action></div>
    {error && <p className="bad" role="alert">{error}</p>}
    {data?.warning && <p className="bad" role="alert">{data.warning}</p>}
    <div className="stack">
    {!data && !error && <p role="status">Загрузка…</p>}
    {data?.nodes.map(node => {
      const path = `/remnawave/nodes/${enc(node.id)}`;
      return <Card key={node.id} className={`node-card node-${nodeHealthState(node)}`}>
        <div className="node-card-heading"><h2>{node.name}</h2><NodeStatus node={node} label={labels[node.status]} /></div>
        <p>{node.host} · порт управления {node.nodePort} · {node.mode === 'self-sni' ? `Self-SNI · ${node.domain} · 127.0.0.1:${node.transportPort}` : node.mode === 'websocket' ? `WebSocket · ${node.domain}${node.wsPath} · 127.0.0.1:${node.transportPort}` : `HTTP-страница ${node.pagePort ?? 8080}`}</p><p>{node.step}</p>
        <InstallStages kind="remna" node={node} />
        {node.firewallPending && <p className={node.firewallError ? 'bad' : 'meta'}>{node.firewallError || 'Ожидается обновление firewall'}</p>}
         {node.dnsPending && <DomainCheck node={node} reload={reload} />}
         {node.pendingTransportPort && <p className={node.transportError ? 'bad' : 'meta'}>
          {node.transportError ? `Не удалось сменить порт на ${node.pendingTransportPort}: ${node.transportError}` : `Ожидается смена порта на ${node.pendingTransportPort}`}
        </p>}
        <div className="row"><Action onClick={() => showDetails(node.name, <JsonPreview src={`${path}/preview`} title="Предпросмотр страницы Remnawave" />)}>Предпросмотр страницы</Action>
          <Action disabled={!['ready', 'prepared'].includes(node.status)} onClick={() => setEditingPage(node)}>Изменить заглушку</Action>
          <Action onClick={() => showDetails(`Журнал: ${node.name}`, <Log entries={node.logs} />)}>Логи</Action>
           {node.status === 'error' && <Action onClick={async () => { await api(`${path}/retry`, 'POST'); await reload(); }}>Повторить установку</Action>}
           {!node.deploymentId && !['pending', 'installing'].includes(node.status) && <Action className="danger" onClick={async () => { if (await ask('Удалить ноду из панели? Контейнеры на сервере останутся.')) { await api(path, 'DELETE'); await reload(); } }}>Удалить из панели</Action>}</div>
      </Card>;
    })}
    {data?.discovered.map(server => (
      <Card key={server.id} className="node-card">
        <div className="node-card-heading">
          <h2>{server.name || server.host}</h2>
          <span className="meta">Обнаружена по SSH</span>
        </div>
        <p>{server.host} · SSH {server.sshPort}</p>
        {server.error && <p className="bad">Последняя проверка не удалась. Показаны сохранённые данные.</p>}
        <div className="row"><Action onClick={() => openServer(server.id)}>Открыть сервер</Action></div>
      </Card>
    ))}
    {data && !data.warning && !data.nodes.length && !data.discovered.length &&
      <p className="empty">Ноды Remnawave ещё не добавлены.</p>}
    </div>
    {adding && <Modal title="Добавить ноду Remnawave" close={() => target ? back() : setAdding(false)}><Form onSave={save}>
      {target ? <p>{target.host} · Ubuntu 24.04 · требуется root или sudo</p> : <SshFields />}<RemnaDeploymentFields draft={target || {}} />
       <Submit>Добавить ноду</Submit>
    </Form></Modal>}
    {editingPage && <Modal title={`Заглушка: ${editingPage.name}`} close={() => setEditingPage(null)}>
      <Form onSave={async ({ template }) => {
        await api(`/remnawave/nodes/${enc(editingPage.id)}/page`, 'PUT', { template });
        setEditingPage(null);
        await reload();
      }}>
        <PageTemplates value={editingPage.template} includeStatus />
        <Submit />
      </Form>
    </Modal>}
  </section>;
}
