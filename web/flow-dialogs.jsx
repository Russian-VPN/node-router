import { internetExits } from './flow-remnawave.js';
import { visualLink } from '../shared/flow-servers.js';
import { dnsName, dnsIp } from '../shared/flow-dns.js';
import { domainList, parseDomains, targetHost } from '../shared/flow-domains.js';
import { DnsResult, useDns } from './flow-dns.jsx';
import { HostFields } from './flow-remnawave-fields.jsx';
import { RemoteEditor, FlowProfile, useFlowPanel } from './remnawave.jsx';
import { useState } from 'react';
import { canConnect, fields, kinds, parseGraph, router } from '../shared/flow.js';
import { Action, Form, Modal, api, useDialogs } from './ui.jsx';
import geosite from './geosite.json';
import { Icon } from './flow-icons.jsx';
import { link, mergeProfile, proxyInputs, saveFile } from './flow-data.js';

const hints = {
  geosite: 'youtube, category-ru', geoip: 'ru, de, private', domain: 'example.org, example.com', port: '80, 443, 1000-2000', network: 'tcp, udp',
};
const popular = ['youtube', 'google', 'github', 'microsoft', 'telegram', 'discord', 'netflix', 'apple', 'amazon', 'spotify', 'category-ru', 'category-ads-all'];
function CategoryPicker({ selected, change }) {
  const [query, search] = useState('');
  const matches = query.trim() ? geosite.filter(name => name.includes(query.trim().toLowerCase())).slice(0, 24) : popular;
  return <div className="studio-chips">
    <input type="search" placeholder={'Поиск по категориям GeoSite (' + geosite.length + ')'} aria-label="Поиск по категориям GeoSite"
      value={query} onChange={e => search(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
    {matches.map(name => <button type="button" key={name} aria-pressed={selected.includes(name)}
      onClick={() => change((selected.includes(name) ? selected.filter(v => v !== name) : selected.concat(name)).join(', '))}>{name}</button>)}
    {!matches.length && <small>Нет совпадений. Свою категорию можно ввести в поле значений.</small>}
  </div>;
}

function AddressField({ graph, servers, to, value, change, proxy, demo }) {
  const domains = domainList(graph);
  const server = targetHost(graph, servers, to);
  const choices = [...new Set([server, ...domains.map(n => n.domain)].filter(Boolean))];
  const name = dnsName(value);
  const records = useDns(!demo && name);
  const expected = domains.find(n => n.domain === name)?.ip;
  const serverIp = dnsIp(server);
  const ip = expected || serverIp;
  return <>
    {!proxy && <label>Адрес подключения
      <select value={choices.includes(value) ? value : ''} onChange={e => change(e.target.value)}>
        <option value="">Ввести вручную</option>
        {choices.map(host => <option key={host} value={host}>{host}{host === server ? ' · сервер' : ''}</option>)}
      </select>
    </label>}
    {proxy && <datalist id="proxy-addresses">{choices.map(host => <option key={host} value={host} />)}</datalist>}
    <label>{proxy ? 'Домен или IPv4 назначения' : 'Домен или IP'}
      <input value={value} list={proxy ? 'proxy-addresses' : undefined} placeholder={proxy ? server || 'Из реестра' : 'vpn.example.org'} maxLength={253}
        onChange={e => change(e.target.value)} /></label>
    {!demo && name && (records ? <DnsResult ip={ip} records={records} /> : <small>Проверяем DNS…</small>)}
    {serverIp && ((expected && expected !== serverIp) || (dnsIp(value) && dnsIp(value) !== serverIp)) &&
      <small className="fb-warn">Адрес отличается от IP сервера {serverIp}. Проверьте CDN или прокси.</small>}
  </>;
}

function ConnectionAddress({ graph, servers, to, demo, value, change, remove, open }) {
  const { panel } = useFlowPanel();
  const [selection, select] = useState('');
  return <div className="rw-block">
    <div className="rw-block-row"><strong>Адрес из подписки</strong>
      <button type="button" onClick={remove}>Убрать адрес</button>
    </div>
    <AddressField {...{ graph, servers, to, demo }} value={value.host} change={host => change({ host })} />
    <label>Порт<input type="number" min="1" max="65535" required={!!value.host.trim()}
        value={value.port || ''} onChange={e => change({ port: Number(e.target.value) })} /></label>
    {panel?.connected && panel.hosts && <HostFields {...{ graph, panel, open, selection, select, change }}
      block={value} hosts={panel.hosts} />}
  </div>;
}

export function LinkDialog({ graph, close, open }) {
  const [from, source] = useState('');
  const [to, target] = useState('');
  const node = graph.nodes.find(n => n.id === from);
  const label = n => (n.parent ? graph.nodes.find(box => box.id === n.parent)?.name + ' / ' : '') + n.name;
  const options = nodes => <><option value="">Выберите блок</option>{nodes.map(n => <option key={n.id} value={n.id}>{label(n)}{n.name !== kinds[n.kind] && ' · ' + kinds[n.kind]}</option>)}</>;
  return <Modal title="Новая связь" close={close}>
    <Form className="studio-form" onSave={() => {
      if (graph.edges.some(e => e.source === from && e.target === to)) throw new Error('Такая связь уже существует');
      open({ edge: link(from, to) });
    }}>
      <label>Откуда<select required value={from} onChange={e => { source(e.target.value); target(''); }}>
        {options(graph.nodes.filter(n => !['internet','block','server'].includes(n.kind)))}
      </select></label>
      <label>Куда<select required disabled={!node} value={to} onChange={e => target(e.target.value)}>
        {options(graph.nodes.filter(n => canConnect(node, n)))}
      </select></label>
      <div className="row actions">
        <button type="button" onClick={close}>Отмена</button>
        <button className="primary" disabled={!from || !to}>Далее</button>
      </div>
    </Form>
  </Modal>;
}

export function EdgeDialog({ graph, edge, close, update, servers, demo }) {
  const { accept, panel, error } = useFlowPanel();
  const [remote, open] = useState(null);
  const [addresses, setAddresses] = useState(() => (edge.endpoints?.length ? edge.endpoints : [{ host: '', port: 443 }])
    .map((item, key) => ({ ...item, key })));
  const { source: from, target: to } = edge;
  const edit = graph.edges.some(e => e.source === edge.source && e.target === edge.target);
  const node = graph.nodes.find(n => n.id === from);
  const end = graph.nodes.find(n => n.id === to);
  const internet = router(node?.kind) && end?.kind === 'internet';
  const exits = internet && internetExits(panel?.syncedAt && panel.connected && !panel.error && !error ? panel : null, node, servers);
  const [selection, selectExit] = useState(null);
  const outbound = selection ?? edge.outboundTag ?? (edit ? 'direct' : exits?.preferred ?? 'direct');
  const [specific, choose] = useState(!!edge.priority);
  const [priority, order] = useState(edge.priority || 100);
  const [rows, set] = useState(edge.conditions.length ? edge.conditions.map(c => ({ type: c.type, text: c.values.join(', ') })) : [{ type: 'geosite', text: '' }]);
  const replace = (i, row) => set(rows.map((r, k) => i === k ? row : r));
  const visual = visualLink(node, end);
  const proxy = node?.kind === 'haproxy' && ['server','dns'].includes(end?.kind);
  const directProxy = proxy && end.kind === 'server';
  const inputs = directProxy ? proxyInputs(graph, to) : [];
  const [selected, selectInput] = useState(() => inputs.find(n => n.port === edge.port)?.id ||
    (!edge.port && inputs.length === 1 ? inputs[0].id : ''));
  const receiver = inputs.find(n => n.id === selected);
  const [override, setOverride] = useState(!!edge.domain);
  const [destination, setDestination] = useState(edge.domain || '');
  const [sni, setSni] = useState(edge.sni || '');
  const conditional = !visual && router(node?.kind) && specific;
  const conditions = conditional ? rows.map(r => ({ type: r.type, values: r.text.trim().split(/[,\s]+/).filter(Boolean) })) : [];
  const next = { source: from, target: to, priority: conditional ? priority : 0, conditions };
  if (internet) next.outboundTag = outbound.trim();
  const client = node?.kind === 'gateway';
  const [port, setPort] = useState(edge.port || 443);
  const dns = end?.kind === 'dns';
  const needsPort = dns || proxy || (router(node?.kind) && end?.kind === 'server');
  if (directProxy && override) next.domain = destination.trim();
  if (proxy) next.sni = sni.trim();
  if (needsPort) next.port = directProxy ? receiver?.port : port;
  else if (client) {
    const endpoints = addresses.filter(a => a.host.trim()).map(({ key, ...a }) => ({ ...a, host: a.host.trim() }));
    if (endpoints.length) next.endpoints = endpoints;
  }
  const without = { ...graph, domains: domainList(graph), edges: graph.edges.filter(e => e.source !== edge.source || e.target !== edge.target) };
  return <Modal title={client ? 'Подключение клиента' : 'Маршрутизация'} close={close}>
    <Form className="studio-form" onSave={() => {
      if (directProxy && override && !destination.trim()) throw new Error('Укажите адрес в разделе «Дополнительно» или отключите «Другой адрес назначения».');
      if (directProxy && !receiver) throw new Error('Выберите принимающее приложение.');
      if (conditional && !rows.length) throw new Error('Добавьте условие');
      const edited = parseGraph({ ...without, edges: [...without.edges, next] });
      update({ ...edited, domains: parseDomains(domainList(edited)) });
    }}>
      {internet && <label>Выход Xray
        {exits ? <select required value={outbound} onChange={e => selectExit(e.target.value)}>
          <option value="" disabled>Выберите выход</option>
          {outbound && !exits.tags.includes(outbound) && <option value={outbound}>{outbound} · нет в профиле</option>}
          {exits.tags.map(tag => <option key={tag} value={tag}>{tag}</option>)}
        </select> : <input required maxLength={80} value={outbound} onChange={e => selectExit(e.target.value)} />}
        {exits && !exits.tags.length && <small className="fb-warn">В привязанных профилях нет доступного общего выхода.</small>}
      </label>}
      {proxy && <label>SNI клиента<input value={sni} onChange={e => setSni(e.target.value)} placeholder="vpn.example.org" required /></label>}
      {directProxy && <>
        {!inputs.length ? <small className="bad">На сервере нужен вход Remnawave Node с портом, который не занят другим приложением.</small>
          : (inputs.length > 1 || !receiver) && <label>Принимающее приложение
            <select required value={selected} onChange={e => selectInput(e.target.value)}>
              <option disabled value="">Выберите вход</option>
              {inputs.map(n => <option value={n.id} key={n.id}>{n.name} · {n.inbound} · {n.port}</option>)}
            </select>
          </label>}
        <details className="studio-profile">
          <summary>Дополнительно{override && ' · свой адрес'}</summary>
          <div className="stack">
            <small>Адрес из реестра · {targetHost(graph, servers, to) || 'сервер не найден'}{receiver && ' · порт ' + receiver.port}</small>
            <label className="check"><input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />Другой адрес назначения</label>
            {override && <AddressField {...{ graph, servers, to, demo }} proxy value={destination} change={setDestination} />}
          </div>
        </details>
      </>}
      {needsPort && !directProxy ? <label>Порт подключения · {end.domain || end.name}<input type="number" required min="1" max="65535"
        value={port || ''} onChange={e => setPort(Number(e.target.value))} /></label> : client && !end?.parent && end && <>
        {end.kind === 'server' && <div className="studio-summary">
        Порты приложений
        {graph.nodes.filter(n => n.parent === to).map(n => <p key={n.id}>:{n.port} → {n.name}</p>)}
        {!graph.nodes.some(n => n.parent === to) && <p>Добавьте сервисы внутрь сервера.</p>}
      </div>}
        {addresses.map(item => <ConnectionAddress key={item.key} {...{ graph, servers, to, demo }} value={item} open={open}
          change={patch => setAddresses(addresses.map(a => a === item ? { ...a, ...patch } : a))}
          remove={() => setAddresses(addresses.filter(a => a !== item))} />)}
        {addresses.length < 80 && <button type="button" onClick={() => setAddresses([...addresses,
          { key: crypto.randomUUID(), host: '', port: 443 }])}>＋ Добавить адрес</button>}
        <small>Укажите адрес из подписки. Без адреса связь относится ко всем портам сервера.</small>
      </>}
      {!visual && router(node?.kind) && <div className="cols studio-modes">{[false, true].map(value =>
        <button key={String(value)} type="button" aria-pressed={specific === value} onClick={() => choose(value)}>
          {value ? 'Только выбранный' : 'Весь трафик'}<small>{value ? 'По условиям' : 'Основной маршрут'}</small>
        </button>)}</div>}
      {conditional && <>
        <label>Приоритет · сначала больший<input type="number" value={priority || ''} min={1} max={9999} required onChange={e => order(Number(e.target.value))} /></label>
        {rows.map((row, i) => <div className="studio-condition" key={i}>
          <label>Тип<select value={row.type} onChange={e => replace(i, { type: e.target.value, text: '' })}>
            {Object.entries(fields).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>Значения через запятую<input required value={row.text} placeholder={hints[row.type]} onChange={e => replace(i, { ...row, text: e.target.value })} /></label>
          <button type="button" aria-label="Убрать условие" disabled={rows.length === 1} onClick={() => set(rows.filter((_, k) => i !== k))}>×</button>
          {row.type === 'geosite' && <CategoryPicker selected={conditions[i].values}
            change={text => replace(i, { ...row, text })} />}
        </div>)}
        {rows.length < Object.keys(fields).length && <button type="button" onClick={() => set([...rows, { type: Object.keys(fields).find(k => !rows.some(r => r.type === k)), text: '' }])}>＋ Добавить условие</button>}
        <p>Значения внутри поля и списки GeoSite и доменов объединяются по «ИЛИ». Разные поля Xray должны совпасть вместе.</p>
      </>}
      {visual && <small>Только на схеме · конфигурация не изменится</small>}
      <div className="row actions">
        {edit && <button type="button" className="danger" onClick={() => update(without)}>Удалить связь</button>}
        <button type="button" onClick={close}>Отмена</button><button className="primary" disabled={directProxy && !receiver}>{edit ? 'Готово' : 'Создать связь'}</button>
      </div>
    </Form>
    <RemoteEditor modal={remote} close={() => open(null)} saved={value => { accept(value); open(null); }} />
  </Modal>;
}

export function ListDialog({ graph, close, open }) {
  const name = id => {
    const n = graph.nodes.find(n => n.id === id);
    return n.parent ? graph.nodes.find(b => b.id === n.parent).name + ' / ' + n.name : n.name;
  };
  return <Modal title="Блоки и связи" close={close}>
    <div className="studio-list">
      {graph.nodes.filter(n => n.kind !== 'internet').map(n => <button key={n.id} onClick={() => open({ block: n })}>
        <Icon name={n.kind} />{name(n.id)}
      </button>)}
      <h2>Маршруты</h2>
      {graph.edges.map(e => <button key={e.source + ':' + e.target} onClick={() => open({ edge: e })}>
        {name(e.source)} → {name(e.target)}{e.outboundTag && ' · ' + e.outboundTag}{e.sni && ' · SNI ' + e.sni}{e.domain && ' → ' + e.domain}{e.port ? ':' + e.port : ''}{e.endpoints?.map(a => ' · ' + a.host + ':' + a.port)}{e.priority ? ' · #' + e.priority : ''}
      </button>)}
      <button className="primary" onClick={() => open({ link: true })}>Добавить связь</button>
    </div>
  </Modal>;
}

function Profile({ profile, demo, panel, accept, plan, revision }) {
  const [error, fail] = useState('');
  const { routing, server, port, sni } = profile;
  return <details className="studio-profile">
    <summary>{server} · {profile.name} · правил {routing.rules.length}</summary>
    <p>{profile.host}:{port} {sni}</p>
    {!demo && panel?.syncedAt && <FlowProfile key={panel.id} panel={panel} accept={accept} plan={plan} route={profile} revision={revision} />}
    <pre>{JSON.stringify({ routing }, null, 2)}</pre>
    <button onClick={() => saveFile('routing-' + routing.rules[0].inboundTag + '.json', { routing })}>Скачать правила</button>
    {!demo && <label>Добавить правила в копию профиля Xray
      <small>Обработка в браузере. Текущие правила сохранят приоритет. Проверьте результат перед импортом в Remnawave.</small>
      <input type="file" accept=".json" onChange={async e => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
          fail('');
          if (file.size > 4 * 1024 * 1024) throw new Error('Файл больше 4 МБ');
          saveFile('profile-' + routing.rules[0].inboundTag + '.json', mergeProfile(JSON.parse(await file.text()), routing));
        } catch (error) { fail(error instanceof SyntaxError ? 'Не удалось прочитать JSON' : error.message); }
      }} />
    </label>}
    {error && <p role="alert" className="bad">{error}</p>}
  </details>;
}

export function PlanDialog({ plan, revision, demo, close, edit }) {
  const { ask, notify } = useDialogs();
  const { changes, issues, profiles, proxies, endpoints } = plan;
  const dnsWarnings = plan.dns?.some(row => ['bad','fb-warn'].includes(row.status[0]));
  const { panel, accept, error } = useFlowPanel();
  return <Modal title={demo ? 'Пример · План маршрутизации' : 'Проверка схемы · №' + revision} close={close}>
    <div className="stack">
      {plan.dns?.map(n => <div key={n.domain} className="studio-summary">
        <a href="#/domains" onClick={close}>{n.domain} ↗</a>
        <p className={n.status[0]}>{n.status[1]}</p>
        <small>DNS · {[...n.records.a, ...n.records.aaaa].join(', ') || '—'}</small>
        {!!n.expected.length && <p>Ожидаемый IP · {n.expected.join(', ')}</p>}
      </div>)}
      {issues.length ? <><p>Исправьте замечания и повторите проверку.</p>{issues.map((item, i) =>
        item.id ? <button key={i} onClick={() => edit(item.id)}>{item.message} ↗</button> : <p className="bad" key={i}>{item.message}</p>)}</> :
        <>
          <div className="studio-summary"><Icon name="check" /> {dnsWarnings ? 'Маршруты проверены. Есть замечания по DNS.' : 'Схема проверена'}<p>Доступность серверов и содержимое профилей не проверялись.</p></div>
          {endpoints.map((n, i) => <p key={i}>{n.name} · {n.host}:{n.port} · адрес подключения</p>)}
          <h2>Правила Xray</h2>
          <p>Проверьте теги входов и выходов, базы GeoSite и GeoIP. Настройте выходы в профиле Xray заранее.</p>
          {!demo && (error || panel?.error) && <p className="bad">{error || panel.error}</p>}
          {!demo && panel && <p>{panel.connected ? 'Раскройте ноду, чтобы сверить правила с профилем Remnawave.' :
            <>Для переноса правил через API <a href="#/remna">подключите Remnawave</a>.</>}</p>}
          {profiles.map((profile, i) => <Profile key={i} profile={profile} demo={demo} panel={panel} accept={accept} plan={plan} revision={revision} />)}
          {!demo && !!changes.length && <>
            <h2>Общие маршруты HAProxy</h2>
            {plan.manualTargets ? <p>Только предпросмотр. Для публикации выберите серверы из реестра для всех маршрутов HAProxy.</p> : proxies.length ? <p>Активные ноды получат изменения сразу, остальные при включении. Другие домены сохранятся.</p>
              : <p>Сейчас нет подключённых HAProxy. Маршруты сохранятся в панели для будущих нод.</p>}
            {proxies.map(n => <small key={n.id}>{n.name} · {n.host} · {n.enabled ? 'синхронизация включена' : 'на паузе'}</small>)}
            {changes.map(({ before, next }) => <div className="studio-summary" key={next.sni}>
              <strong>{next.sni}</strong><p>{before ? before.target + ':' + before.port : 'Новый маршрут'} → {next.target}:{next.port}</p>
            </div>)}
            {!plan.manualTargets && <Action className="primary" onClick={async () => {
              if (!await ask('Обновить общие маршруты всех HAProxy? Возможен короткий перерыв трафика. Профили Xray останутся без изменений.')) return;
              const result = await api('/flow/apply-cdn', 'POST', { revision, fingerprint: plan.fingerprint, confirm: true });
              close();
              await notify('Версия №' + result.revision + ' сохранена. Доставка отслеживается в «Серверы / CDN».', 'Маршруты HAProxy');
            }}>Применить только HAProxy</Action>}
          </>}
          {!demo && !changes.length && <p>Изменений общих маршрутов HAProxy нет.</p>}
        </>}
    </div>
  </Modal>;
}
