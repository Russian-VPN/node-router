import { parseSshAddress } from './ssh-address.js';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';

const DialogContext = createContext(null);
export const useDialogs = () => useContext(DialogContext);

export function DialogProvider({ children }) {
  const [queue, setQueue] = useState([]);
  const nextId = useRef(0);
  const [current] = queue;
  function show(message, title, confirmation) {
    const id = nextId.current++;
    return new Promise(resolve => setQueue(items => [...items, { id, message, title, confirmation, resolve }]));
  }
  function finish(accepted) {
    current.resolve(accepted);
    setQueue(items => items.slice(1));
  }
  return <DialogContext.Provider value={{ ask: (message, title = 'Подтверждение') => show(message, title, true),
    notify: (message, title = 'Ошибка') => show(message, title, false) }}>
    {children}
    {current && <Modal key={current.id} title={current.title} close={() => finish(false)}>
      <p className="dialog-message">{current.message}</p>
      <div className="actions row">
        {current.confirmation && <button type="button" autoFocus onClick={() => finish(false)}>Отмена</button>}
        <button type="button" className="primary" onClick={() => finish(true)}>{current.confirmation ? 'Подтвердить' : 'Закрыть'}</button>
      </div>
    </Modal>}
  </DialogContext.Provider>;
}

export const enc = encodeURIComponent;
export const money = (n, digits = 2) => Number.isFinite(n) ? new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', maximumFractionDigits: digits }).format(n) : '—';
export const date = n => new Date(n).toLocaleString('ru-RU');
export const size = n => n ? `${(n / 1024 ** 3).toFixed(1)} ГиБ` : 'размер неизвестен';

export async function api(path, method = 'GET', body) {
  const response = await fetch(`/api${path}`, { method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== '/auth/login' && path !== '/auth/passkey/verify') {
      if (['#/map', '#/flow', '#/domains', '#/remna'].includes(location.hash)) location.reload();
      else location.replace('/login');
    }
    throw new Error(data.error || `HTTP ${response.status}`);
  }
  return data;
}

export function Action({ onClick, onError, children, ...props }) {
  const { notify } = useDialogs();
  const [busy, setBusy] = useState(false);
  return <button type="button" {...props} disabled={busy || props.disabled} aria-busy={busy || undefined} onClick={async () => {
    setBusy(true);
    try { await onClick(); }
    catch (error) { if (onError) onError(error.message); else await notify(error.message); }
    finally { setBusy(false); }
  }}>{children}</button>;
}

export function Form({ onSave, children, resetOnSuccess = false, ...props }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <form method="post" {...props} className={props.className || 'stack'} onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const values = new FormData(element);
    setBusy(true);
    setError('');
    try {
      await onSave(Object.fromEntries(values), values);
      if (resetOnSuccess) element.reset();
    }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }}>
    <fieldset disabled={busy} className="react-fieldset">{children}</fieldset>
    {error && <p className="dialog-error" role="alert">{error}</p>}
  </form>;
}

export function Modal({ title, close, children, wide = false, heading }) {
  const ref = useRef(null);
  const backdropDown = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const outside = event => {
    if (event.target !== event.currentTarget) return false;
    const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  };
  return <dialog ref={ref} className={wide ? 'wide' : undefined} aria-label={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onPointerDown={event => { backdropDown.current = outside(event); }}
    onClick={event => { if (backdropDown.current && outside(event)) close(); backdropDown.current = false; }}>
    <div className="dialog-head">{heading || <h2>{title}</h2>}<button type="button" onClick={close} aria-label="Закрыть">×</button></div>
    {children}
  </dialog>;
}

export const Badge = ({ children, color = '' }) => <span className={`badge ${color}`}>{children}</span>;

export function nodeHealthState(node) {
  if (node.status === 'deleting' || node.deleteRequested) return 'working';
  if (['deleted', 'prepared'].includes(node.status) || node.stopped ||
      (node.status === 'disabled' && (node.containers?.haproxy === false || (!node.appliedRevision && !node.containers?.haproxy)))) return 'stopped';
  if (node.providerError || ['error', 'create_failed', 'provision_failed', 'delete_failed'].includes(node.status)) return 'error';
  if (node.status === 'awaiting_dns') return 'working';
  if (node.health?.state === 'offline') return 'offline';
  if (node.status === 'pending' && node.stage === 'tls' && node.health?.state === 'error') return 'error';
  if (['queued', 'creating', 'pending', 'installing', 'provisioning', 'switching'].includes(node.status)) return 'working';
  return node.health?.state ?? 'unknown';
}

export function NodeStatus({ node, label }) {
  const tooltipId = useId();
  const state = nodeHealthState(node);
  const health = node.health;
  const labels = { online: 'Онлайн', offline: 'Офлайн', error: 'Ошибка', stopped: 'Остановлена', unknown: 'Нет проверки' };
  const failure = node.providerError || (state === 'error' && ['error', 'create_failed', 'provision_failed', 'delete_failed'].includes(node.status) ? node.step : null);
  const detail = state === 'error' || state === 'offline' ? failure || health?.detail || 'Подробности в журнале ноды' : null;
  const minutes = Math.floor(health?.uptimeSeconds / 60);
  const uptime = [minutes >= 1440 && `${Math.floor(minutes / 1440)} д.`, minutes >= 60 && `${Math.floor(minutes / 60) % 24} ч.`, `${minutes % 60} мин.`].filter(Boolean).join(' ');
  return <div className="node-status">
    <span className="status-tip" tabIndex={detail ? 0 : undefined} aria-describedby={detail ? tooltipId : undefined}>
      <Badge color={`node-${state}`}>{state === 'working' ? (node.deleteRequested ? 'Выключается' : label) : ['prepared', 'delete_failed'].includes(node.status) ? label : labels[state]}</Badge>
      {detail && <span id={tooltipId} role="tooltip" className="status-tip-text">{detail}</span>}
    </span>
    {state !== 'stopped' && state !== 'offline' && Number.isFinite(minutes) && <small>Аптайм на момент проверки: {uptime}</small>}
    {state !== 'stopped' && health?.checkedAt && <small>Проверено: {date(health.checkedAt)}</small>}
  </div>;
}

export function PageTemplates({ value, includeStatus = false }) {
  return <label>Шаблон страницы<select name="template" defaultValue={value ?? (includeStatus ? 'status' : 'script-1')}>
    {includeStatus && <option value="status">Страница статуса</option>}
    {['Розовый', 'Зелёный', 'Голубой', 'Синий', 'Янтарный', 'Бирюзовый', 'HAProxy'].map((name, i) => <option key={name} value={`script-${i + 1}`}>{name}</option>)}
  </select></label>;
}
export const Card = ({ children, className }) => <article className={className ? `card stack ${className}` : 'card stack'}>{children}</article>;
export const Flag = ({ country, label }) => /^[A-Z]{2}$/.test(country || '') ? <span role="img" aria-label={label || country} title={label || country} className={`fi fi-${country.toLowerCase()}`} /> : null;
export const Submit = ({ children = 'Сохранить' }) => <div className="actions"><button className="primary">{children}</button></div>;
export const JsonPreview = ({ src, title }) => <iframe title={title} sandbox="" src={`/api${src}`} />;
export const ConsoleLink = ({ account, instance, provider }) => <a className="button" href={`/api/accounts/${enc(account)}/console/${enc(instance)}`} target="_blank" rel="noreferrer">{provider === 'linode' ? 'Cloud Manager' : 'KVM-консоль'}</a>;

export async function withFingerprint(data, ask) {
  const { host, sshPort } = parseSshAddress(data.host);
  const result = await api('/cdn/ssh-fingerprint', 'POST', { host, sshPort });
  if (!await ask(`Сверьте отпечаток с данными провайдера. Доверять SSH-ключу ${host}:${sshPort}?\n\n${result.fingerprint}`, 'Отпечаток SSH-ключа')) return null;
  return { ...data, host, sshPort, authType: 'password', fingerprint: result.fingerprint };
}

export function SshFields({ inventory = false, host, port }) {
  const [warning, setWarning] = useState('');
  function checkPassword(event) {
    const field = event.currentTarget;
    const invalid = /-----BEGIN [^-]*PRIVATE KEY-----|PuTTY-User-Key-File-/i.test(field.value);
    if (invalid) field.value = '';
    setWarning(invalid ? 'Введите пароль SSH. Приватные ключи не принимаются.' : '');
  }
  return <div className="stack">
    <label>Адрес SSH<input name="host" placeholder="192.0.2.10 или 192.0.2.10:2222" defaultValue={host && port && Number(port) !== 22 ? host + ':' + port : host} required /><small>Если порт не указан, используется 22.</small></label>
    <div className="cols"><label>Логин<input name="login" defaultValue={inventory ? "" : "root"} required /></label><label>Пароль<input name="credential" type="password" autoComplete="new-password" onChange={checkPassword} required /></label></div>
    {warning && <p className="dialog-error" role="alert">{warning}</p>}
    {!inventory && <p>Ubuntu 24.04, root или sudo без пароля.</p>}
  </div>;
}
