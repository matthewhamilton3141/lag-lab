// Delayed horizon (src/sim/estimators/delayed.js): PX4-style "live in the past".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEstimator } from '../src/sim/estimators/index.js';
import { runBench } from '../src/sim/bench.js';
import { makeRng } from '../src/sim/rng.js';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';

const D = 300;
const cfg = mergeConfig(DEFAULTS, { estimators: { delayHorizonMs: D, localCheck: null, historyMs: 100000 } });
const path = (t) => ({ x: 5 + 2 * Math.sin(t / 700), y: 5 + 2 * Math.cos(t / 500) });

/** Readings every 30 ms from both sensors, each arriving 20-250 ms late (often out of order). */
function stream(n, seed = 5) {
  const rng = makeRng(seed);
  return Array.from({ length: n }, (_, i) => {
    const t = 30 * i, slow = i % 3 === 0, sigma = slow ? 0.05 : 0.3, p = path(t);
    return { id: i + 1, sensor: slow ? 'slow' : 'fast', tCapture: t, tArrive: t + 20 + Math.floor(rng.next() * 23) * 10, x: p.x + rng.normal(0, sigma), y: p.y + rng.normal(0, sigma), sigma };
  }).sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
}

/** Deliver in arrival order with the clock ticking every 10 ms; returns the estimator. */
function play(e, ms, until) {
  let next = 0;
  for (let t = 0; t <= until; t += 10) {
    while (next < ms.length && ms[next].tArrive <= t) e.onMeasurement(ms[next++], t);
    e.estimate(t);
  }
  return e;
}

test('nothing until the horizon passes the first reading, then it answers', () => {
  const e = createEstimator('delayed', cfg);
  e.onMeasurement({ id: 1, sensor: 'slow', tCapture: 0, tArrive: 100, x: 1, y: 2, sigma: 0.05 }, 100);
  assert.equal(e.estimate(D - 10), null);
  assert.ok(e.estimate(D));
});

test('every reading later than its lag but within the horizon is fused once, in capture order, never dropped', () => {
  const ms = stream(200);
  assert.ok(ms.some((m, i) => i > 0 && m.tCapture < ms[i - 1].tCapture), 'teeth: the stream really is out of order');
  const e = play(createEstimator('delayed', cfg), ms, 200 * 30 + 1000);
  assert.equal(e.stats().dropped, 0);
  assert.equal(e.stats().rewinds, 0);
  assert.equal(e.fusedCount(), ms.length);
  assert.equal(e.waiting(), 0);
});

test('its estimate is exactly rewind\'s, given only the readings captured before now - horizon', () => {
  const ms = stream(200);
  const now = 4000;
  const d = play(createEstimator('delayed', cfg), ms, now);
  const r = createEstimator('rewind', cfg);
  for (const m of ms.filter((x) => x.tCapture <= now - D)) r.onMeasurement(m, now);
  assert.deepEqual(d.estimate(now), r.estimate(now));
});

test('a reading older than one already fused is dropped, a newer late one is fused at once', () => {
  const e = createEstimator('delayed', cfg);
  e.onMeasurement({ id: 2, sensor: 'slow', tCapture: 100, tArrive: 120, x: 1, y: 1, sigma: 0.05 }, 120);
  e.estimate(500); // horizon now at 200: id 2 fused
  e.onMeasurement({ id: 1, sensor: 'slow', tCapture: 50, tArrive: 510, x: 1, y: 1, sigma: 0.05 }, 510);
  assert.equal(e.stats().dropped, 1);
  e.onMeasurement({ id: 3, sensor: 'slow', tCapture: 150, tArrive: 520, x: 1.1, y: 1, sigma: 0.05 }, 520);
  assert.equal(e.stats().dropped, 1);
  assert.equal(e.fusedCount(), 2, 'id 3 is past the horizon but newer than id 2: fused at once');
});

test('in the sim, waiting for the horizon costs more than replay: rewind beats it', () => {
  const r = Object.fromEntries(runBench({ durationMs: 30000, seeds: [1, 2] }).map((x) => [x.id, x]));
  assert.ok(r.rewind.rmse < 0.8 * r.delayed.rmse, `rewind ${r.rewind.rmse} vs delayed ${r.delayed.rmse}`);
});
