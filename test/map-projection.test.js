import test from 'node:test';
import assert from 'node:assert/strict';
import { arc, center, position, wrap } from '../web/map-projection.js';

test('map centers on the short side of the antimeridian and keeps a visible node for antipodes', () => {
  assert.equal(wrap(-358), 2);
  assert.equal(wrap(358), -2);
  assert.equal(
    Math.abs(
      center([
        { lat: 35, lon: 179 },
        { lat: 35, lon: -179 },
      ]).lon,
    ),
    180,
  );
  const pair = [
    { lat: 0, lon: 0 },
    { lat: 0, lon: 180 },
  ];
  assert.deepEqual(center(pair), pair[0]);
  assert.ok(Number.isFinite(center([]).lon));
});

test('route arcs meet their endpoints and remain above the surface even at the poles', () => {
  for (const [from, to] of [
    [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 180 },
    ],
    [
      { lat: 90, lon: 5 },
      { lat: -90, lon: 7 },
    ],
    [
      { lat: 12, lon: 179 },
      { lat: 20, lon: -178 },
    ],
  ]) {
    const path = arc(from, to);
    assert.ok(path[0].every((v, i) => v === position(from)[i]));
    assert.ok(path.at(-1).every((v, i) => Math.abs(v - position(to)[i]) < 1e-8));
    assert.ok(path.slice(1, -1).every((p) => Math.hypot(...p) > 1));
    assert.deepEqual(arc(to, to), []);
  }
});
