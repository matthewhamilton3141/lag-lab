// 3D from pixels: the pinhole camera, the rendered ball, the detector's 3D reading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPinhole } from '../src/live/camera3d.js';
import { renderFrame3d, BALL3D } from '../src/live/scene3d.js';
import { detect3d } from '../src/live/detect3d.js';
import { createWorld } from '../src/sim/world.js';

const WORLD = { width: 20, height: 12, depth: 6 };
const cam = createPinhole({ pos: [10, -1, 4] });

test('pinhole: a point projects to the pixel whose ray points back at it', () => {
  for (const p of [[10, 4.5, 0], [6, 8, 2], [15, 3, 1], [12, 11, 5]]) {
    const q = cam.project(p);
    assert.ok(q.depth > 0);
    const r = cam.ray(q.u, q.v);
    const d = [p[0] - cam.pos[0], p[1] - cam.pos[1], p[2] - cam.pos[2]];
    const n = Math.hypot(...d);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(r[i] - d[i] / n) < 1e-9);
  }
  const c = cam.project([10, 4.5, 0]); // what it looks at is the middle of the picture
  assert.ok(Math.abs(c.u - 320) < 1e-9 && Math.abs(c.v - 192) < 1e-9);
});

test('3D detector: direction to within a centimeter, range from size to within ~10% (it is the weak axis)', () => {
  for (const b of [{ x: 10, y: 3, z: 0.5 }, { x: 7, y: 5, z: 1.5 }, { x: 13, y: 8, z: 3 }]) {
    const f = renderFrame3d({ cam, world: WORLD, ball: b, t: 5 });
    const d = detect3d(f, cam, { radiusM: BALL3D.radiusM });
    assert.ok(d, JSON.stringify(b));
    const range = Math.hypot(b.x - 10, b.y + 1, b.z - 4);
    const u = [(b.x - 10) / range, (b.y + 1) / range, (b.z - 4) / range];
    const e = [d.x - b.x, d.y - b.y, d.z - b.z];
    const along = e[0] * u[0] + e[1] * u[1] + e[2] * u[2];
    const across = Math.sqrt(Math.max(0, e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - along * along));
    assert.ok(across < 0.01, `across ${across}`);
    assert.ok(Math.abs(along) < 0.1 * range, `along ${along} at ${range}`);
    // and it says so: much less sure along the ray than across it
    const q = (v) => v.reduce((s, vi, i) => s + v.reduce((t, vj, j) => t + vi * d.cov[i][j] * vj, 0), 0);
    const perp = [-u[1], u[0], 0].map((x) => x / Math.hypot(u[0], u[1]));
    assert.ok(Math.sqrt(q(u)) > 5 * Math.sqrt(q(perp)));
  }
});

test('3D detector: nothing in view, nothing found; the hint picks the blob nearest its projection', () => {
  assert.equal(detect3d(renderFrame3d({ cam, world: WORLD, ball: null, t: 1 }), cam, { radiusM: BALL3D.radiusM }), null);
  const f = renderFrame3d({ cam, world: WORLD, ball: { x: 9, y: 6, z: 2 }, t: 2 });
  const d = detect3d(f, cam, { radiusM: BALL3D.radiusM, hint: { x: 9.2, y: 6.1, z: 2 } });
  assert.ok(Math.hypot(d.x - 9, d.y - 6, d.z - 2) < 0.5);
});

test('world.inject carries a 3D reading (z and its covariance) to the estimators', () => {
  const w = createWorld({ world: { dims: 3 }, sensors: { fast: { source: 'live' }, slow: { enabled: false } } });
  w.step();
  const cov = [[0.04, 0, 0], [0, 0.01, 0], [0, 0, 0.01]];
  w.inject({ sensor: 'fast', tCapture: 10, x: 5, y: 4, z: 2, sigma: 0.1, cov });
  w.step();
  const v = w.view();
  assert.equal(v.recent[0].z, 2);
  assert.deepEqual(v.recent[0].cov, cov);
  assert.ok(Math.abs(v.est.rewind.z - 2) < 1e-6);
});

test('a remote box becomes a 3D reading: the fitted margin comes off, and it is less sure of range than a blob', async () => {
  const { fromBox } = await import('../src/live/detect3d.js');
  const b = { x: 9, y: 6, z: 1.5 };
  const f = renderFrame3d({ cam, world: WORLD, ball: b, t: 9 });
  const blob = detect3d(f, cam, { radiusM: BALL3D.radiusM });
  const rTrue = blob.rPx;
  // A box like Grounding DINO's: centred on the ball, its radius ~1.5 px too big, sent 2x upscaled.
  const det = { cx: blob.u * 2, cy: blob.v * 2, w: 4 * (rTrue + 1.5), h: 4 * (rTrue + 1.5) };
  const raw = fromBox(det, cam, BALL3D.radiusM, { scale: 2, boxGain: 1, boxOffsetPx: 0 });
  const fit = fromBox(det, cam, BALL3D.radiusM, { scale: 2, boxGain: 1, boxOffsetPx: -1.5 });
  const dist = (r) => Math.hypot(r.x - b.x, r.y - b.y, r.z - b.z);
  assert.ok(raw.rangeM < blob.rangeM - 1, 'a loose box reads too near');
  assert.ok(dist(fit) < 0.3, `fitted ${dist(fit)}`);
  const dfit = fromBox(det, cam, BALL3D.radiusM, { scale: 2, model: 'IDEA-Research/grounding-dino-tiny' });
  assert.ok(dfit.cov[0][0] + dfit.cov[1][1] + dfit.cov[2][2] > blob.cov[0][0] + blob.cov[1][1] + blob.cov[2][2]);
});

test('the pixel camera drives a 3D world: frames rendered, the ball found, readings arrive late', async () => {
  const { createPixels3d, WIDE_CAMERA3D } = await import('../src/live/pixels3d.js');
  const w = createWorld({ seed: 3, world: { dims: 3, camera3d: WIDE_CAMERA3D }, sensors: { fast: { source: 'live' }, slow: { enabled: false } } });
  const px = createPixels3d({ world: w, noise: 'table' });
  let firstArrive = null;
  for (let i = 0; i < 300; i++) {
    w.step(); px.tick();
    if (firstArrive === null && w.view().recent.some((m) => m.sensor === 'fast')) firstArrive = w.peek().t;
  }
  const st = px.stats();
  assert.ok(st.frames >= 85 && st.found / st.frames > 0.9, JSON.stringify(st));
  assert.ok(firstArrive > 10, `first reading arrived at ${firstArrive} ms: no latency`);
  const e = w.view().err.rewind;
  assert.ok(e < 0.5, `rewind error ${e} m`);
});

test("the browser's table noise is the same size as the exact noise", async () => {
  const f = (noise) => renderFrame3d({ cam, world: WORLD, ball: null, t: 4, noise });
  const flat = f(false), a = f(true), b = f('table');
  const sd = (g) => { let s = 0; for (let i = 0; i < g.data.length; i++) s += (g.data[i] - flat.data[i]) ** 2; return Math.sqrt(s / g.data.length); };
  assert.ok(Math.abs(sd(a) - sd(b)) < 0.15, `${sd(a)} vs ${sd(b)}`);
});

test('two cameras: lines of sight that cross give a gap of zero there; fusing two long readings makes a small one', async () => {
  const { fuse3d, rayGap } = await import('../src/live/stereo3d.js');
  const ball = { x: 8, y: 5, z: 2 };
  const A = [10, -1, 6], B = [21, 6, 6];
  // Each camera: the ball 40 cm too far along its own line of sight, sure across it (1 cm), not along it (50 cm).
  const reading = (cam) => {
    const d = [ball.x - cam[0], ball.y - cam[1], ball.z - cam[2]], n = Math.hypot(...d), u = d.map((v) => v / n);
    const cov = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? 1e-4 : 0) + (0.25 - 1e-4) * u[i] * u[j]));
    return { x: ball.x + 0.4 * u[0], y: ball.y + 0.4 * u[1], z: ball.z + 0.4 * u[2], cov };
  };
  const a = reading(A), b = reading(B);
  const g = rayGap(A, a, B, b);
  assert.ok(g.gapM < 1e-9 && Math.hypot(g.mid[0] - 8, g.mid[1] - 5, g.mid[2] - 2) < 1e-9);
  const f = fuse3d([a, b]);
  assert.ok(Math.hypot(f.x - 8, f.y - 5, f.z - 2) < 0.02, JSON.stringify(f));
  assert.ok(f.cov[0][0] + f.cov[1][1] + f.cov[2][2] < 0.002 && f.nCams === 2);
  // Two different objects: the lines of sight miss each other by about the offset.
  const other = { ...b, z: b.z + 1 };
  assert.ok(rayGap(A, a, B, other).gapM > 0.5);
});

test('the pixel camera with a second camera: fused readings, the filter within a few centimeters', async () => {
  const { createPixels3d, WIDE_CAMERA3D, SIDE_CAMERA3D } = await import('../src/live/pixels3d.js');
  const w = createWorld({ seed: 2, world: { dims: 3, camera3d: WIDE_CAMERA3D, camera3d2: SIDE_CAMERA3D }, sensors: { fast: { source: 'live' }, slow: { enabled: false } } });
  const px = createPixels3d({ world: w, noise: 'table' });
  const errs = [];
  for (let i = 0; i < 400; i++) { w.step(); px.tick(); if (i > 150) errs.push(w.view().err.rewind); }
  const st = px.stats();
  assert.ok(st.both / st.frames > 0.8 && st.apart === 0, JSON.stringify(st));
  const rms = Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length);
  assert.ok(rms < 0.08, `rewind rms ${rms} m`);
});

test('the flying look-alike rides in front of the target on camera 1\'s line of sight', async () => {
  const { createDecoy3d } = await import('../src/sim/decoy3d.js');
  const { WIDE_CAMERA3D } = await import('../src/live/pixels3d.js');
  const w = createWorld({ seed: 1, world: { dims: 3, camera3d: WIDE_CAMERA3D } });
  const d = createDecoy3d(w.peek().config, 1);
  const c = WIDE_CAMERA3D.pos;
  let escorted = 0;
  for (let i = 0; i < 1500; i++) {
    w.step();
    const tr = w.peek().truth;
    d.step(10, tr);
    if (d.phase() !== 'escort') continue;
    const s = d.state();
    const a = [tr.x - c[0], tr.y - c[1], tr.z - c[2]], b = [s.x - c[0], s.y - c[1], s.z - c[2]];
    const na = Math.hypot(...a), nb = Math.hypot(...b);
    const ang = Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (na * nb)));
    if (++escorted > 20) { // once eased in
      assert.ok(ang < 0.01, `angle ${ang}`);
      assert.ok(Math.abs(na - nb - 1) < 0.1, `in front by ${na - nb}`);
    }
  }
  assert.ok(escorted > 50, `escorted ${escorted} ticks`);
});

test('with a look-alike, one camera is fooled now and then; two cameras pair the right ball', async () => {
  const { createPixels3d, WIDE_CAMERA3D, SIDE_CAMERA3D } = await import('../src/live/pixels3d.js');
  const run = (camera3d2) => {
    // The (simulated) remote stays on: it is what says which ball is the target.
    const w = createWorld({ seed: 1, world: { dims: 3, camera3d: WIDE_CAMERA3D, camera3d2, decoy3d: {} }, sensors: { fast: { source: 'live' } } });
    const px = createPixels3d({ world: w, noise: 'table' });
    for (let i = 0; i < 1100; i++) { w.step(); px.tick(); }
    return px.stats();
  };
  const one = run(null), two = run(SIDE_CAMERA3D);
  assert.ok(one.onDecoy / one.found > 0.03, `one camera: ${JSON.stringify(one)}`);
  assert.ok(two.onDecoy / two.found < 0.01, `two cameras: ${JSON.stringify(two)}`);
});
