// Speed limit (contract: DEFAULTS.estimators.maxSpeedMps, rules 1-3), the regression
// guarantee (limit 0 + associate off = exactly the old numbers), and rewind's order
// independence with everything on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEstimator } from '../src/sim/estimators/index.js';
import { createWorld } from '../src/sim/world.js';
import { makeRng } from '../src/sim/rng.js';
import { ESTIMATOR_IDS, DEFAULTS, mergeConfig } from '../src/contracts.js';

// (localCheck is off whenever the speed limit is, but say so: these are the old rules.)
const OLD = { estimators: { maxSpeedMps: 0, associate: false, localCheck: null } };
const VMAX = DEFAULTS.estimators.maxSpeedMps;

// --- a stream that looks like the live GPU runs ------------------------------------
// The ball follows a smooth curve (up to ~3.4 m/s). The local detector (fast, 30 Hz,
// sigma 0.3) sometimes jumps 2.5 m onto a dark square. The GPU (slow, 10 Hz, sigma 0.05,
// 220 +- 90 ms late, so its answers arrive out of order) sometimes picks a pale ball 4 m
// away for 1-6 frames IN A ROW, usually with the real ball still in its list (alts[0]);
// rarely it answers somewhere 9 m off (a teleport); and some frames carry a random
// low-scored clutter detection. Seeded, so every run is identical.
// (The regression numbers below were captured from this exact generator: don't change it.)
const pathAt = (t) => ({ x: 10 + 4 * Math.sin(t / 1600), y: 6 + 3 * Math.cos(t / 1300) });

// driftEveryMs > 0 adds the other kind of trouble, every driftEveryMs: for 1.2 s the
// local detector slides up to 3 m onto a decoy, and for the first 0.8 s of that the GPU
// sends nothing, so the filter follows the decoy and has to RECOVER when the GPU is back.
function gpuStream(seed, { durationMs = 20000, streakRate = 0.05, teleportRate = 0.03, driftEveryMs = 0 } = {}) {
  const rng = makeRng(seed);
  const ms = [];
  let id = 0, streakLeft = 0, decoy = null;
  for (let t = 10; t <= durationMs; t += 10) {
    const tr = pathAt(t);
    const phase = driftEveryMs > 0 ? t % driftEveryMs : Infinity; // ms into this drift episode
    if (t % 30 === 0) {
      const lat = Math.max(0, Math.round(40 + 15 * rng.normal()));
      let x = tr.x + 0.3 * rng.normal(), y = tr.y + 0.3 * rng.normal();
      if (rng.next() < 0.03) { x += 2.5; y -= 0.5; }
      if (phase < 1200) x += Math.min(3, phase * 0.004);
      ms.push({ id: ++id, sensor: 'fast', tCapture: t, tArrive: t + lat, x, y, sigma: 0.3 });
    }
    if (t % 100 === 50) {
      const lat = Math.max(0, Math.round(220 + 90 * rng.normal()));
      const ball = { x: tr.x + 0.05 * rng.normal(), y: tr.y + 0.05 * rng.normal() };
      if (streakRate > 0 && streakLeft === 0 && rng.next() < streakRate) {
        streakLeft = 1 + Math.floor(rng.next() * 6);
        const a = rng.next() * 2 * Math.PI;
        decoy = { x: tr.x + 4 * Math.cos(a), y: tr.y + 4 * Math.sin(a) };
      }
      let primary = ball;
      const alts = [];
      if (streakLeft > 0) {
        streakLeft--;
        primary = { x: decoy.x + 0.05 * rng.normal(), y: decoy.y + 0.05 * rng.normal() };
        if (rng.next() < 0.85) alts.push({ x: ball.x, y: ball.y, score: 0.3 });
      } else if (teleportRate > 0 && rng.next() < teleportRate) {
        const b = rng.next() * 2 * Math.PI;
        primary = { x: tr.x + 9 * Math.cos(b), y: tr.y + 9 * Math.sin(b) };
        alts.push({ x: ball.x, y: ball.y, score: 0.2 });
      }
      if (rng.next() < 0.4) alts.push({ x: tr.x + 3 * rng.normal(), y: tr.y + 3 * rng.normal(), score: 0.11 });
      const m = { id: ++id, sensor: 'slow', tCapture: t, tArrive: t + lat, x: primary.x, y: primary.y, sigma: 0.05 };
      if (alts.length) m.alts = alts;
      if (phase < 800) continue; // the GPU is silent (its id is used up, like a drop)
      ms.push(m);
    }
  }
  return ms;
}

const byArrival = (arr) => arr.slice().sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
const byCapture = (arr) => arr.slice().sort((a, b) => a.tCapture - b.tCapture || a.id - b.id);

function shuffled(arr, seed) {
  const r = makeRng(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const speed = (e) => Math.hypot(e.vx, e.vy);

// --- regression: the new rules switched off are the old filters, to the last bit ------
// Captured by running the code from BEFORE the speed limit and association existed
// (git HEAD 675e193) on these exact runs. Per estimator:
//   [sum of |est - truth| over every tick/arrival, final x, y, vx, vy, sigma,
//    rewinds, replayed, dropped, gated, recoveries]
// Exact equality: same arithmetic in the same order, not just "close".
const GOLDEN = {
  world: {
    '1-wander': {
      'naive': [894.4288340850054, 7.2027566303455774, 8.803687580757597, 0, 0, 0.3, 0, 0, 0, 0, 0],
      'interp': [1502.5147605344293, 7.663541518930803, 8.008003615756705, -2.152495123449216, 0.7733637423235524, 0.04685212856658183, 0, 0, 0, 0, 0],
      'extrap': [602.904588671001, 7.162779495317168, 9.047354289559069, -1.7186216226735633, 3.59322279646825, 0.3, 0, 0, 0, 0, 0],
      'kf-arrival': [820.0434519960942, 7.508098282904491, 8.376783727057575, -1.4409460992772867, 3.0108750388095937, 0.14015698973335272, 0, 0, 0, 119, 11],
      'rewind': [457.2676633998961, 7.220559424146488, 8.958604012567877, -1.501849042861049, 3.340107717152372, 0.2480252591327665, 221, 1031, 0, 3, 0],
    },
    '2-loop': {
      'naive': [880.9800613889005, 12.746090429009508, 8.536672174241474, 0, 0, 0.3, 0, 0, 0, 0, 0],
      'interp': [1553.3085586938694, 11.976531021668327, 8.01409883696754, 6.350087595799723, 3.2757065650562183, 0.04685212856658183, 0, 0, 0, 0, 0],
      'extrap': [552.3206762737256, 12.690968867497213, 8.732704497202297, 2.1683321869661096, 2.400682179608214, 0.3, 0, 0, 0, 0, 0],
      'kf-arrival': [754.4160577935473, 12.65074424596226, 8.53041791961145, 6.848933939802377, 5.224314940330108, 0.09611748221323985, 0, 0, 0, 102, 10],
      'rewind': [429.62664493655916, 12.782953936743366, 8.768481951801132, 2.6825108749227824, 2.6431282721772495, 0.2247585350160569, 217, 1029, 0, 4, 0],
    },
    '3-zigzag': {
      'naive': [885.1931976574224, 15.031399109242223, 7.216726180887993, 0, 0, 0.3, 0, 0, 0, 0, 0],
      'interp': [1417.7746471973037, 15.354045194684119, 6.223697343676188, -0.14567265834381612, 4.677418014962611, 0.04685212856658183, 0, 0, 0, 0, 0],
      'extrap': [653.4128851222681, 15.599611367314065, 6.901711194976434, 0.9137240463244558, 2.142935419699247, 0.3, 0, 0, 0, 0, 0],
      'kf-arrival': [786.1417556644445, 15.428078760863773, 7.0359640250173365, -1.582383592188967, 3.789120460679328, 0.21088618289592695, 0, 0, 0, 118, 12],
      'rewind': [524.8775554066941, 15.645110709589723, 6.917589654181484, 1.234064475702838, 2.3407613957907, 0.12892275964509708, 227, 1074, 0, 8, 0],
    },
  },
  stream: {
    '7': {
      'naive': [535.2082210040246, 9.582972205810941, 3.245962483937087, 0, 0, 0.05, 0, 0, 0, 0, 0],
      'interp': [983.3581610266974, 9.761506207997973, 3.1078062401471804, 5.951133406234396, -4.605208126330215, 0.3, 0, 0, 0, 0, 0],
      'extrap': [747.7223575690655, 11.918532509637581, 2.235176770900877, 2.1968587074219323, -0.9415234114257549, 0.3, 0, 0, 0, 0, 0],
      'kf-arrival': [1364.2733298405378, 10.118782789952254, 3.1636653827490893, 0.672435811367716, -0.10435501714939996, 2.1431269226599112, 0, 0, 0, 255, 18],
      'rewind': [1351.5631500814702, 11.643172918878166, 2.4674195562901966, 1.9425295821703077, -0.7268559284454921, 2.682473758702011, 252, 1186, 0, 142, 10],
    },
    '8': {
      'naive': [547.277303877352, 9.59648113240751, 3.0871968573936264, 0, 0, 0.05, 0, 0, 0, 0, 0],
      'interp': [1000.7328710388083, 9.671214377391253, 3.3131729820516767, 2.491108166124789, 7.532537488601676, 0.3, 0, 0, 0, 0, 0],
      'extrap': [724.2428121044193, 12.470942388940875, 1.685497944233765, 2.71575264505765, -1.3679371484223186, 0.3, 0, 0, 0, 0, 0],
      'kf-arrival': [1066.9208316852832, 11.037984045892053, 1.5878842912622881, 1.761463063849202, -1.8504424229720333, 1.919266388024057, 0, 0, 0, 267, 20],
      'rewind': [616.4241446953041, 12.071442338173043, 1.1873677461079464, 2.3499515457458218, -1.826540254557985, 2.6824737586980243, 237, 1238, 0, 149, 10],
    },
  },
};

function row(errSum, est, st) {
  return [errSum, est.x, est.y, est.vx, est.vy, est.sigma, st.rewinds, st.replayed, st.dropped, st.gated, st.recoveries];
}

test('regression: maxSpeedMps 0 + associate false reproduce the old numbers exactly (world runs)', () => {
  for (const [seed, motion] of [[1, 'wander'], [2, 'loop'], [3, 'zigzag']]) {
    const w = createWorld({ seed, target: { motion }, ...OLD });
    const sum = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
    for (let i = 0; i < 2000; i++) {
      w.step();
      const s = w.sample();
      for (const id of ESTIMATOR_IDS) if (s.err[id] != null) sum[id] += s.err[id];
    }
    const v = w.view();
    // Only the estimators that existed when the golden numbers were recorded.
    for (const id of Object.keys(GOLDEN.world[`${seed}-${motion}`])) {
      assert.deepEqual(row(sum[id], v.est[id], v.stats[id]), GOLDEN.world[`${seed}-${motion}`][id], `${seed}-${motion} ${id}`);
      assert.equal(v.stats[id].implausible, 0, `${id}: nothing implausible with the limit off`);
      assert.equal(v.stats[id].associated, 0, `${id}: nothing associated with association off`);
    }
  }
});

test('regression: maxSpeedMps 0 + associate false reproduce the old numbers exactly (GPU-streak stream with alts)', () => {
  // The old filters never looked at alts, so these are also "alts are ignored when off".
  for (const seed of [7, 8]) {
    const ms = byArrival(gpuStream(seed));
    const est = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, createEstimator(id, OLD)]));
    const sum = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
    for (const m of ms) for (const id of ESTIMATOR_IDS) {
      est[id].onMeasurement(m, m.tArrive);
      const e = est[id].estimate(m.tArrive), tr = pathAt(m.tArrive);
      sum[id] += Math.hypot(e.x - tr.x, e.y - tr.y);
    }
    for (const id of Object.keys(GOLDEN.stream[seed])) { // the estimators the golden numbers cover
      const st = est[id].stats();
      assert.deepEqual(row(sum[id], est[id].estimate(21000), st), GOLDEN.stream[seed][id], `seed ${seed} ${id}`);
      assert.equal(st.implausible + st.associated, 0, `${id}: new counters stay 0 when off`);
    }
  }
});

// --- the three rules, one at a time ---------------------------------------------------

// A filter that has been sitting on (1, 1) for 2 s: a fast and a slow reading there,
// with no delay, every 100 ms. Returns the next free id and time. The anchor (last
// accepted GPU reading) is then (1, 1) at t - 100.
function settle(e, n = 20) {
  for (let i = 0; i < n; i++) {
    const t = 100 * i;
    e.onMeasurement({ id: 2 * i + 1, sensor: 'fast', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.3 }, t);
    e.onMeasurement({ id: 2 * i + 2, sensor: 'slow', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.05 }, t);
  }
  return { id: 2 * n + 1, t: 100 * n };
}
const gpu = (id, t, x, y = 1, extra = {}) => ({ id, sensor: 'slow', tCapture: t, tArrive: t, x, y, sigma: 0.05, ...extra });
const local = (id, t, x, y = 1) => ({ id, sensor: 'fast', tCapture: t, tArrive: t, x, y, sigma: 0.3 });

test('rule 1: a teleporting authority streak is implausible and never recovers (limit 0 does)', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    for (const vmax of [VMAX, 0]) {
      const e = createEstimator(id, { estimators: { maxSpeedMps: vmax } });
      let { id: n, t } = settle(e);
      // Five GPU answers in a row on a pale ball 10.8 m away, 100 ms apart: to get there
      // the ball would need ~100 m/s.
      for (let i = 0; i < 5; i++) e.onMeasurement(gpu(n++, t + 100 * i, 11.8), t + 100 * i);
      const st = e.stats(), est = e.estimate(t + 400);
      if (vmax) {
        assert.equal(st.implausible, 5, `${id}: all five are teleports`);
        assert.equal(st.gated, 5, `${id}: and gated (implausible is a kind of gated)`);
        assert.equal(st.recoveries, 0, `${id}: no streak builds up`);
        assert.ok(Math.hypot(est.x - 1, est.y - 1) < 0.01, `${id}: still on (1, 1)`);
      } else {
        assert.equal(st.implausible, 0, `${id}: limit off: nothing is implausible`);
        assert.equal(st.recoveries, 1, `${id}: limit off: the old rule recovers onto the decoy`);
        assert.ok(est.x > 11, `${id}: limit off: ...and sits on it`);
      }
    }
  }
});

// The filter has drifted: the GPU went quiet for 1 s while the local detector sat on a
// decoy at (1, 1), so the filter is sure of (1, 1). The last GPU reading it accepted (the
// anchor) is (1, 1) at t - 100. Returns the next free id and the time the GPU is back.
function drifted(e) {
  let { id: n, t } = settle(e);
  for (let i = 0; i < 10; i++) e.onMeasurement(local(n++, t + 100 * i, 1), t + 100 * i);
  return { id: n, t: t + 1000 };
}

test('rule 1: a streak of reachable authority readings still recovers a drifted filter', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    const e = createEstimator(id);
    let { id: n, t } = drifted(e);
    // The GPU sees the ball 4 m away, moving at 1 m/s. 4 m in 1.1 s since the anchor is
    // 3.6 m/s: possible, so not a teleport. Far outside the filter's gate, though.
    [5, 5.1, 5.2].forEach((x, i) => {
      const tt = t + 100 * i;
      e.onMeasurement(local(n++, tt - 50, 1), tt - 50); // the local detector is still on the decoy
      e.onMeasurement(gpu(n++, tt, x), tt);
    });
    const st = e.stats();
    assert.equal(st.implausible, 0, `${id}: all reachable`);
    // The cross-check (estimators.localCheck) sees the first GPU reading disagree with
    // the local one 50 ms before it, so it mutes the local detector: the next two local
    // readings are gated too. It does NOT believe that GPU reading straight away, because
    // the anchor is 1.1 s old (more than freshMs): the streak and the recovery decide.
    assert.equal(st.gated, 3 + 2, `${id}: three gated GPU readings, two muted local ones`);
    assert.equal(st.recoveries, 1, `${id}: ...then one recovery`);
    const est = e.estimate(t + 200);
    assert.ok(Math.abs(est.x - 5.2) < 1e-9 && Math.abs(est.y - 1) < 1e-9, `${id}: on the newest GPU reading`);
    assert.ok(Math.abs(est.vx - 1) < 1e-9 && Math.abs(est.vy) < 1e-9, `${id}: 1 m/s from the last two`);
  }
});

test('rule 1: a teleport in the middle of a streak neither advances nor clears it', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    const e = createEstimator(id);
    let { id: n, t } = drifted(e);
    e.onMeasurement(gpu(n++, t, 5), t);               // reachable, gated: streak 1
    e.onMeasurement(gpu(n++, t + 100, 30), t + 100);  // 29 m in 1.2 s: teleport, streak stays 1
    e.onMeasurement(gpu(n++, t + 200, 5.2), t + 200); // streak 2
    assert.equal(e.stats().recoveries, 0, `${id}: only 2 counted so far`);
    e.onMeasurement(gpu(n++, t + 300, 5.3), t + 300); // streak 3: recover
    const st = e.stats();
    assert.equal(st.implausible, 1, `${id}: one teleport`);
    assert.equal(st.gated, 4, `${id}: all four gated`);
    assert.equal(st.recoveries, 1, `${id}: the teleport did not reset the count`);
    const est = e.estimate(t + 300);
    assert.ok(Math.abs(est.x - 5.3) < 1e-9, `${id}: recovered onto the last reachable reading`);
    assert.ok(Math.abs(est.vx - 1) < 1e-9, `${id}: velocity from the last two USED readings (5.2 -> 5.3), not the teleport`);
  }
});

test('rule 2: a recovery whose two readings imply more than the limit starts at velocity 0', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    for (const vmax of [VMAX, 0]) {
      const e = createEstimator(id, { estimators: { maxSpeedMps: vmax } });
      let { id: n, t } = drifted(e);
      // After the gap the GPU answers on two different pale balls: (4, 1), (4, 1), then
      // (5, 1) 100 ms later. Each is reachable from the anchor (enough time has passed),
      // but the last two together say 10 m/s.
      e.onMeasurement(gpu(n++, t, 4), t);
      e.onMeasurement(gpu(n++, t + 100, 4), t + 100);
      e.onMeasurement(gpu(n++, t + 200, 5), t + 200);
      assert.equal(e.stats().recoveries, 1, `${id} limit ${vmax}`);
      const est = e.estimate(t + 200);
      assert.ok(Math.abs(est.x - 5) < 1e-9, `${id} limit ${vmax}: reset onto (5, 1)`);
      if (vmax) assert.deepEqual([est.vx, est.vy], [0, 0], `${id}: 10 m/s is a mix-up, start still`);
      else assert.ok(Math.abs(est.vx - 10) < 1e-6, `${id}: limit off: the old rule believes 10 m/s`);
    }
  }
});

test('rule 3: Kalman filters never carry or report a velocity above the limit', () => {
  for (const id of ['rewind', 'kf-arrival']) {
    for (const vmax of [VMAX, 0]) {
      // Gate off, so a 3 m jump is believed and the update drags the velocity with it.
      const e = createEstimator(id, { estimators: { maxSpeedMps: vmax, gateChi2: 0 } });
      let { id: n, t } = settle(e, 3);
      e.onMeasurement(gpu(n++, t, 4), t);
      const v0 = speed(e.estimate(t)), v1 = speed(e.estimate(t + 500));
      if (vmax) {
        assert.ok(Math.abs(v0 - vmax) < 1e-9, `${id}: clamped to exactly the limit (${v0})`);
        assert.ok(v1 <= vmax + 1e-9, `${id}: and stays clamped when predicting ahead`);
        // Clamping keeps the direction: the jump was along +x.
        assert.ok(e.estimate(t).vx > 0 && Math.abs(e.estimate(t).vy) < 1e-9, `${id}: same direction`);
      } else {
        assert.ok(v0 > 10, `${id}: limit off: the update alone gives ${v0} m/s`);
      }
    }
  }
});

test('rule 3: dead reckoning projects with (and reports) at most the limit', () => {
  for (const vmax of [VMAX, 0]) {
    const e = createEstimator('extrap', { estimators: { maxSpeedMps: vmax } });
    // Two captures 40 ms apart, 1 m apart: the line says 25 m/s along +x.
    e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 0, tArrive: 0, x: 1, y: 1, sigma: 0.3 }, 0);
    e.onMeasurement({ id: 2, sensor: 'fast', tCapture: 40, tArrive: 40, x: 2, y: 1, sigma: 0.3 }, 40);
    const est = e.estimate(240); // 200 ms after the newest capture
    if (vmax) {
      assert.ok(Math.abs(est.vx - vmax) < 1e-9 && Math.abs(est.vy) < 1e-9, `reported ${est.vx}`);
      assert.ok(Math.abs(est.x - (2 + vmax * 0.2)) < 1e-9, `projected at ${vmax} m/s: x ${est.x}`);
    } else {
      assert.ok(Math.abs(est.vx - 25) < 1e-9, 'limit off: 25 m/s');
      assert.ok(Math.abs(est.x - 7) < 1e-9, 'limit off: projected 5 m in 200 ms');
    }
  }
});

test('rule 3: interpolation reports at most the limit, position untouched', () => {
  for (const vmax of [VMAX, 0]) {
    const e = createEstimator('interp', { estimators: { maxSpeedMps: vmax, interpDelayMs: 0 } });
    // Two captures 40 ms apart, 1 m apart: the slope says 25 m/s along +x.
    e.onMeasurement({ id: 1, sensor: 'fast', tCapture: 0, tArrive: 0, x: 1, y: 1, sigma: 0.3 }, 0);
    e.onMeasurement({ id: 2, sensor: 'fast', tCapture: 40, tArrive: 40, x: 2, y: 1, sigma: 0.3 }, 40);
    // Newest-capture path (tq past everything), and the line fit (both captures within ±80 ms).
    for (const [now, x] of [[100, 2], [20, 1.5]]) {
      const est = e.estimate(now);
      assert.ok(Math.abs(est.x - x) < 1e-9, `limit ${vmax}, t ${now}: position is not projected (${est.x})`);
      if (vmax) assert.ok(Math.abs(est.vx - vmax) < 1e-9 && Math.abs(est.vy) < 1e-9, `t ${now}: reported ${est.vx}`);
      else assert.ok(Math.abs(est.vx - 25) < 1e-6, `limit off, t ${now}: 25 m/s`);
    }
  }
});

test('rule 3 in a world: no Kalman/dead-reckoning/interpolation estimate is ever faster than the limit', () => {
  // Noisy, fast sensors on a zigzag: the raw numbers would say otherwise.
  const w = createWorld({ seed: 4, target: { motion: 'zigzag', speed: 3.5 }, sensors: { fast: { noiseM: 0.5, rateHz: 60 } } });
  let worst = 0;
  for (let i = 0; i < 1500; i++) {
    w.step();
    const v = w.view();
    for (const id of ['rewind', 'kf-arrival', 'extrap', 'interp']) if (v.est[id]) worst = Math.max(worst, speed(v.est[id]));
  }
  assert.ok(worst <= VMAX + 1e-9, `worst ${worst} m/s`);
  assert.ok(worst > VMAX - 1, `it did get near the limit (${worst}), so the clamp was tested`);
});

test('the GPU-streak stream: the new rules keep both filters near the ball; the old ones blow up', (t) => {
  const diag = [];
  for (const seed of [7, 8]) {
    const ms = byArrival(gpuStream(seed));
    for (const id of ['rewind', 'kf-arrival']) {
      const run = (cfg) => {
        const e = createEstimator(id, cfg);
        let s2 = 0, worst = 0, vTop = 0;
        for (const m of ms) {
          e.onMeasurement(m, m.tArrive);
          const est = e.estimate(m.tArrive), tr = pathAt(m.tArrive);
          const d = Math.hypot(est.x - tr.x, est.y - tr.y);
          s2 += d * d; worst = Math.max(worst, d); vTop = Math.max(vTop, speed(est));
        }
        return { rmse: Math.sqrt(s2 / ms.length), worst, vTop, st: e.stats() };
      };
      const neu = run({}), old = run(OLD);
      diag.push(`${id} seed ${seed}: new rmse ${neu.rmse.toFixed(2)} worst ${neu.worst.toFixed(2)}, old rmse ${old.rmse.toFixed(2)} worst ${old.worst.toFixed(2)}`);
      if (id === 'rewind') {
        assert.ok(neu.rmse < 0.5 && neu.worst < 1.5, `${id} seed ${seed}: new rmse ${neu.rmse}, worst ${neu.worst}`);
      } else {
        // Filter on arrival gets a looser bound, because of its own bug (it applies each
        // reading at its arrival time). Seed 8, around t = 3 s: an alt (the ball, sigma
        // 0.05) tightens the filter, then an OLDER GPU answer on the ball arrives late and
        // is judged against that newer, tighter position, so it is gated. Two such gated
        // ball readings plus a pale-ball primary that, 600 ms after the last agreed
        // reading, is just reachable make three in a row: it resets onto the pale ball
        // for about 1 s (worst 6.2 m, rmse 1.25 m; 0.38 m with association off). Rewind
        // judges every reading at its capture time and never gets there. Still several
        // times better than the old rules on both seeds.
        assert.ok(neu.rmse < 1.5 && neu.rmse < old.rmse / 2, `${id} seed ${seed}: new rmse ${neu.rmse} (old ${old.rmse})`);
        assert.ok(neu.worst < old.worst / 4, `${id} seed ${seed}: new worst ${neu.worst} (old ${old.worst})`);
      }
      assert.ok(neu.vTop <= VMAX + 1e-9, `${id} seed ${seed}: new top speed ${neu.vTop}`);
      assert.ok(old.rmse > 1.5 && old.worst > 5, `${id} seed ${seed}: old rmse ${old.rmse}, worst ${old.worst}`);
      assert.ok(neu.st.associated > 10 && neu.st.implausible > 0, `${id} seed ${seed}: ${JSON.stringify(neu.st)}`);
    }
  }
  t.diagnostic(diag.join('; '));
});

// --- rewind's order independence with everything on -------------------------------------

test('property: rewind gives the identical estimate and decisions in any arrival order (alts, streaks, teleports)', (t) => {
  const cases = [
    // [seed, stream options, estimator config]
    [3, {}, {}],
    [5, { streakRate: 0.25, teleportRate: 0.1, driftEveryMs: 2500 }, {}],
    // A low limit and a short streak make recoveries (and reachability calls) frequent.
    [9, { streakRate: 0.25, teleportRate: 0.1 }, { estimators: { maxSpeedMps: 3, authorityRecover: 2 } }],
    [11, { streakRate: 0.15, driftEveryMs: 3000 }, { estimators: { associate: false } }],
  ];
  const seen = { gated: 0, recoveries: 0, implausible: 0, associated: 0 };
  const perCase = [];
  for (const [seed, opts, patch] of cases) {
    const ms = gpuStream(seed, { durationMs: 6000, ...opts });
    const big = mergeConfig(DEFAULTS, mergeConfig(patch, { estimators: { historyMs: 1e6 } }));
    const now = 6000 + 1000;
    const decisions = (st) => ({ dropped: st.dropped, gated: st.gated, recoveries: st.recoveries, implausible: st.implausible, associated: st.associated });
    // Reference: in capture order, so nothing is ever rewound.
    const ref = createEstimator('rewind', big);
    for (const m of byCapture(ms)) ref.onMeasurement(m, now);
    assert.equal(ref.stats().rewinds, 0);
    const want = { est: ref.estimate(now), ...decisions(ref.stats()) };
    for (const k of Object.keys(seen)) seen[k] += want[k];
    perCase.push(`seed ${seed}: ${JSON.stringify(decisions(ref.stats()))}`);
    // Shuffles (all at once), and delivery at the realistic arrival times with the
    // normal 1500 ms history (every latency here is well inside it, so nothing drops).
    const orders = [1, 2, 3].map((s) => ['shuffle ' + s, shuffled(ms, 100 * seed + s), big, () => now]);
    orders.push(['on time', byArrival(ms), mergeConfig(DEFAULTS, patch), (m) => m.tArrive]);
    for (const [name, order, cfg, at] of orders) {
      const e = createEstimator('rewind', cfg);
      for (const m of order) e.onMeasurement(m, at(m));
      assert.deepEqual({ est: e.estimate(now), ...decisions(e.stats()) }, want, `seed ${seed}, ${name}`);
      assert.ok(e.stats().rewinds > 0, `seed ${seed}, ${name}: it did rewind`);
    }
  }
  // The streams really exercised every rule.
  t.diagnostic(perCase.join('; '));
  for (const [k, v] of Object.entries(seen)) assert.ok(v > 0, `${k}: ${v} across the cases\n${perCase.join('\n')}`);
});
