import { parseDomains } from './flow-domains.js';
import { services, decorative, localLink, visualLink, cycleRoot, serviceGraph, withServerNames } from './flow-servers.js';
import { dnsName, dnsIp } from './flow-dns.js';
// Shared wire format. Neither React Flow state nor SSH credentials belong in the draft.
export const kinds = {
  gateway: 'Клиент', internet: 'Интернет',
  server: 'Сервер', web: 'Веб-сервер', panel: 'Remnawave Panel', remna: 'Remnawave Node',
  haproxy: 'HAProxy', cdn: 'CDN', block: 'Блокировка',
};
export const fixed = kind => ['gateway', 'internet'].includes(kind);
export const router = kind => kind === 'remna';
export const front = kind => ['haproxy', 'cdn'].includes(kind);
export const fields = {
  geosite: 'GeoSite', geoip: 'GeoIP', domain: 'Домен', port: 'Порт', network: 'Сеть',
};
export const byPriority = (a, b) => b.priority - a.priority;

export function newBlock(kind, id, x, y) {
  if (kind === 'server') return { id, kind, serverId: '', collapsed: false, x, y };
  const node = { id, kind, name: kinds[kind], x, y };
  if (router(kind)) Object.assign(node, { servers: [], port: 443, inbound: 'entry-in', tag: 'transit', sni: '' });
  if (kind === 'web') Object.assign(node, { engine: 'nginx', port: 80 });
  if (kind === 'panel') node.port = 3000;
  if (kind === 'haproxy') node.address = '';
  if (kind === 'cdn') Object.assign(node, { host: '', port: 443 });
  if (kind === 'block') node.tag = kind;
  return node;
}

export function emptyGraph() {
  return { nodes: [newBlock('gateway', 'gateway', 0, 0), newBlock('internet', 'internet', 840, 0)], edges: [] };
}

const validPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;
const domain = value => value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
const validHost = value => typeof value === 'string' && (/^[0-9.]+$/.test(value)
  ? /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every(part => String(Number(part)) === part && Number(part) <= 255)
  : domain(value));
const validTag = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
function check(ok, message, field) {
  if (!ok) throw Object.assign(new Error(message), field ? { field } : {});
}
function parseNode(n) {
  check(isObject(n) && typeof n.kind === 'string' && Object.hasOwn(kinds, n.kind), 'Неизвестный блок');
  check(validTag(n.id) && (fixed(n.kind) ? n.id === n.kind : !fixed(n.id)), 'Неверный идентификатор блока');
  check([n.x, n.y].every(v => Number.isFinite(v) && Math.abs(v) <= 100000), 'Проверьте положение блока');
  const node = newBlock(n.kind, n.id, Math.round(n.x), Math.round(n.y));
  if (n.kind === 'server') {
    check(validTag(n.serverId), 'Выберите сервер из реестра');
    node.serverId = n.serverId;
    node.collapsed = n.collapsed === true;
  } else if (n.kind !== 'internet') {
    check(typeof n.name === 'string' && n.name.trim() && n.name.length <= 64 && !/\p{Cc}/u.test(n.name), 'Укажите название блока до 64 символов');
    node.name = n.name.trim();
  }
  if (n.parent !== undefined || decorative(n)) {
    check(services.includes(n.kind) && validTag(n.parent), 'Поместите сервис внутрь сервера');
    node.parent = n.parent;
    if (n.positioned === true) node.positioned = true;
    if (n.kind === 'haproxy') node.port = 443;
    if (n.kind === 'web') {
      check(['nginx', 'caddy'].includes(n.engine), 'Выберите Nginx или Caddy');
      node.engine = n.engine;
    }
    if (router(n.kind) && n.remnaId) {
      check(validTag(n.remnaId), 'Проверьте ноду Remnawave');
      node.remnaId = n.remnaId;
    }
  }
  if ('servers' in node) {
    check(Array.isArray(n.servers) && n.servers.length <= 32
      && n.servers.every(validTag), 'Проверьте список серверов');
    node.servers = [...new Set(n.servers)];
    if (n.backend !== undefined && n.backend !== '') {
      check(!node.servers.length, 'Выберите сервер из реестра или укажите адрес вручную');
      check(validHost(n.backend), 'Укажите домен или IPv4 ноды без порта');
      node.backend = n.backend.toLowerCase();
    }
    check(typeof n.sni === 'string' && (!n.sni || domain(n.sni)), 'Укажите домен SNI без протокола и пути', 'sni');
    node.sni = n.sni.toLowerCase();
  }
  if (n.kind === 'haproxy' && n.address !== undefined) {
    check(n.address === '' || validHost(n.address), 'Укажите домен или IPv4 HAProxy');
    node.address = n.address.toLowerCase();
  }
  if ('host' in node) {
    check(typeof n.host === 'string' && (domain(n.host) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(n.host)
      && n.host.split('.').every(part => Number(part) <= 255)), 'Укажите домен или IPv4 входа', 'host');
    node.host = n.host.toLowerCase();
  }
  if ('port' in node) {
    check(validPort(n.port), 'Укажите порт от 1 до 65535', 'port');
    node.port = n.port;
  }
  for (const key of ['tag', 'inbound']) if (key in node) {
    check(validTag(n[key]), 'Тег Xray должен содержать от 1 до 80 латинских букв, цифр, точек, дефисов или подчёркиваний', key);
    node[key] = n[key];
  }
  return node;
}

function parseCondition(row) {
  check(isObject(row) && typeof row.type === 'string' && Object.hasOwn(fields, row.type), 'Выберите тип условия');
  const { type, values } = row;
  check(Array.isArray(values) && values.length && values.length <= 64, 'Укажите от 1 до 64 значений условия');
  const valid = {
    geosite: v => /^[a-z0-9_][a-z0-9_.-]*(?:@!?[a-z0-9_-]+)?$/.test(v),
    geoip: v => /^[a-z0-9_][a-z0-9_-]*$/.test(v),
    domain,
    network: v => ['tcp', 'udp'].includes(v),
    port: v => {
      const [a, b = a] = v.split('-').map(Number);
      return /^\d{1,5}(-\d{1,5})?$/.test(v) && validPort(a) && validPort(b) && a <= b;
    },
  };
  const normalized = values.map(value => {
    check(typeof value === 'string' && value.length <= 253 && valid[type](value.trim().toLowerCase()), 'Проверьте значения поля «' + fields[type] + '»');
    return value.trim().toLowerCase();
  });
  return { type, values: [...new Set(normalized)] };
}

export function canLink(from, to) {
  if (to === 'server') return ['gateway', 'cdn', 'haproxy', 'remna'].includes(from);
  if (from === 'gateway') return front(to) || router(to);
  if (front(from)) return router(to);
  if (router(from)) return router(to) || to === 'internet' || to === 'block';
  return false;
}

export function canConnect(from, to) {
  if (!from || !to || from.id === to.id) return false;
  if (localLink(from, to)) return true;
  if (to.parent || from.parent === to.id) return false;
  return canLink(from.kind, to.kind);
}

export function parseGraph(graph) {
  check(Array.isArray(graph?.nodes) && graph.nodes.length <= 80 && Array.isArray(graph.edges)
    && graph.edges.length <= 200, 'В схеме допустимо до 80 блоков и 200 связей');
  const nodes = graph.nodes.map(parseNode);
  const index = new Map(nodes.map(node => [node.id, node]));
  check(index.size === nodes.length && index.has('gateway') && index.has('internet'), 'Проверьте уникальность блоков, наличие клиента и интернета');
  const boxes = nodes.filter(n => n.kind === 'server');
  check(new Set(boxes.map(n => n.serverId)).size === boxes.length, 'Этот сервер уже есть на схеме');
  for (const node of nodes.filter(n => n.parent)) {
    const box = index.get(node.parent);
    check(box?.kind === 'server', 'Сервису нужен родительский сервер');
    if (router(node.kind)) {
      node.servers = [box.serverId];
      delete node.backend;
    }
    if (node.kind === 'haproxy') node.address = '';
  }
  const proxyRoutes = new Set();
  const children = new Map(nodes.map(node => [node.id, new Set()]));
  const edges = graph.edges.map(edge => {
    check(isObject(edge), 'Некорректная связь');
    const { source, target, priority, conditions } = edge;
    const from = index.get(source), to = index.get(target);
    check(canConnect(from, to), 'Эти блоки нельзя соединить в таком направлении');
    const targets = children.get(source);
    const proxyRoute = from.kind === 'haproxy' && to.kind === 'server';
    check(proxyRoute || !targets.has(target), 'Такая связь уже существует');
    const local = visualLink(from, to);
    check(local || from.kind === 'gateway' || from.kind === 'haproxy' || router(from.kind) || ![...targets].some(id => !visualLink(from, index.get(id))), 'У блока уже есть выход');
    targets.add(target);
    check(Array.isArray(conditions) && conditions.length <= fieldsCount, 'Проверьте список условий');
    if (conditions.length) {
      check(!local && router(from.kind) && Number.isInteger(priority) && priority >= 1 && priority <= 9999, 'Приоритет условного маршрута от 1 до 9999');
    } else check(priority === 0, 'Для условной связи задайте хотя бы одно условие');
    const rows = conditions.map(parseCondition);
    check(new Set(rows.map(row => row.type)).size === rows.length, 'Объедините значения одного типа в одно условие');
    const result = { source, target, priority, conditions: rows };
    if (edge.outboundTag !== undefined) {
      check(router(from.kind) && to.kind === 'internet', 'Тег выхода задаётся на связи ноды с Интернетом');
      check(validTag(edge.outboundTag), 'Проверьте тег выхода Xray');
      result.outboundTag = edge.outboundTag;
    }
    if (to.kind === 'server' && (router(from.kind) || front(from.kind))) {
      check(validPort(edge.port), 'Укажите порт подключения от 1 до 65535');
      result.port = edge.port;
    }
    if (proxyRoute) {
      check(typeof edge.sni === 'string' && domain(edge.sni), 'Укажите домен SNI');
      result.sni = edge.sni.toLowerCase();
      const key = source + ':' + result.sni;
      check(!proxyRoutes.has(key), 'Для этого SNI уже есть маршрут HAProxy');
      proxyRoutes.add(key);
    }
    if (edge.domain !== undefined) {
      check(from.kind === 'haproxy' && to.kind === 'server', 'Адрес назначения доступен только для HAProxy');
      result.domain = dnsName(edge.domain) || dnsIp(edge.domain);
      check(result.domain && !result.domain.includes(':'), 'Укажите домен или IPv4 назначения');
    }
    if (edge.endpoints !== undefined) {
      check(from.kind === 'gateway' && Array.isArray(edge.endpoints)
        && edge.endpoints.length <= 80, 'Адреса доступны только на связях от клиента');
      result.endpoints = edge.endpoints.map(item => {
        check(isObject(item) && (dnsName(item.host) || dnsIp(item.host)), 'Укажите домен или IP без протокола и порта');
        check(validPort(item.port), 'Укажите порт от 1 до 65535');
        return { host: dnsName(item.host) || dnsIp(item.host), port: item.port };
      });
    }
    return result;
  });
  const external = edges.filter(e => !localLink(index.get(e.source), index.get(e.target)));
  check(!cycleRoot(nodes, external), 'Связь создаёт цикл');
  for (const node of nodes.filter(n => router(n.kind))) {
    const out = edges.filter(e => e.source === node.id && !visualLink(node, index.get(e.target)));
    check(out.filter(e => !e.priority).length <= 1, 'Основной маршрут уже есть. Выберите «Только выбранный»');
    check(new Set(out.map(e => e.priority)).size === out.length, 'Задайте разным маршрутам разные приоритеты');
  }
  const result = { nodes, edges };
  if (graph.domains !== undefined) result.domains = parseDomains(graph.domains);
  check(JSON.stringify(result).length <= 200000, 'Схема слишком большая. Сократите число условий');
  return result;
}
const fieldsCount = Object.keys(fields).length;

export function xrayRule(node, edge, destination) {
  const rule = { type: 'field', inboundTag: [node.inbound], outboundTag: destination.kind === 'internet' ? edge.outboundTag || 'direct' : destination.tag };
  for (const { type, values } of edge.conditions) {
    if (type === 'network' || type === 'port') rule[type] = values.join(',');
    else {
      const key = type === 'geoip' ? 'ip' : 'domain';
      (rule[key] ??= []).push(...values.map(item => type + ':' + item));
    }
  }
  return rule;
}

export function planRouting(draft, servers, proxies = []) {
  draft = withServerNames(draft, servers);
  const graph = serviceGraph(draft, servers);
  const index = new Map(graph.nodes.map(n => [n.id, n]));
  const registry = new Map(servers.map(s => [s.id, s]));
  const issues = graph.issues, profiles = [], additions = [], endpoints = [];
  const assigned = new Set();
  for (const n of graph.nodes) {
    const issue = (message, field) => issues.push({ id: n.id, message: n.name + ' · ' + message, ...(field && { field }) });
    const out = graph.edges.filter(e => e.source === n.id).sort(byPriority);
    const incoming = graph.edges.some(e => e.target === n.id);
    if (n.parent && !incoming && !out.length) continue;
    if (n.kind !== 'gateway' && n.kind !== 'internet' && !incoming) issue('нет входящей связи');
    if (!['block', 'internet'].includes(n.kind) && !out.some(e => !e.priority)) issue('нет основного маршрута');
    if (router(n.kind)) {
      if (!n.servers.length && !n.backend) issue('выберите сервер или укажите адрес ноды', 'servers');
      const rules = out.map(e => xrayRule(n, e, index.get(e.target)));
      if (new Set(rules.map(r => r.outboundTag)).size !== rules.length) issue('у разных выходов совпадают теги Xray');
      const targets = n.backend ? [{ host: n.backend }] : n.servers.map(id => registry.get(id));
      for (const server of targets) {
        if (!server) { issue('сервер удалён из реестра, выберите другой', 'servers'); continue; }
        const binding = server.host.toLowerCase() + '/' + n.inbound;
        if (assigned.has(binding)) issue('вход ' + n.inbound + ' уже занят на ' + server.host);
        assigned.add(binding);
        profiles.push({ id: n.id, ...(n.remnaId && { remnaId: n.remnaId }), name: n.name, server: server.name || server.host, host: server.host,
          port: n.port, sni: n.sni, routing: { rules } });
      }
    }
    // Keep subscription addresses even if a listener is missing. A server
    // can expand to multiple services but each address belongs to one link.
    if (n.kind === 'gateway') for (const edge of draft.edges.filter(e => e.source === n.id)) {
      const target = draft.nodes.find(item => item.id === edge.target);
      for (const endpoint of edge.endpoints || []) endpoints.push({ ...endpoint, name: target.name });
    }
    if (n.host) endpoints.push({ name: n.name, host: n.host, port: n.port });
    if (n.kind !== 'haproxy' || !out.length) continue;
    for (const edge of out) {
      const entry = index.get(edge.target);
      const sni = edge.sni || entry.sni;
      if (!sni || (!entry.backend && entry.servers.length !== 1)) {
        issue(entry.name + ' · ' + (!sni ? 'задайте SNI' : 'выберите один сервер'));
        continue;
      }
      const target = edge.domain || entry.backend || registry.get(entry.servers[0])?.host;
      if (!target) continue;
      const owner = draft.nodes.find(b => b.id === n.parent);
      if (registry.get(owner?.serverId)?.host?.toLowerCase() === target.toLowerCase() || n.address === target.toLowerCase() || proxies.some(p => p.host.toLowerCase() === target.toLowerCase()))
        issue(entry.name + ' · адрес назначения совпадает с HAProxy');
      additions.push({ sni, target, port: entry.port });
    }
  }

  return { issues, profiles, endpoints, additions };
}
