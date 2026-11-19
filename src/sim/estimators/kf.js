// A 2D constant-velocity Kalman filter. State s = [x, y, vx, vy], covariance P (4x4).
// Plain arrays, no libraries. Times are in ms on the outside, seconds inside.
//
// Predict: the target keeps its velocity, but we become less sure (process noise Q
//          from random acceleration with spectral density accelNoise^2).
// Update:  blend the prediction with a position measurement, weighted by how sure
//          each one is (P vs the sensor's sigma^2).
// Gate:    before updating, check the measurement isn't absurd for where we think the
//          target is (innovationD2 / gateRejects). A detector that locked onto a decoy
//          gives measurements far outside the filter's expected spread; those are skipped.
// Recover: the authority sensor (the GPU) is gated too, so one wrong GPU answer can't
//          wreck the filter. But if the authority keeps disagreeing, several times in a
//          row, the filter is probably the one that is wrong: it resets onto the
//          authority (applyGated, below).

const V0 = 3; // m/s, initial velocity uncertainty (1 sigma)
const RECOVER_VEL_MAX_GAP_MS = 500; // velocity from two authority readings only if closer than this

/**
 * A filter is plain data, so it can be copied into a snapshot (rewind keeps one per
 * measurement). Besides the Kalman state it remembers two things for the authority rule:
 *   authMisses  how many authority readings in a row the gate has rejected
 *   lastAuth    the newest authority reading it has seen, { t, x, y } (or null)
 */
export function createKF() {
  return { s: [0, 0, 0, 0], P: zeros(), t: 0, ready: false, authMisses: 0, lastAuth: null };
}

export function cloneKF(k) {
  return {
    s: k.s.slice(), P: k.P.map((r) => r.slice()), t: k.t, ready: k.ready,
    authMisses: k.authMisses, lastAuth: k.lastAuth ? { ...k.lastAuth } : null,
  };
}

/** Initialise from a single position measurement. */
export function initKF(k, x, y, sigma, tMs) {
  const r = Math.max(sigma, 1e-3) ** 2;
  k.s = [x, y, 0, 0];
  // (initKF leaves authMisses and lastAuth alone: they are the gate's memory, not the state.)
  k.P = zeros();
  k.P[0][0] = r; k.P[1][1] = r; k.P[2][2] = V0 * V0; k.P[3][3] = V0 * V0;
  k.t = tMs;
  k.ready = true;
}

/** Predict forward to tMs in place. Never goes backwards. */
export function predictKF(k, tMs, accelNoise) {
  const dt = Math.max(0, tMs - k.t) / 1000;
  if (dt > 0) {
    const [x, y, vx, vy] = k.s;
    k.s = [x + vx * dt, y + vy * dt, vx, vy];
    // P = F P F^T + Q
    const F = [
      [1, 0, dt, 0],
      [0, 1, 0, dt],
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ];
    const q = accelNoise * accelNoise;
    const q11 = (q * dt ** 3) / 3, q12 = (q * dt ** 2) / 2, q22 = q * dt;
    const Q = [
      [q11, 0, q12, 0],
      [0, q11, 0, q12],
      [q12, 0, q22, 0],
      [0, q12, 0, q22],
    ];
    k.P = add(mul(mul(F, k.P), transpose(F)), Q);
  }
  k.t = Math.max(k.t, tMs);
}

/** Position measurement update (H picks x and y). */
export function updateKF(k, mx, my, sigma) {
  const r = Math.max(sigma, 1e-3) ** 2;
  const P = k.P;
  // S = H P H^T + R  (2x2)
  const S00 = P[0][0] + r, S01 = P[0][1], S10 = P[1][0], S11 = P[1][1] + r;
  const det = S00 * S11 - S01 * S10;
  const i00 = S11 / det, i01 = -S01 / det, i10 = -S10 / det, i11 = S00 / det;
  // K = P H^T S^-1  (4x2); P H^T is the first two columns of P
  const K = P.map((row) => [row[0] * i00 + row[1] * i10, row[0] * i01 + row[1] * i11]);
  const yx = mx - k.s[0], yy = my - k.s[1];
  k.s = k.s.map((v, i) => v + K[i][0] * yx + K[i][1] * yy);
  // P = (I - K H) P
  const IKH = identity();
  for (let i = 0; i < 4; i++) {
    IKH[i][0] -= K[i][0];
    IKH[i][1] -= K[i][1];
  }
  const Pn = mul(IKH, P);
  // Keep it symmetric against round-off.
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
    const m = (Pn[i][j] + Pn[j][i]) / 2;
    Pn[i][j] = m; Pn[j][i] = m;
  }
  k.P = Pn;
}

/**
 * How surprising is a position measurement, given where the filter expected the
 * target to be? Call this AFTER predicting to the measurement's capture time.
 *
 * The innovation v = measurement - prediction (a 2D vector, meters). Its expected
 * spread is S = H P H^T + R: the filter's own position uncertainty plus the sensor's.
 * d2 = v^T S^-1 v is the squared Mahalanobis distance: "how many standard deviations
 * away", squared, in 2D. For an honest measurement d2 follows a chi-square
 * distribution with 2 degrees of freedom, so d2 > 9.21 happens only 1% of the time.
 */
export function innovationD2(k, mx, my, sigma) {
  const r = Math.max(sigma, 1e-3) ** 2;
  const P = k.P;
  const S00 = P[0][0] + r, S01 = P[0][1], S10 = P[1][0], S11 = P[1][1] + r;
  const det = S00 * S11 - S01 * S10;
  const vx = mx - k.s[0], vy = my - k.s[1];
  // v^T S^-1 v, with S^-1 = [[S11, -S01], [-S10, S00]] / det
  return (vx * (S11 * vx - S01 * vy) + vy * (-S10 * vx + S00 * vy)) / det;
}

/** Is m from the authority sensor (config.estimators.authority)? */
function isAuthority(m, est) {
  return est?.authority != null && m.sensor === est.authority;
}

/**
 * Outlier gate (contract: DEFAULTS.estimators.gateChi2, .authority, .authorityRecover).
 * Returns true when measurement m is too surprising to use. Call it after predicting k
 * to m's time. `est` is config.estimators.
 *   - gateChi2 0 (or missing) turns gating off.
 *   - authorityRecover 0 is the old rule: the authority sensor is never gated.
 *     Otherwise the authority is gated like every other sensor; what makes it the
 *     authority is the recovery rule in applyGated.
 *   - An empty filter (not ready) has no prediction to compare with, so callers
 *     initialise from the first measurement instead of asking the gate.
 */
export function gateRejects(k, m, est) {
  const chi2 = est?.gateChi2;
  if (!(chi2 > 0) || !k.ready) return false;
  if (isAuthority(m, est) && !(est.authorityRecover > 0)) return false;
  return innovationD2(k, m.x, m.y, m.sigma) > chi2;
}

/**
 * One measurement, start to finish, shared by both Kalman strategies:
 * start the filter, or predict to tMs, gate, and then update, skip, or recover.
 * `tMs` is the time the strategy believes m was taken (rewind: tCapture; filter on
 * arrival, true to its bug: the arrival time). Changes k in place.
 *
 * The authority rule, step by step. Only authority readings move the counter:
 *   - an authority reading the gate accepts resets k.authMisses to 0;
 *   - one the gate rejects adds 1. A single false detection stops here: skipped.
 *   - when the count reaches authorityRecover, the authority has disagreed that many
 *     times in a row, so the filter is the one that has drifted. It RECOVERS: restart
 *     at the newest authority reading, with the velocity from the last two authority
 *     readings (if they were captured less than 500 ms apart, else 0), and the same large
 *     uncertainty as a brand-new filter. The count goes back to 0.
 * Readings from other sensors never change the count, so a local detector stuck on a
 * decoy, sending 3 readings for every GPU answer, can't keep resetting it.
 *
 * Returns { gated, recovered }. A recovering reading counts as gated too: it was
 * rejected by the gate, and then the filter gave in to it.
 */
export function applyGated(k, m, tMs, est) {
  const auth = isAuthority(m, est);
  const prevAuth = k.lastAuth;
  // Remember authority readings by CAPTURE time, for the recovery velocity below.
  const tTaken = m.tCapture ?? tMs;
  if (auth) k.lastAuth = { t: tTaken, x: m.x, y: m.y };
  if (!k.ready) {
    // The first measurement starts the filter, whichever sensor it came from:
    // there is no prediction to compare it with.
    initKF(k, m.x, m.y, m.sigma, tMs);
    return { gated: false, recovered: false };
  }
  predictKF(k, tMs, est.accelNoise);
  if (!gateRejects(k, m, est)) {
    updateKF(k, m.x, m.y, m.sigma);
    if (auth) k.authMisses = 0;
    return { gated: false, recovered: false };
  }
  if (!auth) return { gated: true, recovered: false };
  k.authMisses++;
  if (k.authMisses < est.authorityRecover) return { gated: true, recovered: false };

  // Recover: believe the authority over our own drifted picture.
  initKF(k, m.x, m.y, m.sigma, k.t); // k.t is tMs now (or later, if the filter never goes back)
  // Velocity = distance / time between the two photos. Capture times, even for filter
  // on arrival: two answers can land 10 ms apart after being taken 100 ms apart, and
  // dividing by 10 ms would invent a speed ten times too high. If the two arrived in
  // the wrong order (gap < 0) or are too far apart to say anything, use 0.
  const gap = prevAuth ? tTaken - prevAuth.t : Infinity;
  if (gap > 0 && gap < RECOVER_VEL_MAX_GAP_MS) {
    k.s[2] = ((m.x - prevAuth.x) * 1000) / gap;
    k.s[3] = ((m.y - prevAuth.y) * 1000) / gap;
  }
  k.authMisses = 0;
  return { gated: true, recovered: true };
}

/** The filter's guess at tMs, without changing the filter. Returns a contract Estimate. */
export function peekKF(k, tMs, accelNoise) {
  if (!k.ready) return null;
  const c = cloneKF(k);
  predictKF(c, tMs, accelNoise);
  return {
    x: c.s[0], y: c.s[1], vx: c.s[2], vy: c.s[3],
    sigma: Math.sqrt(Math.max(0, (c.P[0][0] + c.P[1][1]) / 2)),
  };
}

// --- tiny 4x4 helpers --------------------------------------------------------
function zeros() {
  return [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
}
function identity() {
  return [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
}
function mul(A, B) {
  const C = zeros();
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += A[i][k] * B[k][j];
    C[i][j] = sum;
  }
  return C;
}
function transpose(A) {
  return A[0].map((_, j) => A.map((row) => row[j]));
}
function add(A, B) {
  return A.map((row, i) => row.map((v, j) => v + B[i][j]));
}
