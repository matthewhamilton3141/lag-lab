// Delayed horizon: live a fixed time in the past, so readings always arrive in order.
//
// How PX4 drones handle late sensors (EKF2's "delayed fusion time horizon") and how
// fighting games did it before rollback ("delay-based netcode"). Instead of rewinding
// when a late reading turns up, the filter itself runs horizonMs behind now:
//   1. every arriving reading goes into a buffer, sorted by capture time;
//   2. the filter fuses a reading only once now - horizonMs has passed its capture
//      time, so by then every reading captured earlier has (normally) arrived too, and
//      the filter sees them in capture order with no replay;
//   3. estimate(now) carries the delayed state forward to now with the motion model
//      (PX4's "output predictor", which there integrates the IMU; we have no IMU on the
//      target, so it is a constant-velocity prediction).
// A reading captured before the last reading already fused can't be fused in order any
// more: it is too late and is dropped (stats.dropped), as PX4 drops data older than its
// horizon. (One that arrives after the horizon passed its capture time, but is still
// newer than everything fused, is fused at once: that keeps capture order.)
// The trade: each reading is fused exactly once (no replay cost), but a fresh reading
// waits horizonMs before it counts, and a reading later than horizonMs is usually lost.
// Rewind uses everything the moment it arrives. Given only the readings captured before
// now - horizonMs, the two give exactly the same estimate (test/delayed.test.js).
//
// Same gate, recovery, speed limit, association and cross-check as rewind (applyGated,
// at capture time), applied once, in capture order.

import { createKF, applyGated, peekKF } from './kf.js';

export function createDelayed(getConfig) {
  let k = createKF();
  let buf = [];        // waiting readings, sorted by (tCapture, id)
  let lastT = -Infinity; // capture time of the newest reading fused so far
  let dropped = 0, fused = 0, gated = 0, recoveries = 0, implausible = 0, associated = 0;

  const est = () => getConfig().estimators;
  const horizon = () => est().delayHorizonMs ?? 300;

  /** Fuse every buffered reading captured at or before now - horizon, in capture order. */
  function advance(nowMs) {
    const tf = nowMs - horizon();
    while (buf.length && buf[0].tCapture <= tf) {
      const m = buf.shift();
      const r = applyGated(k, m, m.tCapture, est());
      fused++;
      lastT = m.tCapture;
      if (r.gated) gated++;
      if (r.recovered) recoveries++;
      if (r.implausible) implausible++;
      if (r.associated) associated++;
    }
  }

  return {
    id: 'delayed',
    onMeasurement(m, nowMs) {
      advance(nowMs);
      if (m.tCapture < lastT) {
        dropped++; // older than something already fused: too late to fuse in order
        return;
      }
      let i = buf.length;
      while (i > 0 && cmp(buf[i - 1], m) > 0) i--;
      buf.splice(i, 0, m);
      advance(nowMs); // already past the horizon (but in order): fuse it now
    },
    estimate(nowMs) {
      // Time passing moves the horizon, even with no new arrivals.
      advance(nowMs);
      if (!k.ready) return null;
      return peekKF(k, nowMs, est().accelNoise);
    },
    stats: () => ({ rewinds: 0, replayed: 0, dropped, gated, recoveries, implausible, associated }),
    reset() {
      k = createKF();
      buf = [];
      lastT = -Infinity;
      dropped = fused = gated = recoveries = implausible = associated = 0;
    },
    /** For tests/debugging: readings fused so far, and readings still waiting. */
    fusedCount: () => fused,
    waiting: () => buf.length,
  };
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}
