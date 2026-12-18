import { randomInt, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { resolve4 } from 'node:dns/promises';
import { config, remnaNodes } from '../store.js';
import { firewall } from '../remna.js';
import { ApiError } from '../providers.js';
import { session } from '../auth.js';
import { scriptDecoys } from '../decoys.js';
import { command, usingSSH } from '../inventory/ssh.js';

const worker = readFileSync(new URL('./worker.py', import.meta.url), 'utf8');
const actions = [
  'docker',
  'create',
  'start',
  'stop',
  'restart',
  'port',
  'key',
  'firewall',
  'restoreFirewall',
  'bbr',
  'undoBbr',
  'rotate',
  'undoRotate',
  'ban',
  'undoBan',
  'site',
  'disableSite',
  'enableSite',
  'deleteSite',
  'restoreSite',
];
const stages = {
  cancelled: 'Задание отменено на границе этапа',
  preflight: 'Проверка Ubuntu и прав',
  packages: 'Установка зависимостей',
  compose: 'Проверка Docker Compose',
  guard: 'Проверка правил firewall и порта ноды',
  start: 'Запуск контейнера',
  system: 'Системные настройки',
  site: 'Проверка Nginx и портов',
  cert: 'Выпуск сертификата',
  files: 'Размещение сайта',
  reload: 'Проверка и применение Nginx',
  done: 'Команда завершена',
  conflict: 'Конфликт конфигурации или ресурс не принадлежит панели',
  occupied: 'Порт уже занят',
  stopfirst: 'Сначала остановите контейнер',
  noport: 'Порт управления не отвечает',
  noBackup: 'Нет предыдущей конфигурации',
  ubuntu: 'Нужна Ubuntu 24.04 и права администратора',
};
const active = new Map();
const storage = (id) => 'actions:' + id;
const get = (id) => config.get(storage(id)) || { events: [], settings: {} };
const sitePath = () =>
  '/' +
  [
    ['media', 'assets', 'static', 'content', 'data', 'files'],
    ['stream', 'video', 'audio', 'live', 'play', 'watch'],
    ['chunk', 'segment', 'part', 'frag', 'block'],
  ]
    .map((a) => a[randomInt(a.length)])
    .join('/') +
  '-' +
  randomInt(1, 101) +
  '.ts';

export function parameters(body, ssh, id, settings) {
  const { action } = body;
  if (!actions.includes(action)) throw new ApiError(400, 'Неизвестная операция');
  const panel = firewall().panelIp;
  const port = ['port', 'create'].includes(action) ? Number(body.port ?? 2222) : settings.port || 2222;
  if (!isIPv4(ssh.host)) throw new ApiError(400, 'Нужен IPv4 сервера');
  if (
    ['create', 'port', 'firewall', 'start', 'restart'].includes(action) &&
    (!isIPv4(panel) || panel === '0.0.0.0')
  )
    throw new ApiError(400, 'Укажите IPv4 панели в настройках Remnawave');
  if (
    ['create', 'port'].includes(action) &&
    (!Number.isInteger(port) || port < 1 || port > 65535 || [22, 80, 443, 9000, ssh.sshPort].includes(port))
  )
    throw new ApiError(400, 'Недопустимый порт управления');
  const data = { action, ssh: ssh.sshPort, owner: id, panel, port, token: randomUUID() };
  if (['create', 'key'].includes(action)) {
    if (typeof body.secret !== 'string' || !/^[A-Za-z0-9._+/=-]{16,16384}$/.test(body.secret))
      throw new ApiError(400, 'Проверьте SECRET_KEY');
    data.secret = body.secret;
  }
  if (action === 'site') {
    const domain = String(body.domain || '')
      .trim()
      .toLowerCase();
    if (
      domain.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
      !['websocket', 'self-sni'].includes(body.mode)
    )
      throw new ApiError(400, 'Проверьте домен и режим');
    const template = randomInt(6);
    Object.assign(data, {
      domain,
      mode: body.mode,
      template: body.mode === 'websocket' ? template : randomInt(1000000),
      path: body.mode === 'websocket' ? sitePath() : '',
      html: body.mode === 'websocket' ? scriptDecoys[template].html : '',
    });
  }
  for (const [key, def] of [
    ['keep', 7],
    ['attempts', 5],
  ]) {
    data[key] = Number(body[key] ?? def);
    if (!Number.isInteger(data[key]) || data[key] < 1 || data[key] > 100)
      throw new ApiError(400, 'Значение должно быть от 1 до 100');
  }
  return data;
}

async function execute(ssh, data, log) {
  if (data.action === 'site') {
    log('Проверка DNS · ' + data.domain);
    const ips = [...new Set(await resolve4(data.domain).catch(() => []))];
    if (ips.length !== 1 || ips[0] !== ssh.host) throw new ApiError(400, 'Домен должен указывать на ' + ssh.host);
  }
  let buffer = '';
  const result = await usingSSH(ssh, (client) =>
    command(client, ssh.login === 'root' ? 'python3 -I -' : 'sudo -n python3 -I -', {
      input: 'import json\nrequest=json.loads(' + JSON.stringify(JSON.stringify(data)) + ')\n' + worker,
      timeout: 900000,
      onChunk(chunk) {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) if (Object.hasOwn(stages, line)) log(stages[line]);
      },
    }),
  );
  if (result.code === 3) throw new ApiError(409, 'Операция отменена. Уже выполненные шаги сохранены.');
  if (result.code !== 0 || !result.stdout.endsWith('done\n'))
    throw new ApiError(422, 'Шаг не завершён. Проверьте зависимости и права на сервере.');
}

function update(settings, data) {
  const { action, port, domain, mode, path, template } = data;
  if (['create', 'port'].includes(action)) settings.port = port;
  if (['stop', 'start', 'restart'].includes(action)) settings.started = action !== 'stop';
  if (action === 'site') {
    settings.previous = settings.site;
    settings.site = { domain, mode, path, template, enabled: true };
  }
  if (action === 'restoreSite') {
    settings.site = settings.previous;
    delete settings.previous;
  }
  if (action === 'deleteSite') {
    delete settings.site;
    delete settings.previous;
  }
  if (['enableSite', 'disableSite'].includes(action) && settings.site)
    settings.site.enabled = action === 'enableSite';
  if (action === 'firewall') {
    settings.previousGuard = settings.guard;
    settings.guard = port;
  }
  if (action === 'restoreFirewall')
    [settings.guard, settings.previousGuard] = [settings.previousGuard, settings.guard];
  if (action === 'rotate') settings.keep = data.keep;
  if (action === 'ban') settings.attempts = data.attempts;
  if (action === 'undoRotate') delete settings.keep;
  if (action === 'undoBan') delete settings.attempts;
  if (['bbr', 'undoBbr'].includes(action)) settings.bbr = action === 'bbr';
}

export function actionRoutes(api, inventory) {
  const base = '/servers/:id/actions';
  const check = (id) => {
    const row = inventory().row(id);
    if (!row) throw new ApiError(404, 'Сервер не найден');
    return row;
  };
  api.get(base, (req, res) => {
    const row = check(req.params.id);
    const state = get(row.id);
    if (['running', 'awaiting_confirmation'].includes(state.status) && !active.has(row.host))
      state.status = 'unknown';
    const { requests, ...visible } = state;
    res.json({ ...visible, panel: firewall().panelIp });
  });
  api.get(base + '/events', (req, res) => {
    const row = check(req.params.id);
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    let last = Number(req.get('Last-Event-ID')) || 0;
    const push = () => {
      if (!session(req) || !inventory().row(row.id)) {
        res.end();
        return;
      }
      const current = get(row.id);
      for (const event of current.events)
        if (event.id > last) {
          res.write('id: ' + event.id + '\ndata: ' + JSON.stringify(event) + '\n\n');
          last = event.id;
        }
      if (!active.has(row.host)) {
        res.write('event: end\ndata: {}\n\n');
        res.end();
      }
    };
    const timer = setInterval(push, 500);
    res.on('close', () => clearInterval(timer));
    push();
  });
  api.post(base + '/:job/cancel', async (req, res) => {
    const row = check(req.params.id);
    const job = active.get(row.host);
    if (job?.server !== row.id || job.id !== req.params.job || !job.cancel)
      throw new ApiError(409, 'Операция уже завершена');
    await job.cancel();
    res.json({ ok: true });
  });
  api.post(base + '/:job/confirm', (req, res) => {
    const row = check(req.params.id);
    const job = active.get(row.host);
    if (!job?.confirm || job.id !== req.params.job || job.server !== row.id)
      throw new ApiError(409, 'Время подтверждения истекло');
    job.confirm();
    res.json({ ok: true });
  });
  api.post(base, async (req, res) => {
    const service = inventory(),
      row = check(req.params.id);
    const body = req.body || {};
    if (typeof body.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.requestId))
      throw new ApiError(400, 'Нужен идентификатор запроса');
    const state = get(row.id);
    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const existing = state.requests?.find((entry) => entry.key === body.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new ApiError(409, 'Параметры запроса изменились');
      return res.status(202).json({ id: existing.id });
    }
    if (row.error || row.protected || JSON.parse(row.metadata).readOnly !== false)
      throw new ApiError(403, 'Нет доступа для изменения сервера');
    if (
      service.busy.has(row.id) ||
      active.has(row.host) ||
      remnaNodes.all().some((node) => node.host === row.host)
    )
      throw new ApiError(409, 'Сервер занят или управляется прежним установщиком');
    const ssh = service.connection(row);
    const data = parameters(body, ssh, row.id, state.settings);
    if (data.action === 'site') {
      if (state.settings.site?.mode === data.mode && data.mode === 'websocket')
        data.path = state.settings.site.path;
      if (state.retrySite?.domain === data.domain && state.retrySite.mode === data.mode) {
        Object.assign(data, state.retrySite);
        if (data.mode === 'websocket') data.html = scriptDecoys[data.template].html;
      }
      state.retrySite = { domain: data.domain, mode: data.mode, template: data.template, path: data.path };
    }
    const job = { id: data.token, server: row.id };
    active.set(row.host, job);
    service.busy.add(row.id);
    Object.assign(state, {
      id: job.id,
      requests: [...(state.requests || []), { key: body.requestId, id: job.id, fingerprint }].slice(-100),
      status: 'running',
      action: data.action,
    });
    const log = (message) => {
      state.events.push({ id: (state.events.at(-1)?.id || 0) + 1, time: Date.now(), message });
      state.events = state.events.slice(-150);
      config.set(storage(row.id), state);
    };
    job.cancel = async () => {
      const prefix = ssh.login === 'root' ? '' : 'sudo -n ';
      const result = await usingSSH(ssh, (client) =>
        command(client, prefix + 'touch /var/lib/node-router/cancel-' + data.token),
      );
      if (result.code !== 0) throw new ApiError(409, 'Не удалось запросить отмену');
      log('Запрошена остановка перед следующим этапом');
    };
    try {
      log('Начата операция · ' + data.action);
    } catch (error) {
      active.delete(row.host);
      service.busy.delete(row.id);
      throw error;
    }
    res.status(202).json({ id: job.id });
    try {
      await execute(ssh, data, log);
      delete job.cancel;
      if (['ban', 'undoBan'].includes(data.action)) {
        const probe = await usingSSH(ssh, (client) => command(client, 'true'));
        if (probe.code !== 0) throw new ApiError(409, 'Не удалось проверить SSH. Ожидается локальный возврат.');
        await execute(ssh, { ...data, action: 'confirmJail' }, log);
      }
      if (['firewall', 'restoreFirewall'].includes(data.action)) {
        const probe = await usingSSH(ssh, (client) => command(client, 'true'));
        if (probe.code !== 0) throw new ApiError(409, 'Не удалось проверить SSH. Ожидается локальный возврат.');
        state.status = 'awaiting_confirmation';
        state.deadline = Date.now() + 110000;
        log('Повторный вход по SSH успешен. Подтвердите правила в течение 110 секунд.');
        await new Promise((resolve, reject) => {
          const t = setTimeout(
            () => reject(new ApiError(409, 'Подтверждение не получено. Запланирован локальный возврат правил.')),
            110000,
          );
          job.confirm = () => {
            clearTimeout(t);
            delete job.confirm;
            resolve();
          };
        });
        state.status = 'running';
        await execute(ssh, { ...data, action: 'confirm' }, log);
      }
      update(state.settings, data);
      if (data.action === 'site') delete state.retrySite;
      state.status = 'succeeded';
      log('Готово');
    } catch (error) {
      state.status = error.message.startsWith('Операция отменена')
        ? 'cancelled'
        : error instanceof ApiError
          ? 'failed'
          : 'unknown';
      log(
        error instanceof ApiError ? error.message : 'Проверьте SSH и фактическое состояние сервера перед повтором',
      );
    } finally {
      service.busy.delete(row.id);
      try {
        await service.refresh(row);
      } catch {
        log('Не удалось обновить состояние');
      }
      active.delete(row.host);
    }
  });
}
