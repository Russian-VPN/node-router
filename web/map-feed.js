import { useEffect, useState } from 'react';
import { api, enc } from './ui.jsx';
import { buildRoutes, demoLocations, demoMetrics, demoRoutes, demoServers } from './map-data.js';

// Only a visible map should cause dashboard polling. Never queue requests on a slow link.
function poll(interval, load) {
  let done = false,
    pending = false,
    timer;
  const tick = async () => {
    if (done || document.hidden || pending) return;
    clearTimeout(timer);
    pending = true;
    try {
      if ((await load(() => !done)) === false) done = true;
    } finally {
      pending = false;
      if (!done) timer = setTimeout(tick, interval);
    }
  };
  document.addEventListener('visibilitychange', tick);
  void tick();
  return () => {
    done = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', tick);
  };
}

const example = { servers: demoServers, locations: demoLocations, routes: demoRoutes };
export function useRegistry(demo) {
  const [snapshot, set] = useState({ servers: [], locations: {}, routes: [] });
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (demo) return;
    return poll(30000, async (active) => {
      try {
        const [servers, locations] = await Promise.all([api('/servers'), api('/map/locations')]);
        const needCdn = servers.some((s) => s.managed?.some((n) => n.kind === 'cdn'));
        const cdn = needCdn ? await api('/cdn').catch(() => null) : null;
        const routes = buildRoutes(servers, cdn);
        if (active())
          set((old) => ({
            servers,
            locations,
            routes,
            updated: Date.now(),
            newNode: old.updated && servers.find((s) => locations[s.id] && !old.locations[s.id])?.id,
            error: needCdn && !cdn ? 'Не удалось получить маршруты CDN' : '',
          }));
      } catch (e) {
        if (active()) set((old) => ({ ...old, error: e.message }));
      }
    });
  }, [demo, revision]);
  async function save(id, body) {
    const place = await api('/map/locations/' + enc(id), 'PUT', body);
    set((old) => ({ ...old, locations: { ...old.locations, [id]: place } }));
    refresh((n) => n + 1);
  }
  return { ...(demo ? example : snapshot), save };
}

export function useSamples(server, demo) {
  const [series, set] = useState({});
  const id = server?.id,
    legacy = server?.legacy;
  useEffect(() => {
    if (!id || legacy || demo) return;
    return poll(15000, async (active) => {
      try {
        const m = await api('/servers/' + enc(id) + '/metrics');
        if (active())
          set((old) => {
            const history = old.id === id ? old.history : [];
            return { id, history: [...history.filter((p) => p.sampledAt < m.sampledAt).slice(-39), m] };
          });
      } catch (e) {
        if (active()) set({ id, history: [], error: e.message });
        return false; // Do not retry rejected logins in the background.
      }
    });
  }, [id, legacy, demo]);
  const history = series.id === id && series.history ? series.history : [];
  return { history, error: series.id === id ? series.error : null };
}

export function exampleHistory(id, now) {
  return Array.from({ length: 40 }, (_, i) => demoMetrics(id, now - (39 - i) * 2000));
}
