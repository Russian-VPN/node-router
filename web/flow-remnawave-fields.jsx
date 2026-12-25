import { useState } from 'react';
import { Action, api } from './ui.jsx';
import { openProfile, useFlowPanel } from './remnawave.jsx';
import { blockBindings, chooseNode, hostsFor, hostsForProxy, selectedHost, sourceProfiles } from './flow-remnawave.js';

function ProfileActions({ panel, profile, node, open }) {
  return <div className="rw-block-row">
    <div><small>Профиль Xray</small><strong>{profile?.name || 'Не назначен'}</strong></div>
    {profile && <Action onClick={() => openProfile(panel, profile.uuid, open)}>JSON</Action>}
    {node && <button type="button" onClick={() => open({ panel, node })}>Профиль и входы</button>}
  </div>;
}

function HostFields({ panel, hosts, block, graph, change, open }) {
  const [selection, select] = useState('');
  const external = 'host' in block;
  const host = selection ? hosts.find(h => h.uuid === selection) : selectedHost(hosts, block, graph);
  const profile = host && panel.profiles.find(p => p.uuid === host.profileId);
  if (panel.hostsError) return <small className="bad">{panel.hostsError}</small>;
  if (!hosts.length) return <small>Подходящих хостов в Remnawave нет.</small>;
  return <>
    <div className="rw-block-row">
      <label>Хост Remnawave<select value={host?.uuid || ''} onChange={e => select(e.target.value)}>
        <option disabled value="">Выберите хост</option>
        {hosts.map(h => <option key={h.uuid} value={h.uuid}>{h.remark} · {h.sni || h.address}{h.isDisabled && ' · отключён'}</option>)}
      </select></label>
      <button type="button" disabled={!host} onClick={() => open({ panel, host })}>Настроить хост</button>
    </div>
    {host && <>
      <div className="rw-block-row">
        <small>{host.address}:{host.port}{host.sni && ' · SNI ' + host.sni}{host.isDisabled && ' · отключён'}</small>
        {external && <button type="button" onClick={() => change({ host: host.address, port: host.port })}>Взять адрес и порт</button>}
        {'sni' in block && host.sni && <button type="button" onClick={() => change({ sni: host.sni })}>Взять SNI</button>}
      </div>
      {!block.servers && profile && <ProfileActions panel={panel} profile={profile} open={open} />}
    </>}
  </>;
}

function NodeFields({ panel, servers, block, graph, change, open }) {
  const refs = blockBindings(panel, block, servers);
  const { node, profile, inbounds, inbound } = refs[0] || {};
  if (refs.length > 1) return <>
    {refs.map((ref, i) => ref.node ? <div key={block.servers[i]}>
      <strong>{ref.node.name}</strong> · {ref.inbounds.map(i => i.tag).join(', ') || 'Нет активных входов'}
      <ProfileActions panel={panel} node={ref.node} profile={ref.profile} open={open} />
    </div> : <small key={block.servers[i]}>{servers.find(s => s.id === block.servers[i])?.host || 'Сервер удалён'} · нет совпадения</small>)}
  </>;
  const direct = graph.edges.some(e => e.source === block.id && e.target === 'internet');
  const inherited = graph.nodes.find(n => n.kind === 'internet')?.tag;
  const apply = i => change({ inbound: i.tag, port: i.port || block.port });
  return <>
    <label>Нода Remnawave<select value={node?.uuid || ''} onChange={e => {
      const next = panel.nodes.find(n => n.uuid === e.target.value);
      const patch = chooseNode(panel, next, servers, block);
      if (['Входная нода', 'Транзитная нода', node?.name].includes(block.name)) patch.name = next.name.slice(0, 64);
      change(patch);
    }}>
      <option disabled value="">{refs.length ? 'Адрес не сопоставлен · выберите ноду' : 'Выберите ноду'}</option>
      {panel.nodes.map(n => <option key={n.uuid} value={n.uuid}>{n.name} · {n.address}{n.disabled ? ' · отключена' : !n.connected ? ' · офлайн' : ''}</option>)}
    </select></label>
    {node && <>
      <ProfileActions panel={panel} open={open} profile={profile} node={node} />
      {!!inbounds.length && <div className="rw-block-row">
        <label>Вход из Remnawave<select value={inbound?.uuid || ''} onChange={e => apply(inbounds.find(i => i.uuid === e.target.value))}>
          <option disabled value="">Выберите активный вход</option>
          {inbounds.map(i => <option key={i.uuid} value={i.uuid}>{i.tag} · {i.type} {i.network} {i.port}</option>)}
        </select></label>
        {inbound?.port && inbound.port !== block.port && <button type="button" onClick={() => apply(inbound)}>Взять порт {inbound.port}</button>}
      </div>}
      {!inbound && <small className="bad">{inbounds.length ? 'Тег блока не соответствует активному входу.' : 'У ноды нет активных входов.'}</small>}
      {inbound && block.kind === 'entry' && <HostFields key={node.uuid + inbound.uuid} panel={panel}
        hosts={hostsFor(panel, profile, inbound)} block={block} graph={graph} change={change} open={open} />}
      {direct && !!profile?.outbounds.length && <div className="rw-tags">
        <small>Тег выхода для блока «Интернет»</small>
        {profile.outbounds.map(tag => <button type="button" key={tag} aria-pressed={tag === (block.directTag || inherited)}
          onClick={() => change({ directTag: tag })}>{tag}</button>)}
      </div>}
    </>}
  </>;
}

export function BlockPanelFields({ graph, block, servers, open, change, message }) {
  const { panel, accept, error } = useFlowPanel();
  if (!panel?.connected) return error ? <small className="bad">{error}</small> : null;
  const ready = panel.syncedAt && !panel.error && !error;
  const proxy = block.kind === 'haproxy';
  const hosts = ready && proxy ? hostsForProxy(panel, graph, block, servers) : panel.hosts;
  const profiles = ready && 'tag' in block ? sourceProfiles(panel, graph, block, servers) : [];
  if ('tag' in block && !block.servers && !profiles.length) return null;
  return <div className="rw-block">
    <div className="rw-block-row">
      <strong>Remnawave</strong>
      <Action onClick={async () => accept(await api('/remnawave/panel/sync', 'POST', { id: panel.id }))}>Обновить</Action>
    </div>
    {!ready ? <small className="bad">{error || panel.error || 'Загрузка данных…'}</small> : <>
      {block.servers && <NodeFields panel={panel} block={block} graph={graph} servers={servers} change={change} open={open} />}
      {proxy && <small>Хосты по SNI и входам подключённых нод. Адрес HAProxy задаётся отдельно.</small>}
      {block.kind === 'gateway' && <small>Выберите хост панели, чтобы проверить или изменить его настройки.</small>}
      {(proxy || block.kind === 'gateway' || 'host' in block) &&
        <HostFields panel={panel} hosts={hosts} block={block} graph={graph} change={change} open={open} />}
      {profiles.map(profile => <div key={profile.uuid}>
        <div className="rw-block-row">
          <small>Выходы профиля · {profile.name}</small>
          <Action onClick={() => openProfile(panel, profile.uuid, open)}>JSON</Action>
        </div>
        <div className="rw-tags">{profile.outbounds.map(tag => <button type="button" key={tag}
          aria-pressed={tag === block.tag} onClick={() => change({ tag })}>{tag}</button>)}</div>
      </div>)}
      {message && <small role="status" className="good">{message}</small>}
      <small>Поля блока сохраняются в черновике. Запись в панель требует отдельного подтверждения.</small>
    </>}
  </div>;
}
