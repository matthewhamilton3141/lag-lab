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
  estimators: { interpDelayMs: 0, delayHorizonMs: 0 }, // no deliberate delays either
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
    const e = createEstimator(id, { estimators: { delayHorizonMs: 0 } }); // 'delayed' answers at once
    assert.equal(e.estimate(100), null, id);
    e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 0, tArrive: 10, x: 1, y: 2, sigma: 0.1 }, 10);
    const est = e.estimate(10);
    assert.ok(est && Number.isFinite(est.x) && Number.isFinite(est.vx) && Number.isFinite(est.sigma), id);
    e.reset();
    assert.equal(e.estimate(20), null, id);
    assert.deepEqual(Object.keys(e.stats()).sort(), ['associated', 'dropped', 'gated', 'implausible', 'recoveries', 'replayed', 'rewinds']);
    assert.equal(e.stats().gated, 0, `${id} gated after reset`);
    assert.equal(e.stats().recoveries, 0, `${id} recoveries after reset`);
  }
});

const truthAt = (t) => ({ x: 5 + 2 * Math.sin(t / 400), y: 5 + 2 * Math.cos(t / 300) });

/**
 * Measurements from a curving target, both sensors, realistic noise.
 * outlierEvery > 0: every so often a FAST measurement is replaced by a decoy 2.5 m away
 * (what the local detector does when it locks onto a dark square).
 */
function stream(n = 80, { outlierEvery = 0 } = {}) {
  const rng = makeRng(11);
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t = 10 * (i + 1) * 3;
    const sensor = i % 3 === 0 ? 'slow' : 'fast';
    const sigma = sensor === 'slow' ? 0.05 : 0.3;
    let x = truthAt(t).x + rng.normal(0, sigma);
    let y = truthAt(t).y + rng.normal(0, sigma);
    if (outlierEvery && sensor === 'fast' && i > 3 && i % outlierEvery === 1) { x += 2.5; y -= 0.5; }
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

test('with outliers and gating, rewind is still order-independent (gate re-decided on replay)', () => {
  // The gate alone: the cross-check (estimators.localCheck) would also mute the honest
  // local readings after each decoy, by design, and this counts gated readings.
  // Its own order independence is tested in test/localcheck.test.js.
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 100000, localCheck: null } });
  const ms = stream(120, { outlierEvery: 7 });
  const decoys = ms.filter((m) => Math.hypot(m.x - truthAt(m.tCapture).x, m.y - truthAt(m.tCapture).y) > 2).length;
  assert.ok(decoys >= 8, `${decoys} decoys in the stream`);
  const now = 120 * 30 + 50;
  const ref = createEstimator('rewind', cfg);
  for (const m of ms) ref.onMeasurement(m, now);
  const want = ref.estimate(now);
  const gated = ref.stats().gated;
  assert.ok(gated >= decoys, `in order: gated ${gated} of ${decoys} decoys`);
  assert.ok(gated <= decoys + 3, `in order: gated ${gated}, barely any honest ones`);
  for (const seed of [1, 2, 3, 4, 5]) {
    const e = createEstimator('rewind', cfg);
    for (const m of shuffled(ms, seed)) e.onMeasurement(m, now);
    assert.deepEqual(e.estimate(now), want, `seed ${seed}`);
    assert.equal(e.stats().gated, gated, `seed ${seed}: same final gate decisions`);
    assert.ok(e.stats().rewinds > 0);
  }
  // Teeth: the gate is what keeps the decoys out. RMS error read right after each
  // decoy is applied, with and without gating.
  const rms = (gateChi2) => {
    const f = createEstimator('rewind', mergeConfig(cfg, { estimators: { gateChi2 } }));
    let s2 = 0, n = 0;
    for (const m of ms) {
      f.onMeasurement(m, m.tCapture);
      const e = f.estimate(m.tCapture), tr = truthAt(m.tCapture);
      if (Math.hypot(m.x - tr.x, m.y - tr.y) > 2) { s2 += (e.x - tr.x) ** 2 + (e.y - tr.y) ** 2; n++; }
    }
    return { rms: Math.sqrt(s2 / n), gated: f.stats().gated };
  };
  const on = rms(DEFAULTS.estimators.gateChi2), off = rms(0);
  assert.equal(off.gated, 0);
  assert.ok(on.rms < 0.7 * off.rms, `right after a decoy: gated rms ${on.rms} vs ungated ${off.rms}`);
});

test('gate: the first measurement always starts the filter, a decoy is gated, 0 = off', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    const e = createEstimator(id);
    // First measurement is a fast (non-authority) one: it is accepted to start the filter.
    e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 0, tArrive: 0, x: 1, y: 1, sigma: 0.05 }, 0);
    assert.equal(e.stats().gated, 0, `${id}: first measurement accepted`);
    assert.ok(Math.hypot(e.estimate(0).x - 1, e.estimate(0).y - 1) < 1e-9);
    // A fast measurement 5 m away right after is absurd: gated, estimate unchanged.
    e.onMeasurement({ id: 2, sensor: 'fast', tCapture: 10, tArrive: 10, x: 6, y: 1, sigma: 0.05 }, 10);
    assert.equal(e.stats().gated, 1, `${id}: decoy gated`);
    assert.ok(e.estimate(10).x < 1.5, `${id}: decoy ignored`);
    // authority null gates every sensor; gateChi2 0 gates nothing.
    const strict = createEstimator(id, { estimators: { authority: null } });
    const off = createEstimator(id, { estimators: { gateChi2: 0 } });
    for (const f of [strict, off]) {
      f.onMeasurement({ id: 1, sensor: 'slow', tCapture: 0, tArrive: 0, x: 1, y: 1, sigma: 0.05 }, 0);
      for (let i = 1; i <= 4; i++) f.onMeasurement({ id: 1 + i, sensor: 'slow', tCapture: 100 * i, tArrive: 100 * i, x: 6, y: 1, sigma: 0.05 }, 100 * i);
    }
    assert.equal(strict.stats().gated, 4, `${id}: authority null gates slow too`);
    assert.equal(strict.stats().recoveries, 0, `${id}: authority null never recovers`);
    assert.equal(off.stats().gated, 0, `${id}: gateChi2 0 is off`);
    assert.equal(off.stats().recoveries, 0, `${id}: gateChi2 0 never recovers`);
  }
});

// A filter that has been sitting on (1, 1) for 2 s: a fast and a slow reading there,
// with no delay, every 100 ms. Returns the next free id and time.
function settle(e, n = 20) {
  for (let i = 0; i < n; i++) {
    const t = 100 * i;
    e.onMeasurement({ id: 2 * i + 1, sensor: 'fast', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.3 }, t);
    e.onMeasurement({ id: 2 * i + 2, sensor: 'slow', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.05 }, t);
  }
  return { id: 2 * n + 1, t: 100 * n };
}

test('authority rule: one far authority reading is rejected, with no recovery', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    const e = createEstimator(id);
    let { id: n, t } = settle(e);
    // The GPU's 1-in-600 false positive: a pale ball 10.8 m away.
    e.onMeasurement({ id: n++, sensor: 'slow', tCapture: t, tArrive: t, x: 11.8, y: 1, sigma: 0.05 }, t);
    assert.equal(e.stats().gated, 1, `${id}: the far reading is gated`);
    assert.equal(e.stats().recoveries, 0, `${id}: no recovery from a single reading`);
    assert.ok(Math.hypot(e.estimate(t).x - 1, e.estimate(t).y - 1) < 0.01, `${id}: estimate untouched`);
    // The next honest GPU readings are accepted and reset the count, so even two more
    // one-off mistakes later (never 3 in a row) never trigger a recovery.
    for (let i = 1; i <= 6; i++) {
      const far = i === 2 || i === 4;
      const tt = t + 100 * i;
      e.onMeasurement({ id: n++, sensor: 'slow', tCapture: tt, tArrive: tt, x: far ? 11.8 : 1, y: 1, sigma: 0.05 }, tt);
    }
    assert.equal(e.stats().gated, 3, `${id}: only the three far ones gated`);
    assert.equal(e.stats().recoveries, 0, `${id}: never 3 in a row, never a recovery`);
    assert.ok(Math.hypot(e.estimate(t + 600).x - 1, e.estimate(t + 600).y - 1) < 0.01, `${id}: still on (1, 1)`);
  }
});

test('authority rule: 3 consistent authority readings in a row snap a drifted filter onto them', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    // Speed limit off: here the GPU itself said (1, 1) 100 ms before saying 6.0, a 50 m/s
    // jump the speed limit would (rightly) call a teleport. This test is about the
    // persistence rule alone; test/speedlimit.test.js has the reachable version.
    const e = createEstimator(id, { estimators: { maxSpeedMps: 0 } });
    let { id: n, t } = settle(e);
    // The filter believes (1, 1) (as if a local detector had dragged it onto a decoy
    // there). The GPU now sees the ball at x = 6, moving at 1 m/s. The local detector
    // keeps reporting the decoy in between: it must not reset the authority's count.
    const gpu = [6.0, 6.1, 6.2];
    gpu.forEach((x, i) => {
      const tt = t + 100 * i;
      e.onMeasurement({ id: n++, sensor: 'fast', tCapture: tt - 50, tArrive: tt - 50, x: 1, y: 1, sigma: 0.3 }, tt - 50);
      e.onMeasurement({ id: n++, sensor: 'slow', tCapture: tt, tArrive: tt, x, y: 1, sigma: 0.05 }, tt);
      if (i < 2) {
        assert.equal(e.stats().recoveries, 0, `${id}: no recovery after ${i + 1}`);
        assert.ok(e.estimate(tt).x < 1.5, `${id}: still on the decoy after ${i + 1}`);
      }
    });
    const t3 = t + 200;
    assert.equal(e.stats().recoveries, 1, `${id}: exactly one recovery`);
    assert.equal(e.stats().gated, 3, `${id}: all three were gated first (the decoy readings were not)`);
    const est = e.estimate(t3);
    assert.ok(Math.abs(est.x - 6.2) < 1e-9 && Math.abs(est.y - 1) < 1e-9, `${id}: snapped to the newest GPU reading`);
    assert.ok(Math.abs(est.vx - 1) < 1e-9 && Math.abs(est.vy) < 1e-9, `${id}: velocity from the last two GPU readings`);
    // Afterwards the decoy is the outlier and the GPU is believed again.
    e.onMeasurement({ id: n++, sensor: 'fast', tCapture: t3 + 30, tArrive: t3 + 30, x: 1, y: 1, sigma: 0.3 }, t3 + 30);
    e.onMeasurement({ id: n++, sensor: 'slow', tCapture: t3 + 100, tArrive: t3 + 100, x: 6.3, y: 1, sigma: 0.05 }, t3 + 100);
    assert.equal(e.stats().gated, 4, `${id}: the decoy is gated now, the GPU is not`);
    assert.equal(e.stats().recoveries, 1, `${id}: still one recovery`);
    assert.ok(Math.abs(e.estimate(t3 + 100).x - 6.3) < 0.05, `${id}: tracking the GPU`);
  }
});

test('authority rule: authorityRecover 0 restores the old rule (the authority is never gated)', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    const e = createEstimator(id, { estimators: { authorityRecover: 0 } });
    let { id: n, t } = settle(e);
    e.onMeasurement({ id: n++, sensor: 'slow', tCapture: t, tArrive: t, x: 11.8, y: 1, sigma: 0.05 }, t);
    assert.equal(e.stats().gated, 0, `${id}: the far authority reading goes in`);
    assert.equal(e.stats().recoveries, 0, `${id}: nothing to recover from`);
    assert.ok(e.estimate(t).x > 6, `${id}: and it drags the filter most of the way over`);
    // Other sensors are still gated.
    e.onMeasurement({ id: n++, sensor: 'fast', tCapture: t + 10, tArrive: t + 10, x: -9, y: 1, sigma: 0.3 }, t + 10);
    assert.equal(e.stats().gated, 1, `${id}: fast readings are still gated`);
  }
});

/**
 * A gentler curving target (about 2.5 m/s), with two kinds of trouble for the
 * authority rule:
 *   - capture 31: a one-off GPU false positive 10.8 m off (must be gated, no recovery)
 *   - captures 61-100: the local detector drifts 3 m onto a decoy while the GPU has
 *     nothing to say (its readings 61-84 are missing). When the GPU comes back, the
 *     filter is on the decoy, so the GPU looks like the outlier: gated, gated, then
 *     a recovery onto the GPU, after which the decoy readings are the ones gated.
 */
const gentleAt = (t) => ({ x: 5 + 2 * Math.sin(t / 1000), y: 5 + 2 * Math.cos(t / 800) });
function troubleStream() {
  const rng = makeRng(11);
  const ms = [];
  for (let i = 0; i < 150; i++) {
    const t = 30 * (i + 1);
    const sensor = i % 3 === 0 ? 'slow' : 'fast';
    const sigma = sensor === 'slow' ? 0.05 : 0.3;
    let x = gentleAt(t).x + rng.normal(0, sigma);
    const y = gentleAt(t).y + rng.normal(0, sigma);
    if (i === 30) x += 10.8;
    if (sensor === 'fast' && i >= 60 && i < 100) x += Math.min(3, (i - 60) * 0.15);
    if (sensor === 'slow' && i >= 60 && i < 84) continue;
    ms.push({ id: i + 1, sensor, tCapture: t, tArrive: t + (sensor === 'slow' ? 200 : 40), x, y, sigma });
  }
  return ms;
}

test('authority rule: rewind decides it in capture order, so arrival order still does not matter', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 100000 } });
  const ms = troubleStream();
  const now = 150 * 30 + 300;
  // Reference: every measurement on time, in capture order.
  const ref = createEstimator('rewind', cfg);
  const errAfter = {};
  for (const m of ms) {
    ref.onMeasurement(m, m.tCapture);
    const e = ref.estimate(m.tCapture), tr = gentleAt(m.tCapture);
    errAfter[m.id] = Math.hypot(e.x - tr.x, e.y - tr.y);
  }
  const want = { est: ref.estimate(now), ...ref.stats() };
  assert.equal(want.recoveries, 1, 'one recovery, from the decoy episode only');
  assert.ok(errAfter[31] < 0.2, `the one-off far GPU reading is ignored (err ${errAfter[31]})`);
  assert.ok(errAfter[85] > 2, `the filter really drifted onto the decoy (err ${errAfter[85]})`);
  assert.ok(errAfter[91] < 0.3, `and the recovery pulled it back (err ${errAfter[91]})`);
  assert.ok(want.gated >= 6, `gated ${want.gated}`);
  // Shuffled arrivals; realistic late arrivals (slow 200 ms, fast 40 ms); and jittered
  // ones, where every other GPU answer takes 150 ms longer, so consecutive GPU answers
  // swap places. That last one catches a counter kept outside the snapshots: a replay
  // would then start from the count of the wrong moment.
  const byArrival = (arr) => arr.slice().sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
  const late = byArrival(ms);
  let slowN = 0;
  const jittered = byArrival(ms.map((m) => (m.sensor === 'slow' && slowN++ % 2 ? { ...m, tArrive: m.tArrive + 150 } : m)));
  const timed = [late, jittered];
  const orders = [...[1, 2, 3, 4, 5].map((seed) => shuffled(ms, seed)), ...timed];
  orders.forEach((order, k) => {
    const e = createEstimator('rewind', cfg);
    for (const m of order) e.onMeasurement(m, timed.includes(order) ? m.tArrive : now);
    const got = { est: e.estimate(now), ...e.stats() };
    assert.deepEqual(got.est, want.est, `order ${k}: same estimate`);
    assert.equal(got.gated, want.gated, `order ${k}: same gate decisions`);
    assert.equal(got.recoveries, want.recoveries, `order ${k}: same recoveries`);
    assert.ok(got.rewinds > 0, `order ${k}: it did rewind`);
  });
  // Teeth: with the old rule the false positive goes in and wrecks the estimate.
  const old = createEstimator('rewind', mergeConfig(cfg, { estimators: { authorityRecover: 0 } }));
  let oldErr = 0;
  for (const m of ms) {
    old.onMeasurement(m, m.tCapture);
    if (m.id === 31) { const e = old.estimate(31 * 30), tr = gentleAt(31 * 30); oldErr = Math.hypot(e.x - tr.x, e.y - tr.y); }
  }
  assert.ok(oldErr > 5, `old rule: the far reading drags the filter ${oldErr} m off`);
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
  // Same with decoys in the stream: gate decisions are re-made during each replay.
  const dirty = stream(120, { outlierEvery: 7 });
  const a = createEstimator('rewind', cfg);
  const b = createEstimator('rewind', cfg);
  dirty.forEach((m) => a.onMeasurement(m, m.tCapture));
  dirty.map((m) => ({ ...m, tArrive: m.tCapture + (m.sensor === 'slow' ? 200 : 40) }))
    .sort((p, q) => p.tArrive - q.tArrive || p.id - q.id)
    .forEach((m) => b.onMeasurement(m, m.tArrive));
  assert.ok(a.stats().gated > 5);
  assert.equal(b.stats().gated, a.stats().gated);
  assert.deepEqual(b.estimate(4000), a.estimate(4000));
});

test('rewind drops measurements older than historyMs (autoHistory off)', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 500, autoHistory: null } });
  const e = createEstimator('rewind', cfg);
  e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 1000, tArrive: 1010, x: 1, y: 1, sigma: 0.1 }, 1010);
  const before = e.estimate(1700);
  e.onMeasurement({ id: 2, sensor: 'slow', tCapture: 1100, tArrive: 1700, x: 9, y: 9, sigma: 0.05 }, 1700);
  assert.equal(e.stats().dropped, 1);
  assert.deepEqual(e.estimate(1700), before);
  // in a world: remote latency well past the history horizon
  const w = createWorld({ sensors: { slow: { latencyMs: 2000, jitterMs: 0 } }, estimators: { historyMs: 1500, autoHistory: null } });
  w.advance(5000);
  const st = w.view().stats.rewind;
  assert.ok(st.dropped > 20, `dropped ${st.dropped}`);
});

test('autoHistory: a remote model 2 s late raises the history, so its answers are kept', () => {
  const w = createWorld({ sensors: { slow: { latencyMs: 2000, jitterMs: 0 } } });
  w.advance(10000);
  const st = w.view().stats.rewind;
  // Only the first few answers, before it has seen 8 readings, can still be dropped.
  assert.ok(st.dropped <= 3, `dropped ${st.dropped}`);
  // And at the defaults it changes nothing: the sim's GPU (220 ms late, 10 Hz) needs
  // p95 lag + 10 x 100 ms, under the 1.5 s historyMs.
  const e = createEstimator('rewind', DEFAULTS);
  const ms = stream();
  for (const m of ms) e.onMeasurement(m, m.tArrive);
  assert.equal(e.historyMs(), DEFAULTS.estimators.historyMs);
});

test('rewind prunes its history to the horizon', () => {
  const cfg = mergeConfig(DEFAULTS, { estimators: { historyMs: 300, autoHistory: null } });
  const e = createEstimator('rewind', cfg);
  for (const m of stream()) e.onMeasurement(m, m.tCapture);
  assert.ok(e.historySize() <= 11, `history ${e.historySize()}`);
});
