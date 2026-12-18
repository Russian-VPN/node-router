import { useEffect, useState } from 'react';
import { Action, Form, Modal, SshFields, Submit, api, date, useDialogs, withFingerprint } from './ui.jsx';
import { Network } from './infrastructure.jsx';
import { traffic } from './traffic.js';

const names = { cdn: 'HAProxy', remna: 'Remnanode' };
const examples = [
  ['WebSocket', 'Caddy ws 9000', ['Caddy', 'Remnanode', 'Docker']],
  ['Self-SNI', 'Nginx fallback', ['Nginx', 'Remnanode', 'Docker']],
  ['HAProxy', 'HAProxy sni vpn.example.org 192.0.2.40:443', ['HAProxy', 'Caddy', 'Docker']],
  ['Чистая ОС', null, []],
].map(([name, signal, services], i) => ({
  name,
  id: 'example' + i,
  host: '192.0.2.' + (10 + i),
  sshPort: 22,
  demo: true,
  facts: {
    os: 'Ubuntu 24.04',
    cpu: 2,
    ram: 4096,
    disks: [['/', 62914560, 9200000]],
    ports: i === 3 ? [22] : [22, 443, 9000],
    services,
    signals: signal ? [signal] : [],
    units: [],
    containers: [],
    unavailable: [],
  },
}));

function Flow({ server }) {
  const paths = traffic(server);
  const [index, set] = useState(0);
  const path = paths[index] || paths[0];
  return (
    <div className="route-box">
      <div className="fleet-bar">
        <h2>Путь VPN-трафика</h2>
        {paths.length === 1 ? (
          <span className="route-mode">{path.mode}</span>
        ) : (
          <select aria-label="Маршрут" value={index} onChange={(e) => set(+e.target.value)}>
            {paths.map((p, i) => (
              <option key={i} value={i}>
                {p.label || p.mode} · {i + 1}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flow-map">
        {path.nodes.map(([title, sub, unknown], i) => (
          <div className={'flow-stop' + (unknown ? ' uncertain' : '')} key={i}>
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path
                d={
                  i === 0
                    ? 'M6 3h12v18H6z M10 18h4'
                    : title === 'Выход'
                      ? 'M3 12h18 M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18 M12 3q-9 9 0 18q9-9 0-18'
                      : 'M3 4h18v6H3z M3 14h18v6H3z M6 7h2 M6 17h2'
                }
              />
            </svg>
            <strong>{title}</strong>
            <small>{sub}</small>
          </div>
        ))}
      </div>
      <div className="route-caption">Пунктиром отмечены неподтверждённые участки</div>
      <p>{path.note}</p>
      {path.extra && <p>{path.extra}</p>}
      {(server.facts?.services.includes('Remnanode') || server.managed?.some((n) => n.kind === 'remna')) && (
        <div className="control-path">
          Управление　·　Панель Remnawave → Remnanode <small>отдельно от VPN</small>
        </div>
      )}
    </div>
  );
}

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
    if (s.demo || s.legacy) return;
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
  }, [s.id, s.checked]);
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
      {s.demo && <Flow server={s} />}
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
          {m.disks?.map(([mount, total, used]) => memory('Хранилище · ' + mount, used, total))}
        </div>
      ) : (
        !s.demo && <p>Текущие показатели недоступны</p>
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

function Detail({ server: s, tab, href, open, navigate, reload }) {
  const f = s.facts,
    m = f?.resources;
  const writable = !s.demo && !s.protected && !s.legacy && !s.readOnly;
  return (
    <article className="server-detail">
      <div className="fleet-bar">
        <div>
          <h1>{s.name || s.host}</h1>
          <small>
            {s.host}:{s.sshPort} · {f?.os || 'ОС неизвестна'} ·{' '}
            {s.demo
              ? 'Пример'
              : s.protected
                ? 'Панель защищена'
                : s.legacy
                  ? 'Без SSH'
                  : s.readOnly
                    ? 'Только чтение'
                    : 'Управление'}
          </small>
        </div>
        {!s.protected && !s.demo && (
          <button onClick={() => open(s.legacy ? 'add' : 'edit')}>
            {s.legacy ? 'Подключить SSH' : 'Изменить'}
          </button>
        )}
      </div>
      {s.error && (
        <p className="bad" role="alert">
          {s.error} · {date(s.checked)}
        </p>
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
          <p>Последняя проверка · {s.checked ? date(s.checked) : '—'}</p>
        </div>
      ) : tab === 'configure' && writable ? (
        <Configuration server={s} reload={reload} />
      ) : (
        <Overview server={s} />
      )}
      {tab === 'overview' && !s.demo && (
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
  const query = params.get('q') || '',
    demo = params.has('demo'),
    map = params.has('map');
  const list = demo ? examples : items || [],
    filtered = list.filter((s) => matches(s, query));
  const server = list.find((s) => s.id === id);
  const { ask } = useDialogs();
  const href = (key, view = 'overview') =>
    '#/servers' + (key ? '/' + key + '/' + view : '') + (params.size ? '?' + params : '');
  function filter(key, value) {
    if (value) params.set(key, value);
    else params.delete(key);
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
    const t = setInterval(load, 30000);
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
  const edit = modal === 'edit',
    existing = edit || server?.legacy ? server : null;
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
              <h1>{demo ? 'Примеры схем' : 'Серверы'}</h1>
            </div>
            <div className="row">
              <button
                onClick={() => {
                  params.delete('q');
                  filter('demo', demo ? '' : '1');
                }}
              >
                {demo ? 'К серверам' : 'Примеры схем'}
              </button>
              {!demo && (
                <button className="primary" onClick={() => open('new')}>
                  ＋ Подключить по SSH
                </button>
              )}
            </div>
          </div>
          {items && !list.length ? (
            <p>Серверов пока нет. Подключите сервер по SSH или откройте примеры схем.</p>
          ) : (
            <>
              <div className="server-search">
                <input
                  type="search"
                  aria-label="Поиск"
                  placeholder="Название, IP или домен"
                  value={query}
                  onChange={(e) => filter('q', e.target.value)}
                />
                <small>Найдено · {filtered.length}</small>
                <button onClick={() => filter('map', map ? '' : '1')}>{map ? 'Список' : 'Карта'}</button>
              </div>
              {map && filtered.length ? (
                <Network servers={filtered} server={{}} select={(key) => (location.hash = href(key))} />
              ) : (
                filtered.map((s) => {
                  const status = s.demo
                    ? 'Пример'
                    : s.error
                      ? 'Нет связи'
                      : s.checked
                        ? 'Связь есть'
                        : 'Нет данных';
                  return (
                    <a
                      className={'server-entry ' + (s.demo ? '' : s.error ? 'lost' : s.checked ? 'online' : '')}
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
                })
              )}
              {items && !filtered.length && (
                <button onClick={() => filter('q', '')}>Ничего не найдено · Сбросить поиск</button>
              )}
            </>
          )}
        </>
      )}
      {!items && !error && <p role="status">Загрузка…</p>}
      {modal && (
        <Modal title={edit ? 'Изменить сервер' : 'Подключение по SSH'} close={close}>
          <Form
            onSave={async (values) => {
              values.readOnly = values.readOnly === 'on';
              if (edit)
                await api('/servers/' + server.id, 'PATCH', { group: server.group, tags: server.tags, ...values });
              else {
                const input = await withFingerprint(values, ask);
                if (!input) return;
                const saved = await api('/servers', 'POST', input);
                params.delete('demo');
                location.hash = href(saved.id);
              }
              close();
              await load();
            }}
          >
            <Labels server={modal === 'new' ? null : existing} />
            {!edit && (
              <>
                <p>
                  Опрос Linux без установки ПО и sudo. Данные доступа шифруются. Повторный опрос каждые 15 минут.
                </p>
                <SshFields
                  inventory
                  host={modal === 'add' ? server.host : ''}
                  port={modal === 'add' ? server.sshPort : 22}
                />
              </>
            )}
            <Submit>{edit ? 'Сохранить' : 'Подключить сервер'}</Submit>
            {edit && (
              <Action
                onClick={async () => {
                  if (
                    !(await ask('Удалить подключение из реестра? Сервисы и их отдельные подключения сохранятся.'))
                  )
                    return;
                  await api('/servers/' + server.id, 'DELETE');
                  close();
                  location.hash = href();
                  await load();
                }}
              >
                Удалить из реестра
              </Action>
            )}
          </Form>
        </Modal>
      )}
    </section>
  );
}
