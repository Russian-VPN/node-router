import { domainList } from '../shared/flow-domains.js';
import { useEffect, useState } from 'react';
import { dnsStatus } from '../shared/flow-dns.js';
import { api } from './ui.jsx';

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
  const domains = domainList(linkedOnly ? { ...graph, domains: [] } : graph).map(n => n.domain);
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
