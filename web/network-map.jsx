import { useEffect, useMemo, useRef, useState } from 'react';
import { MapInspector } from './map-inspector.jsx';
import { demoMetrics, demoServers, isVpnNode, statusOf } from './map-data.js';
import { exampleHistory, useRegistry, useSamples } from './map-feed.js';
import { matches } from './registry.js';

const icons = {
  filters: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 4v6h4V4zM13 14v6h4v-6z',
  expand: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
  shrink: 'M9 3v6H3m18 0h-6V3m0 18v-6h6M3 15h6v6',
  plus: 'M4 12h16M12 4v16',
  minus: 'M4 12h16',
  center: 'M12 2v4m0 12v4M2 12h4m12 0h4M12 5a7 7 0 1 1 0 14 7 7 0 1 1 0-14M12 11v2',
  pause: 'M7 5h2v14H7zM15 5h2v14h-2z',
  play: 'M6 4v16l13-8z',
  cinema: 'M3 6h18v13H3zM8 22h8M10 10v5l5-2.5z',
  close: 'M5 5l14 14M19 5 5 19',
};
const modes = { overview: 'Обзор', traffic: 'Трафик', load: 'Нагрузка', vpn: 'VPN' };
const states = {
  online: 'В сети',
  warning: 'Предупреждение',
  offline: 'Нет связи',
  working: 'В процессе',
  unknown: 'Нет данных',
};
const captions = {
  online: 'в сети',
  warning: 'с предупреждением',
  offline: 'без связи',
  working: 'в процессе',
  unknown: 'без данных',
};

function Tool({ icon, title, children, ...props }) {
  return (
    <button type="button" title={title} aria-label={title} {...props}>
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d={icons[icon]} />
      </svg>
      {children}
    </button>
  );
}

function point(server, place, metrics, mode, status) {
  const { cpuLoad, rxBps, txBps, total, available } = metrics || {};
  const ram = total > 0 && available != null ? Math.round((1 - available / total) * 100) : null;
  const load = cpuLoad == null ? ram : Math.max(cpuLoad, ram || 0);
  const rate = rxBps != null && txBps != null ? rxBps + txBps : null;
  let label = (place.city || server.name || server.host).slice(0, 26);
  if (mode === 'load') label += load == null ? ' · —' : ' · ' + load + '%';
  if (mode === 'traffic')
    label +=
      rate == null
        ? ' · —'
        : ' · ' + (rate / 125000).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' Мбит/с';
  return { ...place, id: server.id, label, status, load, rate };
}

function Summary({ rows }) {
  return (
    <div className="nm-summary">
      {Object.keys(states).map((status) => {
        const count = rows.filter((row) => row.status === status).length;
        return (
          count > 0 && (
            <span key={status}>
              <i className="mi-state" data-status={status} />
              {count} {captions[status]}
            </span>
          )
        );
      })}
    </div>
  );
}

function Globe({ apiRef, options, onSelect, stop, onFlat, onFailure }) {
  const container = useRef(null);
  const latest = useRef();
  useEffect(() => {
    latest.current = { options, onSelect, stop };
    apiRef.current?.update(options);
  }, [options, onSelect, stop, apiRef]);
  useEffect(() => {
    let active = true;
    import('/map-globe.js')
      .then(({ mountGlobe }) => {
        if (!active) return;
        apiRef.current = mountGlobe(container.current, {
          select: (id) => latest.current.onSelect(id),
          stop: () => latest.current.stop(),
          fallback: onFlat,
        });
        apiRef.current.update(latest.current.options);
      })
      .catch(() => {
        if (active) onFailure();
      });
    return () => {
      active = false;
      apiRef.current?.dispose();
      apiRef.current = null;
    };
  }, [apiRef]);
  return <div className="nm-earth" aria-hidden="true" ref={container} />;
}

export function NetworkMap() {
  const root = useRef(null),
    globe = useRef(null);
  const [demo, setDemo] = useState(false);
  const [mode, setMode] = useState('overview'),
    [filters, showFilters] = useState(false);
  const [query, search] = useState(''),
    [status, filter] = useState('');
  const [selected, select] = useState(null),
    [rotating, rotate] = useState(false);
  const [daylight, setDay] = useState(false),
    [cinema, tour] = useState(false);
  const [full, expand] = useState(false),
    [flat, setFlat] = useState(false),
    [failed, setFailed] = useState(false);
  const [now, clock] = useState(Date.now);
  const { servers, locations, routes, updated, error, save, newNode } = useRegistry(demo);
  const chosen = servers.find((s) => s.id === selected);
  // The tour and filters must not trigger SSH requests to every displayed host.
  const inspect = chosen && !chosen.error && !cinema && !filters;
  const samples = useSamples(inspect ? chosen : null, demo);
  const history = demo && chosen ? exampleHistory(selected, now) : samples.history;
  const live = history.at(-1);
  const vpnIds = useMemo(() => new Set(routes.filter((r) => r.vpn).flatMap((r) => [r.from, r.to])), [routes]);
  const rows = servers.map((server) => {
    const place = locations[server.id];
    if (server.id === selected && samples.error) return { server, place, metrics: null, status: 'warning' };
    const actual = server.id === selected ? live : null;
    const metrics = actual || (demo ? demoMetrics(server.id, now) : server.facts?.resources);
    const state = statusOf(server, metrics);
    return { server, place, metrics: state === 'offline' ? null : metrics, status: state };
  });
  const visible = rows.filter((row) => {
    if (mode === 'vpn' && !isVpnNode(row.server) && !vpnIds.has(row.server.id)) return false;
    if (status && row.status !== status) return false;
    const q = query.toLowerCase().trim();
    return (
      matches(row.server, q) || [row.place?.city, row.place?.country].some((v) => v?.toLowerCase().includes(q))
    );
  });
  const markers = visible
    .filter((row) => row.place)
    .map((row) => point(row.server, row.place, row.metrics, mode, row.status));
  const ids = new Set(markers.map((n) => n.id));
  const links = routes.filter((r) => ids.has(r.from) && ids.has(r.to) && (mode !== 'vpn' || r.vpn));
  const current = visible.find((row) => row.server.id === selected);
  const missing = visible.length - markers.length;
  const order = markers.map((n) => n.id).join(',');
  const showCard = current && !filters && !cinema;
  useEffect(() => {
    if (selected && !current) select(null);
  }, [selected, current?.server.id]);

  useEffect(() => {
    if (!demo) return;
    clock(Date.now());
    const timer = setInterval(() => {
      if (!document.hidden) clock(Date.now());
    }, 2000);
    return () => clearInterval(timer);
  }, [demo]);
  useEffect(() => {
    if (!cinema || !order) return;
    const stops = order.split(',');
    const timer = setInterval(() => {
      if (!document.hidden && !root.current.querySelector('dialog[open]'))
        select((id) => stops[(stops.indexOf(id) + 1) % stops.length]);
    }, 10000);
    return () => clearInterval(timer);
  }, [cinema, order]);
  useEffect(() => {
    const sync = () => expand(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  useEffect(() => {
    function key(e) {
      if (e.key !== 'Escape' || root.current.querySelector('dialog[open]')) return;
      if (filters) showFilters(false);
      else if (cinema) stop();
      else if (full) expand(false);
      else select(null);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [filters, cinema, full]);
  function fullscreen() {
    if (full) {
      if (document.fullscreenElement) void document.exitFullscreen();
      expand(false);
    } else {
      expand(true);
      root.current.requestFullscreen?.().catch(() => {}); // CSS theatre mode remains available.
    }
  }
  function stop() {
    rotate(false);
    tour(false);
  }
  function open(id) {
    stop();
    showFilters(false);
    select(id);
    if (id === selected) globe.current?.focus(id);
  }
  function startTour() {
    showFilters(false);
    tour(true);
    rotate(!matchMedia('(prefers-reduced-motion: reduce)').matches);
    select(markers[0]?.id || null);
  }
  function resetFilters() {
    filter('');
    search('');
    setMode('overview');
  }
  function switchData() {
    stop();
    resetFilters();
    showFilters(false);
    select(demo ? null : demoServers[0].id);
    setDemo(!demo);
  }
  const message = failed
    ? 'Не удалось загрузить карту. Серверы доступны в фильтрах.'
    : error ||
      (!demo && !updated
        ? 'Загрузка серверов…'
        : !servers.length
          ? 'В реестре пока нет серверов'
          : !visible.length
            ? 'Нет серверов по выбранным фильтрам'
            : !markers.length
              ? 'Укажите координаты в карточке сервера'
              : '');
  return (
    <section
      ref={root}
      className={'nm' + (full ? ' nm-full' : '') + (cinema ? ' nm-tour' : '')}
      aria-label="Карта сети"
    >
      <Globe
        apiRef={globe}
        options={{
          newNode,
          nodes: markers,
          routes: links,
          selected: current?.server.id,
          mode,
          daylight,
          cinema,
          rotating,
          demo,
        }}
        onSelect={open}
        stop={stop}
        onFlat={() => setFlat(true)}
        onFailure={() => setFailed(true)}
      />
      <div className="nm-title">
        <div className="eyebrow">
          {cinema ? 'Mission Control' : 'Инфраструктура'}
          {flat ? ' · 2D' : ''}
        </div>
        <h1>
          {cinema && current ? current.place?.city || current.server.name || current.server.host : 'Карта сети'}
        </h1>
        <Summary rows={visible} />
        {cinema && current && (
          <div className="nm-spotlight">
            {current.server.name || current.server.host} · CPU{' '}
            {current.metrics?.cpuLoad == null ? '—' : current.metrics.cpuLoad + '%'}
          </div>
        )}
      </div>
      <div className="nm-tools">
        {demo && (
          <button className="nm-demo" onClick={switchData}>
            Демо ×
          </button>
        )}
        {!cinema && (
          <Tool title="Фильтры" icon="filters" aria-expanded={filters} onClick={() => showFilters(!filters)}>
            <span>Фильтры</span>
          </Tool>
        )}
        {cinema && (
          <Tool title="Завершить облёт" icon="close" onClick={stop}>
            <span>Завершить облёт</span>
          </Tool>
        )}
        <Tool title={full ? 'Свернуть' : 'На весь экран'} icon={full ? 'shrink' : 'expand'} onClick={fullscreen} />
      </div>
      {filters && (
        <section className="nm-filter" aria-label="Фильтры карты">
          <div className="nm-filter-head">
            <h2>Серверы · {visible.length}</h2>
            <Tool icon="close" title="Закрыть фильтры" onClick={() => showFilters(false)} />
          </div>
          <input
            placeholder="Имя, IP, город, домен"
            aria-label="Поиск сервера"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <select aria-label="Состояние" value={status} onChange={(e) => filter(e.target.value)}>
            <option value="">Все состояния</option>
            {Object.entries(states).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <div className="nm-results">
            {visible.map(({ server, place, status }) => (
              <button key={server.id} onClick={() => open(server.id)}>
                <i className="mi-state" data-status={status} title={states[status]} />
                <span>
                  {server.name || server.host}
                  <small>{place ? place.city || place.country || server.host : 'Задать координаты'}</small>
                </span>
              </button>
            ))}
          </div>
          {(status || query || mode !== 'overview') && <button onClick={resetFilters}>Сбросить фильтры</button>}
          {!flat && (
            <label className="check">
              <input type="checkbox" checked={daylight} onChange={(e) => setDay(e.target.checked)} />
              День и ночь по текущему времени
            </label>
          )}
          <button onClick={switchData}>{demo ? 'Вернуться к моим серверам' : 'Посмотреть демо'}</button>
        </section>
      )}
      {showCard && (
        <div className="map-inspector-slot" key={selected}>
          <MapInspector
            server={current.server}
            location={current.place}
            metrics={current.metrics}
            history={history}
            status={current.status}
            demo={demo}
            error={samples.error}
            onClose={() => select(null)}
            onSaveLocation={(body) => save(selected, body)}
          />
        </div>
      )}
      {!filters && !showCard && message && (
        <div className="nm-message" role="status">
          {message}
          {!demo && !servers.length && updated && (
            <a className="button" href="#/servers">
              К серверам
            </a>
          )}
          {missing > 0 && <button onClick={() => showFilters(true)}>Выбрать сервер</button>}
          {!visible.length && servers.length > 0 && <button onClick={resetFilters}>Сбросить фильтры</button>}
          {!demo && (
            <button className="primary" onClick={switchData}>
              Посмотреть демо
            </button>
          )}
        </div>
      )}
      {!cinema && (
        <div className="nm-bottom">
          <div className="nm-strip">
            <Tool
              title={rotating ? 'Остановить вращение' : 'Вращение'}
              icon={rotating ? 'pause' : 'play'}
              aria-pressed={rotating}
              onClick={() => rotate(!rotating)}
            >
              <span>Вращение</span>
            </Tool>
            <Tool icon="plus" title="Приблизить" onClick={() => globe.current?.zoom(1.25)} />
            <Tool icon="minus" title="Отдалить" onClick={() => globe.current?.zoom(0.8)} />
            <Tool
              icon="center"
              title="Вся сеть"
              onClick={() => {
                stop();
                select(null);
                globe.current?.reset();
              }}
            />
            <Tool title="Кино" icon="cinema" onClick={startTour}>
              <span>Кино</span>
            </Tool>
          </div>
          <div className="nm-strip nm-modes">
            {Object.entries(modes).map(([key, title]) => (
              <button
                key={key}
                aria-pressed={key === mode}
                onClick={() => {
                  setMode(key);
                  select(null);
                }}
              >
                {title}
              </button>
            ))}
          </div>
        </div>
      )}
      <footer className="nm-foot">
        <span>
          {demo ? (
            'Демонстрационные данные'
          ) : (
            <a href="https://db-ip.com/" target="_blank" rel="noreferrer">
              IP Geolocation by DB-IP
            </a>
          )}
          {missing > 0 && (
            <button
              className="nm-missing"
              onClick={() => {
                stop();
                showFilters(true);
              }}
            >
              Без координат · {missing}
            </button>
          )}
        </span>
        <span>
          {mode === 'load'
            ? 'Максимум CPU или RAM'
            : mode === 'traffic'
              ? 'Приём + передача узла'
              : mode === 'vpn'
                ? 'Маршруты к VPN-узлам'
                : 'Настроенные маршруты'}{' '}
          · {links.length}
        </span>
        {!demo && updated && <span>Реестр · {new Date(updated).toLocaleTimeString('ru-RU')}</span>}
      </footer>
    </section>
  );
}
