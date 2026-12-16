import { useEffect, useState } from 'react';
import { Action, Badge, Modal, api, enc, useDialogs } from './ui.jsx';

export function Diagnostics({ kind, id, name, close }) {
  const { ask } = useDialogs();
  const path = `/diagnostics/${enc(kind)}/${enc(id)}`;
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);

  async function run(fix) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (fix) {
        const saved = await api(`${path}/fix`, 'POST', { fix, confirm: true });
        setMessage(`Проверено на сервере: ${saved.key} = ${saved.value}`);
      }
      setReport(await api(path, 'POST'));
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  useEffect(() => { void run(); }, []);

  return <Modal title={`Диагностика: ${name}`} close={close} wide>
    <div className="stack">
      {busy && <p role="status">Выполняется проверка по SSH…</p>}
      {message && <p className="good" role="status">{message}</p>}
      {error && <p className="bad" role="alert">{error}</p>}
      {report?.results.map(result => <details key={result.key} className="instance">
        <summary>{result.title} <Badge color={result.status === 'ok' ? 'good' : ''}>
          {({ ok: 'Данные получены', partial: 'Частичный результат', unavailable: 'Нет данных' })[result.status]}
        </Badge></summary>
        {result.output && <pre>{result.output}</pre>}
      </details>)}
      <div className="row">
        <Action disabled={busy} onClick={() => run()}>Проверить снова</Action>
        {report?.suggestions.map(fix => <Action key={fix.id} disabled={busy} onClick={async () => {
          if (await ask(`${fix.label}?`)) return run(fix.id);
        }}>{fix.label}</Action>)}
      </div>
    </div>
  </Modal>;
}

const phases = {
  cdn: [['preflight', 'Порты'], ['packages', 'Docker'], ['config', 'Конфигурация'], ['containers', 'Контейнеры'], ['tls', 'HTTPS']],
  remna: [['preflight', 'Проверка'], ['packages', 'Docker'], ['firewall', 'Firewall'], ['tcp', 'BBR'], ['protection', 'Fail2ban'], ['compose', 'Конфигурация'], ['logs', 'Логи'], ['start', 'Запуск']],
};

export function InstallStages({ kind, node }) {
  if (!['pending', 'installing', 'error', 'prepared', 'ready'].includes(node.status)) return null;
  const entries = phases[kind].filter(([key]) => key === node.stage || (
    (key !== 'tcp' || node.optimizeTcp) && (key !== 'protection' || node.protectSsh) && (key !== 'start' || node.runContainer)
  ));
  const completed = ['ready', 'prepared'].includes(node.status);
  const current = completed ? entries.length : entries.findIndex(([key]) => key === node.stage);
  return <ol className="install-stages" aria-label="Этапы установки">
    {entries.map(([key, label], i) => <li key={key} aria-current={!completed && current === i ? 'step' : undefined}
      className={i < current ? 'done' : i === current ? node.status === 'error' ? 'failed' : 'current' : ''}>{label}</li>)}
  </ol>;
}
