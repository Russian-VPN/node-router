export function parseSshAddress(value) {
  const match = /^([a-z0-9][a-z0-9.-]*)(?::([0-9]{1,5}))?$/i.exec(value.trim());
  if (!match) throw new Error('Укажите IP или имя хоста, например 192.0.2.10:2222');
  const sshPort = Number(match[2] ?? 22);
  if (sshPort < 1 || sshPort > 65535) throw new Error('Порт должен быть от 1 до 65535');
  return { host: match[1], sshPort };
}
