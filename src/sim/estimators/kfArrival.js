// Filter on arrival — the common bug. A perfectly good Kalman filter, fed each
// measurement as if it had been taken the moment it arrived. A 220 ms-old photo
// from the accurate remote model gets trusted a lot and yanks the estimate back
// to where the target used to be.

import { createKF, initKF, predictKF, updateKF, peekKF } from './kf.js';

export function createKfArrival(getConfig) {
  let k = createKF();
  return {
    id: 'kf-arrival',
    onMeasurement(m, nowMs) {
      const t = Math.max(k.t, m.tArrive ?? nowMs);
      if (!k.ready) return initKF(k, m.x, m.y, m.sigma, t);
      predictKF(k, t, getConfig().estimators.accelNoise);
      updateKF(k, m.x, m.y, m.sigma);
    },
    estimate(nowMs) {
      return peekKF(k, nowMs, getConfig().estimators.accelNoise);
    },
    stats: () => ({ rewinds: 0, replayed: 0, dropped: 0 }),
    reset() {
      k = createKF();
    },
  };
}
