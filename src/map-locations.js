import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { Reader } from 'mmdb-lib';
import { ApiError } from './providers.js';
import { config } from './store.js';

// DB-IP City Lite is bundled as a single gzip member. Stream directly into a
// buffer sized from its footer to avoid assembling a second copy of the MMDB.
async function loadDatabase() {
  const path = new URL(import.meta.resolve('dbip-city-lite/dbip-city-lite.mmdb.gz'));
  const file = await open(path, 'r');
  try {
    const footer = Buffer.alloc(4);
    await file.read(footer, 0, 4, (await file.stat()).size - 4);
    const size = footer.readUInt32LE();
    if (!size || size > 256 * 1024 * 1024) throw new Error('Invalid city database size');
    const data = Buffer.alloc(size);
    let offset = 0;
    await pipeline(file.createReadStream({ start: 0 }), createGunzip({ chunkSize: 256 * 1024 }), async chunks => {
      for await (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
      }
    });
    if (offset !== size) throw new Error('Incomplete city database');
    return new Reader(data);
  } finally {
    await file.close();
  }
}

function validCoordinates(lat, lon) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180;
}

function manualLocation(input) {
  const { lat, lon, city = '', country = '' } = input ?? {};
  if (!validCoordinates(lat, lon)) throw new ApiError(400, 'Укажите широту от −90 до 90° и долготу от −180 до 180°');
  if (typeof city !== 'string' || city.length > 100 || /\p{Cc}/u.test(city))
    throw new ApiError(400, 'Укажите название города до 100 символов');
  if (typeof country !== 'string' || !/^(?:[a-z]{2})?$/i.test(country.trim()))
    throw new ApiError(400, 'Код страны должен состоять из двух латинских букв');
  return { lat, lon, city: city.trim(), country: country.trim().toUpperCase(), manual: true };
}

// Concurrent lookups share one decompression. Retain only the small results,
// including misses, so polling the same servers doesn't keep the database in RAM.
let loading;
const cache = new Map();
async function locate(host) {
  if (!isIP(host)) return null; // No DNS or external geolocation requests.
  if (cache.has(host)) return cache.get(host);
  loading ??= loadDatabase().finally(() => { loading = undefined; });
  const row = (await loading).get(host);
  const { latitude: lat, longitude: lon } = row?.location ?? {};
  const city = row?.city?.names?.ru || row?.city?.names?.en || '';
  const country = row?.country?.iso_code || '';
  const location = validCoordinates(lat, lon) ? { lat, lon, city, country, manual: false } : null;
  cache.set(host, location);
  return location;
}

export function mapLocationRoutes(api, listServers) {
  api.get('/map/locations', async (_req, res) => {
    const servers = await listServers();
    const active = new Set(servers.map(s => s.host));
    for (const host of cache.keys()) if (!active.has(host)) cache.delete(host);
    const entries = await Promise.all(servers.map(async ({ id, host }) =>
      [id, config.get('map-location:' + id) ?? await locate(host)]));
    return res.json(Object.fromEntries(entries));
  });

  api.put('/map/locations/:id', async (req, res) => {
    const server = (await listServers()).find(s => s.id === req.params.id);
    if (!server) throw new ApiError(404, 'Сервер не найден');
    const key = 'map-location:' + server.id;
    if (req.body?.reset === true && Object.keys(req.body).length === 1) {
      const location = await locate(server.host);
      config.delete(key);
      return res.json(location);
    }
    const location = manualLocation(req.body);
    config.set(key, location);
    return res.json(location);
  });
}
