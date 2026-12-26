export function dnsName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim().toLowerCase().replace(/\.$/, '');
  return name.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(name) ? name : '';
}

export function dnsIp(value) {
  if (typeof value !== 'string') return '';
  const ip = value.trim();
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(n => String(+n) === n && +n <= 255)) return ip;
  if (ip.includes(':') && /^[a-f0-9:.]{2,45}$/i.test(ip)) {
    try { return new URL('http://[' + ip + ']').hostname.slice(1, -1); }
    catch { return ''; }
  }
  return '';
}

export function dnsStatus(ip, records) {
  if (!records) return ['idle', 'Не проверено'];
  const addresses = [...records.a, ...records.aaaa];
  if (records.error) return ['bad', 'Ошибка запроса DNS'];
  if (!addresses.length) return ['bad', 'Нет записей A или AAAA'];
  if (!ip) return ['idle', 'Адреса получены'];
  if (!addresses.some(a => dnsIp(a) === dnsIp(ip))) return ['fb-warn', 'IP отличается. Проверьте CDN или прокси'];
  return ['good', 'Ожидаемый IP найден'];
}
