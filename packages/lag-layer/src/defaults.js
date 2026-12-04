// Default options for createLagLayer. They are Lag Lab's estimator defaults
// (src/contracts.js DEFAULTS.estimators, minus the sim-only interpDelayMs); a test keeps
// the two equal. Each rule is explained, with the measurements behind it, in
// ../README.md and next to the code that uses it (kf.js, rewind.js, adaptive.js).
//
// Units: time in milliseconds, distance in meters, speed in m/s.

export const LAYER_DEFAULTS = {
  // Constant-velocity Kalman filter: random-acceleration process noise (m/s^2 spectral density).
  accelNoise: 4,
  // 'rewind' / 'adaptive': keep this much history; readings captured earlier are dropped ...
  historyMs: 1500,
  // ... raised to p95 lag + `intervals` x the authority's median capture interval (at most
  // maxMs) once 8 readings have been seen, so a 1 Hz, 1.3 s-late VLM still fits. null = fixed.
  autoHistory: { intervals: 10, maxMs: 20000 },
  // 'delayed': fuse readings this far behind now (PX4's delayed horizon); later ones are dropped.
  delayHorizonMs: 300,
  // Outlier gate: squared Mahalanobis innovation above this is rejected (9.21 = chi-square
  // 99% for 2 dof). 0 = no gate.
  gateChi2: 9.21,
  // The slow, usually-right sensor (a GPU detector, a VLM). It wins by persistence: after
  // authorityRecover gated readings in a row the filter resets onto it. null = no authority.
  authority: 'slow',
  authorityRecover: 3,
  // Nothing real moves faster than this. Teleporting authority answers don't count toward a
  // recovery, and the filter never carries a faster velocity. 0 = off. SET THIS for your target.
  maxSpeedMps: 6,
  // Use a reading's `alts` (other candidates from the same frame) as a fallback update when
  // its primary fails the gate. Alts never speak for the authority.
  associate: true,
  // Cross-check of the fast (non-authority) sensor against the authority: a fast reading
  // that disagrees with an authority answer from the same moment mutes the fast sensor.
  // Built for a fast detector that silently locks onto decoys. Once the fast detector checks
  // itself (identity, perception-side checks), set it to null: then the authority is the one
  // that lies, and the check mostly hurts.
  localCheck: { mult: 4, window: 20, maxDtMs: 50, freshMs: 350, muteMs: 300, rejoinSigmaM: 0.3 },
  // Learn the fast sensor's 1-sigma from its disagreement with the authority, e.g.
  // { window: 100 }. null = use each reading's own sigma. Only for a fast detector that checks
  // itself: with one that locks onto decoys it makes things worse.
  learnSigma: null,
  // 3D only: a known downward acceleration (m/s^2) to predict with (0 = constant velocity),
  // and with it a floor { z, restitution, roll } the target bounces on (null = none).
  gravity: 0,
  floor: null,
  // With no reading for this long (ms), stop extrapolating: the estimate stays where the
  // motion model put it maxCoastMs after the newest capture, with zero velocity, and only its
  // sigma keeps growing. For a target that can leave the sensors' view: without it, a lost
  // target's estimate flies off at its last velocity. null = predict forward forever.
  maxCoastMs: null,
};

// Identity tracker defaults (identity.js) are IDENTITY_DEFAULTS there. Distances were tuned
// for a 0.8 m-wide object; IDENTITY_PER_WIDTH scales them to another object's width, the
// way scripts/footage-local.mjs did for real footage.
export const IDENTITY_PER_WIDTH = { assocM: 0.6, assocGrowM: 1.25, voteM: 0.75, voteSepM: 0.4, mixM: 1 };
