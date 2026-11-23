// Adaptive prediction (src/sim/estimators/adaptive.js): rewind & replay with a learned
// prediction gain. Full prediction when recent readings show it pays off across the
// current delay, holding the newest position when they show it doesn't.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createEstimator } from '../src/sim/estimators/index.js';
import { replaySeries } from '../src/sim/replay.js';
import { makeRng } from '../src/sim/rng.js';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';

const LAG = 250; // ms, every reading arrives this late (about the live GPU's lag)
const cfg = mergeConfig(DEFAULTS, { estimators: { localCheck: null } });

/** GPU-only readings every 80 ms of path(t), arriving LAG ms late, with a little noise. */
function readings(path, n, seed = 3) {
  const rng = makeRng(seed);
  return Array.from({ length: n }, (_, i) => {
    const t = 80 * i, p = path(t);
    return { id: i + 1, sensor: 'slow', tCapture: t, tArrive: t + LAG, x: p.x + rng.normal(0, 0.02), y: p.y + rng.normal(0, 0.02), sigma: 0.05 };
  });
}

/** Deliver in arrival order, ask every 10 ms; RMS error vs path from fromMs on, plus the last gain. */
function run(id, ms, path, fromMs) {
  const e = createEstimator(id, cfg);
  let next = 0, s2 = 0, n = 0;
  const end = ms[ms.length - 1].tArrive;
  for (let t = 0; t <= end; t += 10) {
    while (next < ms.length && ms[next].tArrive <= t) e.onMeasurement(ms[next++], t);
    const est = e.estimate(t);
    if (!est || t < fromMs) continue;
    const p = path(t);
    s2 += (est.x - p.x) ** 2 + (est.y - p.y) ** 2;
    n++;
  }
  return { rms: Math.sqrt(s2 / n), gain: e.gain?.() };
}

// Smooth: a slow arc. Predicting 250 ms ahead is nearly right.
const arc = (t) => ({ x: 5 + 3 * Math.cos(t / 2000), y: 5 + 3 * Math.sin(t / 2000) });
// Jerky: 1.2 m/s, reversing direction every 300 ms (about the delay). By the time a
// reading arrives the target has often turned around, so predicting ahead is wrong.
const shuttle = (t) => {
  const k = Math.floor(t / 300), u = (t % 300) / 300;
  return { x: 5 + (k % 2 === 0 ? u : 1 - u) * 0.36, y: 5 };
};

test('smooth motion: the gain stays near 1 and adaptive matches rewind', () => {
  const ms = readings(arc, 120);
  const a = run('adaptive', ms, arc, 2000), r = run('rewind', ms, arc, 2000);
  assert.ok(a.gain > 0.9, `gain ${a.gain}`);
  assert.ok(a.rms <= r.rms * 1.05, `adaptive ${a.rms} vs rewind ${r.rms}`);
});

test('motion that reverses within the delay: the gain falls and adaptive beats rewind', () => {
  const ms = readings(shuttle, 120);
  const a = run('adaptive', ms, shuttle, 2000), r = run('rewind', ms, shuttle, 2000), n = run('naive', ms, shuttle, 2000);
  assert.ok(a.gain < 0.5, `gain ${a.gain}`);
  assert.ok(a.rms < 0.8 * r.rms, `adaptive ${a.rms} vs rewind ${r.rms}`);
  // Teeth: rewind really does lose to holding the newest answer here.
  assert.ok(r.rms > n.rms, `rewind ${r.rms} vs naive ${n.rms}`);
});

test('the gain is 1 before there is any evidence', () => {
  const e = createEstimator('adaptive', cfg);
  e.onMeasurement({ id: 1, sensor: 'slow', tCapture: 0, tArrive: LAG, x: 1, y: 1, sigma: 0.05 }, LAG);
  e.estimate(LAG);
  assert.equal(e.gain(), 1);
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

test('adaptive gives the identical answer whatever order readings arrive in', () => {
  const c = mergeConfig(cfg, { estimators: { historyMs: 100000 } });
  const ms = readings(shuttle, 60);
  const now = 60 * 80 + LAG;
  const ref = createEstimator('adaptive', c);
  for (const m of ms) ref.onMeasurement(m, now);
  const want = ref.estimate(now);
  for (const seed of [1, 2, 3]) {
    const e = createEstimator('adaptive', c);
    for (const m of shuffled(ms, seed)) e.onMeasurement(m, now);
    assert.deepEqual(e.estimate(now), want, `seed ${seed}`);
    assert.ok(e.stats().rewinds > 0);
  }
});

// --- real footage: the two clips that motivated it ------------------------------------

const readRec = (f) => JSON.parse(readFileSync(new URL(`../data/recordings/footage/${f}`, import.meta.url), 'utf8'));

/** Median over the 5 live runs of each run's median error (cm), per estimator. */
function footageMedians(name) {
  const per = { naive: [], rewind: [], adaptive: [] };
  for (let s = 1; s <= 5; s++) {
    const rec = readRec(`${name}-s${s}.json`);
    const unseen = rec.meta.footage?.unseen ?? [];
    const r = replaySeries(rec);
    for (const id of Object.keys(per)) {
      const e = r.t.map((t, i) => (unseen.some(([a, b]) => t >= a && t <= b) ? null : r.err[id][i])).filter((v) => v != null).sort((a, b) => a - b);
      per[id].push(e[e.length >> 1]);
    }
  }
  const med = (a) => a.sort((x, y) => x - y)[a.length >> 1] * 100;
  return Object.fromEntries(Object.entries(per).map(([id, a]) => [id, med(a)]));
}

test('footage drift (smooth): adaptive keeps rewind\'s win', () => {
  const m = footageMedians('drift');
  assert.ok(m.rewind < 0.5 * m.naive, `teeth: rewind ${m.rewind} vs naive ${m.naive}`);
  assert.ok(m.adaptive <= m.rewind + 1, `adaptive ${m.adaptive} vs rewind ${m.rewind} cm`);
});

test('footage juggle (kicked): adaptive recovers most of what rewind loses', () => {
  const m = footageMedians('juggle');
  assert.ok(m.rewind > 1.5 * m.naive, `teeth: rewind ${m.rewind} vs naive ${m.naive}`);
  assert.ok(m.adaptive < m.rewind - 10, `adaptive ${m.adaptive} vs rewind ${m.rewind} cm`);
  assert.ok(m.adaptive <= m.naive + 2, `adaptive ${m.adaptive} vs naive ${m.naive} cm`);
});
