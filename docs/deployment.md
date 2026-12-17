[← Node Router](../README.md)

# Публикация панели и обновления

Сначала выполните [локальную настройку](../README.md#быстрый-запуск). Выберите один способ публикации.

## Встроенный Caddy

Укажите в `.env` нужный домен и включите профиль Caddy.

```dotenv
COMPOSE_PROFILES=caddy
PANEL_DOMAIN=panel.example.com
```

Направьте DNS-запись `A` (и `AAAA`, если используется IPv6) на хост с Docker. Порты 80 и 443 TCP должны быть свободны и доступны извне. UDP 443 используется для HTTP/3 и не нужен для выдачи сертификата.

Выполните `docker compose up -d --build`. Compose сам загрузит и запустит Caddy, а Caddy получит и будет обновлять TLS-сертификат. Откройте `https://` + значение `PANEL_DOMAIN`. Сертификаты хранятся в томе `caddy-data`. Для просмотра логов выполните `docker compose logs -f panel caddy`.

## Адрес панели и собственный HTTPS-прокси

Для локального запуска оставьте `COMPOSE_PROFILES` и `PANEL_DOMAIN` пустыми и откройте <http://localhost:3001> после той же команды. Если меняете локальный порт через `PANEL_PORT`, обновите и `PANEL_ORIGIN`. При заполненном `PANEL_DOMAIN` адрес панели, passkey и ссылки на API автоматически используют `https://<домен>`. `PANEL_ORIGIN` в этом режиме не нужен. Для собственного HTTPS-прокси оставьте профиль Caddy и `PANEL_DOMAIN` пустыми, укажите публичный `PANEL_ORIGIN` и направьте прокси на `127.0.0.1:3001`. Passkey добавляется в настройках после входа по паролю. При смене домена зарегистрируйте passkey заново.

## Существующий Caddy в Docker

Оставьте `COMPOSE_PROFILES` и `PANEL_DOMAIN` пустыми. В `.env` задайте `PANEL_ORIGIN=https://panel.example.com` и `CADDY_NETWORK` — имя существующей Docker-сети, к которой подключён контейнер Caddy (по умолчанию `caddy`). Имя сети можно посмотреть командой `docker inspect <контейнер-caddy>` в `NetworkSettings.Networks`.

Запустите только панель через дополнительный Compose-файл (нужен Docker Compose v2 с поддержкой `!reset`):

```sh
docker compose -f docker-compose.yml -f compose.external-caddy.yaml up -d --build panel
```

Панель будет доступна в общей сети как `node-router:3001`. Порты панели на хост не публикуются. В существующий Caddyfile добавьте:

```caddyfile
https://panel.example.com {
    encode zstd gzip
    reverse_proxy node-router:3001
}
```

Если у вас уже есть блок `:443` для остальных запросов, оставьте его отдельным блоком.

## Данные и обновления

SQLite находится в томе `panel-data`. Сохраните резервную копию тома и ключ шифрования отдельно. Не меняйте ключ у существующей базы. Пароль и логин из `.env` используются при первой инициализации базы. После неё `ADMIN_PASSWORD` можно убрать из `.env`. Для обновления используйте `docker compose up -d --build` с тем же томом. Панель рассчитана на один контейнер: `restart: unless-stopped` восстанавливает процесс на том же хосте, но не обеспечивает работу при отказе хоста.
