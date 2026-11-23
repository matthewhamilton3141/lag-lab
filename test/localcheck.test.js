// The cross-check of the local detector against the GPU (contract:
// DEFAULTS.estimators.localCheck): the rule step by step, the off switch reproducing the
// numbers from before it existed, rewind's order independence with it on, and the live
// recordings that motivated it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEstimator } from '../src/sim/estimators/index.js';
import { createKF, applyGated, localTolerance } from '../src/sim/estimators/kf.js';
import { createWorld } from '../src/sim/world.js';
import { replayRecording, recordingMeasurements } from '../src/sim/replay.js';
import { makeRng } from '../src/sim/rng.js';
import { ESTIMATOR_IDS, DEFAULTS, mergeConfig } from '../src/contracts.js';

const OFF = { estimators: { localCheck: null } };
const KALMAN = ['rewind', 'kf-arrival'];
const readRec = (f) => JSON.parse(readFileSync(new URL(`../data/recordings/${f}`, import.meta.url), 'utf8'));
const gpu = (id, t, x, y = 1) => ({ id, sensor: 'slow', tCapture: t, tArrive: t, x, y, sigma: 0.05 });
const local = (id, t, x, y = 1) => ({ id, sensor: 'fast', tCapture: t, tArrive: t, x, y, sigma: 0.3 });

// --- the rule, one step at a time ------------------------------------------------------

test('tolerance: from the sigmas until 5 checks passed, then mult x the median, never under 3 GPU sigmas', () => {
  const k = createKF();
  const prior = 4 * Math.sqrt(2 * Math.LN2) * Math.hypot(0.3, 0.05); // about 1.43 m
  assert.ok(Math.abs(localTolerance(k, 0.05, 0.3, 4) - prior) < 1e-12);
  k.resid = [0.1, 0.1, 0.1, 0.1];
  assert.ok(Math.abs(localTolerance(k, 0.05, 0.3, 4) - prior) < 1e-12, '4 are not enough yet');
  k.resid = [0.1, 0.05, 0.2, 0.1, 0.3];
  assert.ok(Math.abs(localTolerance(k, 0.05, 0.3, 4) - 0.4) < 1e-12, 'median 0.1, times 4');
  k.resid = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06];
  assert.ok(Math.abs(localTolerance(k, 0.05, 0.3, 4) - 0.15) < 1e-12, 'a 1-2 cm detector sits at the floor, 3 x 0.05');
});

test('check: compares with the local reading nearest in time; learns only passes; no local near = no verdict', () => {
  const est = DEFAULTS.estimators;
  const k = createKF();
  let n = 1;
  // On the ball at (1, 1): a local and a GPU reading at the same instants.
  for (let t = 0; t <= 1000; t += 100) {
    applyGated(k, local(n++, t, 1 + 0.01 * ((t / 100) % 3)), t, est);
    applyGated(k, gpu(n++, t, 1), t, est);
  }
  assert.equal(k.localOk, true);
  assert.equal(k.resid.length, 11, 'every check passed and was learned (the first local reading started the filter)');
  assert.ok(k.resid.every((r) => r <= 0.0200001), JSON.stringify(k.resid));
  assert.equal(k.locals.length, 11);
  // A local reading 60 cm off, then the GPU on the ball 20 ms later: fails.
  applyGated(k, local(n++, 1080, 1.6), 1080, est);
  const r1 = applyGated(k, gpu(n++, 1100, 1), 1100, est);
  assert.equal(k.localOk, false);
  assert.equal(k.resid.length, 11, 'a failed check is not learned');
  assert.equal(r1.gated, false, 'the GPU reading that caught it is accepted');
  // The next local reading is muted, even one on the ball.
  assert.equal(applyGated(k, local(n++, 1130, 1), 1130, est).gated, true);
  // A GPU reading with no local reading within maxDtMs (50 ms): no verdict, still muted.
  applyGated(k, gpu(n++, 1200, 1), 1200, est);
  assert.equal(k.localOk, false);
  // A local reading that agrees with the next GPU one: back on.
  applyGated(k, local(n++, 1290, 1.01), 1290, est); // muted (gated), but remembered
  applyGated(k, gpu(n++, 1300, 1), 1300, est);
  assert.equal(k.localOk, true);
  assert.equal(k.resid.length, 12, 'the passing check is learned');
  assert.equal(applyGated(k, local(n++, 1330, 1), 1330, est).gated, false, 'used again');
  // The learned window keeps the last `window` (20) passes.
  for (let t = 1400; t <= 2400; t += 100) {
    applyGated(k, local(n++, t, 1), t, est);
    applyGated(k, gpu(n++, t, 1), t, est);
  }
  assert.equal(k.resid.length, est.localCheck.window);
});

// A filter on the ball at (1, 1) for 2 s, then the GPU goes quiet for 300 ms while the
// local detector slides 72 cm onto a dark square and drags the filter along. Then the GPU
// is back, still seeing the ball at (1, 1). Returns a few snapshots.
function decoySlide(id, cfg) {
  const e = createEstimator(id, cfg);
  let n = 1;
  for (let t = 0; t <= 2000; t += 25) {
    e.onMeasurement(local(n++, t, 1), t);
    if (t % 100 === 0) e.onMeasurement(gpu(n++, t, 1), t);
  }
  const g0 = e.stats().gated;
  const at = (t) => ({ x: e.estimate(t).x, gated: e.stats().gated - g0, recoveries: e.stats().recoveries });
  const out = {};
  for (let i = 1; i <= 12; i++) e.onMeasurement(local(n++, 2000 + 25 * i, 1 + 0.06 * i), 2000 + 25 * i);
  out.dragged = at(2300);
  e.onMeasurement(gpu(n++, 2300, 1), 2300);                       // the GPU is back
  out.gpuBack = at(2300);
  for (let i = 1; i <= 4; i++) e.onMeasurement(local(n++, 2300 + 25 * i, 1.72), 2300 + 25 * i); // still on the decoy
  out.decoy = at(2400);
  e.onMeasurement(gpu(n++, 2400, 1), 2400);
  for (let i = 1; i <= 4; i++) e.onMeasurement(local(n++, 2400 + 25 * i, 1), 2400 + 25 * i);   // back on the ball, still muted
  e.onMeasurement(gpu(n++, 2500, 1), 2500);                       // agrees: unmuted
  out.agreed = at(2500);
  for (let i = 1; i <= 4; i++) e.onMeasurement(local(n++, 2500 + 25 * i, 1.01), 2500 + 25 * i);
  out.after = at(2600);
  return { out, stats: e.stats(), est: e.estimate(2600) };
}

test('decoy slide: the GPU catches the local detector out, is believed at once, and mutes it until they agree', () => {
  for (const id of KALMAN) {
    const { out } = decoySlide(id, {});
    assert.ok(out.dragged.x > 1.6, `${id}: the local detector dragged the filter to ${out.dragged.x}`);
    assert.ok(Math.abs(out.gpuBack.x - 1) < 0.1, `${id}: back on the ball at once (${out.gpuBack.x})`);
    assert.equal(out.gpuBack.gated, 0, `${id}: the GPU reading was accepted, not gated`);
    assert.equal(out.decoy.gated, 4, `${id}: the 4 decoy readings after it are muted`);
    assert.ok(Math.abs(out.decoy.x - 1) < 0.1, `${id}: ...so the filter stays on the ball`);
    assert.equal(out.agreed.gated, 8, `${id}: honest readings before the next agreeing GPU one are muted too (the cost)`);
    assert.equal(out.after.gated, 8, `${id}: after the GPU agreed, the local readings are used again`);
    assert.equal(out.after.recoveries, 0, `${id}: no recovery needed`);
    assert.ok(Math.abs(out.after.x - 1) < 0.05, `${id}: ${out.after.x}`);

    // Off: the GPU reading is gated (the filter is sure of the decoy) and the decoy keeps pulling.
    const off = decoySlide(id, OFF).out;
    assert.equal(off.gpuBack.gated, 1, `${id} off: the GPU reading is gated`);
    assert.ok(off.decoy.x > 1.7, `${id} off: still on the decoy (${off.decoy.x})`);

    // A stale anchor (older than freshMs) means reachability says little: the failed check
    // still mutes the local detector, but the gate decides about the GPU reading.
    const stale = decoySlide(id, { estimators: { localCheck: { freshMs: 200 } } }).out;
    assert.equal(stale.gpuBack.gated, 1, `${id} freshMs 200: the GPU reading 300 ms after the anchor is gated`);
    assert.equal(stale.decoy.gated, 1 + 4, `${id} freshMs 200: the decoy readings are muted anyway`);
  }
});

test('off switches: localCheck null, mult 0, or the speed limit off are all exactly the rule without the check', () => {
  for (const id of KALMAN) {
    const ref = decoySlide(id, OFF);
    for (const cfg of [{ estimators: { localCheck: { mult: 0 } } }, { estimators: { localCheck: false } }]) {
      assert.deepEqual(decoySlide(id, cfg), ref, `${id} ${JSON.stringify(cfg)}`);
    }
    assert.deepEqual(decoySlide(id, { estimators: { maxSpeedMps: 0 } }), decoySlide(id, { estimators: { maxSpeedMps: 0, localCheck: null } }), `${id}: limit off = check off`);
  }
});

// --- the off switch reproduces the numbers from before the check existed -----------------
// Captured from the repo BEFORE localCheck existed, with today's defaults otherwise.
// world: [sum of |est - truth| over 2000 ticks, final x, y, vx, vy, sigma,
//         rewinds, replayed, dropped, gated, recoveries, implausible, associated]
// recordings (replayRecording, default warm-up): [rmse, max, msOver1m, gated, recoveries,
//         implausible, associated, rewinds]
// Exact equality: same arithmetic in the same order.
const GOLDEN = {
  world: {
    '1-wander': {
      'naive': [894.4288340850054, 7.2027566303455774, 8.803687580757597, 0, 0, 0.3, 0, 0, 0, 0, 0, 0, 0],
      'interp': [1502.5147605344293, 7.663541518930803, 8.008003615756705, -2.152495123449216, 0.7733637423235524, 0.04685212856658183, 0, 0, 0, 0, 0, 0, 0],
      'extrap': [602.6814491807404, 7.162779495317168, 9.047354289559069, -1.7186216226735633, 3.59322279646825, 0.3, 0, 0, 0, 0, 0, 0, 0],
      'kf-arrival': [840.2443196943027, 7.518180301139916, 8.365163158403663, -1.3468850010463065, 2.902459895717056, 0.14015698973335272, 0, 0, 0, 120, 10, 0, 0],
      'rewind': [457.2676633998961, 7.220559424146488, 8.958604012567877, -1.501849042861049, 3.340107717152372, 0.2480252591327665, 221, 1031, 0, 3, 0, 0, 0],
    },
    '3-zigzag': {
      'naive': [885.1931976574224, 15.031399109242223, 7.216726180887993, 0, 0, 0.3, 0, 0, 0, 0, 0, 0, 0],
      'interp': [1417.7746471973037, 15.354045194684119, 6.223697343676188, -0.14567265834381612, 4.677418014962611, 0.04685212856658183, 0, 0, 0, 0, 0, 0, 0],
      'extrap': [651.4418342143675, 15.599611367314065, 6.901711194976434, 0.9137240463244558, 2.142935419699247, 0.3, 0, 0, 0, 0, 0, 0, 0],
      'kf-arrival': [774.5462594852846, 15.428078760863773, 7.0359640250173365, -1.582383592188967, 3.789120460679328, 0.21088618289592695, 0, 0, 0, 117, 12, 0, 0],
      'rewind': [524.8775554066941, 15.645110709589723, 6.917589654181484, 1.234064475702838, 2.3407613957907, 0.12892275964509708, 227, 1074, 0, 8, 0, 0, 0],
    },
  },
  recordings: {
    'own-wander-s1.json': {
      'kf-arrival': [0.4949087520652079, 2.7103287869158756, 1760, 1481, 1, 0, 0, 0],
      'rewind': [0.3604639771956383, 2.517556747406644, 1600, 1467, 1, 0, 0, 592],
    },
    'alts/estimate-wander-s2.json': {
      'kf-arrival': [0.3723471093619405, 0.9478089637969733, 0, 19, 3, 0, 1, 0],
      'rewind': [0.18282413749407397, 2.325915891233368, 360, 12, 1, 0, 0, 599],
    },
    'alts/estimate-zigzag-s3.json': {
      'kf-arrival': [0.40624326024024443, 2.1306907635787984, 750, 108, 10, 22, 23, 0],
      'rewind': [0.19079152746634037, 2.0331559711257476, 200, 61, 1, 22, 22, 570],
    },
    'remote-only-wander-s1.json': {
      'kf-arrival': [0.37008144852858305, 1.19315722622796, 100, 61, 3, 0, 0, 0],
      'rewind': [0.20764930073420182, 0.7977286015009634, 0, 9, 0, 0, 0, 700],
    },
  },
};

test('regression: localCheck null reproduces the numbers from before it existed exactly (world runs)', () => {
  for (const key of Object.keys(GOLDEN.world)) {
    const [seed, motion] = key.split('-');
    const w = createWorld(mergeConfig({ seed: Number(seed), target: { motion } }, OFF));
    const sum = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, 0]));
    for (let i = 0; i < 2000; i++) {
      w.step();
      const s = w.sample();
      for (const id of ESTIMATOR_IDS) if (s.err[id] != null) sum[id] += s.err[id];
    }
    const v = w.view();
    for (const id of Object.keys(GOLDEN.world[key])) { // the estimators the golden numbers cover
      const e = v.est[id], st = v.stats[id];
      assert.deepEqual([sum[id], e.x, e.y, e.vx, e.vy, e.sigma, st.rewinds, st.replayed, st.dropped, st.gated, st.recoveries, st.implausible, st.associated], GOLDEN.world[key][id], `${key} ${id}`);
    }
  }
});

test('regression: localCheck null reproduces the numbers from before it existed exactly (live recordings)', () => {
  for (const [f, want] of Object.entries(GOLDEN.recordings)) {
    const rec = readRec(f);
    const rows = replayRecording(rec, OFF, { warmupMs: rec.meta?.warmupMs ?? 2000 });
    for (const r of rows.filter((x) => KALMAN.includes(x.id))) {
      assert.deepEqual([r.rmse, r.max, r.msOver1m, r.gated, r.recoveries, r.implausible, r.associated, r.rewinds], want[r.id], `${f} ${r.id}`);
    }
  }
});

// --- rewind's order independence with the check on --------------------------------------

function shuffled(arr, seed) {
  const r = makeRng(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

test('property: with the check on, rewind gives the identical estimate and decisions in any arrival order (live data)', (t) => {
  // 5 s around the worst moments of the two motivating recordings: real decoys, real
  // GPU lag, real alts.
  const diag = [];
  for (const [f, t0] of [['alts/estimate-wander-s2.json', 53000], ['own-wander-s1.json', 53000], ['alts/estimate-zigzag-s3.json', 16000]]) {
    const ms = recordingMeasurements(readRec(f)).filter((m) => m.tCapture >= t0 && m.tCapture < t0 + 5000);
    const now = t0 + 6000;
    const big = mergeConfig(DEFAULTS, { estimators: { historyMs: 1e6 } });
    const decisions = (st) => ({ dropped: st.dropped, gated: st.gated, recoveries: st.recoveries, implausible: st.implausible, associated: st.associated });
    const byCapture = ms.slice().sort((a, b) => a.tCapture - b.tCapture || a.id - b.id);
    const ref = createEstimator('rewind', big);
    for (const m of byCapture) ref.onMeasurement(m, now);
    assert.equal(ref.stats().rewinds, 0);
    const want = { est: ref.estimate(now), ...decisions(ref.stats()) };
    // Teeth: the check really changed decisions in this window.
    const off = createEstimator('rewind', mergeConfig(big, OFF));
    for (const m of byCapture) off.onMeasurement(m, now);
    assert.ok(want.gated > off.stats().gated + 10, `${f}: check on gated ${want.gated}, off ${off.stats().gated}`);
    diag.push(`${f}: ${ms.length} readings, gated ${off.stats().gated} -> ${want.gated}`);
    const orders = [1, 2, 3].map((s) => ['shuffle ' + s, shuffled(ms, s), big, () => now]);
    orders.push(['reversed', byCapture.slice().reverse(), big, () => now]);
    // As delivered (arrival order, at arrival times), with the normal 1500 ms history.
    orders.push(['as delivered', ms, DEFAULTS, (m) => m.tArrive]);
    for (const [name, order, cfg, at] of orders) {
      const e = createEstimator('rewind', cfg);
      for (const m of order) e.onMeasurement(m, Math.max(at(m), m.tArrive ?? 0));
      assert.deepEqual({ est: e.estimate(now), ...decisions(e.stats()) }, want, `${f}, ${name}`);
      assert.ok(e.stats().rewinds > 0, `${f}, ${name}: it did rewind`);
    }
  }
  t.diagnostic(diag.join('; '));
});

// --- the recordings that motivated it ------------------------------------------------------

test('replay regression: the decoy episodes of alts/estimate-wander-s2 and own-wander-s1 (open loop)', (t) => {
  // Open loop: the local detector's readings are the ones it made while searching near
  // the OLD estimate. These pin what the check does to those exact readings.
  const diag = [];
  const cases = [
    // [file, rewind on: max below, ms over 1 m at most; rewind off: max above]
    // alts/estimate-wander-s2: local decoy pull (the diagnosis example), 2.33 m -> 0.80 m.
    ['alts/estimate-wander-s2.json', 0.9, 0, 2.2],
    // own-wander-s1: the GPU went quiet, the gate widened and let decoys in, 2.52 -> 1.27 m.
    ['own-wander-s1.json', 1.4, 200, 2.4],
  ];
  for (const [f, maxOn, msOn, maxOff] of cases) {
    const rec = readRec(f);
    const o = { warmupMs: rec.meta?.warmupMs ?? 2000 };
    const on = replayRecording(rec, {}, o).find((r) => r.id === 'rewind');
    const off = replayRecording(rec, OFF, o).find((r) => r.id === 'rewind');
    diag.push(`${f} rewind: rmse ${(off.rmse * 100).toFixed(1)} -> ${(on.rmse * 100).toFixed(1)} cm, max ${(off.max * 100).toFixed(1)} -> ${(on.max * 100).toFixed(1)} cm, >1 m ${off.msOver1m} -> ${on.msOver1m} ms`);
    assert.ok(off.max > maxOff, `${f} off: max ${off.max}`);
    assert.ok(on.max < maxOn, `${f} on: max ${on.max}`);
    assert.ok(on.msOver1m <= msOn, `${f} on: ${on.msOver1m} ms over 1 m`);
    assert.ok(on.rmse < off.rmse, `${f}: rmse ${on.rmse} vs ${off.rmse}`);
    assert.equal(on.recoveries, 0, `${f}: the GPU catches the decoy, so no recovery is needed`);
  }
  // The remote-only recordings have a simulated, honest local detector: the check
  // changes nothing there that matters.
  const rec = readRec('remote-only-wander-s1.json');
  const on = replayRecording(rec, {}).find((r) => r.id === 'rewind');
  const off = replayRecording(rec, OFF).find((r) => r.id === 'rewind');
  assert.equal(on.max, off.max, 'remote-only: same worst moment');
  assert.ok(Math.abs(on.rmse - off.rmse) < 0.002, `remote-only: rmse ${on.rmse} vs ${off.rmse}`);
  t.diagnostic(diag.join('; '));
});

test('sim: the check almost never fires on the simulated (honest, 30 cm) local detector', () => {
  for (const motion of ['wander', 'zigzag']) {
    const run = (cfg) => {
      const w = createWorld(mergeConfig({ seed: 2, target: { motion } }, cfg));
      let s2 = 0, n = 0;
      for (let i = 0; i < 3000; i++) { w.step(); const e = w.sample().err.rewind; if (e != null && i > 200) { s2 += e * e; n++; } }
      return { rmse: Math.sqrt(s2 / n), gated: w.view().stats.rewind.gated };
    };
    const on = run({}), off = run(OFF);
    assert.ok(Math.abs(on.rmse - off.rmse) < 0.005, `${motion}: rmse ${on.rmse} vs ${off.rmse}`);
    assert.ok(on.gated - off.gated <= 10, `${motion}: gated ${off.gated} -> ${on.gated}`);
  }
});

// --- mute expiry (localCheck.muteMs) and the capped rejoin gate (localCheck.rejoinSigmaM) ---
// The ball sits at (1, 1). For 2 s the local detector and the GPU agree on it (the check
// learns a tiny spread). Then the local detector jumps to a decoy at (3, 1) just as a GPU
// answer says (1, 1): the check fails and the local detector is muted. The GPU then goes
// quiet for a second (a live latency spike), so the filter's own spread keeps growing.
function caught(id) {
  const e = createEstimator(id);
  let n = 1;
  for (let t = 0; t <= 2000; t += 100) {
    e.onMeasurement(local(n++, t, 1), t);
    e.onMeasurement(gpu(n++, t, 1), t);
  }
  const t0 = 2100;
  e.onMeasurement(local(n++, t0, 3), t0);   // the decoy (gated or not, it is remembered)
  e.onMeasurement(gpu(n++, t0, 1), t0);     // the GPU catches it out
  return { e, n, t0 };
}
const gatedAfter = (e, m) => { const g = e.stats().gated; e.onMeasurement(m, m.tCapture); return e.stats().gated - g; };

test('local check: a caught local detector is muted for muteMs, then honest readings rejoin', () => {
  for (const id of KALMAN) {
    let { e, n, t0 } = caught(id);
    assert.equal(gatedAfter(e, local(n++, t0 + 100, 1)), 1, `${id}: on-ball, but inside the mute`);
    assert.equal(gatedAfter(e, local(n++, t0 + 250, 1)), 1, `${id}: still inside the 300 ms mute`);
    assert.equal(gatedAfter(e, local(n++, t0 + 400, 1)), 0, `${id}: after the mute, an on-ball reading gets back in`);
    // muteMs Infinity: the old behaviour, muted until the next GPU answer agrees.
    const inf = createEstimator(id, { estimators: { localCheck: { ...DEFAULTS.estimators.localCheck, muteMs: Infinity } } });
    let k = 1;
    for (let t = 0; t <= 2000; t += 100) { inf.onMeasurement(local(k++, t, 1), t); inf.onMeasurement(gpu(k++, t, 1), t); }
    inf.onMeasurement(local(k++, t0, 3), t0);
    inf.onMeasurement(gpu(k++, t0, 1), t0);
    assert.equal(gatedAfter(inf, local(k++, t0 + 400, 1)), 1, `${id}: muteMs Infinity never expires`);
  }
});

test('local check: after the mute, a decoy still fails the capped gate even when the GPU has gone quiet', () => {
  for (const id of KALMAN) {
    const { e, n, t0 } = caught(id);
    // 1 s with no GPU answer: the filter's position sigma has grown well past 0.3 m, so the
    // normal gate alone would take a reading 2 m away. The capped gate does not.
    const t = t0 + 1000;
    assert.ok(e.estimate(t).sigma > 0.5, `${id}: the filter is unsure by now (${e.estimate(t).sigma.toFixed(2)} m)`);
    assert.equal(gatedAfter(e, local(n, t, 3)), 1, `${id}: the decoy 2 m away stays out`);
    // Teeth: with a huge rejoinSigmaM the same decoy gets in.
    const loose = createEstimator(id, { estimators: { localCheck: { ...DEFAULTS.estimators.localCheck, rejoinSigmaM: 100 } } });
    let k = 1;
    for (let tt = 0; tt <= 2000; tt += 100) { loose.onMeasurement(local(k++, tt, 1), tt); loose.onMeasurement(gpu(k++, tt, 1), tt); }
    loose.onMeasurement(local(k++, t0, 3), t0);
    loose.onMeasurement(gpu(k++, t0, 1), t0);
    assert.equal(gatedAfter(loose, local(k, t, 3)), 0, `${id}: without the cap the widened gate lets it in`);
  }
});

test('local check: live regression, a GPU latency spike while the local detector is right (localcheck/on-estimate-wander-s1)', () => {
  const rec = readRec('localcheck/on-estimate-wander-s1.json');
  const row = (p) => replayRecording(rec, p, { warmupMs: 2000 }).find((r) => r.id === 'rewind');
  const now = row({}), never = row({ estimators: { localCheck: { ...DEFAULTS.estimators.localCheck, muteMs: Infinity } } }), off = row(OFF);
  // Measured: check off 11.9 cm, mute that never expires 16.3 cm (max 1.89 m), defaults 11.1 cm.
  assert.ok(now.rmse < 0.13, `defaults: ${now.rmse}`);
  assert.ok(now.rmse <= off.rmse, `no worse than the check off (${now.rmse} vs ${off.rmse})`);
  assert.ok(never.rmse > 0.15 && never.max > 1.5, `the never-expiring mute is the bad case (${never.rmse}, ${never.max})`);
});
