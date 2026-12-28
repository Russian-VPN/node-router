import { planRouting, router } from '../shared/flow.js';
import { replaceBlock } from './flow-data.js';
import { blockBindings, matches } from './flow-remnawave.js';

export const sections = {
  general: 'Основное', config: 'Конфигурация', hosts: 'Хосты',
  connection: 'Подключение', traffic: 'Путь трафика',
};

export function blockTabs(kind) {
  if (kind === 'internet') return [];
  return router(kind)
    ? ['general', 'config', 'hosts']
    : ['general', ...(kind === 'cdn' ? ['connection'] : []),
      ...(['haproxy', 'cdn'].includes(kind) ? ['hosts'] : []), 'traffic'];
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
  let next;
  const warn = (tab, message) => issues.push({ tab, message });
  try {
    next = replaceBlock(graph, node);
  } catch (error) {
    const tab = { port: 'connection', host: 'connection', tag: 'traffic' }[error.field];
    return { issues: [{ tab: tabs.includes(tab) ? tab : tabs[0], message: error.message, blocking: true }] };
  }
  const plan = planRouting(next, servers);
  for (const issue of plan.issues.filter(i => i.id === node.id)) {
    warn(router(node.kind) ? 'general' : 'traffic', issue.message);
  }
  if (node.servers) {
    const rules = plan.profiles.find(p => p.id === node.id)?.routing.rules || [];
    if (!node.parent && graph.edges.some(e => e.target === node.id && graph.nodes.some(n => n.id === e.source && n.kind === 'haproxy'))) {
      if (!node.sni) warn('general', 'Для маршрута HAProxy укажите SNI.');
      if (node.servers.length > 1) warn('general', 'Для HAProxy выберите одну ноду на каждый SNI.');
    }
    if (panel) for (const ref of blockBindings(panel, node, servers)) {
      if (!ref.node) continue;
      if (!ref.inbound) warn('general', ref.node.name + ' · вход не активен в Remnawave.');
      else if (ref.inbound.port && ref.inbound.port !== node.port)
        warn('general', ref.node.name + ' · порт Xray в панели — ' + ref.inbound.port + '.');
      for (const rule of rules) if (!ref.profile?.outbounds.includes(rule.outboundTag))
        warn('config', ref.node.name + ' · в профиле нет выхода ' + rule.outboundTag + '.');
    }
  }
  return { next, issues };
}
