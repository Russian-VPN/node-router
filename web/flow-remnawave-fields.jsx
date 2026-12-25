import { useState } from 'react';
import { Action } from './ui.jsx';
import { openProfile, readProfile } from './remnawave.jsx';
import { inboundSection, sections } from './flow-block.js';
import { hostsFor, hostsForProxy, selectedHost, sourceProfiles } from './flow-remnawave.js';

function ProfileActions({ panel, profile, node, open }) {
  return <div className="rw-block-row">
    <div><small>Профиль Xray</small><strong>{profile?.name || 'Не назначен'}</strong></div>
    {profile && <Action onClick={() => openProfile(panel, profile.uuid, open)}>JSON</Action>}
    {node && <button type="button" onClick={() => open({ panel, node })}>Профиль и входы</button>}
  </div>;
}

function HostFields({ panel, hosts, block, graph, change, open, selection, select }) {
  const external = 'host' in block;
  const host = hosts.find(h => h.uuid === selection) || selectedHost(hosts, block, graph);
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

function InboundSettings({ panel, profile, inbound, tab, open }) {
  const [details, show] = useState(null);
  // Load private profile data only after an explicit request. Keep it out of the canvas.
  async function load(edit) {
    const current = await readProfile(panel, profile.uuid);
    const fragment = inboundSection(current.config, inbound.tag, tab);
    const value = fragment.original;
    if (edit) return open({ panel, profile: current, initial: value,
      fragment: { ...fragment, title: sections[tab] + ' · ' + inbound.tag } });
    if (tab === 'protection') show([['Транспорт', value.network || inbound.network], ['Защита', value.security || 'не задана']]);
    if (tab === 'sniffing') show([['Распознавание', value.enabled ? 'Включено' : 'Выключено'],
      ['Протоколы', value.destOverride?.join?.(', ')], ['Только маршрутизация', value.routeOnly ? 'Да' : 'Нет']]);
    if (tab === 'fallbacks') show(value.length ? value.map((r, i) =>
      [r.name || 'Маршрут ' + (i + 1), [r.path, r.alpn, r.dest].filter(Boolean).join(' · ')]) : [['Запасные маршруты', 'Не заданы']]);
    if (tab === 'network') show([['Прослушивание', current.config.inbounds.find(i => i.tag === inbound.tag).listen],
      ['Сетевой интерфейс', value.interface], ['Метка трафика', value.mark]]);
  }
  const label = { protection: 'streamSettings', sniffing: 'sniffing', fallbacks: 'fallbacks', network: 'sockopt' }[tab];
  return <div className="rw-block">
    <div className="rw-block-row"><div><small>Профиль Xray · {profile.name}</small><strong>{inbound.tag} · {label}</strong></div>
      <Action data-help="Посмотреть текущие параметры входа из Remnawave без изменений." onClick={() => load(false)}>{details ? 'Обновить данные' : 'Показать настройки'}</Action>
      <Action data-help="Открыть этот раздел профиля Xray. После подтверждения изменения затронут все ноды с этим профилем." onClick={() => load(true)}>Изменить JSON</Action>
    </div>
    {details?.map(([key, value], i) => <div className="fb-pair" key={i}><small>{key}</small><span>{String(value ?? 'Не задано')}</span></div>)}
    <small>Изменения профиля затронут все назначенные ему ноды. Потребуется подтверждение.</small>
  </div>;
}

export function RemoteFields({ tab, panel, refs, block, servers, graph, change, open, go, selection, select }) {
  const shared = { panel, block, graph, change, open, selection, select };
  const bound = refs.filter(r => r.node);
  if (tab === 'hosts') {
    const proxy = block.kind === 'haproxy';
    return <div className="rw-block">
      {proxy && <small>Хосты по SNI и входам подключённых нод. Адрес HAProxy задаётся отдельно.</small>}
      <HostFields {...shared} hosts={proxy ? hostsForProxy(panel, graph, block, servers) : panel.hosts} />
    </div>;
  }
  if (tab === 'traffic') {
    const profiles = 'tag' in block ? sourceProfiles(panel, graph, block, servers) : [];
    const direct = graph.edges.some(e => e.source === block.id && e.target === 'internet');
    const inherited = graph.nodes.find(n => n.kind === 'internet')?.tag;
    return <>
      {profiles.map(profile => <div className="rw-block" key={profile.uuid}>
        <ProfileActions panel={panel} profile={profile} open={open} />
        <div className="rw-tags"><small>Тег выхода из предыдущей ноды</small>
          {profile.outbounds.map(tag => <button type="button" key={tag}
            aria-pressed={tag === block.tag} onClick={() => change({ tag })}>{tag}</button>)}</div>
      </div>)}
      {direct && bound.map(({ node, profile }) => !!profile?.outbounds.length && <div className="rw-tags" key={node.uuid}>
        <small>Тег выхода для блока «Интернет» · {node.name}</small>
        {profile.outbounds.map(tag => <button type="button" key={tag} aria-pressed={tag === (block.directTag || inherited)}
          onClick={() => change({ directTag: tag })}>{tag}</button>)}
      </div>)}
    </>;
  }
  if (!bound.length) return <button type="button" onClick={() => go('servers')}>Выбрать ноду Remnawave</button>;
  if (tab === 'mode') return bound.map(({ node, profile, inbounds }) => <div className="rw-block" key={node.uuid}>
    <strong>{node.name}</strong>
    <ProfileActions panel={panel} profile={profile} node={node} open={open} />
    <small>Активные входы · {inbounds.map(i => i.tag).join(', ') || 'нет'}</small>
  </div>);
  const active = bound.filter(r => r.inbound).filter((r, i, list) =>
    list.findIndex(v => v.profile.uuid === r.profile.uuid && v.inbound.uuid === r.inbound.uuid) === i);
  if (tab === 'connection') return bound.map(({ node, inbounds, inbound }) => {
    const apply = i => change({ inbound: i.tag, port: i.port || block.port });
    return <div className="rw-block" key={node.uuid}>
      <strong>{node.name}</strong>
      {!!inbounds.length && <div className="rw-block-row">
        <label data-help="Выберите активный вход ноды. Его тег и порт будут скопированы в черновик блока.">Вход из Remnawave<select value={inbound?.uuid || ''} onChange={e => apply(inbounds.find(i => i.uuid === e.target.value))}>
          <option disabled value="">Выберите активный вход</option>
          {inbounds.map(i => <option key={i.uuid} value={i.uuid}>{i.tag} · {i.type} {i.network} {i.port}</option>)}
        </select></label>
        {inbound?.port && inbound.port !== block.port && <button type="button" onClick={() => apply(inbound)}>Взять порт {inbound.port}</button>}
      </div>}
      {!inbound && <small className="bad">{inbounds.length ? 'Тег блока не соответствует активному входу.' : 'У ноды нет активных входов.'}</small>}
      {bound.length > 1 && <small>Тег и порт общие для всех нод блока.</small>}
    </div>;
  });
  if (!active.length) return <button type="button" onClick={() => go('connection')}>Выбрать активный вход Xray</button>;
  return active.map(({ profile, inbound }) => <div className="stack" key={profile.uuid + inbound.uuid}>
    {tab === 'protection' && block.kind === 'entry' && <div className="rw-block">
      <HostFields {...shared} hosts={hostsFor(panel, profile, inbound)} />
    </div>}
    <InboundSettings key={profile.revision} {...{ panel, profile, inbound, tab, open }} />
  </div>);
}
