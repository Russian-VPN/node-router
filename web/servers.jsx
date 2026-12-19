import { checks } from '../src/inventory/checks.js';
import { useEffect, useState } from 'react';
import { Action, Form, Modal, SshFields, Submit, api, date, useDialogs, withFingerprint } from './ui.jsx';

const names = { cdn: 'HAProxy', remna: 'Remnanode' };
function Labels({ server }) {
  return (
    <>
      <label>
        Название
        <input name="name" maxLength="120" defaultValue={server?.name} placeholder="Необязательно" />
      </label>
      <label className="check">
        <input type="checkbox" name="readOnly" defaultChecked={server?.readOnly !== false} /> Только чтение ·
        запретить установку через это подключение
      </label>
    </>
  );
}

import { matches, route, visibleServices } from './registry.js';
import { Configuration } from './configuration.jsx';

function Meter({ label, value, detail }) {
  return (
    <div>
      <small>{label}</small>
      <strong>{value == null ? 'Нет данных' : value + '%'}</strong>
      {value != null && <progress max="100" value={value} />}
      <small>{detail}</small>
    </div>
  );
}

function Overview({ server: s }) {
  const f = s.facts;
  const [metrics, set] = useState(f?.resources);
  useEffect(() => {
    if (s.legacy) return;
    let active = true,
      pending = false;
    async function update() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const result = await api('/servers/' + s.id + '/metrics');
        if (active) set(result);
      } catch {
        if (active) set(null);
      } finally {
        pending = false;
      }
    }
    update();
    const timer = setInterval(update, 15000);
    document.addEventListener('visibilitychange', update);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [s.id, s.legacy]);
  const memory = (label, used, total) => (
    <Meter
      key={label}
      label={label}
      value={total > 0 && used != null ? Math.round((100 * used) / total) : null}
      detail={
        total > 0 && used != null ? [used, total].map((k) => (k / 1048576).toFixed(1)).join(' / ') + ' ГиБ' : ''
      }
    />
  );
  const m = metrics;
  const services = visibleServices.filter(
    (name) =>
      f?.services.includes(name) || f?.installed?.includes(name) || s.managed?.some((n) => names[n.kind] === name),
  );
  return (
    <>
      {m ? (
        <div className="server-meters">
          <Meter
            label="CPU"
            detail={[m.model, m.cores && m.cores + ' ядер', f.cpu && f.cpu + ' vCPU'].filter(Boolean).join(' · ')}
            value={m.cpuLoad}
          />
          {m.gpus?.map((gpu, i) => (
            <Meter key={i} label={'GPU ' + (i + 1)} detail={gpu.model} value={gpu.load} />
          ))}
          {!m.gpus && <Meter label="GPU" detail="Данные недоступны" />}
          {memory('Оперативная память', m.available != null ? m.total - m.available : null, m.total)}
          {m.disks
            ?.filter(([mount]) => mount !== '/boot' && mount !== '/boot/efi')
            .map(([mount, total, used]) => memory('Хранилище · ' + mount, used, total))}
        </div>
      ) : (
        <p>Текущие показатели недоступны</p>
      )}
      <h2>Сервисы</h2>
      {services.map((name) => (
        <div key={name} className="fleet-bar">
          <b>{name}</b>
          <small>
            {s.error
              ? 'Нет связи'
              : f?.services.includes(name)
                ? 'Работает'
                : s.managed?.find((n) => names[n.kind] === name)?.status || 'Обнаружен'}
          </small>
        </div>
      ))}
      {!services.length && <small>Нет данных о поддерживаемых сервисах</small>}
    </>
  );
}

const icons = {
  pencil: 'M4 16 16.5 3.5a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4',
  save: 'M4 12l5 5L20 6',
  cancel: 'M6 6l12 12M6 18 18 6',
  locked: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  unlocked: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0M12 14v3',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
};

function IconButton({ icon, label, type = 'button', ...props }) {
  return (
    <button type={type} className={'server-icon ' + icon} aria-label={label} title={label} {...props}>
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d={icons[icon]} />
      </svg>
    </button>
  );
}

function ServerName({ server, reload, open }) {
  const [editing, setEditing] = useState(false);
  const name = server.name || server.host;
  const editable = !server.protected && !server.legacy;
  if (editing && editable)
    return (
      <Form
        className="server-name-form"
        onKeyDown={(e) => {
          if (e.key === 'Escape') setEditing(false);
        }}
        onSave={async ({ name }) => {
          await api('/servers/' + server.id, 'PATCH', { name });
          await reload();
          setEditing(false);
        }}
      >
        <input
          name="name"
          aria-label="Название сервера"
          maxLength={120}
          autoFocus
          onFocus={(e) => e.target.select()}
          defaultValue={server.name}
          placeholder={server.host}
        />
        <IconButton icon="save" type="submit" label="Сохранить название" />
        <IconButton icon="cancel" label="Отменить" onClick={() => setEditing(false)} />
      </Form>
    );
  return (
    <div className="server-name">
      <h1 title={name}>{name}</h1>
      {editable && (
        <>
          <IconButton icon="pencil" label="Переименовать сервер" onClick={() => setEditing(true)} />
          <IconButton
            icon={server.readOnly ? 'locked' : 'unlocked'}
            label={server.readOnly ? 'Разрешить управление' : 'Включить режим «Только чтение»'}
            onClick={() => open(server.readOnly ? 'allow' : 'restrict')}
          />
          <IconButton icon="trash" label="Удалить из реестра" onClick={() => open('delete')} />
        </>
      )}
      {server.legacy && !server.protected && <button onClick={() => open('add')}>Подключить SSH</button>}
    </div>
  );
}

function ServerChecks({ server }) {
  const [selected, select] = useState(checks[0][0]);
  const [results, save] = useState({});
  const [busy, setBusy] = useState(false);
  const result = results[selected];
  const check = checks.find(([key]) => key === selected);

  async function run() {
    setBusy(true);
    try {
      const report = await api('/servers/' + server.id + '/diagnostics', 'POST', { check: selected });
      save(previous => ({ ...previous, [selected]: report }));
    } catch (error) {
      save(previous => ({ ...previous, [selected]: { error: error.message } }));
    } finally {
      setBusy(false);
    }
  }

  if (server.legacy) return <p>Подключите SSH, чтобы выполнять проверки.</p>;
  if (server.protected) return <p>На защищённом сервере панели запуск команд недоступен.</p>;
  return (
    <section className="stack">
      <h3>Проверка по SSH</h3>
      <p>Выберите команду, чтобы получить свежие данные с сервера. Проверки не меняют настройки.</p>
      <div className="row">
        <select aria-label="Проверка по SSH" value={selected} disabled={busy} onChange={e => select(e.target.value)}>
          {checks.map(([key, title]) => <option value={key} key={key}>{title}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={run}>{busy ? 'Выполняется…' : 'Выполнить'}</button>
      </div>
      <pre>$ {check[2]}</pre>
      <div role="status">
        {busy ? 'Получаем вывод по SSH…' : result?.error ? <span className="bad">{result.error}</span> : result && (
          <div className="stack">
            <span className={result.code === 0 ? 'good' : 'bad'}>
              {date(result.checked)} · {result.code === 0 ? 'Команда выполнена' :
                result.code === null ? 'Команда прервана' : 'Код ошибки ' + result.code}
            </span>
            <pre>{result.output || 'Нет вывода'}</pre>
          </div>
        )}
      </div>
    </section>
  );
}

function Detail({ server: s, tab, href, open, navigate, reload }) {
  const f = s.facts,
    m = f?.resources;
  const writable = !s.protected && !s.legacy && !s.readOnly;
  return (
    <article className="server-detail">
      <div>
        <ServerName server={s} reload={reload} open={open} />
        <small>
          {s.host}:{s.sshPort} · {f?.os || 'ОС неизвестна'} ·{' '}
          {s.protected ? 'Панель защищена' : s.legacy ? 'Без SSH' : s.readOnly ? 'Только чтение' : 'Управление'}
        </small>
      </div>
      {s.error && (
        <div className="row">
          <span className="bad" role="status" title={s.error}>
            Ошибка SSH · {new Date(s.checked).toLocaleTimeString('ru-RU')}
          </span>
          <Action
            onClick={async () => {
              await api('/servers/' + s.id + '/refresh', 'POST');
              await reload();
            }}
          >
            Повторить
          </Action>
        </div>
      )}
      <div className="server-tabs">
        {[
          ['overview', 'Обзор'],
          ['diagnostics', 'Диагностика'],
          ...(writable ? [['configure', 'Настроить сервер']] : []),
        ].map(([id, title]) => (
          <a key={id} href={href(s.id, id)} aria-current={tab === id ? 'page' : undefined}>
            {title}
          </a>
        ))}
      </div>
      {tab === 'diagnostics' ? (
        <div className="stack">
          <ServerChecks key={s.id} server={s} />
          <h3>Последний опрос · {s.checked ? date(s.checked) : '—'}</h3>
          <p>
            Ядро · {m?.kernel || '—'}　 Пользователь · {m?.user || '—'}
          </p>
          <p>Порты TCP · {f?.ports.join(', ') || '—'}</p>
          <p>
            Docker ·{' '}
            {{ ready: 'работает', absent: 'не установлен', denied: 'нет доступа', stopped: 'остановлен' }[
              m?.engine
            ] || 'нет данных'}
            　 Compose · {m?.compose ? 'доступен' : 'нет данных'}
          </p>
          {s.error && <p className="bad">{s.error}</p>}

        </div>
      ) : tab === 'configure' && writable ? (
        <Configuration server={s} reload={reload} />
      ) : (
        <Overview server={s} />
      )}
      {tab === 'overview' && (
        <div className="row">
          {s.managed
            ?.filter((n) => names[n.kind])
            .map((n) => (
              <button key={n.kind + n.nodeId} onClick={() => navigate(n.kind)}>
                {names[n.kind]} · {n.status} →
              </button>
            ))}
          {writable && !s.managed?.some((n) => n.kind === 'cdn') && (
            <button onClick={() => navigate('cdn', s)}>Настроить CDN</button>
          )}
        </div>
      )}
    </article>
  );
}

export function Servers({ navigate }) {
  const [items, put] = useState(null),
    [hash, change] = useState(location.hash),
    [modal, open] = useState(''),
    [error, fail] = useState('');
  const { id, tab, params } = route(hash);
  const query = params.get('q') || '';
  const list = items || [],
    filtered = list.filter((s) => matches(s, query));
  const server = list.find((s) => s.id === id);
  const { ask } = useDialogs();
  const href = (key, view = 'overview') =>
    '#/servers' + (key ? '/' + key + '/' + view : '') + (params.size ? '?' + params : '');
  function setQuery(value) {
    if (value) params.set('q', value);
    else params.delete('q');
    history.replaceState(null, '', href());
    change(location.hash);
  }
  async function load() {
    try {
      put(await api('/servers'));
      fail('');
    } catch (e) {
      fail(e.message);
    }
  }
  useEffect(() => {
    const update = () => {
      open('');
      change(location.hash);
    };
    window.addEventListener('hashchange', update);
    load();
    const t = setInterval(load, 10000);
    return () => {
      clearInterval(t);
      window.removeEventListener('hashchange', update);
    };
  }, []);
  useEffect(() => {
    if (id) window.scrollTo(0, 0);
    else if (items) {
      const saved = sessionStorage.getItem('registryFocus');
      if (saved) {
        document.getElementById('server-' + saved)?.focus({ preventScroll: true });
        window.scrollTo(0, Number(sessionStorage.getItem('registryY')) || 0);
        sessionStorage.removeItem('registryFocus');
      }
    }
  }, [id, !!items]);
  const removing = modal === 'delete';
  const restricting = modal === 'restrict';
  const close = () => open('');
  return (
    <section className="page fleet">
      {error && (
        <p className="bad" role="alert">
          {error} <button onClick={load}>Повторить</button>
        </p>
      )}
      {id ? (
        <>
          <a className="server-back" href={href()}>
            ← Все серверы
          </a>
          {server ? (
            <Detail reload={load} key={id} server={server} tab={tab} href={href} open={open} navigate={navigate} />
          ) : items && !error ? (
            <p>Сервер не найден</p>
          ) : null}
        </>
      ) : (
        <>
          <div className="fleet-bar">
            <div>
              <div className="eyebrow">Инфраструктура</div>
              <h1>Серверы</h1>
            </div>
            <div className="row">
              <button className="primary" onClick={() => open('new')}>
                ＋ Подключить по SSH
              </button>
            </div>
          </div>
          {items && !list.length ? (
            <p>Серверов пока нет. Подключите сервер по SSH.</p>
          ) : (
            <>
              <div className="server-search">
                <input
                  type="search"
                  aria-label="Поиск"
                  placeholder="Название, IP или домен"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              {filtered.map((s) => {
                const status = s.error ? 'Нет связи' : s.checked ? 'Связь есть' : 'Нет данных';
                return (
                  <a
                    className={'server-entry ' + (s.error ? 'lost' : s.checked ? 'online' : '')}
                    key={s.id}
                    id={'server-' + s.id}
                    onClick={() => {
                      sessionStorage.setItem('registryY', String(window.scrollY));
                      sessionStorage.setItem('registryFocus', s.id);
                    }}
                    href={href(s.id)}
                    title={status + ' · ' + (s.checked ? date(s.checked) : '—')}
                    aria-label={[
                      s.name,
                      s.host,
                      s.sshPort,
                      status,
                      s.checked ? date(s.checked) : null,
                      s.facts?.os,
                    ].join(' ')}
                  >
                    <span>
                      <b>{s.name || s.host}</b>
                      <small>
                        {s.host}:{s.sshPort}
                      </small>
                    </span>
                    <span>{s.facts?.os}</span>
                    <span>›</span>
                  </a>
                );
              })}
              {items && !filtered.length && (
                <button onClick={() => setQuery('')}>Ничего не найдено · Сбросить поиск</button>
              )}
            </>
          )}
        </>
      )}
      {!items && !error && <p role="status">Загрузка…</p>}
      {server && (removing || restricting || modal === 'allow') && (
        <Modal
          title={
            removing
              ? 'Удалить сервер из реестра?'
              : restricting
                ? 'Включить режим «Только чтение»?'
                : 'Разрешить управление?'
          }
          close={close}
        >
          <Form
            onSave={async () => {
              if (removing) {
                await api('/servers/' + server.id, 'DELETE');
                location.hash = href();
              } else {
                await api('/servers/' + server.id, 'PATCH', { readOnly: restricting });
              }
              close();
              await load();
            }}
          >
            <strong>
              {server.name && server.name + ' · '}
              {server.host}:{server.sshPort}
            </strong>
            <p>
              {removing
                ? 'Удалится только подключение. Сервер и его сервисы продолжат работать.'
                : restricting
                  ? 'Панель сможет только получать данные с сервера.'
                  : 'Панель сможет устанавливать программы и менять настройки сервера.'}
            </p>
            <div className="actions row">
              <button type="button" autoFocus onClick={close}>
                Нет
              </button>
              <button type="submit" className={removing ? 'danger' : 'primary'}>
                Да
              </button>
            </div>
          </Form>
        </Modal>
      )}
      {(modal === 'new' || modal === 'add') && (
        <Modal title="Подключение по SSH" close={close}>
          <Form
            onSave={async (values) => {
              values.readOnly = values.readOnly === 'on';
              const input = await withFingerprint(values, ask);
              if (!input) return;
              const saved = await api('/servers', 'POST', input);
              location.hash = href(saved.id);
              close();
              await load();
            }}
          >
            <Labels server={modal === 'add' ? server : null} />
            <p>Опрос Linux без установки ПО и sudo. Данные доступа шифруются. Повторный опрос раз в минуту.</p>
            <SshFields
              inventory
              host={modal === 'add' ? server.host : ''}
              port={modal === 'add' ? server.sshPort : 22}
            />
            <Submit>Подключить сервер</Submit>
          </Form>
        </Modal>
      )}
    </section>
  );
}
