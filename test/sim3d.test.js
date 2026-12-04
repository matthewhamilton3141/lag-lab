// The 3D world (config.world.dims 3): readings, filter, estimators, target and bench.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEstimator } from '../src/sim/estimators/index.js';
import { createWorld } from '../src/sim/world.js';
import { runBench } from '../src/sim/bench.js';
import { makeRng } from '../src/sim/rng.js';
import { measure3d } from '../src/sim/sensors.js';
import { GRAVITY } from '../src/sim/target3d.js';
import { createKF, initKF, predictKF, updateKF, gateFor, chi2Quantile3, applyGated } from '../src/sim/estimators/kf.js';
import { ESTIMATOR_IDS, DEFAULTS, mergeConfig } from '../src/contracts.js';

const D3 = { world: { dims: 3 } };

test('3D readings: noise across the line of sight is noiseM, along it depthNoiseM x (range/ref)^2, as cov says', () => {
  const world = { width: 20, height: 12, camera3d: { pos: [0, 0, 0], rangeRefM: 8 } };
  const sp = { noiseM: 0.1, depthNoiseM: 0.4 };
  const truth = { x: 16, y: 0, z: 0 }; // straight down the x axis, 16 m: depth sigma 0.4 x 4 = 1.6
  const r = makeRng(7);
  let sx = 0, sy = 0, sz = 0, cov;
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const m = measure3d(truth, sp, world, r.normal(), r.normal(), r.normal());
    sx += (m.x - 16) ** 2; sy += m.y ** 2; sz += m.z ** 2; cov = m.cov;
  }
  assert.ok(Math.abs(Math.sqrt(sx / N) - 1.6) < 0.05, `depth sd ${Math.sqrt(sx / N)}`);
  assert.ok(Math.abs(Math.sqrt(sy / N) - 0.1) < 0.005);
  assert.ok(Math.abs(Math.sqrt(sz / N) - 0.1) < 0.005);
  assert.ok(Math.abs(cov[0][0] - 1.6 ** 2) < 1e-9 && Math.abs(cov[1][1] - 0.01) < 1e-9 && Math.abs(cov[0][1]) < 1e-12);
});

test('the 3D gate is exactly as strict as the 2D one (same tail probability)', () => {
  assert.equal(gateFor({ gateChi2: 9.21 }, 2), 9.21);
  assert.ok(Math.abs(gateFor({ gateChi2: 9.21 }, 3) - 11.3449) < 1e-3);
  assert.ok(Math.abs(Math.sqrt(chi2Quantile3(0.5)) - 1.5382) < 1e-4);
});

test('a 3D filter with round noise gives the 2D filter\'s x and y (the axes are independent)', () => {
  const r = makeRng(3);
  const k2 = createKF(), k3 = createKF();
  let t = 0;
  for (let i = 0; i < 200; i++) {
    t += 33;
    const x = 5 + 0.002 * t + r.normal(0, 0.2), y = 3 - 0.001 * t + r.normal(0, 0.2), z = 2 + r.normal(0, 0.2);
    if (i === 0) { initKF(k2, x, y, 0.2, t); initKF(k3, x, y, 0.2, t, z); continue; }
    predictKF(k2, t, 4); predictKF(k3, t, 4);
    updateKF(k2, x, y, 0.2); updateKF(k3, x, y, 0.2, z);
  }
  assert.equal(k3.D, 3);
  for (const [a, b] of [[0, 0], [1, 1], [2, 3], [3, 4]]) assert.ok(Math.abs(k2.s[a] - k3.s[b]) < 1e-9, `state ${a}`);
});

test('a 3D filter trusts each axis by its own covariance: depth readings move it less', () => {
  // Readings 1 m off along x only. With depth (x here) 10x worse than across, the filter
  // moves along x far less than it would with round noise of the same RMS.
  const cov = [[1, 0, 0], [0, 0.01, 0], [0, 0, 0.01]];
  const a = createKF(), b = createKF();
  initKF(a, 0, 0, 0.1, 0, 0, cov); initKF(b, 0, 0, 0.1, 0, 0, null);
  predictKF(a, 100, 1); predictKF(b, 100, 1);
  updateKF(a, 1, 0, 0.1, 0, cov); updateKF(b, 1, 0, 0.1, 0, null);
  assert.ok(a.s[0] < 0.6 && b.s[0] > 0.0 && Math.abs(a.s[0]) < Math.abs(b.s[0]) * 10);
  // and across: a 1 m miss in y against a 0.1 m sigma pulls hard
  const c = createKF();
  initKF(c, 0, 0, 0.1, 0, 0, cov); predictKF(c, 100, 1); updateKF(c, 0, 1, 0.1, 0, cov);
  assert.ok(c.s[1] > a.s[0], `across ${c.s[1]} vs depth ${a.s[0]}`);
});

function stream3d() {
  const rng = makeRng(11);
  const ms = [];
  for (let i = 0; i < 90; i++) {
    const t = 30 * (i + 1);
    const sensor = i % 3 === 0 ? 'slow' : 'fast';
    const s = sensor === 'slow' ? 0.05 : 0.3;
    const tt = t / 1000;
    ms.push({ id: i + 1, sensor, tCapture: t, tArrive: t + 50, x: 5 + 2 * tt + rng.normal(0, s), y: 4 + Math.sin(tt) + rng.normal(0, s), z: 2 + 0.5 * tt + rng.normal(0, s), sigma: s });
  }
  return ms;
}

function shuffled(arr, seed) {
  const r = makeRng(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

test('3D: rewind gives the identical answer whatever order the readings arrive in', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 100000 } });
  const ms = stream3d();
  const ref = createEstimator('rewind', cfg);
  for (const m of ms) ref.onMeasurement(m, 3000);
  const want = ref.estimate(3000);
  assert.ok(Number.isFinite(want.z) && Number.isFinite(want.vz));
  for (const seed of [1, 2, 3]) {
    const e = createEstimator('rewind', cfg);
    for (const m of shuffled(ms, seed)) e.onMeasurement(m, 3000);
    assert.deepEqual(e.estimate(3000), want, `seed ${seed}`);
  }
});

test('3D: every estimator reports a z; perfect, instant sensors are tracked within 2 cm', () => {
  const w = createWorld({
    ...D3,
    target: { motion: 'loop' },
    sensors: {
      fast: { rateHz: 100, latencyMs: 0, jitterMs: 0, noiseM: 0, depthNoiseM: 0, dropRate: 0 },
      slow: { rateHz: 100, latencyMs: 0, jitterMs: 0, noiseM: 0, depthNoiseM: 0, dropRate: 0 },
    },
    estimators: { interpDelayMs: 0, delayHorizonMs: 0 },
  });
  w.advance(1000);
  const sq = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
  let n = 0;
  for (let i = 0; i < 300; i++) {
    w.step();
    const v = w.view();
    assert.ok(Number.isFinite(v.truth.z));
    for (const id of ESTIMATOR_IDS) {
      assert.ok(Number.isFinite(v.est[id].z), id);
      sq[id] += v.err[id] ** 2;
    }
    n++;
  }
  for (const id of ESTIMATOR_IDS) assert.ok(Math.sqrt(sq[id] / n) < 0.02, `${id} ${Math.sqrt(sq[id] / n)}`);
});

test('3D throw: the ball falls at g in the air and never goes through the floor', () => {
  const w = createWorld({ ...D3, target: { motion: 'throw' } });
  let prev = null, airborne = 0, bounces = 0;
  for (let i = 0; i < 3000; i++) {
    w.step();
    const s = w.view().truth;
    assert.ok(s.z >= 0.11 - 1e-9, `z ${s.z}`);
    if (prev && s.vz < prev.vz - 1e-9 && s.z > 0.2) {
      assert.ok(Math.abs((prev.vz - s.vz) / 0.01 - GRAVITY) < 1e-6);
      airborne++;
    }
    if (prev && s.vz > 0 && prev.vz < 0) bounces++;
    prev = s;
  }
  assert.ok(airborne > 1000 && bounces > 5, `airborne ${airborne}, bounces ${bounces}`);
});

test('3D bench: deterministic, and rewind & replay beats newest arrival and filter on arrival', () => {
  const run = () => runBench({ config: { ...D3, target: { motion: 'wander' } }, durationMs: 20000, seeds: [1, 2] });
  const a = run(), b = run();
  assert.deepEqual(a, b);
  const by = Object.fromEntries(a.map((r) => [r.id, r.rmse]));
  assert.ok(by.rewind < by.naive && by.rewind < by['kf-arrival'], JSON.stringify(by));
});

test('3D: the x, y path of wander is the 2D path (the height has its own random stream)', () => {
  const a = createWorld({ target: { motion: 'wander' } }), b = createWorld({ ...D3, target: { motion: 'wander' } });
  a.advance(5000); b.advance(5000);
  const ta = a.view().truth, tb = b.view().truth;
  assert.equal(ta.x, tb.x);
  assert.equal(ta.y, tb.y);
  assert.ok(tb.z > 0);
});

test('3D applyGated rejects a reading far off along a well-known axis and keeps one off along depth', () => {
  const est = { ...DEFAULTS.estimators, localCheck: null };
  const cov = [[4, 0, 0], [0, 0.0025, 0], [0, 0, 0.0025]]; // depth (x) sigma 2 m, across 5 cm
  const k = createKF();
  applyGated(k, { sensor: 'slow', tCapture: 0, x: 0, y: 0, z: 0, sigma: 1, cov }, 0, est);
  for (let t = 100; t <= 1000; t += 100) applyGated(k, { sensor: 'slow', tCapture: t, x: 0, y: 0, z: 0, sigma: 1, cov }, t, est);
  const alongDepth = applyGated(k, { sensor: 'fast', tCapture: 1100, x: 1.5, y: 0, z: 0, sigma: 1, cov }, 1100, est);
  const across = applyGated(k, { sensor: 'fast', tCapture: 1200, x: 0, y: 1.5, z: 0, sigma: 1, cov }, 1200, est);
  assert.equal(alongDepth.gated, false);
  assert.equal(across.gated, true);
});

test('3D throw: gravity plus a known floor predicts through bounces (and gravity alone does not)', () => {
  const run = (e) => {
    const r = runBench({ config: { world: { dims: 3 }, target: { motion: 'throw' }, sensors: { fast: { enabled: false } }, estimators: { maxSpeedMps: 12, localCheck: null, ...e } }, durationMs: 20000, seeds: [1, 2] });
    return r.find((x) => x.id === 'rewind').rmse;
  };
  const cv = run({}), g = run({ gravity: 9.81 }), gf = run({ gravity: 9.81, floor: { z: 0.11, restitution: 0.6, roll: 0.85 } });
  assert.ok(gf < cv * 0.85, `floor ${gf} vs constant velocity ${cv}`);
  assert.ok(g > gf, `gravity alone ${g} vs with floor ${gf}`);
});

test('3D: a second viewpoint helps only with the covariance (round noise throws it away)', () => {
  const run = (world, sensors) => runBench({ config: { world: { dims: 3, ...world }, target: { motion: 'wander' }, sensors }, durationMs: 20000, seeds: [1, 2] })
    .find((x) => x.id === 'rewind').rmse;
  const one = run({}, {}), two = run({}, { fast: { pos: [-1, 6, 4] } }), twoRound = run({ camera3d: { cov: false } }, { fast: { pos: [-1, 6, 4] } });
  assert.ok(two < one, `two ${two} one ${one}`);
  assert.ok(twoRound > two * 1.2, `round ${twoRound} cov ${two}`);
});
