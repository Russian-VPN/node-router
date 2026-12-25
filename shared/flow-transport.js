export const xhttpModes = ['auto', 'packet-up', 'stream-up', 'stream-one'];
export const networks = ['xhttp', 'grpc', 'ws'];

export function transportSettings(value) {
  const { network, path, mode, serviceName } = value || {};
  if (!networks.includes(network)) throw new Error('Выберите транспорт входа.');
  if (network === 'grpc') {
    if (typeof serviceName !== 'string' || serviceName.length > 128 || !/^[a-zA-Z0-9_.-]+$/.test(serviceName))
      throw new Error('Укажите имя службы gRPC из букв, цифр, точек, дефисов или подчёркиваний.');
    return { network, serviceName };
  }
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 1024 ||
      /[^!-~]|[?#%\\\\]|\/\//.test(path) || path.split('/').some(part => part === '.' || part === '..'))
    throw new Error('Укажите путь от / без пробелов, параметров и переходов по каталогам.');
  if (network === 'ws') return { network, path };
  if (!xhttpModes.includes(mode)) throw new Error('Выберите режим XHTTP.');
  return { network, path, mode };
}

export function applyTransport(stream, settings) {
  const { network, ...fields } = transportSettings(settings);
  const current = stream.network === 'splithttp' ? 'xhttp' : stream.network;
  if (current !== network) throw new Error('Транспорт активного входа отличается от выбранного в черновике.');
  const key = current === 'xhttp' && stream.splithttpSettings && !stream.xhttpSettings ? 'splithttpSettings' : network + 'Settings';
  return { ...stream, [key]: { ...stream[key], ...fields } };
}
