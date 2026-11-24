import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoseHistory } from '../src/index.js';

const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

test('pose history: interpolates between stored poses, null outside', () => {
  const p = createPoseHistory();
  p.add(0, { x: 0, y: 0 });
  p.add(100, { x: 1, y: 2 });
  assert.deepEqual(p.at(50), { x: 0.5, y: 1, heading: 0 });
  assert.deepEqual(p.at(100), { x: 1, y: 2, heading: 0 });
  assert.equal(p.at(-1), null);
  assert.equal(p.at(101), null);
});

test('pose history: out-of-order adds are sorted; gaps longer than maxGapMs give null', () => {
  const p = createPoseHistory({ maxGapMs: 500 });
  p.add(100, { x: 1, y: 0 });
  p.add(0, { x: 0, y: 0 });
  p.add(2000, { x: 5, y: 0 });
  assert.ok(close(p.at(50).x, 0.5));
  assert.equal(p.at(1000), null, 'inside a 1.9 s gap');
});

test('toWorld / toCamera: rotation and translation, inverse of each other', () => {
  const p = createPoseHistory();
  p.add(0, { x: 10, y: 5, heading: Math.PI / 2 });
  const w = p.toWorld(0, { x: 1, y: 0 }); // camera x axis points along world +y
  assert.ok(close(w.x, 10) && close(w.y, 6));
  const c = p.toCamera(0, w);
  assert.ok(close(c.x, 1) && close(c.y, 0));
});

test('heading interpolates the short way round', () => {
  const p = createPoseHistory();
  p.add(0, { x: 0, y: 0, heading: Math.PI - 0.1 });
  p.add(100, { x: 0, y: 0, heading: -Math.PI + 0.1 });
  const h = p.at(50).heading;
  assert.ok(close(Math.abs(Math.atan2(Math.sin(h), Math.cos(h))), Math.PI, 1e-9));
});

test('a late answer converted at capture vs at arrival: the robot moved in between', () => {
  // The robot drives +x at 0.6 m/s; a VLM answer about a frame captured at t=0 arrives at 1200 ms.
  const p = createPoseHistory();
  for (let t = 0; t <= 1200; t += 33) p.add(t, { x: 0.6 * (t / 1000), y: 0 });
  const seenAt = { x: 2, y: 1 }; // where the target was in the frame captured at t=0
  const right = p.toWorld(0, seenAt);
  const wrong = p.toWorld(1188, seenAt);
  assert.ok(close(right.x, 2));
  assert.ok(Math.abs(wrong.x - right.x - 0.6 * 1.188) < 1e-9, 'arrival pose misplaces it by the distance driven');
  assert.throws(() => p.add(NaN, { x: 0, y: 0 }), /finite/);
});
