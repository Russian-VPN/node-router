import { useState } from 'react';
import { date, enc, Flag, Form, Modal } from './ui.jsx';

const states = {
  online: 'В сети', warning: 'Предупреждение', offline: 'Нет связи',
  working: 'Выполняется операция', unknown: 'Нет данных о состоянии',
};

function rate(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const bits = bytes * 8;
  const unit = bits >= 1e9 ? 3 : bits >= 1e6 ? 2 : bits >= 1e3 ? 1 : 0;
  const speed = bits / 1000 ** unit;
  return speed.toLocaleString('ru-RU', { maximumFractionDigits: speed < 10 ? 1 : 0 })
    + ' ' + ['бит/с', 'кбит/с', 'Мбит/с', 'Гбит/с'][unit];
}

function uptime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const minutes = Math.floor(seconds / 60);
  return [minutes >= 1440 && Math.floor(minutes / 1440) + ' д.',
    minutes >= 60 && Math.floor(minutes / 60) % 24 + ' ч.', minutes % 60 + ' мин.'].filter(Boolean).join(' ');
}

function Load({ label, value }) {
  const percent = Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null;
  return <div className="mi-load">
    <span>{label}</span><b>{percent == null ? '—' : percent + '%'}</b>
    <div>{percent != null && <span style={{ width: percent + '%' }} />}</div>
  </div>;
}

function Traffic({ history, metrics }) {
  const samples = history.filter(m => Number.isFinite(m?.sampledAt));
  const peak = Math.max(1, ...samples.flatMap(m => [m.rxBps, m.txBps]).filter(Number.isFinite));
  const start = samples[0]?.sampledAt, duration = samples.at(-1)?.sampledAt - start;
  function trace(key) {
    if (!(duration > 0)) return '';
    let d = '', connected = false;
    for (const sample of samples) {
      const speed = sample[key];
      if (!Number.isFinite(speed)) { connected = false; continue; }
      const x = (sample.sampledAt - start) / duration * 240;
      const y = 74 - speed / peak * 68;
      d += (connected ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
      connected = true;
    }
    return d.includes('L') ? d : '';
  }
  const rx = trace('rxBps'), tx = trace('txBps');
  const waiting = Number.isFinite(metrics?.rxBps) || Number.isFinite(metrics?.txBps);
  return <div className="mi-network">
    {rx || tx ? (
      <svg viewBox="0 0 240 80" preserveAspectRatio="none" role="img" aria-label="Скорость приёма и передачи данных на сервере">
        <path className="mi-rx" d={rx} />
        <path className="mi-tx" d={tx} />
      </svg>
    ) : <small>{waiting ? 'График появится со вторым замером' : 'Нет замеров трафика'}</small>}
    <div>
      <b className="mi-rx" title="Входящий трафик">↓ {rate(metrics?.rxBps)}</b>
      <b className="mi-tx" title="Исходящий трафик">↑ {rate(metrics?.txBps)}</b>
    </div>
  </div>;
}

function LocationEditor({ server, location, onSaveLocation, close }) {
  const [reset, setReset] = useState(false);
  return <Modal title="Положение сервера" close={close}>
    <Form onSave={async values => {
      if (reset) await onSaveLocation({ reset: true });
      else {
        const lat = Number(values.lat.trim().replace(',', '.'));
        const lon = Number(values.lon.trim().replace(',', '.'));
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
          throw new Error('Широта должна быть от −90 до 90°, долгота от −180 до 180°.');
        await onSaveLocation({ lat, lon, city: values.city.trim(), country: values.country.trim().toUpperCase() });
      }
      close();
    }}>
      <p className="mi-host">{server.name || server.host} · {location?.manual ? 'Координаты заданы вручную' : location ? 'Примерное положение по IP' : 'Положение неизвестно'}</p>
      <div className="cols">
        <label>Широта<input name="lat" inputMode="decimal" defaultValue={location?.lat} placeholder="50,11" disabled={reset} required pattern="-?[0-9]+([.,][0-9]+)?" /></label>
        <label>Долгота<input name="lon" inputMode="decimal" defaultValue={location?.lon} placeholder="8,68" disabled={reset} required pattern="-?[0-9]+([.,][0-9]+)?" /></label>
        <label>Город<input name="city" defaultValue={location?.city} maxLength={100} disabled={reset} placeholder="Франкфурт" /></label>
        <label>Код страны<input name="country" defaultValue={location?.country} maxLength={2} pattern="[A-Za-z]{2}" title="Две латинские буквы" disabled={reset} placeholder="DE" /></label>
      </div>
      {location?.manual && <label className="check"><input type="checkbox" checked={reset} onChange={e => setReset(e.target.checked)} /> Сбросить координаты и определить положение по IP</label>}
      <div className="actions">
        <button type="button" onClick={close}>Отмена</button>
        <button className="primary">{reset ? 'Сбросить' : 'Сохранить'}</button>
      </div>
    </Form>
  </Modal>;
}

export function MapInspector({ server, location, metrics, history = [], status, demo, error, onClose, onSaveLocation }) {
  const [editing, setEditing] = useState(false);
  const name = server.name || server.host;
  const place = location && ([location.city, location.country].filter(Boolean).join(', ')
    || location.lat.toFixed(2) + '°, ' + location.lon.toFixed(2) + '°');
  const ram = metrics?.total > 0 && metrics.available != null
    ? 100 * (1 - metrics.available / metrics.total) : null;
  const sampledAt = metrics?.sampledAt || server.captured;
  const services = [...new Set([...(server.facts?.services || []), ...(server.facts?.installed || [])])];

  return <article className="mi-card" aria-label={name}>
    <div className="mi-heading">
      <span className="mi-state" data-status={status} role="img" aria-label={states[status]} title={states[status]} />
      <h2 title={name}>{name}</h2>
      <button type="button" onClick={onClose} aria-label="Закрыть карточку">×</button>
    </div>
    <div className="mi-place">
      {location?.country && <Flag country={location.country} />}
      <span title={place || undefined}>{place || 'Нет координат'}</span>
      {!demo && <button type="button" aria-label="Изменить положение сервера" title="Изменить положение сервера" onClick={() => setEditing(true)}>
        <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 16 16 4l4 4L8 20l-5 1zM13 7l4 4" />
        </svg>
      </button>}
    </div>
    {server.name && server.host !== server.name && <small className="mi-host">{server.host}</small>}
    {(error || server.error) && <p className="bad" role="status">{error || server.error}</p>}
    {!demo && metrics && sampledAt && <small className="mi-host">{metrics.sampledAt ? 'Замер' : 'Снимок реестра'} · {date(sampledAt)}</small>}
    <div className="mi-meters">
      <Load label="CPU" value={metrics?.cpuLoad} />
      <Load label="RAM" value={ram} />
    </div>
    <Traffic history={history} metrics={metrics} />
    <details>
      <summary className={demo ? 'mi-demo' : undefined}>
        {demo ? 'Сведения о сервере' : 'Подробнее'}
        {demo && <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>}
      </summary>
      <dl>
        <dt>Статус</dt><dd>{states[status]}</dd>
        <dt>Аптайм</dt><dd>{uptime(metrics?.uptimeSeconds)}</dd>
        <dt>Вход по SSH</dt><dd>{Number.isFinite(metrics?.sshMs) ? metrics.sshMs + ' мс' : '—'}</dd>
        <dt>Диски</dt>
        <dd>{metrics?.disks?.length ? metrics.disks.map(([mount, total, used]) => (
          <div key={mount}>{mount} · {total > 0 && used != null ? Math.round(used / total * 100) + '%' : '—'}</div>
        )) : '—'}</dd>
        <dt>Сервисы</dt><dd>{services.join(', ') || '—'}</dd>

      </dl>
    </details>
    {!demo && <a className="button mi-open" href={'#/servers/' + enc(server.id) + '/overview'}>
      Открыть сервер
      <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 19 19 5M6 5h13v13" />
      </svg>
    </a>}
    {editing && <LocationEditor server={server} location={location} close={() => setEditing(false)} onSaveLocation={onSaveLocation} />}
  </article>;
}
