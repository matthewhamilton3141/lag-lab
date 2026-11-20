// Filter on arrival — the common bug. A perfectly good Kalman filter, fed each
// measurement as if it had been taken the moment it arrived. A 220 ms-old photo
// from the accurate remote model gets trusted a lot and yanks the estimate back
// to where the target used to be.
//
// It gates outliers and follows the same authority rule as rewind (kf.js applyGated),
// so the comparison stays fair: the only difference between the two filters is WHEN
// a measurement is applied. (Because it judges each reading at the wrong time, honest
// remote readings often look surprising to it, so its gate and recoveries fire far
// more often than rewind's. That is part of the bug, not a separate one.)
// The speed limit, data association and the cross-check of the local detector against
// the GPU (kf.js) apply here too, for the same reason.

import { createKF, peekKF, applyGated } from './kf.js';

export function createKfArrival(getConfig) {
  let k = createKF();
  let gated = 0, recoveries = 0, implausible = 0, associated = 0;
  return {
    id: 'kf-arrival',
    onMeasurement(m, nowMs) {
      // The bug: the time used for m is when it arrived, not when it was captured.
      const t = Math.max(k.t, m.tArrive ?? nowMs);
      const r = applyGated(k, m, t, getConfig().estimators);
      if (r.gated) gated++;          // too far from the prediction to be believable: skipped
      if (r.recovered) recoveries++; // ...but the authority insisted, so the filter reset onto it
      if (r.implausible) implausible++; // a GPU answer the ball could not have reached: a teleport
      if (r.associated) associated++;   // used one of the GPU's other detections, not its top pick
    },
    estimate(nowMs) {
      return peekKF(k, nowMs, getConfig().estimators.accelNoise);
    },
    stats: () => ({ rewinds: 0, replayed: 0, dropped: 0, gated, recoveries, implausible, associated }),
    reset() {
      k = createKF();
      gated = recoveries = implausible = associated = 0;
    },
  };
}
