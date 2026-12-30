import { useEffect, useState } from 'react';
import { changeDomain, domainChecks } from '../shared/flow-domains.js';
import { dnsName } from '../shared/flow-dns.js';
import { checkDns, DnsResult, useDns } from './flow-dns.jsx';
import { Action, Form, Modal, api, useDialogs } from './ui.jsx';
import './domains.css';

function DomainDialog({ item, close, save }) {
  const { ask } = useDialogs();
  const [name, setName] = useState(item.domain || '');
  const [ip, setIp] = useState(item.ip || '');
  const domain = dnsName(name);
  const records = useDns(domain);
  const used = item.edges?.length || 0;
  return <Modal title={item.domain ? 'Настройки домена' : 'Добавить домен'} close={close}>
    <Form onSave={async () => {
      if (domain && item.domain && domain !== item.domain && used &&
        !await ask('Заменить адрес «' + item.domain + '» на «' + domain + '» в связях Flow Studio (' + used + ')? SNI сохранится.')) return;
      await save({ domain, ip: ip.trim() });
    }}>
      <label>Домен<input autoFocus required value={name} onChange={e => setName(e.target.value)}
        maxLength={254} placeholder="vpn.example.org" /></label>
      <label>Ожидаемый IP<input placeholder="IPv4 или IPv6" value={ip} maxLength={45} onChange={e => setIp(e.target.value)} /></label>
      <small>Оставьте пустым для сверки с IP сервера из реестра. Записи у DNS-провайдера не изменятся.</small>
      {domain && (records ? <DnsResult ip={ip.trim() || [...(item.targets || [])][0]} records={records} /> : <p>Проверяем DNS…</p>)}
      <div className="actions row">
        {item.domain && <Action className="danger" disabled={!!used} title={used ? 'Сначала замените адрес на связях' : ''}
          onClick={async () => { if (await ask('Убрать «' + item.domain + '» из Node Router?')) await save(null); }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button>
        <button className="primary">Сохранить</button>
      </div>
    </Form>
  </Modal>;
}

export function Domains() {
  const [state, setState] = useState(null);
  const [error, fail] = useState('');
  const [item, edit] = useState(null);
  const [results, setResults] = useState({});
  const [checking, setChecking] = useState(false);
  const [query, search] = useState('');
  const load = () => api('/flow').then(data => { setState(data); fail(''); }).catch(e => fail(e.message));
  useEffect(() => { void load(); }, []);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!state) return;
    let active = true;
    setChecking(true);
    checkDns(state.graph).then(records => {
      if (active) { setResults(records); setChecking(false); }
    });
    return () => { active = false; };
  }, [state, attempt]);
  if (!state) return error ? <p role="alert">{error} <button onClick={load}>Обновить</button></p> : <p>Загрузка доменов…</p>;
  const rows = domainChecks(state.graph, state.servers, results);
  const visible = rows.filter(row => [row.domain, ...row.expected, ...(row.records?.a || []), ...(row.records?.aaaa || [])]
    .some(text => text.includes(query.trim().toLowerCase())));
  async function save(value) {
    const graph = changeDomain(state.graph, item.domain, value);
    const result = await api('/flow', 'PUT', { graph, revision: state.revision });
    setState({ ...state, ...result, graph });
    edit(null);
  }
  return <section className="page domains">
    <div className="fleet-bar">
      <h1>Домены</h1>
      <div className="row">
        <button disabled={checking || !rows.length} onClick={() => retry(n => n + 1)}>{checking ? 'Проверяем…' : 'Проверить DNS'}</button>
        <button className="primary" onClick={() => edit({})}>Добавить домен</button>
      </div>
    </div>
    <p>Адреса для <a href="#/flow">Flow Studio</a>. Изменение имени обновит все связи с этим доменом. Управление DNS-записями остаётся у провайдера.</p>
    <input type="search" placeholder="Поиск по домену или IP" aria-label="Поиск по домену или IP" value={query} onChange={e => search(e.target.value)} />
    <div className="domain-table">
      <div className="domain-row domain-head"><span>Домен</span><span>Ответ DNS</span><span>Ожидаемый IP</span><span>Статус</span><span>Связи</span></div>
      {visible.map(row => {
        const addresses = row.records ? [...row.records.a, ...row.records.aaaa] : [];
        const [color, message] = row.status;
        return <button key={row.domain} className="domain-row" onClick={() => edit(row)}>
          <strong>{row.domain}</strong>
          <span data-title="Ответ DNS">{addresses.join(', ') || '—'}</span>
          <span data-title="Ожидаемый IP">{row.expected.join(', ') || '—'}</span>
          <span className={'domain-status ' + color}>{message}</span>
          <span data-title="Связи">{row.edges.length}　›</span>
        </button>;
      })}
      {!visible.length && <p>{rows.length ? 'Совпадений нет' : 'Добавьте домен здесь или укажите его на связи в Flow Studio.'}</p>}
    </div>
    {item && <DomainDialog item={item} close={() => edit(null)} save={save} />}
  </section>;
}
