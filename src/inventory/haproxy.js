import { command, usingSSH } from './ssh.js';
import { Problem } from './problem.js';

const limit = 512 * 1024;
const system = '/etc/haproxy/haproxy.cfg';
const managed = '/opt/node-router-cdn/current/haproxy/haproxy.cfg';

// Only these two installation layouts are supported. Never splice request
// parameters into a command, or follow a link outside the release tree.
export const configCommands = [system, managed].map(path => ({
  path,
  text: `file=${path}
[ -f "$file" ] || exit 2
[ -r "$file" ] || exit 3
resolved=$(readlink -f "$file") || exit 3
case "$resolved" in
  ${path}${path === managed ? '|/opt/node-router-cdn/releases/release.*/haproxy/haproxy.cfg' : ''}) ;;
  *) exit 3 ;;
esac
head -c ${limit + 1} "$resolved"`,
}));

export async function readHaproxyConfig(server) {
  return usingSSH(server, async client => {
    const files = [];
    let denied = false;
    for (const { path, text } of configCommands) {
      const result = await command(client, text, { limit: limit + 1 }).catch(() => null);
      if (result?.code === 2) continue;
      if (result?.code === 3) { denied = true; continue; }
      if (result?.code !== 0) throw new Problem('Не удалось прочитать конфигурацию HAProxy по SSH.');
      if (Buffer.byteLength(result.stdout) > limit) throw new Problem('Файл haproxy.cfg больше 512 КиБ.');
      files.push({ path, content: result.stdout });
    }
    if (!files.length) throw new Problem(denied
      ? 'Нет доступа к haproxy.cfg. Проверьте права пользователя SSH и путь к файлу.'
      : 'Файл haproxy.cfg не найден. Проверены ' + system + ' и ' + managed + '.');
    return { files, readAt: Date.now() };
  });
}
