const rad = Math.PI / 180;
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const wrap = (lon) => ((((lon + 180) % 360) + 360) % 360) - 180;

export function position({ lat, lon }) {
  const r = Math.cos(lat * rad);
  return [r * Math.cos(lon * rad), Math.sin(lat * rad), -r * Math.sin(lon * rad)];
}

export function center(points) {
  if (!points.length) return { lat: 37, lon: 32 };
  let x = 0,
    z = 0,
    latitude = 0;
  for (const p of points) {
    x += Math.cos(p.lon * rad);
    z += Math.sin(p.lon * rad);
    latitude += p.lat;
  }
  const average = { lat: clamp(latitude / points.length - 5, -75, 75), lon: Math.atan2(z, x) / rad };
  // At three radii, points beyond acos(1/3) are hidden. Keep one node in sight.
  const eye = position(average);
  if (points.some((p) => position(p).reduce((sum, v, i) => sum + v * eye[i], 0) > 1 / 3)) return average;
  return { lat: points[0].lat, lon: points[0].lon };
}

// Rotate along the short great circle, lifting the path off the surface.
export function arc(from, to, steps = 64) {
  const a = position(from),
    b = position(to);
  const dot = clamp(
    a.reduce((n, v, i) => n + v * b[i], 0),
    -1,
    1,
  );
  const angle = Math.acos(dot);
  if (angle < 0.00001) return [];
  const tangent = b.map((v, i) => v - dot * a[i]);
  const length = Math.hypot(...tangent);
  const normal = length > 1e-8 ? tangent.map((v) => v / length) : position({ lat: 0, lon: from.lon + 90 });
  return Array.from({ length: steps + 1 }, (_, step) => {
    const t = step / steps;
    const r = 1 + Math.min(0.27, angle * 0.21) * Math.sin(Math.PI * t);
    return a.map((v, i) => r * (v * Math.cos(angle * t) + normal[i] * Math.sin(angle * t)));
  });
}
