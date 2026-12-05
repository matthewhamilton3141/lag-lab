// Two cameras, one ball (world.dims 3). Each camera's reading is sharp across its line of
// sight and blurry along it (distance from apparent size). Seen from two directions, one
// camera's blurry axis is the other's sharp one, so the readings, weighted by their
// covariances, pin the ball down in every direction:
//
//   fuse3d([a, b])     information-weighted mean: C = (sum Ci^-1)^-1, x = C sum Ci^-1 xi.
//                      Size still counts, weighted as little as it deserves.
//   rayGap(a, b)       how far apart the two lines of sight pass (meters). One ball: about
//                      the centroid error. Two different objects: usually far more. A check
//                      that needs no motion model and no history (the epipolar constraint).

/** Fuse readings {x, y, z, cov} into one {x, y, z, cov, sigma, nCams}. */
export function fuse3d(rs) {
  const J = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], h = [0, 0, 0];
  for (const r of rs) {
    const Ji = inv3(r.cov), p = [r.x, r.y, r.z];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { J[i][j] += Ji[i][j]; h[i] += Ji[i][j] * p[j]; }
  }
  const C = inv3(J);
  const x = [0, 1, 2].map((i) => C[i][0] * h[0] + C[i][1] * h[1] + C[i][2] * h[2]);
  return { x: x[0], y: x[1], z: x[2], cov: C, sigma: Math.sqrt((C[0][0] + C[1][1] + C[2][2]) / 3), nCams: rs.length };
}

/**
 * The two lines of sight, camera a.pos -> reading a and camera b.pos -> reading b: the gap
 * between them where they pass closest, and the midpoint there (triangulation by rays alone).
 */
export function rayGap(posA, a, posB, b) {
  const d1 = unit([a.x - posA[0], a.y - posA[1], a.z - posA[2]]);
  const d2 = unit([b.x - posB[0], b.y - posB[1], b.z - posB[2]]);
  const w = [posA[0] - posB[0], posA[1] - posB[1], posA[2] - posB[2]];
  const B = dot(d1, d2), D = dot(d1, w), E = dot(d2, w), den = 1 - B * B;
  if (den < 1e-9) return { gapM: Infinity, mid: null }; // parallel: no crossing to speak of
  const s = (B * E - D) / den, t = (E - B * D) / den;
  const p = [posA[0] + s * d1[0], posA[1] + s * d1[1], posA[2] + s * d1[2]];
  const q = [posB[0] + t * d2[0], posB[1] + t * d2[1], posB[2] + t * d2[2]];
  return { gapM: Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]), mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2], s, t };
}

export function inv3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a) => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
