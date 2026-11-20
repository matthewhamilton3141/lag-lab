import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld } from '../src/sim/world.js';
import { createRecorder } from '../src/sim/recording.js';
import { replaySeries, replayRecording } from '../src/sim/replay.js';
import { runBench } from '../src/sim/bench.js';
import { ESTIMATOR_IDS, DEFAULTS } from '../src/contracts.js';

// A sim-only world, recorded in-process. Returns the recording (after a JSON round
// trip, like a file) and the world's own per-tick errors from a twin that had no
// recorder attached (so this also checks that recording doesn't change the run).
function recordSim({ patch = {}, ms = 20000, decimals = null } = {}) {
  const ref = createWorld(patch);
  const w = createWorld(patch);
  const rec = createRecorder(w, { decimals });
  const live = Object.fromEntries(ESTIMATOR_IDS.map((id) => [id, []]));
  for (let i = 0; i < ms / 10; i++) {
    ref.step();
    w.step();
    const s = ref.sample();
    for (const id of ESTIMATOR_IDS) live[id].push(s.err[id]);
  }
  const meta = { seed: patch.seed ?? 1, motion: patch.target?.motion ?? 'wander', gate: null, hint: null, url: null, model: 'sim', date: '2026-01-01T00:00:00.000Z', configPatch: patch };
  const recording = JSON.parse(JSON.stringify(rec.result(meta)));
  return { recording, live, stats: ref.view().stats };
}

test('replay of a sim-only recording reproduces the live estimator errors exactly', () => {
  const patch = { seed: 3, target: { motion: 'zigzag' } };
  const { recording, live, stats } = recordSim({ patch });
  assert.equal(recording.truth.length, 2000);
  assert.equal(recording.meta.durationMs, 20000);
  assert.equal(recording.meta.date, '2026-01-01T00:00:00.000Z');
  assert.ok(recording.measurements.length > 700, `${recording.measurements.length} measurements`);
  const r = replaySeries(recording);
  for (const id of ESTIMATOR_IDS) {
    assert.deepEqual(r.err[id], live[id], `${id}: per-tick errors`);
    assert.deepEqual(r.stats[id], stats[id], `${id}: stats`);
  }
  // A different setting on the same recording gives a different answer (teeth).
  const off = replaySeries(recording, { estimators: { gateChi2: 0 } });
  assert.notDeepEqual(off.err.rewind, live.rewind);
  assert.deepEqual(off.err.extrap, live.extrap, 'estimators without a gate are unaffected');
});

test('replayRecording scores a recording exactly like runBench scores the same run', () => {
  const { recording } = recordSim({ patch: { seed: 2 }, ms: 30000 });
  const want = runBench({ config: {}, seeds: [2], durationMs: 30000 });
  const got = replayRecording(recording);
  for (const w of want) {
    const g = got.find((x) => x.id === w.id);
    for (const k of ['rmse', 'p95', 'chaseRmse', 'gated', 'recoveries', 'rewinds', 'dropped']) assert.equal(g[k], w[k], `${w.id} ${k}`);
    assert.ok(g.max >= g.p95 && Number.isFinite(g.max));
    assert.equal(g.msOver1m % 10, 0);
  }
});

test('recording: rounded to 0.1 mm, small, and replays to within a millimeter', () => {
  const { recording: exact, live } = recordSim({ patch: { seed: 1 }, ms: 60000 });
  const { recording } = recordSim({ patch: { seed: 1 }, ms: 60000, decimals: 4 });
  const bytes = JSON.stringify(recording).length;
  assert.ok(bytes < 3e6, `60 s recording is ${bytes} bytes`);
  assert.ok(bytes < JSON.stringify(exact).length * 0.7, 'rounding makes it smaller');
  for (const m of recording.measurements.slice(0, 50)) {
    assert.deepEqual(Object.keys(m).sort(), ['id', 'sensor', 'sigma', 'tArrive', 'tCapture', 'x', 'y']);
    assert.equal(Math.round(m.x * 1e4) / 1e4, m.x);
  }
  // Delivery order: the world hands out each tick's arrivals sorted by arrival time,
  // so the recorded arrival times never go backwards.
  const ms = recording.measurements;
  for (let i = 1; i < ms.length; i++) assert.ok(ms[i].tArrive >= ms[i - 1].tArrive, `measurement ${i} out of delivery order`);
  const r = replaySeries(recording);
  for (const id of ESTIMATOR_IDS) {
    let worst = 0;
    r.err[id].forEach((e, i) => { if (e !== null) worst = Math.max(worst, Math.abs(e - live[id][i])); });
    assert.ok(worst < 1e-3, `${id}: rounding moved an error by ${worst} m`);
  }
});

test('replay: the authority rule on a hand-made recording with one GPU false positive', () => {
  // A target standing still at (5, 5); both sensors honest except one GPU answer 10.8 m off.
  const truth = [];
  for (let t = 10; t <= 4000; t += 10) truth.push([t, 5, 5]);
  const measurements = [];
  let id = 0;
  for (let t = 0; t < 3800; t += 100) {
    measurements.push({ id: ++id, sensor: 'fast', tCapture: t, tArrive: t + 40, x: 5, y: 5, sigma: 0.3 });
    measurements.push({ id: ++id, sensor: 'slow', tCapture: t, tArrive: t + 200, x: t === 2500 ? 15.8 : 5, y: 5, sigma: 0.05 });
  }
  measurements.sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
  const rec = { meta: { configPatch: {} }, truth, measurements };
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
  const now = by(replayRecording(rec));
  const old = by(replayRecording(rec, { estimators: { authorityRecover: 0 } }));
  assert.equal(now.rewind.gated, 1);
  assert.equal(now.rewind.recoveries, 0);
  assert.ok(now.rewind.max < 0.01, `new rule: rewind max error ${now.rewind.max}`);
  assert.ok(old.rewind.max > 3, `old rule: rewind max error ${old.rewind.max}`);
  assert.equal(now.naive.max, old.naive.max, 'naive takes everything either way');
});

test('replay.mjs A/B: five rules on the same recordings, paired; median and worst', async () => {
  const { runAB, medianWorst, pairedCount, VARIANTS } = await import('../scripts/replay.mjs');
  assert.deepEqual(medianWorst([3, 1, 2]), { median: 2, worst: 3 });
  assert.deepEqual(medianWorst([4, 1, 2, 3]), { median: 2.5, worst: 4 });
  assert.deepEqual(VARIANTS.map((v) => v.key), ['persist', 'speed', 'assoc', 'both', 'check']);
  assert.deepEqual(VARIANTS.map((v) => [v.patch.estimators.maxSpeedMps, v.patch.estimators.associate]), [[0, false], [6, false], [0, true], [6, true], [6, true]]);
  // Only 'check' has the cross-check, pinned to the default settings.
  assert.deepEqual(VARIANTS.map((v) => v.patch.estimators.localCheck ?? null), [null, null, null, null, DEFAULTS.estimators.localCheck]);
  // Recorded with the gate off and the old never-gate rule: the A/B still runs every
  // variant with gate 9.21 and authorityRecover 3.
  const recs = [1, 2].map((seed) => ({ name: `s${seed}`, rec: recordSim({ patch: { seed, estimators: { gateChi2: 0, authorityRecover: 0 } }, ms: 8000 }).recording }));
  const res = runAB(recs);
  assert.equal(res.length, 2);
  for (const f of res) {
    assert.equal(f.withAlts, 0, 'a sim recording has no alts');
    for (const v of VARIANTS) assert.ok(f.rows[v.key]['kf-arrival'].gated > 0, `${v.key}: the gate is on`);
    for (const id of ['naive', 'interp']) {
      for (const v of VARIANTS) assert.equal(f.rows[v.key][id].rmse, f.rows.persist[id].rmse, `${id} unaffected by ${v.key}`);
    }
    // No alts in the file: association can't change anything.
    for (const id of ESTIMATOR_IDS) {
      assert.equal(f.rows.assoc[id].rmse, f.rows.persist[id].rmse, `${id}: assoc = persist without alts`);
      assert.equal(f.rows.both[id].rmse, f.rows.speed[id].rmse, `${id}: both = speed without alts`);
      assert.equal(f.rows.both[id].associated, 0);
    }
    // The first four really run with the cross-check off (the default is on): on a
    // recording, rows of 'both' are those of DEFAULTS with localCheck null.
    const want = replayRecording(f.rec, { estimators: { gateChi2: 9.21, authorityRecover: 3, maxSpeedMps: 6, associate: true, localCheck: null } }, { warmupMs: 2000 });
    for (const r of want) assert.equal(f.rows.both[r.id].rmse, r.rmse, `both = no cross-check (${r.id})`);
  }
  const p = pairedCount(res, 'rewind', 'both', 'persist');
  assert.equal(p.better + p.same + p.worse, 2);
});
