import { PerspectiveCamera, Scene, WebGLRenderer, Vector3 } from 'three';
import { createEarth } from './earth.js';
import { arc, center, clamp, position, wrap } from './map-projection.js';

const colors = {
  online: '#b8ff89',
  warning: '#ffb341',
  working: '#60d9ff',
  offline: '#ff655e',
  unknown: '#a0aec0',
};
const TAU = 2 * Math.PI;
const distance = 3;
const rim = Math.sqrt(distance * distance - 1);

function globeView(canvas, invalidate) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(45, 1, 0.05, 100);
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' });
  const earth = createEarth(scene, invalidate);
  const p = new Vector3(),
    eye = new Vector3();
  let width, height;
  return {
    resize(w, h, dpr) {
      width = w;
      height = h;
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
    },
    draw(view, radius, cx, cy, daylight) {
      camera.fov = (360 / Math.PI) * Math.atan(height / (2 * radius * rim));
      camera.setViewOffset(width, height, width / 2 - cx, height / 2 - cy, width, height);
      eye.fromArray(position(view));
      camera.position.copy(eye).multiplyScalar(distance);
      camera.lookAt(0, 0, 0);
      earth.update(Date.now(), daylight);
      renderer.render(scene, camera);
    },
    project(xyz) {
      p.fromArray(xyz);
      // A point on an elevated arc can remain visible past the horizon.
      const z = p.dot(eye);
      if (z < 1 / distance && (p.lengthSq() - z * z) * rim * rim < (distance - z) ** 2) return null;
      p.project(camera);
      return [((p.x + 1) * width) / 2, ((1 - p.y) * height) / 2];
    },
    dispose() {
      earth.dispose();
      renderer.dispose();
    },
  };
}

// Retain pan, zoom, route and node selection if WebGL is unavailable.
function flatView(canvas, dirty) {
  const ctx = canvas.getContext('2d');
  const image = new Image();
  image.onload = dirty;
  image.src = '/earth/fallback.webp';
  let width, height, size, x, y, lon;
  return {
    flat: true,
    resize(w, h, dpr) {
      width = w;
      height = h;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    draw(view, radius, cx, cy) {
      size = Math.max(width, radius * 3.3);
      lon = view.lon;
      x = cx;
      y = cy + (view.lat / 360) * size;
      ctx.clearRect(0, 0, width, height);
      ctx.filter = 'brightness(1.8)';
      if (image.naturalWidth)
        for (let i = -1; i <= 1; i++)
          ctx.drawImage(image, x + size * (i - 0.5 - lon / 360), y - size / 4, size, size / 2);
    },
    project([a, b, c]) {
      return [
        x + (wrap((Math.atan2(-c, a) * 360) / TAU - lon) * size) / 360,
        y - (Math.asin(b / Math.hypot(a, b, c)) * size) / TAU,
      ];
    },
    dispose() {
      image.onload = null;
    },
  };
}

function dot(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

function glow(ctx, x, y, r, color) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color + '99');
  g.addColorStop(1, color + '00');
  dot(ctx, x, y, r, g);
}

function drawLink(ctx, points, color, time, emphasis, muted, maxStep) {
  ctx.save();
  ctx.globalAlpha = muted ? 0.25 : 0.94;
  ctx.beginPath();
  let prev;
  for (const p of points) {
    if (p) {
      if (!prev || Math.abs(p[0] - prev[0]) > maxStep) ctx.moveTo(...p);
      else ctx.lineTo(...p);
    }
    prev = p;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = emphasis ? 2 : 1.3;
  ctx.shadowColor = color;
  ctx.shadowBlur = 6;
  if (muted) ctx.setLineDash([4, 5]);
  ctx.stroke();
  if (!muted) {
    const phase = (time % 1) * (points.length - 1);
    const index = Math.floor(phase),
      a = points[index],
      b = points[index + 1];
    if (a && b && Math.abs(a[0] - b[0]) <= maxStep) {
      const [x, y] = a.map((v, i) => v + (b[i] - v) * (phase - index));
      glow(ctx, x, y, 10, color);
      dot(ctx, x, y, 2.4, '#ffffff');
    }
  }
  ctx.restore();
}

function drawMarker(ctx, node, x, y, active, time, mode) {
  const color = colors[node.status];
  if (mode === 'load' && node.load != null)
    glow(ctx, x, y, 38 + node.load * 0.42, node.load >= 90 ? '#ff5833' : node.load >= 65 ? '#ffb633' : '#22edb6');
  if (mode === 'traffic' && node.rate != null)
    glow(ctx, x, y, 18 + Math.log10(1 + node.rate / 125000) * 16, '#36dbff');
  glow(ctx, x, y, active ? 28 : 18, color);
  if (active || node.status === 'offline' || time - node.arrival < 2) {
    ctx.strokeStyle = color;
    const pulse = time % 1;
    ctx.globalAlpha = 1 - pulse;
    ctx.beginPath();
    ctx.arc(x, y, 10 + pulse * 16, 0, TAU);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, TAU);
    ctx.stroke();
  }
  dot(ctx, x, y, active ? 7 : 5.5, '#ffffff');
  dot(ctx, x, y, active ? 5 : 4, color);
}

function label(ctx, text, x, y, boxes, width, height) {
  ctx.font = '500 13px system-ui, sans-serif';
  const w = Math.ceil(ctx.measureText(text).width) + 18;
  for (const [dx, dy] of [
    [15, -42],
    [-w - 15, -42],
    [15, 16],
    [-w - 15, 16],
  ]) {
    const l = x + dx,
      t = y + dy;
    if (
      l < 5 ||
      t < 5 ||
      l + w > width - 5 ||
      t + 26 > height - 5 ||
      boxes.some(([a, b, c, d]) => l < c + 3 && t < d + 3 && l + w > a - 3 && t + 26 > b - 3)
    )
      continue;
    ctx.strokeStyle = '#bbd8f2aa';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(dx > 0 ? l + 4 : l + w - 4, t + 13);
    ctx.stroke();
    ctx.fillStyle = '#07111eef';
    ctx.beginPath();
    ctx.roundRect(l, t, w, 26, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f6fbff';
    ctx.fillText(text, l + 9, t + 18);
    const box = [l, t, l + w, t + 26];
    boxes.push(box);
    return box;
  }
}

export function mountGlobe(container, { select, stop, fallback }) {
  const base = document.createElement('canvas'),
    overlay = document.createElement('canvas');
  container.append(base, overlay);
  const ctx = overlay.getContext('2d');
  let dirty = true;
  const invalidate = () => {
    dirty = true;
  };
  let globe;
  if (base.getContext('webgl2', { antialias: true, powerPreference: 'low-power' }))
    globe = globeView(base, invalidate);
  else {
    globe = flatView(base, invalidate);
    fallback();
  }
  let width,
    height,
    radius,
    time = 0,
    previous = 0,
    frame,
    lastSunRefresh = 0;
  let nodes = [],
    paths = [],
    hits = [],
    options = {},
    target = null,
    initialized = false;
  const view = { lat: 27, lon: 10, zoom: 1 };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const drag = new Map();
  const events = new AbortController();
  const listen = (type, fn) => overlay.addEventListener(type, fn, { signal: events.signal, passive: false });

  function resize() {
    width = Math.max(1, container.clientWidth);
    height = Math.max(1, container.clientHeight);
    const dpr = Math.min(2, devicePixelRatio, Math.max(1, 1920 / width));
    overlay.width = width * dpr;
    overlay.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    globe.resize(width, height, dpr);
    dirty = true;
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();
  base.addEventListener('webglcontextrestored', invalidate, { signal: events.signal });

  function fly(place, zoom) {
    target = { lat: clamp(place.lat, -89, 89), lon: place.lon, zoom };
    if (reduced.matches) {
      Object.assign(view, target);
      target = null;
    }
    dirty = true;
  }
  function reset() {
    fly(center(nodes), 1);
  }
  function zoom(factor) {
    target = null;
    view.zoom = clamp(view.zoom * factor, 0.65, 4);
    dirty = true;
  }
  function hit(e) {
    const { left, top } = overlay.getBoundingClientRect();
    const x = e.clientX - left,
      y = e.clientY - top;
    return hits.find(
      (h) =>
        Math.hypot(x - h.x, y - h.y) < 13 ||
        (h.box && x >= h.box[0] && x <= h.box[2] && y >= h.box[1] && y <= h.box[3]),
    );
  }
  const pinch = () => {
    const [a, b] = drag.values();
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };
  let moved;
  listen('pointerdown', (e) => {
    if (e.button !== 0) return;
    overlay.setPointerCapture(e.pointerId);
    moved = drag.size > 0;
    drag.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  listen('pointermove', (e) => {
    const old = drag.get(e.pointerId);
    if (!old) {
      overlay.style.cursor = hit(e) ? 'pointer' : 'grab';
      return;
    }
    const dx = e.clientX - old.x,
      dy = e.clientY - old.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    if (!moved || options.rotating) stop();
    moved = true;
    target = null;
    const separation = drag.size === 2 && pinch();
    drag.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (separation) zoom(pinch() / separation);
    else {
      const scale = 50 / Math.max(1, radius);
      view.lon = wrap(view.lon - dx * scale);
      view.lat = clamp(view.lat + dy * scale, -89, 89);
    }
    dirty = true;
  });
  listen('pointerup', (e) => {
    if (!drag.delete(e.pointerId) || moved) return;
    const clicked = hit(e);
    if (clicked) {
      const ids = clicked.ids;
      select(ids[(ids.indexOf(options.selected) + 1) % ids.length]);
    }
  });
  listen('lostpointercapture', (e) => drag.delete(e.pointerId));
  listen('wheel', (e) => {
    e.preventDefault();
    stop();
    zoom(Math.exp(clamp(-e.deltaY * 0.0015, -0.3, 0.3)));
  });

  function draw() {
    const { selected, mode, daylight, cinema } = options;
    const inspecting = selected && !cinema;
    const offset = inspecting && width > 575 ? Math.min(132, width * 0.19) : 0;
    const lift = inspecting && width <= 575 ? Math.min(height * 0.22, 148) : 0;
    radius = Math.min((width - offset * 2) * 0.474, height * 0.445) * view.zoom;
    if (dirty) {
      globe.draw(view, radius, width / 2 - offset, height / 2 - lift, daylight);
      dirty = false;
    }
    ctx.clearRect(0, 0, width, height);
    paths.forEach(({ points, from, to, vpn, muted }, i) => {
      const active = selected && (from === selected || to === selected);
      drawLink(
        ctx,
        points.map(globe.project),
        vpn ? '#8ffac7' : '#66dcff',
        time * 0.29 + i * 0.27,
        active || mode === 'traffic',
        muted,
        width / 2,
      );
    });
    if (cinema && !globe.flat) {
      // Decorative satellite in a tilted orbit.
      const t = time * 0.19;
      const point = globe.project([1.12 * Math.cos(t), 0.62 * Math.sin(t), 0.93 * Math.sin(t)]);
      if (point) {
        glow(ctx, ...point, 11, '#83caff');
        dot(ctx, ...point, 2, '#ffffff');
      }
    }
    hits = [];
    const boxes = [];
    for (const n of nodes) {
      if (n.ids.length > 1 && n.id !== (n.ids.includes(selected) ? selected : n.ids[0])) continue;
      const p = globe.project(n.xyz);
      if (!p || p[0] < -10 || p[1] < -10 || p[0] > width + 10 || p[1] > height + 10) continue;
      hits.push({ id: n.id, ids: n.ids, x: p[0], y: p[1], node: n });
      boxes.push([p[0] - 9, p[1] - 9, p[0] + 9, p[1] + 9]);
    }
    hits.sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      drawMarker(ctx, h.node, h.x, h.y, h.id === selected, time, mode);
    }
    for (const h of hits.slice(0, width < 540 ? 5 : 18))
      h.box = label(
        ctx,
        h.node.label + (h.ids.length > 1 ? ' ×' + h.ids.length : ''),
        h.x,
        h.y,
        boxes,
        width,
        height,
      );
  }
  function animate(now) {
    frame = requestAnimationFrame(animate);
    if (document.hidden || now - previous < 1000 / 32) return;
    const dt = Math.min(0.08, (now - previous) / 1000);
    previous = now;
    if (!reduced.matches) time += dt;
    if (target) {
      const blend = 1 - Math.exp(-4 * dt);
      const a = target.lat - view.lat,
        b = wrap(target.lon - view.lon),
        c = target.zoom - view.zoom;
      view.lat += a * blend;
      view.lon = wrap(view.lon + b * blend);
      view.zoom += c * blend;
      if (Math.abs(a) + Math.abs(b) + Math.abs(c) < 0.02) target = null;
      dirty = true;
    } else if (options.rotating && !drag.size) {
      view.lon = wrap(view.lon + dt * 2.2);
      dirty = true;
    }
    if (options.daylight && Date.now() - lastSunRefresh > 30000) {
      dirty = true;
      lastSunRefresh = Date.now();
    }
    if (
      dirty ||
      (!reduced.matches &&
        (paths.length ||
          options.cinema ||
          nodes.some((n) => n.id === options.selected || n.status === 'offline' || time - n.arrival < 2)))
    )
      draw();
  }
  frame = requestAnimationFrame(animate);

  return {
    update(next) {
      const arrivals = new Map(nodes.map((n) => [n.id, n.arrival]));
      const groups = new Map();
      nodes = next.nodes.map((n) => {
        const key = n.lat + ',' + n.lon;
        if (!groups.has(key)) groups.set(key, []);
        const ids = groups.get(key);
        ids.push(n.id);
        return { ...n, ids, xyz: position(n), arrival: arrivals.get(n.id) ?? time };
      });
      const byId = new Map(nodes.map((n) => [n.id, n]));
      paths = next.routes.flatMap((r) => {
        const a = byId.get(r.from),
          b = byId.get(r.to);
        if (!a || !b) return [];
        const points = arc(a, b);
        return points.length ? [{ ...r, points, muted: a.status === 'offline' || b.status === 'offline' }] : [];
      });
      const selected = byId.get(next.selected);
      const old = options.nodes?.find((n) => n.id === next.selected);
      if (nodes.length && (!initialized || next.demo !== options.demo)) {
        initialized = true;
        reset();
      } else if (
        selected &&
        (next.selected !== options.selected ||
          next.cinema !== options.cinema ||
          selected.lat !== old?.lat ||
          selected.lon !== old?.lon)
      )
        fly(selected, next.cinema ? 1.15 : 1.32);
      else if (!selected && next.newNode && next.newNode !== options.newNode && byId.has(next.newNode))
        fly(byId.get(next.newNode), 1.1);
      options = next;
      dirty = true;
    },
    reset,
    zoom,
    focus(id) {
      const n = nodes.find((n) => n.id === id);
      if (n) fly(n, 1.32);
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      events.abort();
      globe.dispose();
      base.remove();
      overlay.remove();
    },
  };
}
