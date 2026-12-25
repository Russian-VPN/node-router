import { useEffect, useRef } from 'react';

export const blockHelp = {
  gateway: 'Начало схемы. Соедините с входной нодой напрямую или через HAProxy, CDN либо внешний вход.',
  entry: 'Принимает подключения клиентов. Выберите сервер и вход Xray, затем соедините ноду с «Интернетом» или транзитом.',
  transit: 'Передаёт трафик через дополнительный сервер. Поставьте его между входной нодой и выходом.',
  haproxy: 'Направляет клиентов на разные входные ноды по имени домена (SNI). Подключите ноды и задайте каждой свой SNI в разделе «Защита».',
  ingress: 'Публичный адрес перед входной нодой. Укажите домен и порт, к которым подключаются клиенты.',
  cdn: 'Поставьте между шлюзом и входной нодой, если клиенты подключаются через CDN. Саму CDN настройте у провайдера.',
  internet: 'Конец маршрута. Для прямого выхода соедините ноду с этим блоком и проверьте тег выхода, например direct.',
  block: 'Отклоняет выбранный трафик. Соедините с нодой, задайте условие и выберите тег блокировки из её профиля Xray.',
  external: 'Для транзита через сторонний сервер. Укажите тег уже настроенного выхода Xray на предыдущей ноде.',
  warp: 'Отправляет трафик через Cloudflare WARP. Выберите тег готового выхода WARP в профиле предыдущей ноды.',
  proxy: 'Для выхода через сторонний прокси. Укажите его тег из профиля Xray предыдущей ноды.',
  openflux: 'Для выхода через OpenFlux. Привяжите блок к готовому выходу OpenFlux в профиле предыдущей ноды.',
};

export const fieldHelp = {
  name: 'Подпись на схеме. Дайте блоку понятное имя, например «Вход · Варшава». Имя сервера останется прежним.',
  backend: 'Введите домен или IPv4 сервера без порта. Так можно показать ноду на схеме без доступа по SSH.',
  address: 'Адрес для подписи блока. При публикации маршруты получат все включённые HAProxy, даже если здесь указан один.',
  host: 'Домен или IP, который использует клиент. Возьмите его из «Хостов» Remnawave и укажите порт отдельно.',
  inbound: 'Имя входа, к которому относятся правила этой ноды. Выберите вход из Remnawave или скопируйте его tag из раздела inbounds профиля Xray.',
  port: 'Порт, на котором Xray принимает трафик. Сверьте его с активным входом в Remnawave. Порт SSH задаётся в разделе «Серверы».',
  sni: 'Домен, который клиент передаёт при TLS-подключении, например vpn.example.org. Скопируйте SNI из хоста Remnawave, чтобы HAProxy выбрал эту ноду.',
  tag: 'Имя выхода на предыдущей ноде. Скопируйте tag из раздела outbounds её профиля Xray. Блок сам по себе выход не создаёт.',
  directTag: 'Задайте тег, если прямой выход этой ноды называется иначе. Пустое поле наследует тег блока «Интернет».',
};

// Delegate across the canvas and native dialogs. A modal must own its tooltip.
export function useFlowHelp() {
  const root = useRef(null);
  useEffect(() => {
    const studio = root.current;
    const tip = document.createElement('div');
    tip.className = 'flow-help';
    tip.id = 'flow-help';
    tip.role = 'tooltip';
    tip.popover = 'manual';
    let current, timer, described, prior;
    function hide() {
      clearTimeout(timer);
      tip.remove();
      if (described) {
        if (prior) described.setAttribute('aria-describedby', prior);
        else described.removeAttribute('aria-describedby');
      }
      current = described = null;
    }
    function show(event) {
      const target = event.target.closest('[data-help]');
      if (!target || target === current || event.buttons || event.pointerType === 'touch') return;
      hide();
      current = target;
      timer = setTimeout(() => {
        if (!target.getClientRects().length) return hide();
        tip.textContent = target.dataset.help;
        (target.closest('dialog') || document.body).append(tip);
        tip.showPopover?.();
        described = target.control || target;
        prior = described.getAttribute('aria-describedby') || '';
        described.setAttribute('aria-describedby', (prior + ' ' + tip.id).trim());
        const r = target.getBoundingClientRect();
        const { width, height } = tip.getBoundingClientRect();
        const top = r.bottom + height + 20 <= innerHeight ? r.bottom + 10 : r.top - height - 10;
        tip.style.top = Math.max(8, top) + 'px';
        tip.style.left = Math.max(8, Math.min(innerWidth - width - 8, r.left + (r.width - width) / 2)) + 'px';
      }, event.type === 'focusin' ? 100 : 350);
    }
    function leave(event) {
      if (current && !current.contains(event.relatedTarget)) hide();
    }
    const events = { pointerover: show, focusin: show, pointerout: leave, focusout: leave,
      pointerdown: hide, keydown: hide, scroll: hide, wheel: hide, dragstart: hide, close: hide };
    for (const [type, fn] of Object.entries(events)) studio.addEventListener(type, fn, true);
    window.addEventListener('resize', hide);
    return () => {
      hide();
      for (const [type, fn] of Object.entries(events)) studio.removeEventListener(type, fn, true);
      window.removeEventListener('resize', hide);
    };
  }, []);
  return root;
}
