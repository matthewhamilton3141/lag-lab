// estimators.learnSigma (kf.js): the local detector's 1-sigma, learned from its
// disagreement with the authority reading taken at the same moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';
import { createKF, applyGated } from '../src/sim/estimators/kf.js';
import { makeRng } from '../src/sim/rng.js';

function feed(est, { localSd, authSd, n = 150, seed = 7 }) {
  const rng = makeRng(seed);
  const k = createKF();
  let id = 0;
  for (let i = 0; i < n; i++) {
    const t = 100 * i;
    // A still target at (5, 5); a local reading every 100 ms and an authority one at the same moment.
    applyGated(k, { id: ++id, sensor: 'fast', tCapture: t, x: 5 + rng.normal(0, localSd), y: 5 + rng.normal(0, localSd), sigma: 0.3 }, t, est);
    applyGated(k, { id: ++id, sensor: 'slow', tCapture: t, x: 5 + rng.normal(0, authSd), y: 5 + rng.normal(0, authSd), sigma: authSd }, t, est);
  }
  return k;
}

test('learnSigma: learns the local sigma with the authority\'s own sigma taken off', () => {
  const est = mergeConfig(DEFAULTS, { estimators: { learnSigma: { window: 100 }, localCheck: null } }).estimators;
  for (const localSd of [0.03, 0.1]) {
    const k = feed(est, { localSd, authSd: 0.02 });
    assert.ok(Math.abs(k.sig.sigma - localSd) < 0.3 * localSd, `learned ${k.sig.sigma} for a ${localSd} sensor`);
  }
});

test('learnSigma: off by default, and then nothing is learned', () => {
  assert.equal(DEFAULTS.estimators.learnSigma, null);
  const k = feed(DEFAULTS.estimators, { localSd: 0.03, authSd: 0.02, n: 30 });
  assert.equal(k.sig.sigma, null);
});

test('learnSigma: a heavy tail (tailRatio) keeps the configured sigma', () => {
  const est = mergeConfig(DEFAULTS, { estimators: { learnSigma: { window: 100, tailRatio: 2.5 }, localCheck: null } }).estimators;
  const rng = makeRng(3);
  const k = createKF();
  let id = 0;
  for (let i = 0; i < 150; i++) {
    const t = 100 * i;
    const decoy = i % 4 === 0; // a quarter of the local readings are 2 m off
    applyGated(k, { id: ++id, sensor: 'fast', tCapture: t, x: 5 + (decoy ? 2 : rng.normal(0, 0.03)), y: 5, sigma: 0.3 }, t, est);
    applyGated(k, { id: ++id, sensor: 'slow', tCapture: t, x: 5 + rng.normal(0, 0.02), y: 5, sigma: 0.02 }, t, est);
  }
  assert.equal(k.sig.sigma, null);
});
