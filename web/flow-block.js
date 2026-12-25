import { byPriority, planRouting, router, xrayRule } from '../shared/flow.js';
import { replaceBlock } from './flow-data.js';
import { blockBindings, matches } from './flow-remnawave.js';

export const sections = {
  servers: 'Серверы', general: 'Основное', mode: 'Режим подключения', connection: 'Подключение',
  protection: 'Защита', sniffing: 'Распознавание трафика', traffic: 'Путь трафика',
  fallbacks: 'Запасные маршруты', network: 'Сетевые привязки', hosts: 'Хосты',
  preview: 'Что будет применено', check: 'Проверка конфигурации',
};

export function blockTabs(kind) {
  const tabs = router(kind)
    ? ['servers', 'mode', 'connection', 'protection', 'sniffing', 'traffic', 'fallbacks', 'network']
    : ['general', ...(['ingress', 'cdn'].includes(kind) ? ['connection'] : []),
      ...(['gateway', 'haproxy', 'ingress', 'cdn'].includes(kind) ? ['hosts'] : []), 'traffic'];
  return [...tabs, 'preview', 'check'];
}

// Keep one card for a unique match. Never infer an SSH association from a shared address.
export function serverCards(panel, servers) {
  const cards = servers.map(server => ({ server }));
  for (const node of panel?.nodes || []) {
    const hits = cards.filter(c => c.server && matches(node, c.server.host));
    if (hits.length === 1 && panel.nodes.filter(n => matches(n, hits[0].server.host)).length === 1)
      hits[0].node = node;
    else cards.push({ node });
  }
  return cards;
}

export function inspectBlock(graph, node, servers, panel) {
  const tabs = blockTabs(node.kind);
  const issues = [];
  let next, rules = [], routes = [];
  const warn = (tab, message) => issues.push({ tab, message });
  try {
    next = replaceBlock(graph, node);
  } catch (error) {
    const tab = { transport: 'connection', port: 'connection', host: 'connection', inbound: 'connection', sni: 'protection',
      tag: 'traffic', directTag: 'traffic' }[error.field] || tabs[0];
    return { issues: [{ tab, message: error.message, blocking: true }], routes, rules };
  }
  const normalized = next.nodes.find(n => n.id === node.id);
  const plan = planRouting(next, servers);
  for (const issue of plan.issues.filter(i => i.id === node.id)) {
    warn(issue.field === 'servers' ? 'servers' : 'traffic', issue.message);
  }
  const out = next.edges.filter(e => e.source === node.id).sort(byPriority);
  if (node.kind === 'haproxy') {
    routes = out.map(edge => next.nodes.find(n => n.id === edge.target)).map(entry => ({
      sni: entry.sni, port: entry.port, target: entry.backend || (entry.servers.length === 1 ? servers.find(s => s.id === entry.servers[0])?.host : null),
    }));
  }
  if (node.servers) {
    rules = out.map(edge => xrayRule(normalized, edge, next.nodes.find(n => n.id === edge.target)));
    if (graph.edges.some(e => e.target === node.id && graph.nodes.some(n => n.id === e.source && n.kind === 'haproxy'))) {
      if (!node.sni) warn('protection', 'Для маршрута HAProxy укажите SNI.');
      if (node.servers.length > 1) warn('servers', 'Для HAProxy выберите одну ноду на каждый SNI.');
    }
    if (panel) for (const ref of blockBindings(panel, node, servers)) {
      if (!ref.node) continue;
      if (!ref.inbound) warn('connection', ref.node.name + ' · вход не активен в Remnawave.');
      else if (ref.inbound.port && ref.inbound.port !== node.port)
        warn('connection', ref.node.name + ' · порт Xray в панели — ' + ref.inbound.port + '.');
      for (const rule of rules) if (!ref.profile?.outbounds.includes(rule.outboundTag))
        warn('traffic', ref.node.name + ' · в профиле нет выхода ' + rule.outboundTag + '.');
    }
  }
  return { next, issues, rules, routes };
}

// A section edit is confined to one uniquely identified inbound. The full
// profile never becomes part of the diagram, undo stack or file export.
export function inboundSection(config, tag, section) {
  const found = config.inbounds?.filter(i => i?.tag === tag);
  if (found?.length !== 1) throw new Error('Не удалось однозначно определить вход в профиле. Проверьте тег Xray.');
  const inbound = found[0];
  const path = {
    protection: ['streamSettings'], sniffing: ['sniffing'], fallbacks: ['settings', 'fallbacks'],
    network: ['streamSettings', 'sockopt'],
  }[section];
  if (!Array.isArray(path)) throw new Error('Неизвестный раздел профиля');
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  if (path.length === 2 && inbound[path[0]] != null && !object(inbound[path[0]]))
    throw new Error('Нестандартный формат настроек. Откройте полный профиль Xray.');
  const original = path.reduce((obj, key) => obj?.[key], inbound) ?? (section === 'fallbacks' ? [] : {});
  function replace(value) {
    if (section === 'fallbacks' ? !Array.isArray(value) || !value.every(object) : !object(value))
      throw new Error(section === 'fallbacks' ? 'Ожидается массив запасных маршрутов' : 'Ожидается объект JSON');
    const copy = { ...inbound };
    if (path.length === 1) copy[path[0]] = value;
    else copy[path[0]] = { ...inbound[path[0]], [path[1]]: value };
    return { ...config, inbounds: config.inbounds.map(i => i === inbound ? copy : i) };
  }
  return { original, replace, path: path.join('.') };
}
