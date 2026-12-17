// A configuration file is evidence of intent, never proof of a live end-to-end connection.
export function traffic(server) {
  const f = server.facts || {};
  const managed = server.managed || [];
  const profile = managed.find(n => n.kind === 'remna');
  const edge = managed.find(n => n.kind === 'cdn');
  const signals = f.signals || [];
  const active = name => f.services?.includes(name);
  const listening = port => f.ports?.includes(Number(port));
  const client = ['VPN-клиент', 'Устройство'];
  const exit = ['Выход', 'Не проверен', true];
  const xray = ['Xray', active('Xray') ? 'Сервис активен' : 'Вход не проверен', true];
  const paths = [];
  for (const signal of signals) {
    const [web, type, port, target] = signal.split(' ');
    if (type === 'ws') {
      paths.push({ mode: 'WebSocket', nodes: [client, [web, 'TLS · 443', !active(web) || !listening(443)],
        ['127.0.0.1', 'WS · ' + port, !listening(port)], xray, exit],
        note: 'В файле найдено проксирование WebSocket на локальный порт. Получатель и правила выхода требуют проверки.',
        extra: 'Обычный HTTPS обрабатывает веб-сервер по правилам сайта.' });
    } else if (type === 'fallback') {
      paths.push({ mode: 'Вероятный Self-SNI', nodes: [client, xray, exit],
        note: 'Найден локальный веб-сервер с PROXY protocol. Входящий профиль Xray не подтверждён.',
        extra: 'Возможная ветка HTTPS: Xray → ' + web + ' → локальный сайт. VPN-трафик через сайт не проходит.' });
    } else if (type === 'sni') {
      paths.push({ mode: 'Маршрутизация SNI', label:port, nodes: [client, ['HAProxy', 'TCP · SNI', !active('HAProxy')],
        [target || 'Следующая нода', 'По SNI', true]], note: target ? 'В файле HAProxy для '+port+' указан адрес '+target+'. Доступность следующей ноды не проверена.' : 'В конфигурации HAProxy найден выбор по имени SNI. Конечный маршрут не проверен.' });
    }
  }
  if (edge && !signals.some(s=>s.startsWith('HAProxy sni'))) {
    paths.push({mode:'HAProxy · план', nodes:[client,['HAProxy','TCP · '+(edge.port || 443),true],['Следующая нода','По SNI',true]],note:'По настройкам панели. Применение на сервере не подтверждено.'});
  }
  if (profile && !signals.some(s => /^(Caddy|Nginx) /.test(s)) && ['self-sni','websocket'].includes(profile.mode)) {
    const ws = profile.mode === 'websocket';
    paths.push({ mode:(ws ? 'WebSocket' : 'Self-SNI')+' · план',
      nodes:[client,...(ws ? [['Caddy','TLS · 443',true],['127.0.0.1','WS · '+(profile.transportPort || 9000),true]] : []),xray,exit],
      note:'По настройкам панели. Конфигурация и вход Xray не подтверждены.',
      extra:ws ? 'Обычный HTTPS → Caddy → сайт' : 'Резервный HTTPS → Xray → Caddy → сайт' });
  }
  return paths.length ? paths : [{mode:'Маршрут неизвестен',nodes:[client,['Вход VPN','Не определён',true]],
    note:'Нет доступных правил входящего трафика. По списку сервисов определить маршрут нельзя.'}];
}
