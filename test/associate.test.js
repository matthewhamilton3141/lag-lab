// Data association (contract: DEFAULTS.estimators.associate, Measurement.alts): a GPU
// frame carries its other detections. When the GPU's top pick fails the gate, the Kalman
// filters may update with the runner-up nearest to where they expected the ball. But the
// runner-ups never speak for the authority: the streak, the anchor, reachability and any
// recovery follow the top pick (the primary) alone, as if there were no alts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEstimator } from '../src/sim/estimators/index.js';
import { makeRng } from '../src/sim/rng.js';
import { replayRecording, countWithAlts } from '../src/sim/replay.js';
import { DEFAULTS } from '../src/contracts.js';

const KF = ['rewind', 'kf-arrival'];
const OLD = { estimators: { maxSpeedMps: 0, associate: false } };

// A filter that has been sitting on (1, 1) for 2 s (fast + slow readings every 100 ms).
function settle(e, n = 20) {
  for (let i = 0; i < n; i++) {
    const t = 100 * i;
    e.onMeasurement({ id: 2 * i + 1, sensor: 'fast', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.3 }, t);
    e.onMeasurement({ id: 2 * i + 2, sensor: 'slow', tCapture: t, tArrive: t, x: 1, y: 1, sigma: 0.05 }, t);
  }
  return { id: 2 * n + 1, t: 100 * n };
}
// ...then the GPU goes quiet for 1 s while the local detector stays on (1, 1). The filter
// is sure of (1, 1); its anchor (last accepted GPU reading) is (1, 1) at t - 100.
function drifted(e) {
  let { id: n, t } = settle(e);
  for (let i = 0; i < 10; i++) e.onMeasurement(local(n++, t + 100 * i, 1), t + 100 * i);
  return { id: n, t: t + 1000 };
}
const gpu = (id, t, x, y = 1, alts) => ({ id, sensor: 'slow', tCapture: t, tArrive: t, x, y, sigma: 0.05, ...(alts ? { alts } : {}) });
const local = (id, t, x, y = 1) => ({ id, sensor: 'fast', tCapture: t, tArrive: t, x, y, sigma: 0.3 });
const alt = (x, y, score) => ({ x, y, score });

test('association: when the top pick is gated, the alt that matches the prediction updates the filter (the reading still counts as gated)', () => {
  for (const id of KF) {
    const e = createEstimator(id);
    const plain = createEstimator(id);
    let { id: n, t } = settle(e);
    settle(plain);
    // Top pick: a pale ball at (5, 1). Second: clutter at (8, 8). Third: the ball.
    e.onMeasurement(gpu(n, t, 5, 1, [alt(8, 8, 0.3), alt(1.02, 1, 0.2)]), t);
    plain.onMeasurement(gpu(n, t, 1.02, 1), t);
    const st = e.stats();
    assert.equal(st.associated, 1, `${id}: one association`);
    // Its primary was rejected, so the reading is gated even though an alt was used.
    assert.equal(st.gated, 1, `${id}: the primary was gated`);
    // And the authority bookkeeping judged the primary: 4 m in 100 ms is a teleport.
    assert.equal(st.implausible, 1, `${id}: the primary (not the alt) was checked for reachability`);
    assert.equal(st.recoveries, 0, `${id}`);
    // The filter state is exactly as if the GPU had said (1.02, 1) in the first place.
    assert.deepEqual(e.estimate(t + 50), plain.estimate(t + 50), `${id}: updated with the alt`);
  }
});

test('association: among alts the nearest by d2 wins, whatever the score order; a primary that passes always wins', () => {
  for (const id of KF) {
    // Primary gated (4 m off): both alts pass the gate, the lower-scored one is nearer.
    const near = createEstimator(id);
    const plain = createEstimator(id);
    let { id: n, t } = settle(near);
    settle(plain);
    near.onMeasurement(gpu(n, t, 5, 1, [alt(1.1, 1, 0.3), alt(1.01, 1, 0.2)]), t);
    plain.onMeasurement(gpu(n, t, 1.01, 1), t);
    assert.equal(near.stats().associated, 1, `${id}`);
    assert.deepEqual(near.estimate(t), plain.estimate(t), `${id}: used (1.01, 1), not the higher-scored (1.1, 1)`);
    // Primary passes the gate: it is used even though an alt is nearer. Nothing is
    // associated, nothing gated.
    const prim = createEstimator(id);
    const primPlain = createEstimator(id);
    ({ id: n, t } = settle(prim));
    settle(primPlain);
    prim.onMeasurement(gpu(n, t, 1.05, 1, [alt(1.01, 1, 0.3), alt(4, 4, 0.2)]), t);
    primPlain.onMeasurement(gpu(n, t, 1.05, 1), t);
    assert.equal(prim.stats().associated, 0, `${id}: primary used`);
    assert.equal(prim.stats().gated, 0, `${id}`);
    assert.deepEqual(prim.estimate(t), primPlain.estimate(t), `${id}: updated with the primary (1.05, 1), not the nearer alt`);
  }
});

test('association: a filter that is not started yet starts from the primary', () => {
  for (const id of KF) {
    const e = createEstimator(id);
    e.onMeasurement(gpu(1, 0, 3, 4, [alt(7, 7, 0.3)]), 0);
    const est = e.estimate(0);
    assert.deepEqual([est.x, est.y], [3, 4], `${id}`);
    assert.equal(e.stats().associated, 0, `${id}`);
  }
});

test('association: recovery only ever resets onto the primary; an unreachable primary is implausible even with a reachable alt', () => {
  for (const id of KF) {
    // Every GPU frame: top pick 14 m away (unreachable in ~1 s), then the ball at
    // x = 5.0, 5.1, 5.2 (reachable), then clutter at (1, 3.5). None passes the gate.
    // The reachable ball alt can't stand in for the teleporting primary.
    const e = createEstimator(id);
    let { id: n, t } = drifted(e);
    [5, 5.1, 5.2].forEach((x, i) => {
      const tt = t + 100 * i;
      e.onMeasurement(gpu(n++, tt, 15, 1, [alt(x, 1, 0.3), alt(1, 3.5, 0.12)]), tt);
    });
    let st = e.stats();
    assert.equal(st.gated, 3, `${id}: all three frames gated`);
    assert.equal(st.implausible, 3, `${id}: the primary is a teleport every time, whatever the alts`);
    assert.equal(st.recoveries, 0, `${id}: so no streak builds up`);
    assert.equal(st.associated, 0, `${id}: and no alt passed the gate`);
    let est = e.estimate(t + 200);
    assert.ok(Math.hypot(est.x - 1, est.y - 1) < 0.05, `${id}: still where it was (${est.x}, ${est.y})`);

    // Swap them: the ball is the primary, the teleport and the clutter are alts. Now the
    // streak counts and the reset lands on the primary.
    const f = createEstimator(id);
    ({ id: n, t } = drifted(f));
    [5, 5.1, 5.2].forEach((x, i) => {
      const tt = t + 100 * i;
      f.onMeasurement(gpu(n++, tt, x, 1, [alt(15, 1, 0.3), alt(1, 3.5, 0.12)]), tt);
    });
    st = f.stats();
    assert.equal(st.gated, 3, `${id} swapped: all three gated`);
    assert.equal(st.implausible, 0, `${id} swapped: the primary was reachable each time`);
    assert.equal(st.recoveries, 1, `${id} swapped: recovered`);
    assert.equal(st.associated, 0, `${id} swapped: onto the primary, not an alt`);
    est = f.estimate(t + 200);
    assert.ok(Math.abs(est.x - 5.2) < 1e-9 && Math.abs(est.y - 1) < 1e-9, `${id} swapped: onto the primary (${est.x}, ${est.y})`);
    assert.ok(Math.abs(est.vx - 1) < 1e-9 && Math.abs(est.vy) < 1e-9, `${id} swapped: velocity from the last two primaries`);
  }
});

// The failure the revised rule exists for (found on data/recordings/alts/estimate-zigzag-s1):
// the local detector has dragged the filter onto a dark square, and every GPU frame has a
// low-scored junk detection right next to it, while the GPU's top pick is steadily on the
// real ball 2-4 m away (and reachable). If the accepted junk alt counted as "the GPU agrees",
// the streak would reset every frame and the filter would sit on the junk forever. The
// primary alone drives the streak, so it must recover within authorityRecover frames.
test('association: a drifted filter next to a junk alt every frame still recovers onto the primary within authorityRecover frames', () => {
  for (const id of KF) {
    for (const recover of [2, 3, 4]) {
      const e = createEstimator(id, { estimators: { authorityRecover: recover } });
      let { id: n, t } = drifted(e);
      const ballX = (i) => 3 + 0.1 * i; // 2-3 m from the filter, moving at 1 m/s
      let frames = 0;
      for (let i = 0; i < 10 && e.stats().recoveries === 0; i++) {
        const tt = t + 100 * i;
        // The local detector is still on the dark square.
        e.onMeasurement(local(n++, tt - 50, 1), tt - 50);
        e.onMeasurement(gpu(n++, tt, ballX(i), 1, [alt(1.02, 1.01, 0.11)]), tt);
        frames++;
      }
      const st = e.stats();
      assert.equal(st.recoveries, 1, `${id} recover ${recover}: recovered (${JSON.stringify(st)})`);
      assert.equal(frames, recover, `${id} recover ${recover}: on frame ${frames}`);
      assert.equal(st.implausible, 0, `${id} recover ${recover}: the ball was reachable`);
      // Every frame but the last used the junk alt; the reset overrides the last one's.
      assert.equal(st.associated, recover - 1, `${id} recover ${recover}: junk alt used, then overridden`);
      const tLast = t + 100 * (frames - 1);
      const est = e.estimate(tLast);
      assert.ok(Math.abs(est.x - ballX(frames - 1)) < 1e-9 && Math.abs(est.y - 1) < 1e-9, `${id} recover ${recover}: on the ball (${est.x}, ${est.y})`);
      // And it stays there: the next frames' primaries pass the gate, the junk is ignored.
      for (let i = frames; i < frames + 5; i++) {
        const tt = t + 100 * i;
        e.onMeasurement(gpu(n++, tt, ballX(i), 1, [alt(1.02, 1.01, 0.11)]), tt);
      }
      const after = e.stats();
      assert.equal(after.gated, st.gated, `${id} recover ${recover}: nothing gated after the recovery`);
      assert.equal(after.associated, st.associated, `${id} recover ${recover}: junk alt not used once on the ball`);
      const end = e.estimate(t + 100 * (frames + 4));
      assert.ok(Math.abs(end.x - ballX(frames + 4)) < 0.05, `${id} recover ${recover}: following the ball (${end.x})`);
    }
  }
});

// The same failure on the live recording it was found on. The earlier rule (any accepted
// candidate resets the streak, recovery onto the first reachable candidate) gave rewind
// an rmse of 2.19 m here; the revised one about 0.21 m with 0.44 s more than 1 m off.
test('association: live recording estimate-zigzag-s1 replays with rewind on the ball (regression)', () => {
  const rec = JSON.parse(readFileSync(new URL('../data/recordings/alts/estimate-zigzag-s1.json', import.meta.url), 'utf8'));
  assert.ok(countWithAlts(rec) > 0, 'the recording carries alts, so association is exercised');
  const patch = { estimators: { gateChi2: 9.21, authorityRecover: 3, maxSpeedMps: 6, associate: true } };
  const r = replayRecording(rec, patch).find((row) => row.id === 'rewind');
  assert.ok(r.rmse < 0.30, `rewind rmse ${r.rmse.toFixed(3)} m`);
  assert.ok(r.msOver1m < 1000, `rewind ${r.msOver1m} ms more than 1 m off`);
});

test('association off (and the three simple estimators always) ignore alts', () => {
  const run = (id, cfg, withAlts) => {
    const e = createEstimator(id, cfg);
    const rng = makeRng(5);
    for (let i = 0; i < 60; i++) {
      const t = 50 * i;
      const x = 1 + 0.002 * t + 0.05 * rng.normal(), y = 2 + 0.05 * rng.normal();
      // Every 4th GPU answer is a decoy 3 m off, with the ball as an alt.
      const decoy = i % 4 === 3;
      const m = gpu(i + 1, t, decoy ? x + 3 : x, y);
      if (withAlts) m.alts = [alt(x, y, 0.3), alt(x - 2, y + 2, 0.1)];
      e.onMeasurement({ ...m, tArrive: t + 30 }, t + 30);
    }
    return { est: e.estimate(3200), st: e.stats() };
  };
  for (const id of KF) {
    const off = { estimators: { associate: false } };
    assert.deepEqual(run(id, off, true), run(id, off, false), `${id}: associate false`);
    assert.ok(run(id, {}, true).st.associated > 0, `${id}: (on, the same stream does associate)`);
  }
  for (const id of ['naive', 'interp', 'extrap']) {
    assert.deepEqual(run(id, {}, true), run(id, {}, false), `${id}: never looks at alts`);
  }
});

// --- the bad case from the live runs ---------------------------------------------------
// The ball rolls along y = 6 at 2 m/s. The local detector (30 Hz, 40 ms late, sigma 0.3)
// sees it fine. The GPU (10 Hz, 220 ms late, so rewind has to replay) is right, until for
// SIX frames in a row its top pick is a pale ball sitting 4 m away; the real ball is still
// its second guess (alts[0]). That is what the GPU detector did on the live runs.
const ballAt = (t) => ({ x: 2 + 0.002 * t, y: 6 });
const STREAK = [3000, 3600]; // capture times of the six bad GPU frames: [from, to)

function badCase() {
  const rng = makeRng(42);
  const ms = [];
  let id = 0;
  let pale = null;
  for (let t = 10; t <= 6000; t += 10) {
    const b = ballAt(t);
    if (t % 30 === 0) {
      ms.push({ id: ++id, sensor: 'fast', tCapture: t, tArrive: t + 40, x: b.x + 0.3 * rng.normal(), y: b.y + 0.3 * rng.normal(), sigma: 0.3 });
    }
    if (t % 100 === 0) {
      const ball = { x: b.x + 0.05 * rng.normal(), y: b.y + 0.05 * rng.normal() };
      const m = { id: ++id, sensor: 'slow', tCapture: t, tArrive: t + 220, x: ball.x, y: ball.y, sigma: 0.05 };
      if (t >= STREAK[0] && t < STREAK[1]) {
        pale ??= { x: b.x + 1, y: b.y - 3.9 }; // ~4 m away, standing still
        m.x = pale.x + 0.05 * rng.normal();
        m.y = pale.y + 0.05 * rng.normal();
        m.alts = [{ x: ball.x, y: ball.y, score: 0.25 }];
      }
      ms.push(m);
    }
  }
  return ms.sort((a, b) => a.tArrive - b.tArrive || a.id - b.id);
}

test('bad case: a 6-frame GPU streak on a pale ball 4 m away. The speed limit holds on (association helps it); the old rules jump to it', (t) => {
  const ms = badCase();
  assert.equal(ms.filter((m) => m.alts).length, 6);
  const run = (id, cfg) => {
    const e = createEstimator(id, cfg);
    let worst = 0;
    for (const m of ms) {
      e.onMeasurement(m, m.tArrive);
      // Error at every arrival from the streak's start until 1.5 s after it.
      if (m.tArrive < STREAK[0] || m.tArrive > STREAK[1] + 1500) continue;
      const est = e.estimate(m.tArrive), b = ballAt(m.tArrive);
      worst = Math.max(worst, Math.hypot(est.x - b.x, est.y - b.y));
    }
    return { worst, st: e.stats() };
  };
  for (const id of KF) {
    const old = run(id, OLD);
    const both = run(id, {});
    const speedOnly = run(id, { estimators: { associate: false } });
    const assocOnly = run(id, { estimators: { maxSpeedMps: 0 } });
    t.diagnostic(`${id} worst error, m: old ${old.worst.toFixed(2)}, both ${both.worst.toFixed(2)}, speed only ${speedOnly.worst.toFixed(2)}, association only ${assocOnly.worst.toFixed(2)}`);
    // Old rules: three gated, then the persistence rule gives in and resets onto the pale
    // ball, which it then believes until the real ball wins it back.
    assert.ok(old.worst > 3, `${id} old: worst ${old.worst.toFixed(2)} m`);
    assert.ok(old.st.recoveries >= 2, `${id} old: onto the decoy and back (${old.st.recoveries})`);
    // The speed limit is what stops this: the pale ball is 4 m from the last GPU reading
    // the filter agreed with, 100 ms later, so every one of the six is a teleport and no
    // streak builds up. That holds with or without association.
    for (const [name, r] of [['both', both], ['speed only', speedOnly]]) {
      assert.ok(r.worst < 0.8, `${id} ${name}: worst ${r.worst.toFixed(2)} m`);
      assert.equal(r.st.recoveries, 0, `${id} ${name}: never reset onto the decoy`);
      assert.equal(r.st.implausible, 6, `${id} ${name}: all six primaries were teleports`);
    }
    // With association on, the ball (alts[0]) also updates the filter in all six frames,
    // so it keeps tracking through the streak instead of coasting: at least as close.
    assert.equal(both.st.associated, 6, `${id}: the ball (alts[0]) used in all six frames`);
    assert.ok(both.worst <= speedOnly.worst, `${id}: association doesn't hurt (${both.worst.toFixed(3)} vs ${speedOnly.worst.toFixed(3)})`);
    // Association alone does NOT stop it, by design: alts never vouch for the authority,
    // so with no speed limit the pale-ball primary is a reachable, gated authority reading
    // three times in a row and wins by persistence, exactly like the old rule. (The ball
    // alt updates the filter on the first two frames; the reset on the third overrides it.)
    // Letting an accepted alt reset the streak would have saved this case but locks a
    // drifted filter onto junk alts on the live recordings (see the zigzag tests above).
    assert.ok(assocOnly.worst > 3, `${id} association only: worst ${assocOnly.worst.toFixed(2)} m`);
    assert.equal(assocOnly.st.recoveries, old.st.recoveries, `${id} association only: onto the decoy and back, like the old rule`);
    assert.equal(assocOnly.st.associated, 2, `${id} association only: the ball alt used until the reset`);
  }
  assert.ok(DEFAULTS.estimators.associate && DEFAULTS.estimators.maxSpeedMps > 0, 'both are on by default');
});

test('association: alts with junk coordinates (infinite d2) are ignored, not a crash', () => {
  for (const id of KF) {
    const e = createEstimator(id);
    const plain = createEstimator(id);
    const { id: n, t } = settle(e);
    settle(plain);
    // A gated primary 10 m away whose only alt is absurdly far: d2 overflows to Infinity.
    e.onMeasurement(gpu(n, t, 11, 1, [alt(1e200, 0, 0.2)]), t);
    plain.onMeasurement(gpu(n, t, 11, 1), t);
    assert.equal(e.stats().associated, 0, `${id}`);
    assert.deepEqual(e.estimate(t + 50), plain.estimate(t + 50), `${id}: as if there were no alt`);
  }
});
