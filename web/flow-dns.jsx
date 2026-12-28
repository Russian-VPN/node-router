import { domainList } from '../shared/flow-domains.js';
import { useEffect, useState } from 'react';
import { dnsName, dnsIp, dnsStatus } from '../shared/flow-dns.js';
import { Action, Modal, Form, api, useDialogs } from './ui.jsx';
import { replaceBlock, removeBlock } from './flow-data.js';

async function lookup(domain) {
  try { return await api('/flow/dns', 'POST', { domain }); }
  catch { return { domain, a: [], aaaa: [], error: true }; }
}

export function useDns(domain) {
  const [answer, setAnswer] = useState(null);
  useEffect(() => {
    if (!domain) return;
    let active = true;
    const timer = setTimeout(async () => {
      const result = await lookup(domain);
      if (active) setAnswer(result);
    }, 400);
    return () => { active = false; clearTimeout(timer); };
  }, [domain]);
  return answer?.domain === domain ? answer : null;
}

export async function checkDns(graph, linkedOnly = false) {
  const results = {};
  const domains = [...new Set([...domainList(linkedOnly ? { ...graph, domains: [] } : graph).map(n => n.domain), ...graph.nodes.filter(n => n.kind === 'dns').map(n => n.domain)])];
  async function worker() {
    while (domains.length) {
      const name = domains.pop();
      results[name] = await lookup(name);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, domains.length) }, worker));
  return results;
}

export function DnsResult({ ip, records }) {
  const [color, message] = dnsStatus(ip, records);
  return <div className="studio-summary" role="status">
    <strong className={color}>{message}</strong>
    {records && <><p>A · {records.a.join(', ') || '—'}</p><p>AAAA · {records.aaaa.join(', ') || '—'}</p></>}
  </div>;
}

export function DnsDialog({ graph, block, close, update, demo, remember }) {
  const { ask } = useDialogs();
  const [domain, setDomain] = useState(block.domain);
  const [ip, setIp] = useState(block.ip);
  const [answer, setAnswer] = useState(null);
  const [attempt, retry] = useState(0);
  const name = dnsName(domain);
  const records = answer?.domain === name ? answer : null;
  const edit = graph.nodes.some(n => n.id === block.id);
  useEffect(() => {
    if (!name || demo) return;
    let active = true;
    const timer = setTimeout(async () => {
      const result = await lookup(name);
      if (active) setAnswer(result);
    }, 600);
    return () => { active = false; clearTimeout(timer); };
  }, [name, demo, attempt]);
  return <Modal title="DNS" close={close}>
    <Form className="studio-form" onSave={() => {
      const next = replaceBlock(graph, { ...block, domain, ip: ip.trim() });
      if (records) remember(records);
      else if (!demo) void lookup(name).then(remember);
      update(next);
    }}>
      <label>Домен<input required value={domain} maxLength={254} placeholder="vpn.example.com"
        onChange={e => setDomain(e.target.value)} /></label>
      <label>Ожидаемый IP<input value={ip} maxLength={45} placeholder="IPv4 или IPv6 · необязательно"
        onChange={e => setIp(e.target.value)} /></label>
      <small>Порт задаётся на связи от клиента. Проверка не меняет записи у провайдера.</small>
      {demo ? <p>В примере DNS не проверяется.</p> : name && <>
        {records ? <DnsResult ip={dnsIp(ip)} records={records} /> : <p role="status">Проверяем DNS…</p>}
        <button type="button" disabled={!records} onClick={() => { setAnswer(null); retry(attempt + 1); }}>Проверить DNS</button>
      </>}
      <div className="row actions">
        {edit && <Action className="danger" onClick={async () => {
          if (await ask('Убрать блок DNS и его связи со схемы?')) update(removeBlock(graph, block.id));
        }}>Удалить</Action>}
        <button type="button" onClick={close}>Отмена</button>
        <button className="primary">Готово</button>
      </div>
    </Form>
  </Modal>;
}
