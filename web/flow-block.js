import { planRouting, router } from '../shared/flow.js';
import { replaceBlock } from './flow-data.js';
import { blockBinding } from './flow-remnawave.js';

export const sections = {
  general: 'Основное', config: 'Конфигурация', hosts: 'Хосты',
  connection: 'Подключение',
};

export function blockTabs(kind) {
  if (router(kind)) return ['general', 'config', 'hosts'];
  if (kind === 'cdn') return ['general', 'connection', 'hosts'];
  return ['gateway', 'block'].includes(kind) ? ['general'] : [];
}

export function inspectBlock(graph, node, servers, panel) {
  const tabs = blockTabs(node.kind);
  const issues = [];
  let next;
  const warn = (tab, message) => issues.push({ tab, message });
  try {
    next = replaceBlock(graph, node);
  } catch (error) {
    const tab = { port: 'connection', host: 'connection' }[error.field];
    return { issues: [{ tab: tabs.includes(tab) ? tab : tabs[0], message: error.message, blocking: true }] };
  }
  const plan = planRouting(next, servers);
  for (const issue of plan.issues.filter(i => i.id === node.id)) {
    warn('general', issue.message);
  }
  if (panel && router(node.kind)) {
    const rules = plan.profiles.find(p => p.id === node.id)?.routing.rules || [];
    const ref = blockBinding(panel, graph, node, servers);
    if (ref.node) {
      if (!ref.inbound) warn('general', ref.node.name + ' · вход не активен в Remnawave.');
      else if (ref.inbound.port && ref.inbound.port !== node.port)
        warn('general', ref.node.name + ' · порт Xray в панели — ' + ref.inbound.port + '.');
      for (const rule of rules) if (!ref.profile?.outbounds.includes(rule.outboundTag))
        warn('config', ref.node.name + ' · в профиле нет выхода ' + rule.outboundTag + '.');
    }
  }
  return { next, issues };
}
