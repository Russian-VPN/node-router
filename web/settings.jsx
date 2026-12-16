import { useEffect, useState } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import { Action, Card, Form, Submit, api, date, enc, useDialogs } from './ui.jsx';

export function Settings() {
  const { ask } = useDialogs();
  const [hf, setHf] = useState(null);
  const [keys, setKeys] = useState([]);
  const [firewall, setFirewall] = useState(null);
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');
  const loadHf = async () => setHf(await api('/settings/huggingface'));
  const loadKeys = async () => setKeys(await api('/passkeys'));
  useEffect(() => {
    Promise.all([loadHf(), loadKeys(), api('/remnawave/settings/firewall').then(setFirewall),
      api('/settings/node-health').then(setHealth)]).catch(failure => setError(failure.message));
  }, []);
  return <section className="page">
    <header><div><div className="eyebrow">КОНФИГУРАЦИЯ</div><h1>Настройки</h1></div></header>
    {error && <p className="bad" role="alert">{error}</p>}
    <div className="stack">
      <Card>
        <div className="settings-heading"><h2>Проверка состояния нод</h2><p>Панель автоматически проверяет доступность сервера и его сервиса по SSH.</p></div>
        {health && <Form onSave={async ({ minutes }) => setHealth(await api('/settings/node-health', 'PUT', { minutes: Number(minutes) }))}>
          <label>Интервал проверки, мин<input type="number" name="minutes" min="15" max="1440" required defaultValue={health.minutes} /></label>
          <Submit>Сохранить интервал</Submit>
        </Form>}
      </Card>
      <Card><h2>Remnawave firewall</h2><p>Общие настройки портов нод Remnawave. Ограничения UFW и облачного файрвола проверяются отдельно.</p>{firewall && <Firewall initial={firewall} />}</Card>
      <Card><h2>Hugging Face</h2><p>{hf ? hf.connected ? 'Токен подключён' : 'Токен не настроен' : 'Загрузка…'}</p>
        <Form onSave={async ({ token }) => { setHf(await api('/settings/huggingface', 'PUT', { token })); }} resetOnSuccess>
          <label>Read-токен<input name="token" type="password" placeholder="hf_…" autoComplete="new-password" required /></label><Submit>Подключить</Submit>
        </Form>
        {hf?.connected && <Action onClick={async () => setHf(await api('/settings/huggingface', 'DELETE'))}>Отключить токен</Action>}
      </Card>
      <Card><h2>Passkey</h2><Form resetOnSuccess onSave={async ({ name }) => {
        const { id, options } = await api('/passkeys/options', 'POST');
        const response = await startRegistration({ optionsJSON:options });
        await api('/passkeys', 'POST', { id, response, name });
        await loadKeys();
      }}><label>Название ключа<input name="name" maxLength="100" /></label><Submit>Добавить passkey</Submit></Form>
      {keys.map(key => <div key={key.id} className="row between instance"><span>{key.name} · {date(key.createdAt)}</span><Action className="danger" onClick={async () => {
        if (!await ask(`Удалить passkey «${key.name}»?`)) return;
        await api(`/passkeys/${enc(key.id)}`, 'DELETE');
        await loadKeys();
      }}>Удалить</Action></div>)}</Card>
    </div>
  </section>;
}

function Firewall({ initial }) {
  const { ask } = useDialogs();
  const [policy, setPolicy] = useState(initial);
  const [ip, setIp] = useState(initial.panelIp || '');
  const [transportPort, setTransportPort] = useState(initial.transportPort ?? 9000);
  const [rules, setRules] = useState(initial.ports);
  const [saved, setSaved] = useState(false);
  const [portText, setPortText] = useState('');
  const [importError, setImportError] = useState('');
  const selectedPort = Number(transportPort);
  const ufwPorts = [22, 9000];
  if (Number.isInteger(selectedPort) && selectedPort >= 1024 && selectedPort <= 65535 && selectedPort !== 9000) {
    ufwPorts.push(selectedPort);
  }
  return <Form onSave={async () => {
    const changed = selectedPort !== policy.transportPort || !policy.syncTransport;
    if (changed && !await ask(`Применить порт ${selectedPort} на всех нодах Self-SNI / WebSocket?\n\nНа работающих нодах, где порт отличается, будет перезапущен Caddy. Обновите порт в профилях Xray вручную: до этого подключения могут не работать.`, 'Смена порта Remnawave')) return;
    const result = await api('/remnawave/settings/firewall', 'PUT', { panelIp:ip.trim(), transportPort:selectedPort,
      revision: policy.revision, confirmTransportChange: changed, ports:rules.map(({ port, protocol }) => ({ port:Number(port), protocol })) });
    setPolicy(result);
    setSaved(true);
  }}>
    <label>IPv4 панели Remnawave<input value={ip} required placeholder="203.0.113.20" onChange={e => { setSaved(false); setIp(e.target.value); }} /></label>
    <label>Порт Self-SNI / WebSocket<input type="number" min="1024" max="65535" required value={transportPort} onChange={e => { setSaved(false); setTransportPort(e.target.value); }} /></label>
    <p className="meta">Порт применяется ко всем нодам Self-SNI / WebSocket. В UFW добавляются правила для {ufwPorts.map(port => `${port}/TCP`).join(', ')} и фактического порта SSH.</p>
    {rules.length > 0 && <div>
      <p className="meta">Нажмите на порт, чтобы убрать его из списка.</p>
      <div className="port-rules" role="group" aria-label="Добавленные порты">
        {rules.map(rule => {
          const label = `${rule.port}/${rule.protocol.toUpperCase()}`;
          return <button key={label} type="button" className="port-rule" aria-label={`Убрать ${label}`} onClick={() => {
            setRules(current => current.filter(entry => entry.port !== rule.port || entry.protocol !== rule.protocol));
            setSaved(false);
          }}>{label}</button>;
        })}
      </div>
    </div>}
    <label>Добавить порты<textarea rows="3" placeholder="80/tcp, 80/udp, 443/any" value={portText} onChange={event => setPortText(event.target.value)} /></label>
    <Action onError={setImportError} onClick={() => {
      const entries = portText.trim().split(/[,;\s]+/).filter(Boolean);
      if (!entries.length) throw new Error('Вставьте список портов');
      const parsed = entries.flatMap(entry => {
        const match = /^(\d{1,5})(?:\/(tcp|udp|any))?$/i.exec(entry);
        if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new Error(`Некорректное правило: ${entry}`);
        const protocol = (match[2] ?? 'tcp').toLowerCase();
        return (protocol === 'any' ? ['tcp', 'udp'] : [protocol]).map(p => ({ port: Number(match[1]), protocol: p }));
      });
      setRules(current => [...new Map([...current, ...parsed].map(rule => [`${rule.port}/${rule.protocol}`, rule])).values()]);
      setPortText('');
      setImportError('');
      setSaved(false);
    }}>Добавить из списка</Action>
    {importError && <p className="bad" role="alert">{importError}</p>}
    <div className="row"><button className="primary">Сохранить и применить</button></div>
    {saved && <p role="status">Настройки сохранены.</p>}
  </Form>;
}
