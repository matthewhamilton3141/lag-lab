import test from 'node:test';
import assert from 'node:assert/strict';
import { createEstimator } from '../src/sim/estimators/index.js';
import { createWorld } from '../src/sim/world.js';
import { makeRng } from '../src/sim/rng.js';
import { ESTIMATOR_IDS, DEFAULTS, mergeConfig } from '../src/contracts.js';

const PERFECT = {
  target: { motion: 'loop' },
  sensors: {
    fast: { rateHz: 100, latencyMs: 0, jitterMs: 0, noiseM: 0, dropRate: 0 },
    slow: { rateHz: 100, latencyMs: 0, jitterMs: 0, noiseM: 0, dropRate: 0 },
  },
  estimators: { interpDelayMs: 0 },
};

test('every estimator tracks within 2 cm with perfect, instant sensors', () => {
  const w = createWorld(PERFECT);
  w.advance(1000);
  const sq = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
  let n = 0;
  for (let i = 0; i < 2000; i++) {
    w.step();
    const s = w.sample();
    for (const id of ESTIMATOR_IDS) sq[id] += s.err[id] ** 2;
    n++;
  }
  for (const id of ESTIMATOR_IDS) {
    const rmse = Math.sqrt(sq[id] / n);
    assert.ok(rmse < 0.02, `${id} rmse ${rmse.toFixed(4)} m`);
  }
});

test('estimators return null before any data and after reset', () => {
  for (const id of ESTIMATOR_IDS) {
    const e = createEstimator(id);
    assert.equal(e.estimate(100), null, id);
    e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 0, tArrive: 10, x: 1, y: 2, sigma: 0.1 }, 10);
    const est = e.estimate(10);
    assert.ok(est && Number.isFinite(est.x) && Number.isFinite(est.vx) && Number.isFinite(est.sigma), id);
    e.reset();
    assert.equal(e.estimate(20), null, id);
    assert.deepEqual(Object.keys(e.stats()).sort(), ['dropped', 'replayed', 'rewinds']);
  }
});

/** Measurements from a curving target, both sensors, realistic noise. */
function stream(n = 80) {
  const rng = makeRng(11);
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t = 10 * (i + 1) * 3;
    const sensor = i % 3 === 0 ? 'slow' : 'fast';
    const sigma = sensor === 'slow' ? 0.05 : 0.3;
    const x = 5 + 2 * Math.sin(t / 400) + rng.normal(0, sigma);
    const y = 5 + 2 * Math.cos(t / 300) + rng.normal(0, sigma);
    ms.push({ id: i + 1, sensor, tCapture: t, tArrive: t + 50, x, y, sigma });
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

test('rewind gives the identical answer whatever order measurements arrive in', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 100000 } });
  const ms = stream();
  const now = 3000;
  const ref = createEstimator('rewind', cfg);
  for (const m of ms) ref.onMeasurement(m, now);
  const want = ref.estimate(now);
  assert.equal(ref.stats().rewinds, 0);
  for (const seed of [1, 2, 3, 4, 5]) {
    const e = createEstimator('rewind', cfg);
    for (const m of shuffled(ms, seed)) e.onMeasurement(m, now);
    assert.deepEqual(e.estimate(now), want, `seed ${seed}`);
    assert.ok(e.stats().rewinds > 0 && e.stats().replayed > 0);
  }
  // Teeth: the arrival-order filter does depend on order.
  const a = createEstimator('kf-arrival', cfg);
  const b = createEstimator('kf-arrival', cfg);
  ms.forEach((m) => a.onMeasurement(m, now));
  shuffled(ms, 1).forEach((m) => b.onMeasurement(m, now));
  assert.ok(Math.hypot(a.estimate(now).x - b.estimate(now).x, a.estimate(now).y - b.estimate(now).y) > 1e-3);
});

test('rewind also matches when late measurements trickle in over time', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 100000 } });
  const ms = stream();
  const inOrder = createEstimator('rewind', cfg);
  const late = createEstimator('rewind', cfg);
  // Deliver in capture order vs. with every slow one held back 200 ms.
  const delayed = ms.map((m) => ({ ...m, tArrive: m.tCapture + (m.sensor === 'slow' ? 200 : 40) }))
    .sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
  ms.forEach((m) => inOrder.onMeasurement(m, m.tCapture));
  delayed.forEach((m) => late.onMeasurement(m, m.tArrive));
  const now = 3000;
  assert.deepEqual(late.estimate(now), inOrder.estimate(now));
  assert.ok(late.stats().rewinds > 10);
});

test('rewind drops measurements older than historyMs', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 500 } });
  const e = createEstimator('rewind', cfg);
  e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 1000, tArrive: 1010, x: 1, y: 1, sigma: 0.1 }, 1010);
  const before = e.estimate(1700);
  e.onMeasurement({ id: 2, sensor: 'slow', tCapture: 1100, tArrive: 1700, x: 9, y: 9, sigma: 0.05 }, 1700);
  assert.equal(e.stats().dropped, 1);
  assert.deepEqual(e.estimate(1700), before);
  // in a world: remote latency well past the history horizon
  const w = createWorld({ sensors: { slow: { latencyMs: 2000, jitterMs: 0 } }, estimators: { historyMs: 1500 } });
  w.advance(5000);
  const st = w.view().stats.rewind;
  assert.ok(st.dropped > 20, `dropped ${st.dropped}`);
});

test('rewind prunes its history to the horizon', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 300 } });
  const e = createEstimator('rewind', cfg);
  for (const m of stream()) e.onMeasurement(m, m.tCapture);
  assert.ok(e.historySize() <= 11, `history ${e.historySize()}`);
});
