// Alts: the GPU's runner-up detections, carried from the remote answer into the world,
// the estimators and recordings (Measurement.alts, estimators.associate, live.altMinScore
// and live.maxAlts in contracts.js). These tests cover the plumbing only; which candidate
// a filter picks is tested with the estimators.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorld, cleanAlts } from '../src/sim/world.js';
import { createRecorder, RECORDING_VERSION } from '../src/sim/recording.js';
import { replaySeries, replayRecording, recordingMeasurements, countWithAlts } from '../src/sim/replay.js';
import { ESTIMATOR_IDS, DEFAULTS } from '../src/contracts.js';
import { FRAME, LIVE_DEFAULTS } from '../src/live/protocol.js';
import { createRemoteClient, pickAlts } from '../src/live/remoteClient.js';
import { createLiveDriver } from '../src/live/driver.js';
import { renderFrame, sceneLayout } from '../src/live/scene.js';
import { createDecoyer, findPaleBalls, detectDarkestBall } from '../scripts/mock-remote.mjs';

const PX = FRAME.pxPerM;
const tick = () => new Promise((r) => setImmediate(r));

function fakeFetch() {
  const calls = [];
  const fn = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    calls.push({ url: u, init, resolve, reject, id: Number(u.searchParams.get('id')), t: Number(u.searchParams.get('t')) });
  });
  const reply = (call, body, status = 200) => call.resolve({ ok: status < 300, status, json: async () => body });
  return { fn, calls, reply };
}

// ------------------------------------------------------------------ world.inject

test('inject: alts are copied, cleaned, delivered and shown; no alts = no key', () => {
  const w = createWorld({ sensors: { fast: { enabled: false }, slow: { source: 'live' } } });
  w.advance(500);
  const delivered = [];
  w.tap({ onDeliver: (m) => delivered.push(m) });
  const alts = [{ x: 3, y: 4, score: 0.4, w: 1 }, { x: NaN, y: 1, score: 0.3 }, { x: 1, y: 1 }, null, { x: 7, y: 8, score: 0.2 }];
  w.inject({ sensor: 'slow', tCapture: 400, x: 5, y: 5, sigma: 0.05, alts });
  w.inject({ sensor: 'slow', tCapture: 410, x: 5, y: 5, sigma: 0.05 });
  w.inject({ sensor: 'slow', tCapture: 420, x: 5, y: 5, sigma: 0.05, alts: [{ x: 1, y: Infinity, score: 1 }] });
  alts[0].x = 99; // the caller changing its array later must not reach the world
  w.step();
  const recent = w.view().recent;
  assert.equal(recent.length, 3);
  assert.deepEqual(recent[0].alts, [{ x: 3, y: 4, score: 0.4 }, { x: 7, y: 8, score: 0.2 }], 'bad entries dropped, extra fields dropped, order kept');
  assert.equal('alts' in recent[1], false, 'no alts given: no key');
  assert.equal('alts' in recent[2], false, 'only bad alts: no key');
  assert.deepEqual(delivered[0].alts, recent[0].alts, 'tap sees them too');
  // view() hands out copies: changing one doesn't change the next view.
  recent[0].alts[0].x = -1;
  delivered[0].alts.push({ x: 0, y: 0, score: 0 });
  assert.equal(w.view().recent[0].alts[0].x, 3);
  assert.equal(w.view().recent[0].alts.length, 2);
  // alts that isn't an array is malformed, like a non-numeric x.
  assert.throws(() => w.inject({ sensor: 'slow', tCapture: 500, x: 1, y: 1, alts: { x: 1, y: 1, score: 1 } }), /alts/);
  assert.throws(() => w.inject({ sensor: 'slow', tCapture: 500, x: 1, y: 1, alts: 'nope' }), /alts/);
  w.inject({ sensor: 'slow', tCapture: 500, x: 1, y: 1, alts: null }); // null = none, fine
  assert.deepEqual(cleanAlts(undefined), []);
});

test('sim sensors never set alts', () => {
  const w = createWorld({ seed: 4 });
  w.advance(3000);
  assert.ok(w.view().recent.length > 10);
  for (const m of w.view().recent) assert.equal('alts' in m, false);
});

// ------------------------------------------------------------------ recordings

function recordWorld(drive, ms = 3000) {
  const w = createWorld({ sensors: { fast: { enabled: false }, slow: { source: 'live' } } });
  const rec = createRecorder(w);
  for (let i = 0; i < ms / 10; i++) { drive(w); w.step(); }
  rec.stop();
  return JSON.parse(JSON.stringify(rec.result({ configPatch: { sensors: { fast: { enabled: false }, slow: { source: 'live' } } } })));
}

test('recording v2: alts kept (rounded like x/y), v1 fields unchanged, round-trips through replay', () => {
  const rec = recordWorld((w) => {
    const p = w.peek();
    if (p.t % 100 !== 0 || p.t === 0) return;
    const alts = p.t % 200 === 0 ? [{ x: p.truth.x + 0.123456789, y: p.truth.y, score: 0.333333333 }] : undefined;
    w.inject({ sensor: 'slow', tCapture: p.t, x: p.truth.x, y: p.truth.y, sigma: 0.05, alts });
  });
  assert.equal(rec.version, 2);
  assert.equal(RECORDING_VERSION, 2);
  const withAlts = rec.measurements.filter((m) => m.alts);
  const without = rec.measurements.filter((m) => !m.alts);
  assert.ok(withAlts.length > 10 && without.length > 10, `${withAlts.length} with, ${without.length} without`);
  for (const m of without) assert.deepEqual(Object.keys(m).sort(), ['id', 'sensor', 'sigma', 'tArrive', 'tCapture', 'x', 'y'], 'exactly the version-1 fields');
  for (const m of withAlts) {
    assert.deepEqual(Object.keys(m).sort(), ['alts', 'id', 'sensor', 'sigma', 'tArrive', 'tCapture', 'x', 'y']);
    assert.equal(m.alts.length, 1);
    assert.equal(m.alts[0].score, 0.3333);
    assert.equal(Math.round(m.alts[0].x * 1e4) / 1e4, m.alts[0].x);
    assert.ok(Math.abs(m.alts[0].x - m.x - 0.1235) < 2e-4);
  }
  // Replay hands the alts to the estimators as copies; the recording is left alone.
  const ms = recordingMeasurements(rec);
  assert.equal(countWithAlts(rec), withAlts.length);
  assert.deepEqual(ms.filter((m) => m.alts).map((m) => m.alts), withAlts.map((m) => m.alts));
  ms.find((m) => m.alts).alts[0].x = -5;
  assert.notEqual(rec.measurements.find((m) => m.alts).alts[0].x, -5);
  const rows = replayRecording(rec, {}, { warmupMs: 500 });
  for (const r of rows) {
    assert.ok(Number.isFinite(r.rmse), r.id);
    assert.equal(typeof r.implausible, 'number');
    assert.equal(typeof r.associated, 'number');
  }
});

test('recordings: version 1 still replays, identically to the same data as version 2; newer throws', () => {
  // A sim-only run: no alts anywhere, so its v2 file is a v1 file with a new number.
  const patch = { seed: 5, target: { motion: 'zigzag' } };
  const w = createWorld(patch);
  const r = createRecorder(w);
  w.advance(8000);
  const v2 = JSON.parse(JSON.stringify(r.result({ configPatch: patch })));
  assert.equal(v2.version, 2);
  assert.equal(countWithAlts(v2), 0);
  const v1 = { ...structuredClone(v2), version: 1 };
  const unversioned = { ...structuredClone(v2) };
  delete unversioned.version;
  const a = replaySeries(v1), b = replaySeries(v2), c = replaySeries(unversioned);
  for (const id of ESTIMATOR_IDS) {
    assert.deepEqual(a.err[id], b.err[id], id);
    assert.deepEqual(a.stats[id], b.stats[id], id);
    assert.deepEqual(c.err[id], b.err[id], id);
  }
  assert.throws(() => replaySeries({ ...v2, version: 3 }), /newer/);
  // Bad alts in a hand-edited file are dropped like inject drops them.
  const hand = structuredClone(v2);
  hand.measurements[0].alts = [{ x: 'x', y: 1, score: 1 }];
  hand.measurements[1].alts = [{ x: 1, y: 2, score: 0.5 }, { x: 1 }];
  const hm = recordingMeasurements(hand);
  assert.equal('alts' in hm[0], false);
  assert.deepEqual(hm[1].alts, [{ x: 1, y: 2, score: 0.5 }]);
});

// ------------------------------------------------------------------ remote client + driver

test('pickAlts: after the best, score >= altMinScore, best first, at most maxAlts', () => {
  const dets = [0.9, 0.5, 0.3, 0.1, 0.09, 0.2].map((score, i) => ({ x: i, y: i, score, w: 1, label: 'b' }))
    .sort((a, b) => b.score - a.score);
  assert.deepEqual(pickAlts(dets, { altMinScore: 0.1, maxAlts: 5 }).map((a) => a.score), [0.5, 0.3, 0.2, 0.1]);
  assert.deepEqual(pickAlts(dets, { altMinScore: 0.1, maxAlts: 2 }).map((a) => a.score), [0.5, 0.3]);
  assert.deepEqual(pickAlts(dets, { altMinScore: 0.25, maxAlts: 5 }).map((a) => a.score), [0.5, 0.3]);
  assert.deepEqual(pickAlts(dets, { altMinScore: 0.1, maxAlts: 0 }), []);
  assert.deepEqual(Object.keys(pickAlts(dets, {})[0]).sort(), ['score', 'x', 'y'], 'only x, y, score');
  assert.equal(pickAlts(dets, {}).length, 4, 'defaults from DEFAULTS.live');
  assert.equal(DEFAULTS.live.altMinScore, 0.1);
});

test('remote client: alts from the answer, in meters; a miss has none', async () => {
  const ff = fakeFetch();
  const live = { ...LIVE_DEFAULTS, url: 'http://box:1', maxInFlight: 4 }; // no altMinScore: the contract's 0.10
  const c = createRemoteClient({ getConfig: () => live, fetchImpl: ff.fn, nowMs: () => 0 });
  const p1 = c.send({ id: 1, tCapture: 100, png: Uint8Array.of(1) });
  const p2 = c.send({ id: 2, tCapture: 200, png: Uint8Array.of(1) });
  await tick(); await tick();
  ff.reply(ff.calls.find((x) => x.id === 1), { id: 1, dets: [
    { cx: 64, cy: 32, score: 0.2 }, { cx: 320, cy: 192, score: 0.6 }, { cx: 32, cy: 32, score: 0.05 }, { cx: 96, cy: 64, score: 0.12 },
  ] });
  ff.reply(ff.calls.find((x) => x.id === 2), { id: 2, dets: [{ cx: 64, cy: 32, score: 0.14 }, { cx: 32, cy: 32, score: 0.13 }] });
  const r1 = await p1, r2 = await p2;
  assert.deepEqual([r1.det.x, r1.det.y], [10, 6]);
  assert.deepEqual(r1.alts, [{ x: 2, y: 1, score: 0.2 }, { x: 3, y: 2, score: 0.12 }]);
  assert.equal(r2.det, null, 'best below minScore 0.15: a miss');
  assert.deepEqual(r2.alts, [], 'and a miss carries no alts');
  assert.equal(c.stats().withAlts, 1);
});

function remoteWorld(live = {}) {
  return createWorld({ sensors: { fast: { enabled: false }, slow: { source: 'live', rateHz: 10 } }, live });
}

async function driveOneAnswer(world, dets) {
  const ff = fakeFetch();
  const driver = createLiveDriver({
    world, fetchImpl: ff.fn, nowMs: () => 0, encodePng: async () => Uint8Array.of(1),
    renderFrame: () => ({ width: FRAME.width, height: FRAME.height, data: new Uint8Array(0) }),
  });
  for (let i = 0; i < 10; i++) { world.step(); driver.tick(); }
  await tick(); await tick();
  const call = ff.calls[0];
  ff.reply(call, { id: call.id, t: call.t, dets });
  await tick(); await tick();
  world.step(); driver.tick();
  const got = world.view().recent.filter((m) => m.sensor === 'slow');
  const stats = driver.stats();
  driver.stop();
  return { got, stats, tCapture: call.t };
}

const DETS = [
  { cx: 5 * PX, cy: 5 * PX, score: 0.4 },     // a pale ball the GPU likes best
  { cx: 3 * PX, cy: 2 * PX, score: 0.25 },    // the real ball, second
  { cx: 8 * PX, cy: 1 * PX, score: 0.11 },
  { cx: 9 * PX, cy: 9 * PX, score: 0.08 },    // below altMinScore 0.10
  { cx: 1 * PX, cy: 9 * PX, score: 0.105 },
];

test('driver: the remote measurement carries alts per live.altMinScore / live.maxAlts', async () => {
  const a = await driveOneAnswer(remoteWorld(), DETS);
  assert.equal(a.got.length, 1);
  assert.equal(a.got[0].tCapture, a.tCapture);
  assert.deepEqual([a.got[0].x, a.got[0].y, a.got[0].sigma], [5, 5, DEFAULTS.live.remoteSigmaM], 'the best det is the primary');
  assert.deepEqual(a.got[0].alts, [{ x: 3, y: 2, score: 0.25 }, { x: 8, y: 1, score: 0.11 }, { x: 1, y: 9, score: 0.105 }]);
  assert.equal(a.stats.remote.withAlts, 1);

  const b = await driveOneAnswer(remoteWorld({ maxAlts: 1, altMinScore: 0.2 }), DETS);
  assert.deepEqual(b.got[0].alts, [{ x: 3, y: 2, score: 0.25 }]);

  const c = await driveOneAnswer(remoteWorld({ maxAlts: 0 }), DETS);
  assert.equal('alts' in c.got[0], false, 'maxAlts 0: no alts key at all');

  const d = await driveOneAnswer(remoteWorld(), [{ cx: 5 * PX, cy: 5 * PX, score: 0.9 }]);
  assert.equal('alts' in d.got[0], false, 'a lone det: no alts key');

  const miss = await driveOneAnswer(remoteWorld(), [{ cx: 5 * PX, cy: 5 * PX, score: 0.12 }, { cx: 3 * PX, cy: 2 * PX, score: 0.11 }]);
  assert.equal(miss.got.length, 0, 'best below minScore: nothing is sent, alts included');
});

// ------------------------------------------------------------------ mock remote decoys

test('mock remote: findPaleBalls finds the scene\'s pale balls from the pixels', () => {
  for (const seed of [1, 2, 3]) {
    const f = renderFrame({ seed, t: 30, x: 10.3, y: 6.2 });
    const found = findPaleBalls(f).map((b) => ({ x: b.cx / PX, y: b.cy / PX }));
    const want = sceneLayout(seed).distractors.filter((d) => d.kind === 'pale');
    assert.equal(found.length, want.length, `seed ${seed}`);
    for (const p of want) assert.ok(found.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 0.15), `seed ${seed}: pale ball at ${p.x},${p.y}`);
  }
});

test('mock remote decoys: streaks of 1-6 frames, top det a pale ball, the real ball second', () => {
  const seed = 1;
  const pales = sceneLayout(seed).distractors.filter((d) => d.kind === 'pale');
  const ball = { x: 10.3, y: 6.2 };
  const dec = createDecoyer({ rate: 0.3, seed: 9 });
  const flags = [];
  for (let i = 0; i < 400; i++) {
    const f = renderFrame({ seed, t: i * 100, x: ball.x, y: ball.y });
    const dets = detectDarkestBall(f);
    const out = dec.apply(f, dets);
    flags.push(out.decoy);
    if (!out.decoy) { assert.deepEqual(out.dets, dets, 'outside a streak the answer is untouched'); continue; }
    const [top, second] = out.dets;
    assert.ok(pales.some((p) => Math.hypot(top.cx / PX - p.x, top.cy / PX - p.y) < 0.15), 'top det is a pale ball');
    assert.ok(Math.hypot(second.cx / PX - ball.x, second.cy / PX - ball.y) < 0.05, 'second is the real ball');
    assert.ok(top.score > second.score && second.score >= DEFAULTS.live.altMinScore && top.score >= DEFAULTS.live.minScore);
  }
  // Runs of decoy frames: never longer than 6 (two streaks can touch, so check the counter too).
  const runs = [];
  let n = 0;
  for (const d of flags) { if (d) n++; else if (n) { runs.push(n); n = 0; } }
  if (n) runs.push(n);
  assert.ok(dec.counts.streaks > 20, `${dec.counts.streaks} streaks`);
  assert.equal(dec.counts.decoyFrames, flags.filter(Boolean).length);
  const mean = dec.counts.decoyFrames / dec.counts.streaks;
  assert.ok(mean > 2.5 && mean < 4.5, `mean streak ${mean} frames (uniform 1-6 is 3.5)`);
  assert.ok(runs.some((r) => r >= 4), 'long streaks happen');
  // Off: nothing changes.
  const off = createDecoyer({ rate: 0 });
  const f = renderFrame({ seed, t: 0, x: ball.x, y: ball.y });
  const dets = detectDarkestBall(f);
  assert.deepEqual(off.apply(f, dets), { dets, decoy: false });
});

test('mock remote decoys: a streak stays on one pale ball while the target rolls over another', () => {
  // When the target covers a pale ball, that ball drops out of findPaleBalls. Picking "the
  // k-th pale ball" per frame would then jump to a different one mid-streak (a teleport the
  // real GPU's streaks never show). The decoy must stay put, or skip the frame.
  const seed = 1;
  const pales = sceneLayout(seed).distractors.filter((d) => d.kind === 'pale');
  const far = { x: 10.3, y: 6.2 };
  const dec = createDecoyer({ rate: 1, seed: 7 });
  let streak = -1, first = null, coveredOther = 0, coveredOwn = 0;
  for (let i = 0; i < 400; i++) {
    // Every other frame the target sits right on one of the pale balls, in turn.
    const ball = i % 2 ? pales[(i >> 1) % pales.length] : far;
    const f = renderFrame({ seed, t: i * 100, x: ball.x, y: ball.y });
    const dets = detectDarkestBall(f);
    const out = dec.apply(f, dets);
    if (dec.counts.streaks !== streak) { streak = dec.counts.streaks; first = null; }
    if (!out.decoy) {
      if (first && ball !== far && Math.hypot(ball.x - first.x, ball.y - first.y) < 0.15) coveredOwn++;
      continue;
    }
    const top = { x: out.dets[0].cx / PX, y: out.dets[0].cy / PX };
    if (!first) { first = top; continue; }
    assert.ok(Math.hypot(top.x - first.x, top.y - first.y) < 0.15,
      `frame ${i}: decoy moved from (${first.x.toFixed(2)}, ${first.y.toFixed(2)}) to (${top.x.toFixed(2)}, ${top.y.toFixed(2)}) inside one streak`);
    if (ball !== far) coveredOther++;
  }
  assert.ok(coveredOther > 20, `the target covered another pale ball mid-streak ${coveredOther} times`);
  assert.ok(coveredOwn > 0, 'covering the chosen pale ball itself leaves the frame alone');
});

// ------------------------------------------------------------------ end to end, sim side

test('alts reach the filters: with association, a decoy streak is ridden out (skipped until estimators count it)', (t) => {
  // The GPU (slow, live) sees a target moving 1 m/s; for 6 frames in a row its top pick is
  // a pale ball 8 m away while the real ball is second. Fast sensor off: nothing else to go on.
  const run = (associate) => {
    const w = createWorld({ sensors: { fast: { enabled: false }, slow: { source: 'live' } }, estimators: { associate } });
    const errs = [];
    for (let i = 1; i <= 600; i++) {
      w.step();
      const tNow = w.peek().t;
      if (tNow % 100 === 0) {
        const truth = { x: 3 + tNow / 1000, y: 6 };
        const decoy = tNow >= 3000 && tNow < 3600;
        w.inject(decoy
          ? { sensor: 'slow', tCapture: tNow, x: 15, y: 2, sigma: 0.05, alts: [{ x: truth.x, y: truth.y, score: 0.3 }] }
          : { sensor: 'slow', tCapture: tNow, x: truth.x, y: truth.y, sigma: 0.05 });
      }
      const e = w.peek().est;
      if (e && tNow > 3000 && tNow < 4500) errs.push(Math.hypot(e.x - (3 + tNow / 1000), e.y - 6));
    }
    return { stats: w.view().stats, worst: Math.max(...errs) };
  };
  const on = run(true);
  if (!('associated' in on.stats.rewind)) { t.skip('estimators do not count stats.associated yet'); return; }
  const off = run(false);
  assert.ok(on.stats.rewind.associated >= 6, `rewind associated ${on.stats.rewind.associated}`);
  assert.ok(on.stats['kf-arrival'].associated >= 6, `kf-arrival associated ${on.stats['kf-arrival'].associated}`);
  assert.equal(off.stats.rewind.associated, 0);
  assert.ok(on.worst < 0.5, `with association the worst error is ${on.worst} m`);
});
