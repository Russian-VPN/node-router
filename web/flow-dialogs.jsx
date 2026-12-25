import { useState } from 'react';
import { byPriority, canLink, exit, fields, fixed, kinds, parseGraph, router } from '../shared/flow.js';
import { Action, Form, Modal, api, date, useDialogs } from './ui.jsx';
import geosite from './geosite.json';
import { Icon } from './flow-icons.jsx';
import { link, mergeProfile, removeBlock, replaceBlock, saveFile } from './flow-data.js';

export function BlockDialog({ graph, block, servers, close, update }) {
  const [node, set] = useState(block);
  const { ask } = useDialogs();
  const [query, search] = useState('');
  const edit = graph.nodes.some(n => n.id === node.id);
  const change = patch => set({ ...node, ...patch });
  const available = servers.filter(s => (s.name + ' ' + s.host).toLowerCase().includes(query.trim().toLowerCase()));
  const missing = node.servers?.filter(id => !servers.some(s => s.id === id)) || [];
  const input = (field, label, placeholder, required = true) => <label>{label}
    <input required={required} value={node[field] ?? ''} maxLength={field === 'name' ? 64 : 253}
      placeholder={placeholder} onChange={e => change({ [field]: e.target.value })} /></label>;
  const out = graph.edges.filter(e => e.source === node.id).sort(byPriority);
  return <Modal title={kinds[node.kind]} close={close}>
    <Form className="studio-form" onSave={() => {
      const next = replaceBlock(graph, node);
      if (!edit && exit(node.kind)) next.edges.push(link(node.id, 'internet'));
      update(parseGraph(next));
    }}>
      {input('name', 'Название')}
      {node.servers && <div className="studio-servers">
        <label>{node.kind === 'entry' ? 'Серверы входа' : 'Сервер транзита'} · выбрано {node.servers.length}
          {servers.length > 4 && <input type="search" value={query} onChange={e => search(e.target.value)} placeholder="Имя или адрес" />}</label>
        {!!missing.length && <button type="button" className="danger" onClick={() => change({ servers: node.servers.filter(id => !missing.includes(id)) })}>Убрать отсутствующие серверы ({missing.length})</button>}
        <div>{available.map(s => <button type="button" key={s.id} aria-pressed={node.servers.includes(s.id)}
          onClick={() => change({ backend: '', servers: node.servers.includes(s.id) ? node.servers.filter(id => id !== s.id)
            : node.kind === 'entry' ? [...node.servers, s.id] : [s.id] })}>
          <strong>{s.name || s.host}</strong><small>{s.host}{s.readOnly ? ' · только чтение' : ''}</small>
        </button>)}</div>
        {!available.length && <p>{servers.length ? 'Совпадений нет.' : 'Реестр пуст. Добавьте сервер по SSH в разделе «Серверы» или сохраните блок без привязки.'}</p>}
      </div>}
      {node.servers?.length === 0 && <>{input('backend', 'Адрес ноды без SSH · домен или IPv4', 'node.example.org', false)}
        <small>Для проверки и экспорта. Выбор сервера из реестра заменит этот адрес.</small></>}
      {node.servers && out.some(e => e.target === 'internet') && input('directTag', 'Тег прямого выхода для этой ноды', graph.nodes.find(n => n.kind === 'internet').tag, false)}
      {node.kind === 'haproxy' && input('address', 'Адрес HAProxy на схеме', 'proxy.example.org', false)}
      {'host' in node && input('host', 'Публичный адрес', 'edge.example.org')}
      {'port' in node && <div className="cols">
        <label>Порт<input type="number" value={node.port || ''} min="1" max="65535" required onChange={e => change({ port: Number(e.target.value) })} /></label>
        {'sni' in node && input('sni', 'SNI · для HAProxy', 'vpn.example.org', false)}
      </div>}
      {'inbound' in node && input('inbound', 'Тег входа Xray · inboundTag')}
      {'tag' in node && input('tag', 'Тег выхода Xray · outboundTag')}
      {node.kind === 'gateway' ? <p>Соедините шлюз со входными нодами напрямую или через HAProxy, CDN и внешние входы. Выбор узла на стороне клиента настраивается отдельно.</p>
        : node.kind === 'haproxy' ? <p>Подключите по одной входной ноде на каждый SNI. Адрес на схеме не добавляет сервер в реестр. После подтверждения маршруты синхронизируются на всех включённых HAProxy.</p>
        : node.host !== undefined ? <p>Внешний вход настраивается у провайдера. Адрес и порт будут показаны в плане.</p>
        : <p>Используйте теги из профиля Remnawave. Сервисы и подключения должны быть настроены заранее. Сохранение схемы не меняет серверы.</p>}
      {!!out.length && <div className="studio-rules">{out.map(e => <small key={e.target}>
        {node.kind === 'haproxy' ? graph.nodes.find(n => n.id === e.target).sni || 'Без SNI' : e.priority ? '#' + e.priority + ' · ' + summary(e) : 'Основной'} → {graph.nodes.find(n => n.id === e.target).name}
      </small>)}</div>}
      <div className="row actions">
        {edit && !fixed(node.kind) && <Action className="danger" onClick={async () => {
          if (await ask('Убрать блок и все его связи со схемы? Сервер останется в реестре.')) update(removeBlock(graph, node.id));
        }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button><button className="primary">{edit ? 'Готово' : 'Добавить'}</button>
      </div>
    </Form>
  </Modal>;
}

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

const summary = edge => edge.conditions.map(c => fields[c.type] + ' · ' + c.values.join(', ')).join(' + ');
export function EdgeDialog({ graph, edge, close, update }) {
  const [from, source] = useState(edge.source);
  const [to, target] = useState(edge.target);
  const edit = graph.edges.some(e => e.source === edge.source && e.target === edge.target);
  const node = graph.nodes.find(n => n.id === from);
  const end = graph.nodes.find(n => n.id === to);
  const [specific, choose] = useState(!!edge.priority);
  const [priority, order] = useState(edge.priority || 100);
  const [rows, set] = useState(edge.conditions.length ? edge.conditions.map(c => ({ type: c.type, text: c.values.join(', ') })) : [{ type: 'geosite', text: '' }]);
  const replace = (i, row) => set(rows.map((r, k) => i === k ? row : r));
  const conditional = router(node?.kind) && specific;
  const conditions = conditional ? rows.map(r => ({ type: r.type, values: r.text.trim().split(/[,\s]+/).filter(Boolean) })) : [];
  const next = { source: from, target: to, priority: conditional ? priority : 0, conditions };
  const without = { nodes: graph.nodes, edges: graph.edges.filter(e => e.source !== edge.source || e.target !== edge.target) };
  const options = nodes => <><option value="">Выберите блок</option>{nodes.map(n => <option key={n.id} value={n.id}>{n.name} · {kinds[n.kind]}</option>)}</>;
  return <Modal title="Маршрутизация" close={close}>
    <Form className="studio-form" onSave={() => {
      if (conditional && !rows.length) throw new Error('Добавьте условие');
      if (!edit && graph.edges.some(e => e.source === from && e.target === to)) throw new Error('Такая связь уже существует');
      update(parseGraph({ ...without, edges: [...without.edges, next] }));
    }}>
      <div className="cols">
        <label>Источник<select required disabled={!!edge.source} value={from} onChange={e => { source(e.target.value); target(''); }}>{options(graph.nodes.filter(n => !['internet','block'].includes(n.kind)))}</select></label>
        <label>Назначение<select required disabled={!!edge.target} value={to} onChange={e => target(e.target.value)}>
          {options(graph.nodes.filter(n => n.id !== from && canLink(node?.kind, n.kind)))}</select></label>
      </div>
      {router(node?.kind) && <div className="cols studio-modes">{[false, true].map(value =>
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
      {node && end && <div className="studio-summary">{node.name} → {end.name}<p>{conditional ? summary(next) : 'Без условий'}</p></div>}
      <div className="row actions">
        {edit && <button type="button" className="danger" onClick={() => update(without)}>Удалить связь</button>}
        <button type="button" onClick={close}>Отмена</button><button className="primary">{edit ? 'Готово' : 'Создать связь'}</button>
      </div>
    </Form>
  </Modal>;
}

export function ListDialog({ graph, close, open }) {
  const name = id => graph.nodes.find(n => n.id === id).name;
  return <Modal title="Блоки и связи" close={close}>
    <div className="studio-list">
      {graph.nodes.map(n => <button key={n.id} onClick={() => open({ block: n })}>
        <Icon name={n.kind} />{n.name}
      </button>)}
      <h2>Маршруты</h2>
      {graph.edges.map(e => <button key={e.source + ':' + e.target} onClick={() => open({ edge: e })}>
        {name(e.source)} → {name(e.target)}{e.priority ? ' · #' + e.priority : ''}
      </button>)}
      <button className="primary" onClick={() => open({ edge: link('', '') })}>Добавить связь</button>
    </div>
  </Modal>;
}

export function FilesDialog({ graph, history, close, load, demo, reset }) {
  const { ask } = useDialogs();
  const [error, fail] = useState('');
  async function replace(next) {
    const parsed = parseGraph(next);
    if (await ask('Заменить текущую схему? После сохранения предыдущая версия останется в истории.')) load(parsed);
  }
  return <Modal title="Схема и версии" close={close}>
    <div className="stack">
      <div className="row">
        <button onClick={() => saveFile('node-router-flow.json', graph)}>Скачать JSON</button>
        <button onClick={demo}>Схема из видео</button>
        <Action className="danger" onClick={() => replace(reset())}>Очистить</Action>
      </div>
      <label>Открыть схему Node Router<input type="file" accept=".json" onChange={async e => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        try {
          if (file.size > 1024 * 1024) throw new Error('Файл больше 1 МБ');
          await replace(JSON.parse(await file.text()));
        } catch (error) { fail(error instanceof SyntaxError ? 'Не удалось прочитать JSON' : error.message); }
      }} /></label>
      {error && <p role="alert" className="bad">{error}</p>}
      <h2>Последние версии</h2>
      {history.length ? history.map(item => <div className="row" key={item.revision}>
        <span>№{item.revision} · {date(item.date)}</span>
        <Action onClick={async () => replace(await api('/flow/history/' + item.revision))}>Восстановить</Action>
      </div>) : <p>Здесь появятся предыдущие версии схемы.</p>}
    </div>
  </Modal>;
}

function Profile({ profile, demo }) {
  const [error, fail] = useState('');
  const { routing, server, port, sni } = profile;
  return <details className="studio-profile">
    <summary>{server} · {profile.name} · правил {routing.rules.length}</summary>
    <p>{profile.host}:{port} {sni}</p>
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
  return <Modal title={demo ? 'Пример · План маршрутизации' : 'Проверка схемы · №' + revision} close={close}>
    <div className="stack">
      {issues.length ? <><p>Исправьте замечания и повторите проверку.</p>{issues.map((item, i) =>
        item.id ? <button key={i} onClick={() => edit(item.id)}>{item.message} ↗</button> : <p className="bad" key={i}>{item.message}</p>)}</> :
        <>
          <div className="studio-summary"><Icon name="check" /> Схема проверена<p>Доступность серверов и содержимое профилей не проверялись.</p></div>
          {endpoints.map((n, i) => <p key={i}>{n.name} · {n.host}:{n.port} · внешний вход</p>)}
          <h2>Правила Xray</h2>
          <p>Проверьте теги входов и выходов, базы GeoSite и GeoIP. Перенесите правила в Remnawave вручную. Транзит и WARP должны быть настроены заранее.</p>
          {profiles.map((profile, i) => <Profile key={i} profile={profile} demo={demo} />)}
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
