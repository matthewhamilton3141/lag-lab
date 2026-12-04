// Adaptive prediction: rewind & replay that knows when not to predict.
//
// Rewind & replay always pushes its newest state forward to now at its estimated
// velocity. That wins when the motion is smooth over the delay (the RC car on 'drift')
// and loses when it is not (a ball kicked every half second on 'juggle': by the time a
// GPU answer is 240 ms old the ball has often turned around, so predicting ahead lands
// on the wrong side and "newest answer" does better).
//
// This estimator runs exactly the same filter (it wraps a rewind estimator, so the
// gate, recovery, speed limit, association and cross-check are all the same) and
// only changes the last step. Instead of
//     estimate(now) = p + v * h                      (h = now - newest capture time)
// it reports
//     estimate(now) = p + g(h) * v * h,   0 <= g <= 1
// g is the prediction gain: 1 = full prediction (rewind & replay), 0 = hold the newest
// filtered position (close to "newest answer", minus its noise).
//
// g(h) is learned in hindsight from the history rewind already keeps. For each recent
// reading j (captured at tj), take the filter as it was at the newest capture at
// least h earlier (snapshot i, at ti). It predicted a move d = vi * (tj - ti); the
// target actually moved r = mj - pi. The gain that would have fit best is the least-
// squares answer g = sum(r . d) / sum(d . d), weighted by 1 / sigma_j^2 so the noisy
// local detector counts less than the GPU. When prediction is right, r ~ d and g ~ 1;
// when the target keeps turning around inside the delay, r is uncorrelated with d (or
// opposite to it) and g falls to 0. A prior of `prior` pseudo-readings that agree with
// full prediction keeps g near 1 when there is little evidence (a target standing still
// has d ~ 0 and says nothing). Readings the gate rejected, or that triggered a
// recovery, are not scored: they say something about the detector, not the motion.
//
// Everything is computed from rewind's history, which is in capture order and the same
// whatever order the readings arrived in, so the estimate stays order-independent.
// Textbook relatives: adaptive Kalman filtering (innovation-based), IMM (switching
// between motion models); the difference here is that the test is "would predicting
// across THIS delay have helped", measured at the delay the robot actually has now.

import { createRewind } from './rewind.js';
import { peekKF } from './kf.js';

const H_BUCKET_MS = 20; // g(h) is cached per 20 ms of horizon

export function createAdaptive(getConfig) {
  const inner = createRewind(getConfig);
  let version = 0;
  let cache = new Map(); // `${version}:${bucket}` -> gain
  let lastGain = 1;

  const cfg = () => ({ prior: 1, ...(getConfig().estimators.adaptive ?? {}) });
  const q = () => getConfig().estimators.accelNoise;

  /** The prediction gain for horizon hMs, from the current history. */
  function gain(hMs) {
    const key = `${version}:${Math.round(hMs / H_BUCKET_MS)}`;
    if (cache.has(key)) return cache.get(key);
    const h = Math.round(hMs / H_BUCKET_MS) * H_BUCKET_MS;
    const hist = inner.history();
    const c = cfg();
    let rd = 0, dd = 0, n = 0;
    let i = -1; // newest index with tCapture <= tj - h (moves forward as j does)
    let reset = -1; // newest index <= j where the filter restarted (a recovery)
    for (let j = 0; j < hist.length; j++) {
      const ej = hist[j];
      const tj = ej.m.tCapture;
      if (ej.recovered) reset = j;
      while (i + 1 < j && hist[i + 1].m.tCapture <= tj - h) i++;
      // Skip: no snapshot old enough; j rejected (says nothing about the motion); or a
      // recovery between i and j (the filter at i was on something else).
      if (i < 0 || i < reset || ej.gated || ej.recovered) continue;
      const s = hist[i].snap;
      if (!s?.ready || s.authMisses > 0) continue; // a filter the GPU is disputing
      const dt = (tj - s.t) / 1000;
      if (!(dt > 0)) continue;
      if (s.D === 3) {
        // 3D: the same sums over three axes (state [x, y, z, vx, vy, vz]).
        const P = s.P;
        let ppos = 0, rdj = 0, ddj = 0;
        for (let a = 0; a < 3; a++) {
          // (the prediction's own step: velocity x dt, and on z the fall under estimators.gravity)
          const d = s.s[a + 3] * dt - (a === 2 ? ((s.g || 0) * dt * dt) / 2 : 0), r = [ej.m.x, ej.m.y, ej.m.z][a] - s.s[a];
          rdj += r * d; ddj += d * d;
          ppos += P[a][a] + 2 * dt * P[a][a + 3] + dt * dt * P[a + 3][a + 3];
        }
        const w = 1 / (Math.max(ej.m.sigma, 1e-3) ** 2 + ppos / 3);
        rd += w * rdj; dd += w * ddj; n++;
        continue;
      }
      const dx = s.s[2] * dt, dy = s.s[3] * dt;
      const rx = ej.m.x - s.s[0], ry = ej.m.y - s.s[1];
      // Weight 1 / (expected squared miss with full prediction): the sensor's noise plus the
      // filter's own position uncertainty at tj. A filter that didn't know its velocity yet
      // (just started, or just reset) predicts badly for that reason alone, not because the
      // motion is unpredictable, and counts for little.
      const p = s.P;
      const ppos = (p[0][0] + p[1][1] + 2 * dt * (p[0][2] + p[1][3]) + dt * dt * (p[2][2] + p[3][3])) / 2;
      const w = 1 / (Math.max(ej.m.sigma, 1e-3) ** 2 + ppos);
      rd += w * (rx * dx + ry * dy);
      dd += w * (dx * dx + dy * dy);
      n++;
    }
    let g = 1;
    if (n > 0 && dd > 0) {
      const prior = c.prior * (dd / n); // `prior` average readings that say g = 1
      g = Math.min(1, Math.max(0, (rd + prior) / (dd + prior)));
    }
    if (cache.size > 64) cache = new Map();
    cache.set(key, g);
    return g;
  }

  return {
    id: 'adaptive',
    onMeasurement(m, nowMs) {
      inner.onMeasurement(m, nowMs);
      version++;
    },
    estimate(nowMs) {
      const k = inner.filter();
      if (!k.ready) return null;
      const h = Math.max(0, nowMs - k.t);
      const g = gain(h);
      lastGain = g;
      const mc = getConfig().estimators.maxCoastMs;
      if (mc != null && h > mc) {
        // Lost (maxCoastMs): stop where this estimate was maxCoastMs after the newest capture.
        const gc = gain(mc);
        const pc = peekKF(k, k.t + mc, q());
        return {
          x: k.s[0] + gc * (pc.x - k.s[0]), y: k.s[1] + gc * (pc.y - k.s[1]),
          vx: 0, vy: 0, sigma: peekKF(k, nowMs, q()).sigma,
          ...(k.D === 3 ? { z: k.s[2] + gc * (pc.z - k.s[2]), vz: 0 } : {}),
        };
      }
      const p = peekKF(k, nowMs, q()); // full prediction (what rewind reports)
      return {
        x: k.s[0] + g * (p.x - k.s[0]),
        y: k.s[1] + g * (p.y - k.s[1]),
        vx: g * p.vx, vy: g * p.vy,
        sigma: p.sigma,
        ...(k.D === 3 ? { z: k.s[2] + g * (p.z - k.s[2]), vz: g * p.vz } : {}),
      };
    },
    stats: () => inner.stats(),
    reset() {
      inner.reset();
      version++;
      cache = new Map();
      lastGain = 1;
    },
    /** For tests/debugging: the gain used by the last estimate(). */
    gain: () => lastGain,
    gainAt: (hMs) => gain(hMs),
  };
}
