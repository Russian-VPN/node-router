import { command, usingSSH } from './ssh.js';
import { Problem } from './problem.js';

const fileLimit = 512 * 1024;
const totalLimit = 2 * 1024 * 1024;

// Never follow include directives or accept paths from the browser.
export const nginxCommand = `for file in /etc/nginx/nginx.conf /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/* /etc/nginx/stream.d/*.conf; do
  [ -f "$file" ] || continue
  resolved=$(readlink -f "$file") || exit 1
  if [ "$resolved" != "$file" ]; then
    case "$file" in /etc/nginx/sites-enabled/*) ;; *) exit 3 ;; esac
    [ "$(dirname "$resolved")" = /etc/nginx/sites-available ] || exit 3
  fi
  [ -r "$resolved" ] || exit 3
  printf '%s\\000' "$file"
  head -c ${fileLimit + 1} "$resolved" || exit 1
  printf '\\000'
done`;

export async function readNginxConfig(server) {
  return usingSSH(server, async client => {
    const failed = 'Не удалось прочитать конфигурацию Nginx по SSH.';
    const result = await command(client, nginxCommand, { limit: totalLimit }).catch(error => {
      throw new Problem(error.message === 'SSH output limit' ? 'Конфигурация Nginx превышает 2 МиБ.' : failed);
    });
    if (result.code === 3) throw new Problem('Нет доступа к конфигурации Nginx. Проверьте права SSH и ссылки на файлы.');
    if (result.code !== 0) throw new Problem(failed);
    if (!result.stdout) throw new Problem('Конфигурация Nginx не найдена в /etc/nginx на сервере.');
    const parts = result.stdout.split('\0');
    if (parts.pop() !== '' || parts.length % 2) throw new Problem(failed);
    const files = [];
    for (let i = 0; i < parts.length; i += 2) {
      const path = parts[i], content = parts[i + 1];
      if (!path.startsWith('/etc/nginx/')) throw new Problem(failed);
      if (Buffer.byteLength(content) > fileLimit) throw new Problem('Файл конфигурации Nginx больше 512 КиБ.');
      files.push({ path, content });
    }
    return { files, readAt: Date.now() };
  });
}
