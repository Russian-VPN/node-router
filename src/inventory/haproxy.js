import { command, usingSSH } from './ssh.js';
import { Problem } from './problem.js';

const limit = 512 * 1024;
const paths = ['/etc/haproxy/haproxy.cfg', '/opt/node-router-cdn/current/haproxy/haproxy.cfg'];

// One SSH channel for both installation layouts. NUL separates text files
// without stripping whitespace, even when the first file has no final newline.
export const configCommand = `for file in ${paths.join(' ')}; do
  if [ ! -f "$file" ]; then
    printf 'missing'
  elif [ ! -r "$file" ]; then
    printf 'denied'
  else
    resolved=$(readlink -f "$file") || exit 1
    case "$file:$resolved" in
      "$file:$file"|${paths[1]}:/opt/node-router-cdn/releases/release.*/haproxy/haproxy.cfg)
        printf 'ok:'
        head -c ${limit + 1} "$resolved" || exit 1 ;;
      *) printf 'denied' ;;
    esac
  fi
  printf '\\000'
done`;

export async function readHaproxyConfig(server) {
  return usingSSH(server, async client => {
    const result = await command(client, configCommand, { limit: (limit + 16) * paths.length }).catch(() => null);
    const parts = result?.stdout.split('\0');
    const failed = 'Не удалось прочитать конфигурацию HAProxy по SSH.';
    if (result?.code !== 0 || parts.pop() !== '' || parts.length !== paths.length) throw new Problem(failed);
    const files = [];
    for (const [i, part] of parts.entries()) {
      if (part === 'missing' || part === 'denied') continue;
      if (!part.startsWith('ok:')) throw new Problem(failed);
      const content = part.slice(3);
      if (Buffer.byteLength(content) > limit) throw new Problem('Файл haproxy.cfg больше 512 КиБ.');
      files.push({ path: paths[i], content });
    }
    if (!files.length) throw new Problem(parts.includes('denied')
      ? 'Нет доступа к haproxy.cfg. Проверьте права пользователя SSH и путь к файлу.'
      : 'Файл haproxy.cfg не найден. Проверены ' + paths.join(' и ') + '.');
    return { files, readAt: Date.now() };
  });
}
