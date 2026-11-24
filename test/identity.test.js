// Track identity from late answers (src/live/identity.js): the fast side tracks every
// candidate, the slow side's answers vote (at their capture time) for which one is the target.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdentityTracker } from '../src/live/identity.js';
import { runPerceptionBench } from '../scripts/perception-bench.mjs';

const FRAME_MS = 33;
const LAG_MS = 1200;

/**
 * Drive a tracker: `paths(t)` gives the candidates at t (target first), `answer(tc)` the
 * slow sensor's answer about capture time tc (or null), delivered LAG_MS later.
 * Returns per frame [t, picked index] with candidates shuffled by `order(t)`.
 */
function drive(tr, { ms, paths, answer, periodMs = 1200, order = () => false }) {
  const pending = [];
  const out = [];
  for (let t = 0; t <= ms; t += FRAME_MS) {
    while (pending.length && pending[0].at <= t) { const a = pending.shift(); tr.vote(a.tc, a.x, a.y); }
    if (t % periodMs < FRAME_MS) { const a = answer(t); if (a) pending.push({ tc: t, at: t + LAG_MS, ...a }); }
    let cands = paths(t);
    const flip = order(t) && cands.length > 1;
    if (flip) cands = [...cands].reverse();
    tr.update(t, cands);
    const k = tr.pick();
    // report in "target first" terms: 0 = target, 1 = the other, -1 none, null no opinion
    out.push([t, k === null || k < 0 || !flip ? k : cands.length - 1 - k]);
  }
  return out;
}

test('identity: late answers pick the target among two identical movers, and 10% wrong answers do not flip it', () => {
  const tr = createIdentityTracker();
  const target = (t) => ({ x: 4 + 1.5 * Math.sin(t / 1500), y: 4 + 1.5 * Math.cos(t / 2100) });
  const twin = (t) => ({ x: 9 + 1.5 * Math.sin(t / 1700), y: 9 + 1.5 * Math.cos(t / 1300) });
  let n = 0;
  const out = drive(tr, {
    ms: 40000,
    paths: (t) => [target(t), twin(t)],
    answer: (tc) => (++n % 10 === 0 ? twin(tc) : target(tc)),
    order: (t) => Math.floor(t / 2000) % 2 === 1, // the candidate order changes: index means nothing
  });
  const secondVote = 1200 + LAG_MS; // minVotes: two answers
  assert.ok(out.filter(([t]) => t < secondVote).every(([, k]) => k === null), 'no opinion before the second answer arrives');
  const after = out.filter(([t]) => t > secondVote + 100);
  assert.ok(after.every(([, k]) => k === 0), `always the target after that (${after.filter(([, k]) => k !== 0).length} frames not)`);
  assert.equal(tr.stats().switches, 0);
});

test('identity: an answer is matched to where each track WAS at capture time, not where it is now', () => {
  // The twin follows the target's path 1.2 m behind at 1 m/s: when an answer about the
  // target arrives (1.2 s late), the twin is exactly where the target was.
  const tr = createIdentityTracker();
  const along = (s) => ({ x: 2 + s, y: 5 });
  const out = drive(tr, {
    ms: 8000,
    paths: (t) => [along((t + 1200) / 1000), along(t / 1000)],
    answer: (tc) => along((tc + 1200) / 1000),
  });
  assert.ok(out.filter(([t]) => t > 2600).every(([, k]) => k === 0), 'the leader (the target), never the follower');
});

test('identity: when two tracks touch, their votes are averaged and the next answers decide', () => {
  const tr = createIdentityTracker();
  // A and B approach, touch around t = 5 s, and part. The answers always follow A.
  const s = (t) => t / 1000;
  const A = (t) => ({ x: 2 + 0.5 * s(t), y: t < 5000 ? 3 + 0.3 * s(t) : 4.5 - 0.3 * (s(t) - 5) });
  const B = (t) => ({ x: 2 + 0.5 * s(t), y: t < 5000 ? 6 - 0.3 * s(t) : 4.5 + 0.3 * (s(t) - 5) });
  const out = drive(tr, { ms: 12000, paths: (t) => [A(t), B(t)], answer: (tc) => A(tc) });
  assert.ok(tr.stats().mixes > 0, 'they came within mixM');
  assert.ok(out.filter(([t]) => t > 10000).every(([, k]) => k === 0), 'A again once the answers after the encounter arrive');
});

test('identity: a target hidden for a while is not replaced by the other blob', () => {
  const tr = createIdentityTracker();
  const target = (t) => ({ x: 3 + (0.4 * t) / 1000, y: 3 });
  const other = (t) => ({ x: 3 + (0.4 * t) / 1000, y: 7 });
  const hidden = (t) => t > 6000 && t < 7500; // 1.5 s: longer than dropMs, the track ends and is revived
  const out = drive(tr, {
    ms: 10000,
    paths: (t) => (hidden(t) ? [other(t)] : [target(t), other(t)]),
    answer: (tc) => (hidden(tc) ? null : target(tc)),
  });
  assert.ok(out.filter(([t]) => hidden(t)).every(([, k]) => k === -1), 'no reading while the target is hidden');
  assert.ok(out.filter(([t]) => t > 7600).every(([, k]) => k === 0), 'the target again when it reappears');
  assert.ok(tr.stats().revived >= 1);
});

test('driver: with live.localIdentity the closed loop no longer swaps onto a moving twin', () => {
  const base = { live: { sceneryMap: true, localAppearance: true }, estimators: { localCheck: null } };
  const run = (seed, idn) => runPerceptionBench({ seed, seconds: 20, stress: ['twin'], patch: { ...base, live: { ...base.live, ...(idn ? { localIdentity: true } : {}) } } });
  // Seed 3: the plain rule swaps onto the twin after ~10 s, for the rest of the run.
  assert.ok(run(3, false).detOutliers > 100);
  assert.equal(run(3, true).detOutliers, 0);
  // Seed 1: the start-up guess is the twin (nothing can tell before the first answer); the votes fix it within seconds.
  const r1 = run(1, true);
  assert.ok(r1.badSpanS && r1.badSpanS[1] < 5, `on the twin until ${r1.badSpanS?.[1]} s`);
});
