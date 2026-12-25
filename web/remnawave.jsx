import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Action, Badge, Card, Form, Modal, Submit, api, date, enc, useDialogs } from './ui.jsx';
import { mergeProfile } from './flow-data.js';
import './remnawave.css';

const base = '/remnawave/panel';
const pretty = value => JSON.stringify(value, null, 2);
const tabs = { profiles: 'Профили Xray', nodes: 'Ноды', hosts: 'Хосты' };
const names = nodes => nodes.map(n => n.name).join(', ') || 'нет назначенных нод';
const tags = inbounds => inbounds.map(i => i.tag || i.uuid).join(', ') || 'нет входов';
const profileOf = (panel, id) => panel.profiles?.find(p => p.uuid === id);

function useRemnawave(enabled = true) {
  const [panel, set] = useState(null);
  const [error, fail] = useState('');
  const generation = useRef(0);
  function accept(value) {
    generation.current++;
    set(value);
    fail('');
  }
  useEffect(() => {
    if (!enabled) return;
    const load = async () => {
      const index = ++generation.current;
      try {
        const value = await api(base);
        if (generation.current === index) accept(value);
      } catch (e) { if (generation.current === index) fail(e.message); }
    };
    void load();
    const timer = setInterval(load, 10000);
    return () => { generation.current++; clearInterval(timer); };
  }, [enabled]);
  return { panel, accept, error };
}

function Connection({ panel, saved, close }) {
  const { ask } = useDialogs();
  return <Form onSave={async ({ url, token }) => {
    if (panel.connected && !await ask('Проверить новое подключение и заменить текущее? Схема и локальные серверы сохранятся.')) return;
    saved(await api(base, 'PUT', { id: panel.id, url, token }));
  }}>
    <div className="cols">
      <label>Адрес панели<input type="url" name="url" autoComplete="off" required defaultValue={panel.url} placeholder="https://panel.example.org" /></label>
      <label>API-токен Remnawave<input type="password" name="token" required autoComplete="new-password" maxLength={8192} placeholder="Вставьте токен" /></label>
    </div>
    <p>Для синхронизации нужен доступ на чтение профилей, нод и хостов. Для публикации нужны права на изменение. Токен хранится на сервере в зашифрованном виде.</p>
    <div className="row actions">
      {panel.connected && <>
        <Action className="danger" onClick={async () => {
          if (await ask('Остановить синхронизацию и удалить токен из Node Router? В самой Remnawave токен останется действующим.'))
            saved(await api(base, 'DELETE', { id: panel.id }));
        }}>Отключить</Action>
        <button type="button" onClick={close}>Отмена</button>
      </>}
      <button className="primary">Проверить и подключить</button>
    </div>
  </Form>;
}

function useSave(panel, kind, item, saved) {
  const { ask } = useDialogs();
  return async (patch, message) => {
    if (!await ask(panel.url + '\n\n' + message + '\n\nИзменения вступят в силу сразу.', 'Применить в Remnawave?')) return;
    saved(await api(base + '/' + kind + '/' + enc(item.uuid), 'PUT',
      { ...patch, revision: item.revision, id: panel.id, confirm: true }));
  };
}

function ProfileDialog({ panel, profile, saved, close, routing, revision, initial }) {
  const save = useSave(panel, 'profiles', profile, saved);
  const { ask } = useDialogs();
  const [original] = useState(() => pretty(profile.config));
  const [text, edit] = useState(() => pretty(initial));
  const [saving, setSaving] = useState(false);
  const affected = names(profile.nodes);
  return <Modal wide title={'Профиль Xray · ' + profile.name} close={async () => {
    if (!saving && (text === original || await ask('Закрыть редактор без сохранения изменений?'))) close();
  }}>
    <Form onSave={async () => {
      let config;
      try { config = JSON.parse(text); } catch { throw new Error('Некорректный JSON. Проверьте кавычки, скобки и запятые.'); }
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Ожидается объект конфигурации Xray');
      const sections = [...new Set([...Object.keys(profile.config), ...Object.keys(config)])]
        .filter(k => pretty(config[k]) !== pretty(profile.config[k]));
      if (!sections.length) throw new Error('Нет изменений');
      setSaving(true);
      try {
        await save({ config, flowRevision: revision }, 'Профиль «' + profile.name + '» · ' + sections.join(', ') +
          '\nЗатронутые ноды (' + profile.nodes.length + ') — ' + affected + '. Возможен перерыв связи.');
      } finally { setSaving(false); }
    }}>
      <p>Ноды ({profile.nodes.length}) · {affected}</p>
      {routing && text !== original && <p className="good">Добавлено правил из Flow Studio — {routing.rules.length}. Они идут после существующих правил. Проверьте порядок и все ноды этого профиля.</p>}
      <label>Конфигурация JSON · может содержать секреты
        <textarea className="rw-json" spellCheck={false} autoComplete="off" value={text} onChange={e => edit(e.target.value)} />
      </label>
      <div className="row actions">
        <button type="button" disabled={text === original} onClick={() => edit(original)}>Вернуть исходный JSON</button>
        <button className="primary" disabled={text === original}>Применить в Remnawave</button>
      </div>
    </Form>
  </Modal>;
}

export async function openProfile(panel, uuid, open, routing) {
  const profile = await api(base + '/profiles/' + enc(uuid) + '?id=' + enc(panel.id));
  const initial = routing ? mergeProfile(profile.config, routing) : profile.config;
  open({ panel, profile, routing, initial });
}

function NodeDialog({ panel, node, saved, close }) {
  const save = useSave(panel, 'nodes', node, saved);
  const [id, select] = useState(node.profileId || '');
  const [ids, choose] = useState(node.inbounds.map(i => i.uuid));
  const profile = profileOf(panel, id);
  const same = id === node.profileId && ids.length === node.inbounds.length && node.inbounds.every(i => ids.includes(i.uuid));
  return <Modal title={'Назначение профиля · ' + node.name} close={close}>
    <Form onSave={async () => {
      if (!profile || !ids.length) throw new Error('Выберите профиль и активные входы');
      await save({ profileId: id, profileRevision: profile.revision, inbounds: ids },
        node.name + ' · ' + node.address + '\nПрофиль — ' + profile.name + '\nНовые активные входы — ' +
        tags(profile.inbounds.filter(i => ids.includes(i.uuid))) + '. Остальные входы на этой ноде отключатся.');
    }}>
      <label>Профиль Xray<select value={id} required onChange={e => { select(e.target.value); choose([]); }}>
        <option value="">Выберите профиль</option>
        {panel.profiles.map(p => <option key={p.uuid} value={p.uuid}>{p.name}</option>)}
      </select></label>
      <div className="stack"><h2>Активные входы</h2>
        {profile?.inbounds.map(i => <label key={i.uuid} className="check">
          <input type="checkbox" checked={ids.includes(i.uuid)} onChange={e =>
            choose(e.target.checked ? ids.concat(i.uuid) : ids.filter(id => id !== i.uuid))} />{i.tag} · {i.type} {i.network} {i.port}
        </label>)}
      </div>
      <div className="actions"><button className="primary" disabled={same || !ids.length}>Применить в Remnawave</button></div>
    </Form>
  </Modal>;
}

function HostDialog({ panel, host, saved, close }) {
  const save = useSave(panel, 'hosts', host, saved);
  return <Modal title={'Хост · ' + host.remark} close={close}>
    <Form onSave={async values => {
      const next = { ...values, port: Number(values.port), isDisabled: !values.enabled };
      delete next.enabled;
      const changes = Object.keys(next).filter(k => next[k] !== host[k]);
      if (!changes.length) throw new Error('Нет изменений');
      const labels = { remark: 'Название', address: 'Адрес', port: 'Порт', sni: 'SNI', path: 'Путь', isDisabled: 'Состояние' };
      const format = value => typeof value === 'boolean' ? value ? 'Отключён' : 'Включён' : value || '—';
      await save(next, 'Хост «' + host.remark + '»\n' + changes.map(k => labels[k] + ' · ' + format(host[k]) + ' → ' + format(next[k])).join('\n'));
    }}>
      <label>Название<input name="remark" required maxLength={100} defaultValue={host.remark} /></label>
      <div className="cols">
        <label>Адрес<input name="address" required defaultValue={host.address} /></label>
        <label>Порт<input name="port" type="number" min="1" max="65535" required defaultValue={host.port} /></label>
        <label>SNI<input name="sni" defaultValue={host.sni} /></label>
        <label>Путь<input name="path" defaultValue={host.path} /></label>
      </div>
      <label className="check"><input name="enabled" type="checkbox" defaultChecked={!host.isDisabled} />Хост включён</label>
      <Submit>Применить в Remnawave</Submit>
    </Form>
  </Modal>;
}

function RemoteRow({ kind, item, panel, open }) {
  const profile = profileOf(panel, item.profileId);
  if (kind === 'profiles') return <div className="rw-entry">
    <div><h2>{item.name}</h2><p>{names(item.nodes)}</p>
      <div className="rw-tags">{item.inbounds.map(i => <span key={i.uuid}>{i.tag}{i.port && ' · ' + i.port}</span>)}</div>
      {!!item.outbounds.length && <small>Выходы · {item.outbounds.join(', ')}</small>}
    </div>
    <Action onClick={() => openProfile(panel, item.uuid, open)}>Открыть JSON</Action>
  </div>;
  if (kind === 'nodes') return <div className="rw-entry">
    <div><div className="row"><h2>{item.name}</h2>
      <Badge color={item.disabled ? '' : item.connected ? 'good' : 'bad'}>{item.disabled ? 'Отключена' : item.connected ? 'Онлайн' : 'Офлайн'}</Badge>
    </div><p>{item.address} · {profile?.name || 'Без профиля'}</p><small>{tags(item.inbounds)}</small></div>
    <button onClick={() => open({ node: item, panel })}>Настроить профиль</button>
  </div>;
  const inbound = profile?.inbounds.find(i => i.uuid === item.inboundId);
  return <div className="rw-entry">
    <div><div className="row"><h2>{item.remark}</h2>{item.isDisabled && <Badge>Отключён</Badge>}</div>
      <p>{item.address}:{item.port}{item.sni && ' · SNI ' + item.sni}</p>
      <small>{profile?.name || 'Без профиля'}{inbound && ' · ' + inbound.tag}</small>
    </div>
    <button onClick={() => open({ host: item, panel })}>Настроить хост</button>
  </div>;
}

export function PanelSync() {
  const { panel, accept, error } = useRemnawave();
  const [tab, select] = useState('profiles');
  const [modal, open] = useState(null);
  const [message, report] = useState('');
  const close = () => open(null);
  const saved = value => {
    accept(value);
    report(!value.connected ? 'Подключение удалено' : modal?.connection || !panel.connected ? 'Панель подключена' : 'Изменения подтверждены в Remnawave');
    close();
  };
  if (!panel) return <p role="status">{error || 'Загрузка подключения…'}</p>;
  const items = panel[tab] || [];
  return <div className="stack rw-panel">
    {!panel.connected ? <Card>
      <h2>Подключить панель по API</h2>
      <p>Просматривайте профили Xray, назначайте входы нодам и меняйте хосты прямо здесь.</p>
      <Connection panel={panel} saved={saved} />
    </Card> : <>
      <div className="row between">
        <div><div className="row"><Badge color={panel.error || error ? 'bad' : panel.syncedAt ? 'good' : ''}>
          {panel.error || error ? 'Нет связи' : panel.syncedAt ? 'Подключено' : 'Подключение…'}</Badge><strong>{panel.url}</strong></div>
          <small>{panel.syncedAt && 'Обновлено ' + date(panel.syncedAt) + ' · '}Автосинхронизация каждую минуту</small>
        </div>
        <div className="row">
          <button onClick={() => open({ connection: true, panel })}>Подключение</button>
          <Action className="primary" onClick={async () => {
            const result = await api(base + '/sync', 'POST', { id: panel.id });
            accept(result);
            report(result.error ? '' : 'Данные обновлены');
          }}>Синхронизировать</Action>
        </div>
      </div>
      <div className="rw-tabs">{Object.entries(tabs).map(([id, title]) => <button key={id} aria-pressed={tab === id}
        onClick={() => { select(id); report(''); }}>{title} <span>{panel[id]?.length ?? '—'}</span></button>)}</div>
    </>}
    {message && !error && !panel.error && <p role="status" className="good">{message}</p>}
    {(error || panel.error) && <p role="alert" className="bad">{error || panel.error} {panel.syncedAt && 'Показаны последние полученные данные.'}</p>}
    {panel.connected && panel.syncedAt && <div className="rw-list">
      {items.length ? items.map(item => <RemoteRow key={item.uuid} kind={tab} panel={panel} item={item} open={open} />)
        : <p className="empty">{tab === 'hosts' && panel.hostsError || 'В этом разделе пока нет записей.'}</p>}
    </div>}
    {modal?.connection && <Modal title="Подключение к Remnawave" close={close}><Connection panel={modal.panel} saved={saved} close={close} /></Modal>}
    <RemoteEditor modal={modal} close={close} saved={saved} />
  </div>;
}

export function RemoteEditor({ modal, close, saved }) {
  return <>
    {modal?.profile && <ProfileDialog {...modal} close={close} saved={saved} />}
    {modal?.node && <NodeDialog {...modal} close={close} saved={saved} />}
    {modal?.host && <HostDialog {...modal} close={close} saved={saved} />}
  </>;
}

const FlowPanel = createContext(null);
export const useFlowPanel = () => useContext(FlowPanel);

export function FlowPanelProvider({ children, demo }) {
  const state = useRemnawave(!demo);
  return <FlowPanel.Provider value={demo ? {} : state}>{children}</FlowPanel.Provider>;
}

function matches(node, host) {
  return [node.address, ...node.ips, ...(node.aliases || [])].some(value => value.toLowerCase() === host?.toLowerCase());
}

function binding(panel, host, tag) {
  const found = panel.nodes.filter(n => matches(n, host));
  if (found.length !== 1) return {};
  const node = found[0];
  const profile = profileOf(panel, node.profileId);
  const inbound = profile?.inbounds.find(i => i.tag === tag);
  return { node, profile, active: !!inbound && node.inbounds.some(i => i.uuid === inbound.uuid) };
}

export function RemoteStatus({ address, tag }) {
  const { panel, error } = useFlowPanel();
  if (!panel?.nodes || !address || panel.error || error) return null;
  const { node, profile, active } = binding(panel, address, tag);
  if (!node) return null;
  const label = profile?.name || 'Без профиля';
  const state = node.disabled ? 'Отключена' : !node.connected ? 'Офлайн' : !active ? 'Вход неактивен' : 'Онлайн';
  return <small className="rw-status" data-ok={state === 'Онлайн'} title={'Remnawave · ' + node.name + ' · ' + state}>
    {label}{state !== 'Онлайн' && ' · ' + state}
  </small>;
}

export function RemoteInbound({ block, servers, change }) {
  const { panel } = useFlowPanel();
  if (!panel?.nodes?.length || panel.error) return null;
  const options = panel.nodes.flatMap(node => {
    const profile = profileOf(panel, node.profileId);
    const bindings = servers.filter(s => matches(node, s.host));
    return (profile?.inbounds || []).filter(i => node.inbounds.some(a => a.uuid === i.uuid))
      .map(i => ({ node, profile, inbound: i, server: bindings.length === 1 ? bindings[0] : null }));
  });
  const address = block.backend || servers.find(s => s.id === block.servers[0])?.host;
  const available = options.filter(o => !address || matches(o.node, address));
  if (!available.length || block.servers.length > 1 || (block.servers.length && !address)) return null;
  return <label>Вход из Remnawave
    <select value="" onChange={e => {
      const choice = available.find(o => o.node.uuid + '/' + o.inbound.uuid === e.target.value);
      if (!choice) return;
      const { node, profile, inbound, server } = choice;
      const patch = { inbound: inbound.tag, port: inbound.port || block.port };
      if (!address) Object.assign(patch, { servers: server ? [server.id] : [], backend: server ? '' : node.address });
      if (profile.outbounds.filter(tag => tag.toLowerCase() === 'direct').length === 1)
        patch.directTag = profile.outbounds.find(tag => tag.toLowerCase() === 'direct');
      change(patch);
    }}>
      <option value="">Подставить данные из панели…</option>
      {available.map(({ node, inbound, profile }) => {
        const key = node.uuid + '/' + inbound.uuid;
        return <option key={key} value={key}>{node.name} · {profile.name} · {inbound.tag} {inbound.port}</option>;
      })}
    </select>
    <small>Заполнит адрес, вход и порт. Тег прямого выхода подставится, если он есть в профиле.</small>
  </label>;
}

export function FlowProfile({ panel, plan, route, revision, accept }) {
  const [selection, select] = useState('');
  const [modal, open] = useState(null);
  const [message, report] = useState('');
  const tag = route.routing.rules[0].inboundTag[0];
  const { node, profile, active } = binding(panel, route.host, tag);
  const candidates = panel.profiles.filter(p => p.inbounds.some(i => i.tag === tag));
  const bound = active ? profile : null;
  const chosen = selection ? candidates.find(p => p.uuid === selection) : bound;
  const conflict = chosen && plan.profiles.some(other => other !== route &&
    other.routing.rules[0].inboundTag[0] === tag && pretty(other.routing) !== pretty(route.routing) &&
    panel.nodes.some(n => n.profileId === chosen.uuid && matches(n, other.host)));
  return <div className="stack rw-flow">
    <strong>Remnawave · {panel.url}</strong>
    {active ? <p>Активный вход · {node.name} / {bound.name}</p>
      : <p>Не удалось однозначно сопоставить адрес и активный вход. Сверьте назначение профиля вручную.</p>}
    {candidates.length ? <>
      <label>Профиль для входа {tag}
        <select value={chosen?.uuid || ''} onChange={e => { select(e.target.value); report(''); }}>
          {(!bound || !chosen) && <option value="">Выберите профиль</option>}
          {candidates.map(p => <option value={p.uuid} key={p.uuid}>{p.name} · нод {p.nodes.length}</option>)}
        </select>
      </label>
      {chosen && chosen !== bound && <p>Вручную выбранный профиль может относиться к другим серверам. Назначение ноды не изменится.</p>}
      {chosen && <small>Изменения затронут все ноды профиля · {names(chosen.nodes)}</small>}
      {conflict ? <p className="bad">Для этого входа общего профиля схема задаёт разные правила на разных нодах. Разделите профили или согласуйте правила.</p> :
        <Action disabled={!chosen || !!panel.error} onClick={() => openProfile(panel, chosen.uuid, open, route.routing)}>Сверить и добавить правила</Action>}
    </> : <p>В панели нет профиля с таким тегом входа.</p>}
    {message && <p role="status" className="good">{message}</p>}
    {modal && <ProfileDialog {...modal} revision={revision} close={() => open(null)} saved={value => {
      accept(value);
      report('Правила сохранены в профиле «' + modal.profile.name + '»');
      open(null);
    }} />}
  </div>;
}
