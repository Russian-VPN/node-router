import { Resolver } from 'node:dns/promises';
import { dnsName } from '../shared/flow-dns.js';

const resolver = new Resolver({ timeout: 1800, tries: 2 });
export async function lookupDns(value, dns = resolver) {
  const domain = dnsName(value);
  if (!domain) throw new TypeError('Укажите домен без протокола и порта');
  const result = { domain, a: [], aaaa: [] };
  await Promise.all(['a', 'aaaa'].map(async key => {
    try {
      result[key] = key === 'a' ? await dns.resolve4(domain) : await dns.resolve6(domain);
    } catch (err) {
      if (!['ENODATA', 'ENOTFOUND'].includes(err.code)) result.error = true;
    }
  }));
  return result;
}
