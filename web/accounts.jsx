import { useEffect, useState } from 'react';
import { Action, Badge, Card, ConsoleLink, Flag, Form, Modal, Submit, api, date, enc, money, useDialogs } from './ui.jsx';

function ProxyFields({ protocol = 'socks5', required }) {
  const [visible, setVisible] = useState(false);
  return <>
    <label>Тип прокси для адреса без схемы<select name="proxyProtocol" defaultValue={protocol}><option value="socks5">SOCKS5</option><option value="http">HTTP</option><option value="https">HTTPS</option></select></label>
    <div className="inline"><label>Прокси<input name="proxy" type={visible ? 'text' : 'password'} placeholder="user:pass@host:1080" autoComplete="off" required={required} /></label><button type="button" aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? 'Скрыть' : 'Показать'}</button></div>
  </>;
}

export function Accounts({ addDeployment, editNote, deploymentsChanged }) {
  const { ask } = useDialogs();
  const [data, setData] = useState([]);
  const [editor, setEditor] = useState(null);
  const [journal, setJournal] = useState(null);
  const [error, setError] = useState('');
  async function refresh(force = false) {
    setData(await (force ? api('/accounts/refresh', 'POST') : api('/accounts/overview')));
    setError('');
  }
  useEffect(() => { refresh().catch(failure => setError(failure.message)); }, []);
  const path = id => `/accounts/${enc(id)}`;
  async function openLogs(account) {
    const entries = await api(`${path(account.id)}/logs`);
    setJournal({ account, entries });
  }
  async function save(values) {
    if (editor === 'add') await api('/accounts', 'POST', values);
    else await api(path(editor.id), 'PATCH', values);
    setEditor(null);
    await refresh();
  }
  return <section className="page">
    <header><div><div className="eyebrow">ИНФРАСТРУКТУРА</div><h1>Аккаунты</h1></div><Action className="primary" onClick={() => setEditor('add')}>+ Добавить аккаунт</Action></header>
    <div className="section-heading"><h2>Подключения</h2><Action onClick={() => refresh(true)} onError={setError}>Обновить</Action></div>
    {error && <p className="bad" role="alert">{error}</p>}
    <div className="stack">{data.length ? data.map(a => {
      const hours = a.hours;
      const runway = !Number.isFinite(hours) ? 'нет данных' : hours >= 24 ? `${Math.floor(hours / 24)} д. ${Math.floor(hours % 24)} ч.` : hours >= 1 ? `${Math.floor(hours)} ч.` : `${Math.floor(hours * 60)} мин.`;
      return <Card key={a.id}>
        <div className="row between">
          <div className="row"><h2>{a.name}</h2><Badge>{a.providerLabel}</Badge><Badge>{a.supportsGpu ? 'CPU / GPU' : 'CPU'}</Badge></div>
          <div className="row">
            <Badge color={a.status === 'online' ? 'good' : ['error', 'closed'].includes(a.status) ? 'bad' : ''}>{({ online:'Подключён', closed:'Закрыт Vultr', error:'Ошибка', loading:'Загрузка данных', not_checked:'Нажмите «Обновить»' })[a.status] || a.status}</Badge>
            <Action onClick={() => openLogs(a)} aria-label={`Логи API: ${a.name}`}>Логи API</Action>
          </div>
        </div>
        <p title={`Баланс по API ${a.providerLabel}: ${money(a.balance)}`}>Остаток кредита: {money(a.estimatedCredit)} · Не выставлено: {money(a.pendingCharges)}</p>
        {a.provider === 'linode' && Number.isFinite(a.promoCredit) && <p>Остаток бонусов: {money(a.promoCredit)} · На VPS в этом месяце: {money(a.promoCreditForInstances)}</p>}
        {a.updatedAt && <p className="meta">Данные на {date(a.updatedAt)}</p>}
        {a.instancesKnown && <p className="meta">{a.unknownRates ? `Тариф неизвестен для ${a.unknownRates} инстансов` : `Расход: ${money(a.hourlyCost, 4)}/ч`} · Запас работы: {runway}</p>}
        {a.hasProxy && <div className="proxy-location"><Flag country={a.proxyCountry?.code} label={a.proxyCountry?.name} />{a.proxyType} · {a.proxyCountry?.name || 'страна неизвестна'}</div>}
        {a.error && <p className="bad">{a.error}</p>}
        <div className="row">
          <Action onClick={() => setEditor(a)}>{a.hasProxy ? 'Изменить прокси' : 'Назначить прокси'}</Action>
          {a.hasProxy && <Action onClick={async () => { if (await ask(`Отключить прокси для «${a.name}»?`)) { await api(path(a.id), 'PATCH', { proxy:'' }); await refresh(); } }}>Отключить прокси</Action>}
          <Action onClick={() => addDeployment(a.id)}>Развернуть на этом аккаунте</Action>
           <Action className="danger" onClick={async () => {
             if (!await ask(`Удалить аккаунт «${a.name}», его карточки и журналы из панели? Это не удалит VPS у провайдера: они могут продолжить тарифицироваться.`)) return;
             await api(path(a.id), 'DELETE', { confirm:true });
             await refresh();
             await deploymentsChanged();
           }}>Удалить аккаунт</Action>
        </div>
        {a.instancesKnown && <h2>Инстансы ({a.instances.length})</h2>}
        {(a.instances || []).map(i => <div className="stack instance" key={i.id}>
          <div className="row" title={[i.label || i.id, i.plan].filter(Boolean).join(' · ')}><Flag country={i.country} /><span>{i.region} · {i.ip || '—'} · {i.power || i.status}</span><Badge>{i.managed ? 'Под управлением панели' : 'Внешний · без автоудаления'}</Badge></div>
          {i.note && <p className="instance-note">{i.note}</p>}
           <div className="row"><ConsoleLink account={a.id} instance={i.id} provider={a.provider} /><Action onClick={() => editNote(`${path(a.id)}/instances/${enc(i.id)}/note`, i.note, refresh)}>{i.note ? 'Изменить заметку' : 'Добавить заметку'}</Action></div>
        </div>)}
      </Card>;
    }) : <p className="empty">Добавьте аккаунт для управления инстансами.</p>}</div>
    {journal && <Modal title={`Логи ${journal.account.providerLabel} API: ${journal.account.name}`} close={() => setJournal(null)} wide>
      <div className="stack">
        <div className="row between"><p className="meta">Последние 200 запросов, сначала новые.</p>
          <Action onClick={async () => {
            const entries = await api(`${path(journal.account.id)}/logs`);
            setJournal(current => current?.account === journal.account ? { ...current, entries } : current);
          }}>Обновить журнал</Action>
        </div>
        {journal.entries.length ? <pre>{journal.entries.map(entry => {
          const result = entry.status === null ? 'Нет HTTP-ответа' : `HTTP ${entry.status}`;
          return `${date(entry.time)} · ${entry.method} ${entry.path} · ${result} · ${entry.durationMs} мс${entry.error ? ` · ${entry.error}` : ''}`;
        }).join('\n')}</pre> : <p className="empty">Запросы к провайдеру пока не записаны.</p>}
      </div>
    </Modal>}
    {editor && <Modal title={editor === 'add' ? 'Добавить аккаунт' : 'Прокси аккаунта'} close={() => setEditor(null)}>
      <Form onSave={save}>
        {editor === 'add' && <><label>Сервис<select name="provider" defaultValue="vultr"><option value="vultr">Vultr · CPU / GPU</option><option value="linode">Linode · CPU</option></select></label><label>Название<input name="name" maxLength="120" required /></label><label>API-ключ<input name="token" type="password" autoComplete="new-password" required /></label></>}
        <ProxyFields protocol={editor.proxyType?.toLowerCase()} required={editor !== 'add'} />
        <Submit>{editor === 'add' ? 'Проверить и добавить' : 'Сохранить'}</Submit>
      </Form>
    </Modal>}
  </section>;
}
