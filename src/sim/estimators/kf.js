// A 2D constant-velocity Kalman filter. State s = [x, y, vx, vy], covariance P (4x4).
// Plain arrays, no libraries. Times are in ms on the outside, seconds inside.
//
// Predict: the target keeps its velocity, but we become less sure (process noise Q
//          from random acceleration with spectral density accelNoise^2).
// Update:  blend the prediction with a position measurement, weighted by how sure
//          each one is (P vs the sensor's sigma^2).

const V0 = 3; // m/s, initial velocity uncertainty (1 sigma)

export function createKF() {
  return { s: [0, 0, 0, 0], P: zeros(), t: 0, ready: false };
}

export function cloneKF(k) {
  return { s: k.s.slice(), P: k.P.map((r) => r.slice()), t: k.t, ready: k.ready };
}

/** Initialise from a single position measurement. */
export function initKF(k, x, y, sigma, tMs) {
  const r = Math.max(sigma, 1e-3) ** 2;
  k.s = [x, y, 0, 0];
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
