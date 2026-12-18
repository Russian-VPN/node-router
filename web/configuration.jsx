import { useEffect, useState, useRef } from 'react';
import { Form, Action, api, useDialogs } from './ui.jsx';

const titles = {
  docker: 'Установить или запустить Docker и Compose',
  create: 'Создать Remnanode',
  start: 'Запустить контейнер',
  stop: 'Остановить контейнер',
  restart: 'Перезапустить контейнер',
  port: 'Изменить порт',
  key: 'Заменить SECRET_KEY',
  site: 'Установить сайт-заглушку',
  disableSite: 'Отключить сайт',
  enableSite: 'Включить сайт',
  deleteSite: 'Снять сайт с публикации и удалить конфигурацию',
  restoreSite: 'Вернуть предыдущий сайт',
  firewall: 'Применить правила',
  restoreFirewall: 'Вернуть предыдущие правила',
  bbr: 'Включить BBR',
  undoBbr: 'Вернуть исходный алгоритм',
  rotate: 'Настроить ротацию',
  undoRotate: 'Отключить правило',
  ban: 'Настроить защиту SSH',
  undoBan: 'Отключить правило панели',
};
const pending = (s) => ['running', 'awaiting_confirmation'].includes(s?.status);

export function Configuration({ server, reload }) {
  const [group, select] = useState('Remnanode'),
    [state, set] = useState(null),
    [failure, fail] = useState('');
  const [mode, change] = useState(''),
    [watch, track] = useState(0);
  const log = useRef(null);
  const follow = useRef(true);
  const { ask } = useDialogs();
  const base = '/servers/' + server.id + '/actions';
  useEffect(() => {
    let dead = false,
      stream,
      timer;
    async function load() {
      try {
        const result = await api(base);
        if (dead) return;
        set(result);
        fail('');
        if (pending(result)) {
          if (!stream) {
            stream = new EventSource('/api' + base + '/events');
            stream.onmessage = (e) => {
              const item = JSON.parse(e.data);
              set((s) => (s.events.at(-1)?.id >= item.id ? s : { ...s, events: [...s.events, item] }));
            };
            stream.addEventListener('end', () => {
              stream.close();
              if (!dead) {
                track((i) => i + 1);
                reload();
              }
            });
          }
          timer = setTimeout(load, 2000);
        } else if (stream || watch) reload();
      } catch (e) {
        if (!dead) {
          fail(e.message);
          timer = setTimeout(load, 5000);
        }
      }
    }
    load();
    return () => {
      dead = true;
      stream?.close();
      clearTimeout(timer);
    };
  }, [base, watch]);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [state?.events.at(-1)?.id]);
  if (!state) return <p>{failure || 'Проверка состояния…'}</p>;
  const settings = state.settings,
    site = settings.site,
    metrics = server.facts?.resources;
  const busy = pending(state) || !!server.error;
  const external = server.managed?.some((n) => n.kind === 'remna');
  const run = async (action, values = {}) => {
    if (action !== 'site' && !(await ask(server.host + ' · ' + titles[action] + '?', 'Подтвердите изменение')))
      return;
    await api(base, 'POST', { ...values, action, requestId: crypto.randomUUID() });
    set((s) => ({ ...s, id: null, status: 'running' }));
    track((i) => i + 1);
  };
  const button = (action) => (
    <Action
      key={action}
      disabled={busy || (['start', 'restart'].includes(action) && settings.guard !== settings.port)}
      onClick={() => run(action)}
    >
      {titles[action]}
    </Action>
  );
  const form = (action, fields) => (
    <Form key={action} resetOnSuccess={action !== 'site'} onSave={(values) => run(action, values)}>
      {fields}
      <div>
        <button
          className="primary"
          disabled={
            busy ||
            (action === 'create' &&
              (!state.panel || metrics?.engine === 'absent' || metrics?.engine === 'stopped'))
          }
        >
          {titles[action]}
        </button>
      </div>
    </Form>
  );
  const port = (
    <label>
      Порт управления
      <input name="port" type="number" required min="1" max="65535" defaultValue={settings.port || 2222} />
    </label>
  );
  const secret = (
    <label>
      SECRET_KEY
      <input name="secret" required type="password" minLength={16} autoComplete="new-password" />
    </label>
  );
  const running =
    server.facts?.services.includes('Remnanode') ||
    (server.facts?.unavailable?.includes('docker') && settings.started);
  const systems = [
    [
      'Firewall',
      settings.guard ? 'TCP ' + settings.guard : 'Правило панели не настроено',
      <>
        <p>
          Доступ к порту {settings.port || 'ноды'} только с IPv4 панели {state.panel || 'не задан'}. Потребуется
          подтвердить новый вход SSH, иначе через 120 секунд правила вернутся.
        </p>
        {settings.port ? (
          <div className="row">
            {button('firewall')}
            {settings.previousGuard && button('restoreFirewall')}
          </div>
        ) : (
          <small>Сначала создайте Remnanode.</small>
        )}
      </>,
    ],
    [
      'Logrotate',
      settings.keep ? settings.keep + ' архивов' : 'Правило панели отсутствует',
      settings.port ? (
        <>
          {form(
            'rotate',
            <label>
              Ежедневно · число сжатых архивов
              <input name="keep" type="number" required min={1} max={100} defaultValue={settings.keep || 7} />
            </label>,
          )}
          {settings.keep && button('undoRotate')}
        </>
      ) : (
        <small>Сначала создайте Remnanode.</small>
      ),
    ],
    [
      'BBR',
      metrics?.tcp || 'Нет данных',
      settings.bbr ? button('undoBbr') : metrics?.tcp === 'bbr' ? 'Уже включён' : button('bbr'),
    ],
    [
      'Fail2ban',
      metrics?.fail2ban || 'Нет данных',
      <>
        {form(
          'ban',
          <label>
            SSH {server.sshPort} · блокировка на час после попыток за 10 минут
            <input
              type="number"
              name="attempts"
              required
              min={1}
              max={100}
              defaultValue={settings.attempts || 5}
            />
          </label>,
        )}
        {settings.attempts && button('undoBan')}
      </>,
    ],
  ];
  if (metrics?.platform && metrics.platform !== 'ubuntu-24.04')
    return <p>Для изменения настроек нужна Ubuntu 24.04.</p>;
  if (external) return <p>Нода уже управляется через раздел Remnawave. Повторная установка заблокирована.</p>;
  return (
    <div className="stack">
      <h2>Конфигурация сервера</h2>
      <div className="fleet-tabs">
        {['Remnanode', 'Сайт-заглушка', 'Система'].map((t) => (
          <button type="button" key={t} aria-pressed={group === t} onClick={() => select(t)}>
            {t}
          </button>
        ))}
      </div>
      {failure && (
        <p role="alert" className="bad">
          {failure}
        </p>
      )}
      {group === 'Remnanode' && (
        <div className="server-pane stack">
          <h2>Remnanode</h2>
          <small>IPv4 панели · {state.panel || 'Укажите в настройках Remnawave'}</small>
          {metrics?.engine === 'denied' ? (
            <p>У SSH-пользователя нет доступа к Docker.</p>
          ) : metrics?.engine !== 'ready' || !metrics?.compose ? (
            button('docker')
          ) : null}
          {!settings.port ? (
            running ? (
              <p>Обнаружена внешняя установка</p>
            ) : (
              form(
                'create',
                <>
                  <p>Создать Compose в /opt/remnanode. Контейнер останется остановленным.</p>
                  {port}
                  {secret}
                </>,
              )
            )
          ) : (
            <>
              <p>
                Порт {settings.port} · {running ? 'Контейнер работает' : 'Запуск не подтверждён'}
              </p>
              {settings.guard !== settings.port && (
                <small>Перед запуском примените firewall во вкладке «Система».</small>
              )}
              <div className="row">
                {running ? (
                  <>
                    {button('stop')}
                    {button('restart')}
                  </>
                ) : (
                  button('start')
                )}
              </div>
              {!running && (
                <>
                  <small>Изменения также нужно внести в Remnawave.</small>
                  {form('port', port)}
                  {form('key', secret)}
                </>
              )}
            </>
          )}
        </div>
      )}
      {group === 'Сайт-заглушка' && (
        <div className="server-pane stack">
          <h2>Мастер установки сайта</h2>
          {site && (
            <>
              <b>
                {site.domain} · {site.enabled ? 'Включён' : 'Отключён'}
              </b>
              <code>
                {site.mode === 'websocket'
                  ? 'Nginx :443 → ' + site.path + ' → Xray 127.0.0.1:9000'
                  : 'Xray :443 → Nginx 127.0.0.1:9000 · xver 1'}
              </code>
              <div className="row">
                {button(site.enabled ? 'disableSite' : 'enableSite')}
                {settings.previous && button('restoreSite')}
                {button('deleteSite')}
              </div>
              <small>Отключение затронет маршрутизацию. При удалении сертификат и файлы сохраняются.</small>
            </>
          )}
          {form(
            'site',
            <>
              <label>
                Домен
                <input name="domain" required defaultValue={site?.domain} placeholder="hel.example.org" />
              </label>
              <label>
                Режим
                <select
                  name="mode"
                  value={mode || site?.mode || 'self-sni'}
                  onChange={(e) => change(e.target.value)}
                >
                  <option value="self-sni">Self-SNI</option>
                  <option value="websocket">WebSocket</option>
                </select>
              </label>
              <small>Направьте A-запись на {server.host} и откройте TCP 80.</small>
              <b>Что будет установлено</b>
              <ul>
                <li>Nginx, Certbot, плагин Nginx и Git</li>
                <li>TLS-сертификат для домена</li>
                <li>
                  {(mode || site?.mode || 'self-sni') === 'self-sni'
                    ? 'Случайный сайт из website-templates. Nginx на 127.0.0.1:9000, порт 443 для Xray.'
                    : 'Одна из шести страниц. Nginx на 443, WebSocket на 127.0.0.1:9000.'}
                </li>
              </ul>
              <small>
                Файлы в /var/www/node-router. Штатный сайт Nginx будет отключён. Профиль Xray настраивается
                отдельно.
              </small>
            </>,
          )}
        </div>
      )}
      {group === 'Система' &&
        systems.map(([title, status, body]) => (
          <details name="system" key={title} className="server-pane">
            <summary>
              {title}　<small>{status}</small>
            </summary>
            <div className="stack">{body}</div>
          </details>
        ))}
      <div className="fleet-bar">
        <h2>Журнал действий</h2>
        <small>{pending(state) ? 'Выполняется' : state.status === 'unknown' ? 'Результат неизвестен' : ''}</small>
      </div>
      {state.status === 'running' && state.id && (
        <Action onClick={() => api(base + '/' + state.id + '/cancel', 'POST', {})}>Запросить отмену</Action>
      )}
      {state.status === 'awaiting_confirmation' && (
        <Action className="primary" onClick={() => api(base + '/' + state.id + '/confirm', 'POST', {})}>
          Сохранить правила · {Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000))} с
        </Action>
      )}
      <pre
        onScroll={({ currentTarget: e }) => {
          follow.current = e.scrollHeight - e.scrollTop - e.clientHeight < 12;
        }}
        ref={log}
        role="log"
        className="server-log"
      >
        {state.events.map((e) => new Date(e.time).toLocaleTimeString('ru-RU') + '  ' + e.message).join('\n') ||
          'Здесь появятся этапы выполнения.'}
      </pre>
    </div>
  );
}
