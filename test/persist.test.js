// isolate 'persist' (estimators.localCheck.isolate): deciding who is wrong when a slow,
// fallible GPU (a vision-language model) and the local detector disagree, by persistence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEstimator } from '../src/sim/estimators/index.js';
import { replayRecording } from '../src/sim/replay.js';
import { makeRng } from '../src/sim/rng.js';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';

const PERSIST = mergeConfig(DEFAULTS, { estimators: { maxSpeedMps: 1.5, autoHistory: null, historyMs: 4000, localCheck: { mult: 6, isolate: 'persist' } } });
const OLD = mergeConfig(PERSIST, { estimators: { localCheck: { isolate: null } } });
const gpu = (id, t, x, y = 1) => ({ id, sensor: 'slow', tCapture: t, tArrive: t, x, y, sigma: 0.05 });
const local = (id, t, x, y = 1) => ({ id, sensor: 'fast', tCapture: t, tArrive: t, x, y, sigma: 0.3 });

/** 6 s on a ball at rest at (1, 1): local every 30 ms, GPU every 1200 ms. Returns next id/t. */
function settle(e) {
  let id = 1;
  for (let t = 0; t < 6000; t += 30) {
    e.onMeasurement(local(id++, t, 1), t);
    if (t % 1200 === 0) e.onMeasurement(gpu(id++, t, 1), t);
  }
  return { id, t: 6000 };
}

test('one GPU mistake does not mute a local detector that is right', () => {
  for (const [cfg, mutes] of [[PERSIST, false], [OLD, true]]) {
    const e = createEstimator('rewind', cfg);
    let { id, t } = settle(e);
    e.onMeasurement(local(id++, t, 1), t);
    e.onMeasurement(gpu(id++, t, 1.6), t); // the GPU is 60 cm off, once
    const before = e.stats().gated;
    for (let i = 1; i <= 5; i++) e.onMeasurement(local(id++, t + 30 * i, 1), t + 30 * i);
    const mutedLocals = e.stats().gated - before;
    assert.equal(mutedLocals > 0, mutes, `${cfg === PERSIST ? 'persist' : 'old'}: ${mutedLocals} local readings rejected after it`);
    assert.ok(Math.abs(e.estimate(t + 150).x - 1) < 0.05, 'the estimate stays on the ball');
  }
});

test('two consistent GPU answers against a drifted local detector isolate it: reset onto the GPU, local muted', () => {
  const e = createEstimator('rewind', PERSIST);
  let { id, t } = settle(e);
  // The local detector slides 1.5 m onto a decoy over 1.2 s and stays there; the ball stays put.
  const lx = (tt) => 1 + Math.min(1.5, (1.5 * (tt - t)) / 1200);
  for (let tt = t; tt <= t + 2400; tt += 30) {
    e.onMeasurement(local(id++, tt, lx(tt)), tt);
    if ((tt - t) % 1200 === 0 && tt > t) e.onMeasurement(gpu(id++, tt, 1), tt);
  }
  assert.ok(e.stats().recoveries >= 1, `recoveries ${e.stats().recoveries}`);
  assert.ok(Math.abs(e.estimate(t + 2400).x - 1) < 0.1, `estimate x ${e.estimate(t + 2400).x}`);
  // And the decoy readings that follow stay out.
  const g0 = e.stats().gated;
  for (let i = 1; i <= 10; i++) e.onMeasurement(local(id++, t + 2400 + 30 * i, 2.5), t + 2400 + 30 * i);
  assert.equal(e.stats().gated - g0, 10);
  assert.ok(Math.abs(e.estimate(t + 2700).x - 1) < 0.1);
});

function shuffled(arr, seed) {
  const r = makeRng(seed);
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

test('rewind stays order-independent with isolate persist (live VLM data)', () => {
  const rec = JSON.parse(readFileSync(new URL('../data/recordings/vlm/both-wander-s1.json', import.meta.url), 'utf8'));
  const ms = rec.measurements.filter((m) => m.tCapture >= 20000 && m.tCapture < 30000).map((m, i) => ({ ...m, id: i + 1 }));
  const cfg = mergeConfig(PERSIST, { estimators: { historyMs: 100000 } });
  const ref = createEstimator('rewind', cfg);
  for (const m of ms) ref.onMeasurement(m, 30000);
  const want = { est: ref.estimate(30000), st: ref.stats() };
  assert.ok(want.st.recoveries > 0, 'teeth: this stretch has an isolation');
  for (const seed of [1, 2]) {
    const e = createEstimator('rewind', cfg);
    for (const m of shuffled(ms, seed)) e.onMeasurement(m, 30000);
    assert.deepEqual(e.estimate(30000), want.est, `seed ${seed}`);
    assert.equal(e.stats().recoveries, want.st.recoveries);
  }
});

const rmse = (f, patch) => replayRecording(JSON.parse(readFileSync(new URL(`../data/recordings/${f}`, import.meta.url), 'utf8')), patch).find((r) => r.id === 'adaptive').rmse;
const TRUST = { estimators: { localCheck: { isolate: null } } }; // the rule that always believes the GPU

test('live VLM + local runs: persist helps where the local detector locked on, keeps the good run', () => {
  const vlm = { estimators: { localCheck: { mult: 6, isolate: 'persist' } } };
  assert.ok(rmse('vlm/both-wander-s4.json', vlm) < rmse('vlm/both-wander-s4.json', TRUST) - 0.2, 's4: the lock-on run');
  assert.ok(rmse('vlm/both-wander-s5.json', vlm) < rmse('vlm/both-wander-s5.json', TRUST) + 0.01, 's5: the good run stays good');
});

test('auto: Grounding DINO keeps the trusting rule exactly, the VLM gets the persistence rule', () => {
  const AUTO = { estimators: { localCheck: { isolate: 'auto' } } };
  for (const f of ['estimate-wander-s1.json', 'estimate-zigzag-s2.json', 'alts/estimate-wander-s5.json', 'localcheck/on-estimate-wander-s1.json']) {
    assert.equal(rmse(f, AUTO), rmse(f, TRUST), f);
  }
  assert.ok(rmse('vlm/both-wander-s4.json', AUTO) < rmse('vlm/both-wander-s4.json', TRUST) - 0.1, 'VLM s4');
  assert.ok(rmse('vlm/both-wander-s5.json', AUTO) < rmse('vlm/both-wander-s5.json', TRUST) + 0.01, 'VLM s5');
});
