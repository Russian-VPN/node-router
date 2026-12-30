import { useEffect, useState } from 'react';
import { Action } from './ui.jsx';
import { openProfile, ProfileForm, readProfile } from './remnawave.jsx';
import { hostsFor, selectedHost, sourceProfiles } from './flow-remnawave.js';

function ProfileActions({ panel, profile, node, open }) {
  return <div className="rw-block-row">
    <div><small>Профиль Xray</small><strong>{profile?.name || 'Не назначен'}</strong></div>
    {profile && !node && <Action onClick={() => openProfile(panel, profile.uuid, open)}>JSON</Action>}
    {node && <button type="button" onClick={() => open({ panel, node })}>Профиль и входы</button>}
  </div>;
}

export function HostFields({ panel, hosts, block, change, open, selection, select }) {
  const external = 'host' in block;
  const host = hosts.find(h => h.uuid === selection) || selectedHost(hosts, block);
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
      </div>
      {profile && <ProfileActions panel={panel} profile={profile} open={open} />}
    </>}
  </>;
}

function ProfileSettings({ panel, profile, json }) {
  const { drafts, setDrafts, setSaving, saved } = json;
  const { id } = panel;
  const { uuid } = profile;
  const key = JSON.stringify([id, uuid]);
  const draft = drafts[key];
  const [loaded, setLoaded] = useState(null);
  const [request, retry] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setError('');
    readProfile(id, uuid).then(current => {
      if (!active) return;
      setLoaded({ current, original: JSON.stringify(current.config, null, 2) });
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [id, uuid, request]);

  const conflict = draft && loaded && draft.original !== loaded.original;
  function edit(text) {
    setDrafts(previous => {
      const next = { ...previous };
      if (text === loaded.original) delete next[key];
      else next[key] = { original: draft?.original ?? loaded.original, text };
      return next;
    });
  }
  function applied(value) {
    edit(loaded.original);
    setLoaded(null);
    retry(n => n + 1);
    saved(value);
  }
  return <div className="rw-block">
    <strong>{loaded?.current.name || profile.name}</strong>
    {loaded ? <ProfileForm panel={panel} profile={loaded.current}
      original={loaded.original} text={draft?.text ?? loaded.original} edit={edit} setSaving={setSaving}
      conflict={conflict} saved={applied} />
      : error ? <div className="rw-block-row"><small className="bad" role="alert">{error}</small>
        <button type="button" onClick={() => retry(n => n + 1)}>Повторить</button></div>
      : <small role="status">Загрузка JSON…</small>}
  </div>;
}

export function RemoteFields({ tab, panel, bound, block, servers, graph, change, open, go, selection, select, json }) {
  const shared = { panel, block, change, open, selection, select };
  if (block.kind === 'cdn') return <div className="rw-block"><HostFields {...shared} hosts={panel.hosts} /></div>;
  if (block.kind === 'block') {
    const profiles = sourceProfiles(panel, graph, block, servers);
    return <>
      {profiles.map(profile => <div className="rw-block" key={profile.uuid}>
        <ProfileActions panel={panel} profile={profile} open={open} />
        <div className="rw-tags"><small>Тег выхода из предыдущей ноды</small>
          {profile.outbounds.map(tag => <button type="button" key={tag}
            aria-pressed={tag === block.tag} onClick={() => change({ tag })}>{tag}</button>)}</div>
      </div>)}
    </>;
  }
  const { node, profile, inbounds, inbound } = bound;
  if (!node) return tab === 'general' ? null :
    <button type="button" onClick={() => go('general')}>Перейти к привязке ноды на вкладке «Основное»</button>;
  if (tab === 'general') {
    const apply = i => change({ inbound: i.tag, port: i.port || block.port });
    return <div className="rw-block" key={node.uuid}>
      <ProfileActions {...{ panel, profile, node, open }} />
      {!!inbounds.length && <div className="rw-block-row">
        <label>Вход из Remnawave<select value={inbound?.uuid || ''} onChange={e => apply(inbounds.find(i => i.uuid === e.target.value))}>
          <option disabled value="">Выберите активный вход</option>
          {inbounds.map(i => <option key={i.uuid} value={i.uuid}>{i.tag} · {i.type} {i.network} {i.port}</option>)}
        </select></label>
        {inbound?.port && inbound.port !== block.port && <button type="button" onClick={() => apply(inbound)}>Взять порт {inbound.port}</button>}
      </div>}
    </div>;
  }
  const hosts = hostsFor(panel, profile, inbound);
  if (!profile) return <button type="button" onClick={() => go('general')}>Назначить профиль на вкладке «Основное»</button>;
  if (tab === 'config') return <ProfileSettings key={JSON.stringify([panel.id, profile.uuid, profile.revision])} {...{ panel, profile, json }} />;
  if (!inbound) return <button type="button" onClick={() => go('general')}>Выбрать активный вход на вкладке «Основное»</button>;
  if (panel.hostsError) return <small className="bad">{panel.hostsError}</small>;
  if (!hosts.length) return <small>В Remnawave нет хостов для выбранного входа.</small>;
  return hosts.map(host => <div className="rw-block" key={host.uuid}>
    <div className="rw-block-row">
      <div><strong>{host.remark}{host.isDisabled && ' · отключён'}</strong>{host.address}:{host.port}</div>
      <button type="button" onClick={() => open({ panel, host })}>Настроить хост</button>
    </div>
    <div className="rw-block-row">
      <small>SNI · {host.sni || 'не задан'}</small>
    </div>
  </div>);
}
