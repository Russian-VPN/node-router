import { useEffect, useRef } from 'react';

export const blockHelp = {
  server: 'Выберите VPS из реестра. Перетащите внутрь программы, которые на нём работают.',
  web: 'Nginx или Caddy. Показывает порт веб-сервера на схеме.',
  panel: 'Панель управления Remnawave. Добавьте её на сервер, где она установлена.',
  dns: 'Укажите домен и ожидаемый IP. Соедините клиента или HAProxy с DNS, затем DNS с сервером назначения.',
  entry: 'Принимает подключения клиентов. Разместите на сервере и выберите вход Xray, затем соедините ноду с «Интернетом» или транзитом.',
  transit: 'Передаёт трафик через дополнительный сервер. Поставьте его между входной нодой и выходом.',
  haproxy: 'Направляет клиентов на разные входные ноды по имени домена (SNI). Соедините с DNS или сервером и укажите SNI на линии.',
  cdn: 'Поставьте между клиентом и входной нодой, если клиенты подключаются через CDN. Саму CDN настройте у провайдера.',
  block: 'Отклоняет выбранный трафик. Соедините с нодой, задайте условие и выберите тег блокировки из её профиля Xray.',
  external: 'Для транзита через сторонний сервер. Укажите тег уже настроенного выхода Xray на предыдущей ноде.',
  warp: 'Отправляет трафик через Cloudflare WARP. Выберите тег готового выхода WARP в профиле предыдущей ноды.',
  proxy: 'Для выхода через сторонний прокси. Укажите его тег из профиля Xray предыдущей ноды.',
  openflux: 'Для выхода через OpenFlux. Привяжите блок к готовому выходу OpenFlux в профиле предыдущей ноды.',
};

export function usePaletteHelp() {
  const root = useRef(null);
  useEffect(() => {
    const palette = root.current;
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
        document.body.append(tip);
        tip.showPopover?.();
        described = target;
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
      pointerdown: hide, keydown: hide, scroll: hide, wheel: hide, dragstart: hide };
    for (const [type, fn] of Object.entries(events)) palette.addEventListener(type, fn, true);
    window.addEventListener('resize', hide);
    return () => {
      hide();
      for (const [type, fn] of Object.entries(events)) palette.removeEventListener(type, fn, true);
      window.removeEventListener('resize', hide);
    };
  }, []);
  return root;
}
