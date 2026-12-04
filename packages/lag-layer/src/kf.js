// A constant-velocity Kalman filter in 2D or 3D. State s = [x, y, vx, vy] (covariance P
// 4x4), or in 3D s = [x, y, z, vx, vy, vz] (P 6x6). The first reading decides: one with a
// z starts a 3D filter (k.D = 3). A 3D reading may carry a full 3x3 covariance (m.cov),
// for a camera that is much less sure of depth than of direction; otherwise sigma^2 I.
// The 2D arithmetic is exactly what it was before 3D existed, so 2D results don't move.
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
// Limit:   nothing real moves faster than estimators.maxSpeedMps. A GPU answer that would
//          need the ball to teleport can't count toward a recovery, a recovery can't start
//          at a made-up speed, and the filter never carries a velocity above the limit.
// Fallback: a GPU frame can carry other, lower-scored detections (m.alts). With
//          estimators.associate on, when the top pick fails the gate the filter may
//          update with the alt closest to where it expected the ball ("data
//          association"). Alts only update; they never count as the GPU agreeing.
// Check:   the local detector is either on the ball (about 1 cm off) or locked onto a
//          dark square (0.3-3 m off). Each GPU answer is compared with the local
//          reading taken at the same moment; if they disagree by more than the local
//          detector normally does, the local detector is muted until a later GPU
//          answer agrees with it again (estimators.localCheck, crossCheck below).

const V0 = 3; // m/s, initial velocity uncertainty (1 sigma)
const RECOVER_VEL_MAX_GAP_MS = 500; // velocity from two authority readings only if closer than this

/**
 * A filter is plain data, so it can be copied into a snapshot (rewind keeps one per
 * measurement). Besides the Kalman state it remembers three things for the authority rule:
 *   authMisses  how many authority readings in a row the gate has rejected
 *   lastAuth    the newest authority candidate it USED, { t, x, y } (or null): the one it
 *               accepted, or the rejected primary that advanced the streak. Always a
 *               primary, never an alt. Its recovery velocity comes from the last two.
 *   anchor      the last authority primary it ACCEPTED or reset onto, { t, x, y, sigma }
 *               (or null): the last place the filter and the GPU agreed the ball was. The
 *               speed limit measures "could the ball have got there?" from here.
 * And three for the cross-check of the local detector (estimators.localCheck):
 *   locals      the last LOCAL_RING raw local readings { t, x, y, sigma }, gated or not
 *   resid       the last `window` local-vs-GPU disagreements (meters) that PASSED the check
 *   localOk     the verdict of the last check (true until a check fails)
 *   localFailT  capture time of the GPU reading whose check last failed (or null)
 *   failLast    the GPU primary of the last FAILED check { t, x, y, sigma } since the last
 *               pass (or null); isolate 'persist' compares the next failure with it
 *   checks      { n, oneOff, lastFailed }: how many checks had a verdict, and how many
 *               failures the very next check contradicted (the GPU was the one that was
 *               wrong). isolate 'auto' picks the rule from oneOff / n.
 * And one for learning the local detector's noise (estimators.learnSigma):
 *   sig         { locals: recent local readings { t, x, y }, resid: recent local-vs-GPU
 *               disagreements (meters), sigma: the learned 1-sigma, or null until learned }
 * All times are capture times (when the photo was taken), in ms.
 */
export function createKF() {
  return {
    D: 2, s: [0, 0, 0, 0], P: zeros(), t: 0, ready: false, authMisses: 0, lastAuth: null, anchor: null,
    locals: [], resid: [], localOk: true, localFailT: null, failLast: null,
    checks: { n: 0, oneOff: 0, lastFailed: false },
    sig: { locals: [], resid: [], sigma: null },
  };
}

export function cloneKF(k) {
  return {
    D: k.D, g: k.g, floor: k.floor, s: k.s.slice(), P: k.P.map((r) => r.slice()), t: k.t, ready: k.ready,
    authMisses: k.authMisses, lastAuth: k.lastAuth ? { ...k.lastAuth } : null,
    anchor: k.anchor ? { ...k.anchor } : null,
    // (the entries of locals are never changed after they are stored, so sharing them is safe)
    locals: k.locals.slice(), resid: k.resid.slice(), localOk: k.localOk, localFailT: k.localFailT,
    failLast: k.failLast ? { ...k.failLast } : null,
    checks: { ...k.checks },
    sig: { locals: k.sig.locals.slice(), resid: k.sig.resid.slice(), sigma: k.sig.sigma },
  };
}

/** Initialise from a single position measurement (z given: a 3D filter; cov: its 3x3 covariance). */
export function initKF(k, x, y, sigma, tMs, z = null, cov = null) {
  if (z != null) return initKF3(k, x, y, z, sigma, cov, tMs);
  k.D = 2;
  const r = Math.max(sigma, 1e-3) ** 2;
  k.s = [x, y, 0, 0];
  // (initKF leaves authMisses, lastAuth and anchor alone: they are the gate's memory, not the state.)
  k.P = zeros();
  k.P[0][0] = r; k.P[1][1] = r; k.P[2][2] = V0 * V0; k.P[3][3] = V0 * V0;
  k.t = tMs;
  k.ready = true;
}

/** Predict forward to tMs in place. Never goes backwards. */
export function predictKF(k, tMs, accelNoise) {
  if (k.D === 3) return predictKF3(k, tMs, accelNoise);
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

/** Position measurement update (H picks x and y; in 3D also z). */
export function updateKF(k, mx, my, sigma, mz = null, cov = null) {
  if (k.D === 3) return updateKF3(k, [mx, my, mz ?? k.s[2]], R3(sigma, cov));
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
export function innovationD2(k, mx, my, sigma, mz = null, cov = null) {
  if (k.D === 3) return innovation3(k, [mx, my, mz ?? k.s[2]], R3(sigma, cov)).d2;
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
  return rejectsAt(k, { x: m.x, y: m.y, z: m.z, sigma: m.sigma, cov: m.cov }, isAuthority(m, est), est);
}

/** gateRejects for one candidate c = { x, y, z?, sigma, cov? } of a reading. */
function rejectsAt(k, c, auth, est) {
  const chi2 = gateFor(est, k.D);
  if (!(chi2 > 0) || !k.ready) return false;
  if (auth && !(est.authorityRecover > 0)) return false;
  return d2Of(k, c) > chi2;
}

/** innovationD2 for candidate c. */
function d2Of(k, c) {
  return innovationD2(k, c.x, c.y, c.sigma, c.z, c.cov);
}

/**
 * The gate threshold for a D-dimensional filter. estimators.gateChi2 is given for 2D (9.21:
 * chi-square 99% with 2 dof). In 3D the same false-rejection rate needs the 3-dof quantile
 * at the same probability (11.34 for 99%), so a 3D filter is exactly as strict.
 */
export function gateFor(est, D = 2) {
  const g = est?.gateChi2;
  if (!(g > 0) || D !== 3) return g;
  return chi2Same3(g);
}

/**
 * The candidates of one reading (contract: estimators.associate). The primary is the
 * detector's best guess; m.alts are its other detections in the same frame, best first.
 * All of them share the primary's sigma: same camera, same detector, same noise.
 * Association off, or no alts: the primary only, which is the plain rule.
 */
function candidatesOf(m, est) {
  const primary = { x: m.x, y: m.y, z: m.z, sigma: m.sigma, cov: m.cov, alt: false };
  if (!est?.associate || !m.alts?.length) return [primary];
  return [primary, ...m.alts.map((a) => ({ x: a.x, y: a.y, z: a.z, sigma: m.sigma, cov: m.cov, alt: true }))];
}

/** estimators.maxSpeedMps, or 0 when the speed limit is off. */
function speedLimit(est) {
  return est?.maxSpeedMps > 0 ? est.maxSpeedMps : 0;
}

/**
 * Speed-limit rule 1, reachability: could the ball have travelled from the anchor (the
 * last authority position the filter accepted or reset onto) to candidate c, taken at
 * tTaken, without going faster than vmax? The allowance is the distance at top speed,
 * plus 3 sigma of the two positions' noise combined (two noisy readings of a ball
 * standing still can still be a few centimeters apart). |dt|: filter on arrival can see
 * the two photos in the wrong order; the distance limit is the same either way.
 * No anchor yet, or the limit off: anything is reachable.
 */
function reachable(k, c, tTaken, vmax) {
  const a = k.anchor;
  if (!(vmax > 0) || !a) return true;
  const allowed = (vmax * Math.abs(tTaken - a.t)) / 1000 + 3 * Math.hypot(a.sigma, c.sigma);
  return dist(c, a) <= allowed;
}

/**
 * Speed-limit rule 3: if the filter's velocity is faster than vmax, scale it down to vmax
 * (same direction). P is left as it is: the clamp moves the estimate onto what is
 * physically possible, it adds no information, so the filter keeps the uncertainty it
 * had (slightly pessimistic, which is the safe side; the next measurements tighten it).
 */
function clampVelocity(k, vmax) {
  if (!(vmax > 0)) return;
  const D = k.D;
  const v = D === 3 ? Math.hypot(k.s[3], k.s[4], k.s[5]) : Math.hypot(k.s[2], k.s[3]);
  if (v > vmax) {
    const f = vmax / v;
    for (let i = D; i < 2 * D; i++) k.s[i] *= f;
  }
}

// --- Cross-check of the local detector against the GPU (estimators.localCheck) ----------
// Textbook name: sensor fault detection and isolation with a redundant reference sensor
// (a "residual test"). The gate alone can't catch a local detector that sits on a decoy:
// at 30 Hz it drags the filter along, so its own readings soon look normal. The GPU is
// a second opinion the local detector can't drag. So at every GPU answer, compare it
// with the local reading captured at (nearly) the same moment: if they disagree by more
// than the local detector usually does, stop using the local detector until a later GPU
// answer agrees with it again. "Usually" is learned online: the median of the last
// `window` disagreements that passed (before MIN_RESID exist, the median the two
// configured sigmas predict), times `mult`, never tighter than FLOOR_SIGMAS GPU sigmas.
// Only passing disagreements are learned, so a decoy is never learned as normal noise.
// Everything lives in the filter state, so rewind re-decides it in capture order.
const LOCAL_RING = 16;     // raw local readings kept (about 0.5 s at 30 Hz, > the GPU's lag)
const MIN_RESID = 5;       // the learned spread is used once this many checks have passed
const FLOOR_SIGMAS = 3;    // the tolerance is never tighter than this many GPU sigmas
const RAYLEIGH_MEDIAN = Math.sqrt(2 * Math.LN2); // median distance of a 2D gaussian, in sigmas
const CHI3_MEDIAN = 1.5381722; // median distance of a 3D gaussian, in sigmas (chi, 3 dof)

// --- Learning the local detector's noise (estimators.learnSigma) ----------------------
// A fast detector's 1-sigma is not a constant the integrator can know: the same layer told
// "0.30 m" smooths away a 3.5 cm sensor on real footage (scripts/footage-local.mjs: rewind
// 9.5 cm, worse than newest arrival's 6.7; told 0.03 m, 6.0). So learn it from the one
// yardstick the robot has: at each authority (GPU) reading, the local reading taken at
// nearly the same moment. Their distance r has median RAYLEIGH_MEDIAN * hypot(sl, sa) for
// gaussian noise, so sl = sqrt((median r / RAYLEIGH_MEDIAN)^2 - sa^2), with sa the GPU's
// own (configured) sigma. The median over `window` checks shrugs off a decoy lock-on as
// long as it is less than half the window. Clamped to [minM, maxM]; used for local
// readings once minSamples checks exist (before that, the reading's own sigma).
// Use it only with a fast detector that checks itself (live.sceneryMap / localAppearance):
// the median learns how noisy the detector is when it is RIGHT, so a detector that also
// locks onto decoys is then trusted more while it drags (30 GDINO recordings, replay:
// adaptive median 15.2 -> 20.3 cm; lock-on bench: 64.8 -> 110.5 s more than 1 m off).
// Clean detector: real footage drift 9.8 -> 6.2 cm (window 100); sim, both checks on,
// VLM profile 2.6 -> 2.5 cm, GDINO profile 8.2 -> 9.7 cm. Textbook
// relatives: innovation-based adaptive estimation of R (Mehra 1970), here against a second
// sensor rather than the filter's own innovations, so a filter that is being dragged
// can't learn its drag as noise. In the filter state, so rewind re-learns in capture order.
const SIG_RING = 64; // local readings kept: ~2 s at 30 Hz, more than the slowest referee's lag

/** Linear-interpolated q-quantile of a sorted array (q = 0.5: the median). */
function quantileOf(sorted, q) {
  const p = q * (sorted.length - 1), i = Math.floor(p), f = p - i;
  return i + 1 < sorted.length ? sorted[i] * (1 - f) + sorted[i + 1] * f : sorted[i];
}

/** estimators.learnSigma with its defaults filled in, or null when off. */
function learnConfig(est) {
  const c = est?.learnSigma;
  if (!c) return null;
  return { window: c.window ?? 30, minSamples: c.minSamples ?? 8, maxDtMs: c.maxDtMs ?? 50, minM: c.minM ?? 0.01, maxM: c.maxM ?? 2, quantile: c.quantile ?? 0.5, tailRatio: c.tailRatio ?? 0 };
}

/**
 * Learn from measurement m (taken at tTaken) and return the reading the filter should
 * use: a local reading with the learned sigma once there is one, anything else unchanged.
 */
function learnSigma(k, m, auth, tTaken, cfg) {
  const g = k.sig;
  if (!auth) {
    g.locals.push({ t: tTaken, x: m.x, y: m.y, z: m.z });
    if (g.locals.length > SIG_RING) g.locals.shift();
    return g.sigma != null ? { ...m, sigma: g.sigma } : m;
  }
  let best = null;
  for (const l of g.locals) {
    const dt = Math.abs(l.t - tTaken);
    if (dt <= cfg.maxDtMs && (!best || dt < Math.abs(best.t - tTaken))) best = l;
  }
  if (!best) return m;
  g.resid.push(dist(m, best));
  if (g.resid.length > cfg.window) g.resid.shift();
  if (g.resid.length >= cfg.minSamples) {
    const sr = g.resid.slice().sort((a, b) => a - b);
    // tailRatio > 0 (off by default): does a gaussian fit? Its 90th percentile distance is
    // 1.82x its median; a much heavier tail means a two-mode sensor, and then the configured
    // sigma is kept. Measured, it can't help: the referee's own mistakes (a VLM's bad
    // answers, the GPU jumping to a parked car) make heavy tails too, so it also throws away
    // the cases where learning wins.
    const q50 = quantileOf(sr, 0.5), q90 = quantileOf(sr, 0.9);
    if (cfg.tailRatio > 0 && q90 > cfg.tailRatio * q50) { g.sigma = null; return m; }
    // The q-quantile of r, as a 2D gaussian's: r_q = sigma * sqrt(-2 ln(1 - q)). (3D: the
    // chi distribution with 3 dof, solved numerically.)
    const rq = m.z != null ? Math.sqrt(chi2Quantile3(cfg.quantile)) : Math.sqrt(-2 * Math.log(1 - cfg.quantile));
    const both = quantileOf(sr, cfg.quantile) / rq;
    const sl = Math.sqrt(Math.max(0, both * both - m.sigma * m.sigma));
    g.sigma = Math.min(cfg.maxM, Math.max(cfg.minM, sl));
  }
  return m;
}

/** estimators.localCheck with its defaults filled in, or null when the check is off. */
function checkConfig(est, vmax) {
  const c = est?.localCheck;
  // It needs the speed limit: step 4 (believe a GPU answer that caught the local
  // detector out) is only safe for a GPU answer the ball could have reached.
  if (!c || !(c.mult > 0) || !(vmax > 0)) return null;
  return {
    mult: c.mult, window: c.window ?? 20, maxDtMs: c.maxDtMs ?? 50, freshMs: c.freshMs ?? 350, muteMs: c.muteMs ?? Infinity,
    rejoinSigmaM: c.rejoinSigmaM ?? 0.4, isolate: c.isolate ?? null, muteMaxMs: c.muteMaxMs ?? 3000, maxTolM: c.maxTolM ?? Infinity,
    // isolate 'auto': above this rate of one-off failures the GPU counts as fallible, and
    // the check switches to 'persist' with mult `fallibleMult`. `priorChecks` imaginary
    // checks with no one-off failure start it off trusting the GPU.
    fallibleRate: c.fallibleRate ?? 0.05, fallibleMult: c.fallibleMult ?? 6, priorChecks: c.priorChecks ?? 20,
  };
}

/** innovationD2 with the filter's position covariance shrunk so no sigma exceeds capM. */
function cappedD2(k, m, capM) {
  const c = cloneKF(k);
  const cap2 = capM * capM, D = c.D;
  for (let i = 0; i < D; i++) if (c.P[i][i] > cap2) {
    const f = Math.sqrt(cap2 / c.P[i][i]);
    for (let j = 0; j < 2 * D; j++) { c.P[i][j] *= f; c.P[j][i] *= f; } // keeps P consistent (scales row and column)
  }
  return innovationD2(c, m.x, m.y, m.sigma, m.z, m.cov);
}

/** The disagreement (meters) above which the next check fails. */
export function localTolerance(k, authSigma, localSigma, mult) {
  let spread;
  if (k.resid.length >= MIN_RESID) {
    const s = k.resid.slice().sort((a, b) => a - b);
    const n = s.length;
    spread = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  } else spread = (k.D === 3 ? CHI3_MEDIAN : RAYLEIGH_MEDIAN) * Math.hypot(localSigma, authSigma);
  return Math.max(FLOOR_SIGMAS * authSigma, mult * spread);
}

/**
 * Compare GPU candidate c (taken at tTaken) with the stored local reading nearest in
 * capture time, within maxDtMs. Sets k.localOk and learns a passing disagreement.
 * Returns true when this check FAILED (the GPU just caught the local detector out).
 * No local reading near that moment: nothing to judge, the verdict stays as it was.
 */
function crossCheck(k, c, tTaken, cfg) {
  const v = crossVerdict(k, c, tTaken, cfg);
  if (!v) return false;
  k.localOk = v.pass;
  if (!k.localOk) k.localFailT = tTaken;
  return !k.localOk;
}

/** The rule in force for this reading: 'persist' or 'trust' (the GPU is believed at once). */
function ruleOf(k, cfg) {
  if (cfg.isolate === 'persist') return 'persist';
  if (cfg.isolate === 'auto' && gpuFallible(k, cfg)) return 'persist';
  return 'trust';
}

/**
 * The check itself, without deciding anything: does GPU candidate c agree with the stored
 * local reading nearest in capture time (within maxDtMs)? Learns a passing disagreement.
 * Returns { pass } or null when there is no local reading that close.
 */
function crossVerdict(k, c, tTaken, cfg, mult = cfg.mult) {
  let best = null;
  for (const l of k.locals) {
    const dt = Math.abs(l.t - tTaken);
    if (dt <= cfg.maxDtMs && (!best || dt < Math.abs(best.t - tTaken))) best = l;
  }
  if (!best) return null;
  const r = dist(c, best);
  const pass = r <= Math.min(cfg.maxTolM, localTolerance(k, c.sigma, best.sigma, mult));
  if (pass) {
    k.resid.push(r);
    if (k.resid.length > cfg.window) k.resid.shift();
  }
  // The track record, whichever rule is in use: a failure the next check contradicts was
  // a one-off, which (the local detector was fine just before and just after) means the
  // GPU was the one that was wrong.
  const h = k.checks;
  if (h.lastFailed && pass) h.oneOff++;
  h.n++;
  h.lastFailed = !pass;
  return { pass };
}

/**
 * isolate 'auto': is the GPU fallible? Its rate of one-off failures, with priorChecks
 * imaginary clean checks in front so it starts off trusted. A GPU detector that is
 * right 99% of the time stays under fallibleRate and keeps the rule that believes it at
 * once; a vision-language model that is off by more than the tolerance on 10-20% of its
 * answers goes over it within a few dozen answers and gets the persistence rule.
 */
export function gpuFallible(k, cfg) {
  const h = k.checks;
  return h.oneOff / (h.n + cfg.priorChecks) > cfg.fallibleRate;
}

/**
 * isolate 'persist': who is wrong when the GPU and the local detector disagree?
 * The old rule assumes the GPU is always right. That holds for a GPU detector that is
 * accurate and answers 10 times a second; it fails for a vision-language model that
 * answers once a second and is sometimes wrong. Then a one-off VLM mistake mutes a local
 * detector that was right, and a local detector slowly sliding onto a decoy goes
 * uncaught, because the 300 ms mute ends long before the next check.
 * The evidence used instead is persistence. The two sensors fail differently: the VLM
 * looks at every frame from scratch, so its mistakes rarely repeat; the local detector
 * tracks, so once it is on a decoy it stays there. So:
 *   - a pass clears everything: the local detector is fine;
 *   - one failure is ambiguous: nothing is muted, the GPU answer faces the normal gate;
 *   - a failure right after another, whose GPU answer is consistent with the previous
 *     failing one (reachable from it at the speed limit), means two independent looks
 *     agree with each other and not with the local detector: it is ISOLATED. The filter
 *     resets onto the GPU answer (the local detector has been dragging it) and the local
 *     detector stays muted until a check passes again (at most muteMaxMs, so a GPU that
 *     goes quiet can't mute it for ever);
 *   - a failure whose GPU answer is NOT consistent with the previous one means the GPU
 *     is the erratic one: it just becomes the new comparison point.
 * Returns 'isolated' when this reading isolated the local detector, else null.
 */
function persistCheck(k, c, tTaken, cfg, vmax, mult = cfg.mult) {
  const v = crossVerdict(k, c, tTaken, cfg, mult);
  if (!v) return null;
  if (v.pass) {
    k.localOk = true;
    k.failLast = null;
    return null;
  }
  const prev = k.failLast;
  k.failLast = { t: tTaken, x: c.x, y: c.y, z: c.z, sigma: c.sigma };
  const consistent = !!prev && tTaken > prev.t &&
    dist(c, prev) <= (vmax * (tTaken - prev.t)) / 1000 + 3 * Math.hypot(c.sigma, prev.sigma);
  if (!consistent) return null;
  const was = k.localOk;
  k.localOk = false;
  k.localFailT = tTaken;
  return was ? 'isolated' : null; // already muted: the mute is just extended
}

/**
 * One measurement, start to finish, shared by both Kalman strategies:
 * start the filter, or predict to tMs, gate the primary, and then update, fall back to
 * an alt, skip, or recover. `tMs` is the time the strategy believes m was taken (rewind: tCapture;
 * filter on arrival, true to its bug: the arrival time). `est` is config.estimators.
 * Changes k in place.
 *
 * Fallback (estimators.associate): the primary is always gated first, and used if it
 * passes. Only if it fails, the alt with the smallest d2 (closest to where the filter
 * expected the ball, in standard deviations) is gated, and used to update if it passes.
 * When the GPU's top pick is a pale ball 4 m away but the real ball is its second guess,
 * the real ball still gets in. Everything below (the counter, reachability, recovery)
 * looks at the primary only, as if there were no alts: see the comment in the code.
 *
 * The authority rule, step by step. Only authority readings move the counter:
 *   - an authority reading whose PRIMARY the gate accepts resets k.authMisses to 0
 *     (an accepted alt does not);
 *   - one whose primary the gate rejects adds 1. A single false detection stops here.
 *     With the speed limit on, it only adds 1 if the primary is REACHABLE (see
 *     reachable()): the ball could have got there from the anchor. If not, the reading
 *     is a teleport: counted as implausible, and the counter neither moves nor resets, so a
 *     streak of decoy answers can't build up a recovery onto the decoy.
 *   - when the count reaches authorityRecover, the authority has disagreed that many
 *     times in a row, so the filter is the one that has drifted. It RECOVERS: restart
 *     at the primary, with the velocity from the last two authority primaries it used (if they were captured less than 500 ms apart and imply a
 *     possible speed, else 0), and the same large uncertainty as a brand-new filter.
 *     The count goes back to 0.
 * Readings from other sensors never change the count, so a local detector stuck on a
 * decoy, sending 3 readings for every GPU answer, can't keep resetting it.
 *
 * Returns { gated, recovered, implausible, associated }. A recovering reading counts as
 * gated too: it was rejected by the gate, and then the filter gave in to it. An
 * implausible reading is gated as well (rejected, and not even a recovery candidate).
 * associated: the filter updated with an alt because the primary was gated (the reading
 * still counts as gated). A recovery on the same reading overrides that update, so a
 * recovering reading is never associated.
 *
 * The cross-check (estimators.localCheck, see crossCheck above), when it is on:
 *   - every local reading is remembered (k.locals), whatever happens to it next;
 *   - a reachable GPU primary, on a started filter, is compared with the local reading
 *     taken at the same moment, which sets k.localOk;
 *   - while k.localOk is false, local readings are rejected before the gate (gated);
 *   - a GPU primary whose check just FAILED, while the anchor is at most freshMs old, is
 *     accepted without the gate (the filter disagreed with it only because the local
 *     detector, now caught, dragged it): an update, the streak reset, a new anchor.
 *     With an older anchor reachability says little, so the usual gate decides.
 */
export function applyGated(k, m, tMs, est) {
  const auth = isAuthority(m, est);
  const vmax = speedLimit(est);
  // Remember authority readings by CAPTURE time, for the recovery velocity and the anchor.
  const tTaken = m.tCapture ?? tMs;
  const learn = learnConfig(est);
  if (learn) m = learnSigma(k, m, auth, tTaken, learn);
  const cands = candidatesOf(m, est);
  const out = (gated, recovered = false, implausible = false, associated = false) =>
    ({ gated, recovered, implausible, associated });

  const chk = checkConfig(est, vmax);
  let caught = false; // this GPU reading caught the local detector out: believe it
  let isolated = false; // isolate 'persist': this GPU reading isolated the local detector
  if (chk && !auth) {
    k.locals.push({ t: tTaken, x: m.x, y: m.y, z: m.z, sigma: m.sigma });
    if (k.locals.length > LOCAL_RING) k.locals.shift();
  } else if (chk && k.ready && reachable(k, cands[0], tTaken, vmax)) {
    const rule = ruleOf(k, chk);
    if (rule === 'persist') {
      const mult = chk.isolate === 'auto' ? chk.fallibleMult : chk.mult;
      isolated = persistCheck(k, cands[0], tTaken, chk, vmax, mult) === 'isolated';
    } else caught = crossCheck(k, cands[0], tTaken, chk) && !!k.anchor && Math.abs(tTaken - k.anchor.t) <= chk.freshMs;
  }

  if (!k.ready) {
    k.g = est?.gravity > 0 ? est.gravity : 0; // 3D only: a known downward acceleration (m/s^2)
    k.floor = k.g > 0 && est?.floor ? { ...est.floor } : null; // 3D only: and a floor it bounces on
    // The first measurement starts the filter, whichever sensor it came from: there is
    // no prediction to compare it with, so there is nothing to choose a candidate by
    // either. It starts from the primary (the detector's own best guess).
    const c = cands[0];
    initKF(k, c.x, c.y, c.sigma, tMs, c.z, c.cov);
    if (auth) useAuth(k, c, tTaken, true);
    return out(false);
  }
  predictKF(k, tMs, est.accelNoise);
  if (isolated) {
    // Two consistent GPU answers in a row say the local detector is on something else, and
    // it has been dragging the filter: start again from the GPU answer, moving the way the
    // two GPU answers moved (if that is a possible speed), with a new filter's uncertainty.
    const c = cands[0], prev = k.lastAuth;
    initKF(k, c.x, c.y, c.sigma, k.t, c.z, c.cov);
    const gap = prev ? tTaken - prev.t : Infinity;
    if (gap > 0 && gap < 3000) {
      const v = velocityBetween(prev, c, gap);
      if (speedOf(v) <= vmax) setVelocity(k, v);
    }
    k.authMisses = 0;
    useAuth(k, c, tTaken, true);
    return out(true, true);
  }
  // isolate 'persist': muted until a check passes, but at most muteMaxMs.
  const persistNow = chk && ruleOf(k, chk) === 'persist';
  if (persistNow && !auth && !k.localOk) {
    if (!(tTaken - k.localFailT > chk.muteMaxMs)) return out(true);
    if (cappedD2(k, m, chk.rejoinSigmaM) > gateFor(est, k.D)) return out(true);
  }
  // Muted: the GPU caught the local detector out. But only for muteMs after that GPU photo:
  // if the GPU then goes quiet (a 900 ms latency spike happens live), a mute that waits for
  // the next GPU answer leaves the filter coasting blind, even when the local detector is
  // back on the ball. After muteMs the local readings face the normal gate again, which by
  // then is anchored on the GPU answer that caught the mismatch, so a decoy far away still
  // fails it.
  if (chk && !persistNow && !auth && !k.localOk) {
    if (!(tTaken - k.localFailT > chk.muteMs)) return out(true);
    // ...and while it is still under suspicion, it must be near where we expect the ball by
    // an absolute yardstick: the gate is computed as if the filter's position sigma were at
    // most rejoinSigmaM. (The normal gate widens while the GPU is quiet, which is exactly
    // when a decoy 2 m away would slip in.)
    if (cappedD2(k, m, chk.rejoinSigmaM) > gateFor(est, k.D)) return out(true);
  }

  const primary = cands[0];
  if (caught || !rejectsAt(k, primary, auth, est)) {
    updateKF(k, primary.x, primary.y, primary.sigma, primary.z, primary.cov);
    clampVelocity(k, vmax);
    if (auth) {
      k.authMisses = 0;
      useAuth(k, primary, tTaken, true);
    }
    return out(false);
  }

  // The top pick is too surprising. Is one of the runner-ups where we expect the ball?
  // Take the nearest one (ties: the higher-scored one) if it passes the gate, and update
  // with it. That rescues a frame where the GPU's top pick is a pale ball but the real
  // ball is in its list.
  //
  // It only UPDATES the filter. It does not speak for the authority: the streak, the
  // anchor and lastAuth below follow the primary alone, exactly as without alts. Why: a
  // GPU frame carries plenty of low-scored junk all over the floor. If a filter has drifted
  // (say the local detector dragged it onto a dark square), some junk alt will usually sit
  // right next to it. If accepting that alt counted as "the authority agrees", the streak
  // would reset every frame and the filter would never be pulled back. Nearest-neighbour
  // association confirms whatever the filter already believes; only the primary's
  // persistence can overrule it.
  let used = null;
  if (cands.length > 1) {
    let bestD2 = Infinity;
    for (let i = 1; i < cands.length; i++) {
      const d2 = d2Of(k, cands[i]);
      if (d2 < bestD2) { used = cands[i]; bestD2 = d2; }
    }
    // (used stays null if every alt's d2 is NaN or infinite: junk coordinates.)
    if (!used || rejectsAt(k, used, auth, est)) used = null;
    else {
      updateKF(k, used.x, used.y, used.sigma, used.z, used.cov);
      clampVelocity(k, vmax);
    }
  }
  const associated = used !== null;
  if (!auth) return out(true, false, false, associated);

  // A rejected authority reading (its primary). Could it be the real ball?
  const rc = reachable(k, primary, tTaken, vmax) ? primary : null;
  if (!rc) return out(true, false, true, associated); // a teleport: ignored, streak untouched

  const prevAuth = k.lastAuth;
  useAuth(k, rc, tTaken, false);
  k.authMisses++;
  if (k.authMisses < est.authorityRecover) return out(true, false, false, associated);

  // Recover: believe the authority over our own drifted picture.
  initKF(k, rc.x, rc.y, rc.sigma, k.t, rc.z, rc.cov); // k.t is tMs now (or later, if the filter never goes back)
  // Velocity = distance / time between the two photos. Capture times, even for filter
  // on arrival: two answers can land 10 ms apart after being taken 100 ms apart, and
  // dividing by 10 ms would invent a speed ten times too high. If the two arrived in
  // the wrong order (gap < 0) or are too far apart to say anything, use 0.
  const gap = prevAuth ? tTaken - prevAuth.t : Infinity;
  if (gap > 0 && gap < RECOVER_VEL_MAX_GAP_MS) {
    const v = velocityBetween(prevAuth, rc, gap);
    // Speed-limit rule 2: two answers on DIFFERENT objects (a pale ball, then the real
    // one 4 m away, 100 ms later) imply 40 m/s. That is not a speed, it is a mix-up: start
    // still (0) and let the next readings find the real velocity.
    if (!(vmax > 0) || speedOf(v) <= vmax) setVelocity(k, v);
  }
  clampVelocity(k, vmax); // (a no-op after rule 2; kept so every reset ends clamped)
  useAuth(k, rc, tTaken, true); // the filter now agrees with it: the new anchor
  k.authMisses = 0;
  return out(true, true, false, false); // the reset overrides any alt update above
}

/**
 * The filter used authority candidate c (taken at tTaken): remember it for the recovery
 * velocity, and, if the filter accepted it or reset onto it (agreed), as the anchor.
 */
function useAuth(k, c, tTaken, agreed) {
  k.lastAuth = { t: tTaken, x: c.x, y: c.y, z: c.z };
  if (agreed) k.anchor = { t: tTaken, x: c.x, y: c.y, z: c.z, sigma: c.sigma };
}

/** The filter's guess at tMs, without changing the filter. Returns a contract Estimate. */
export function peekKF(k, tMs, accelNoise) {
  if (!k.ready) return null;
  const c = cloneKF(k);
  predictKF(c, tMs, accelNoise);
  if (c.D === 3) {
    return {
      x: c.s[0], y: c.s[1], z: c.s[2], vx: c.s[3], vy: c.s[4], vz: c.s[5],
      sigma: Math.sqrt(Math.max(0, (c.P[0][0] + c.P[1][1] + c.P[2][2]) / 3)),
    };
  }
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

// --- 3D --------------------------------------------------------------------------------
// The same filter with z: state [x, y, z, vx, vy, vz]. Kept apart from the 2D code above
// so the 2D numbers stay bit-identical.

/** Distance between two positions; in 3D when both have a z. */
export function dist(a, b) {
  return a.z != null && b.z != null
    ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
    : Math.hypot(a.x - b.x, a.y - b.y);
}

/** Velocity (m/s) from position a to b, gapMs apart: [vx, vy] or [vx, vy, vz]. */
function velocityBetween(a, b, gapMs) {
  const v = [((b.x - a.x) * 1000) / gapMs, ((b.y - a.y) * 1000) / gapMs];
  if (a.z != null && b.z != null) v.push(((b.z - a.z) * 1000) / gapMs);
  return v;
}
const speedOf = (v) => (v.length === 3 ? Math.hypot(v[0], v[1], v[2]) : Math.hypot(v[0], v[1]));
function setVelocity(k, v) {
  for (let i = 0; i < k.D; i++) k.s[k.D + i] = v[i] ?? 0;
}

/** The 3x3 measurement covariance: m.cov if given, else sigma^2 I. */
function R3(sigma, cov) {
  // (a floor of 1 mm on each axis, as sigma has in 2D, so a perfect sensor can't make S singular)
  if (cov) return cov.map((r, i) => r.map((v, j) => (i === j ? Math.max(v, 1e-6) : v)));
  const r = Math.max(sigma, 1e-3) ** 2;
  return [[r, 0, 0], [0, r, 0], [0, 0, r]];
}

/**
 * estimators.floor { z, restitution, roll } with gravity: fly for dt seconds under g and
 * bounce on the floor at height z (vertical speed x restitution, horizontal x roll), as
 * many times as dt holds. The covariance still uses the straight-line F: a bounce is a
 * kink the linear model can't carry, and the next readings settle it.
 */
function flyWithBounces(s0, dt, g, floor) {
  let [x, y, z, vx, vy, vz] = s0;
  const fz = floor.z ?? 0, e = floor.restitution ?? 0.6, roll = floor.roll ?? 1;
  let left = dt;
  for (let i = 0; i < 4 && left > 0; i++) {
    // When does z + vz t - g t^2 / 2 reach fz? (the later root: going down)
    const a = -g / 2, b = vz, c = z - fz;
    const disc = b * b - 4 * a * c;
    const tHit = disc >= 0 ? (-b - Math.sqrt(disc)) / (2 * a) : Infinity;
    if (!(tHit > 1e-9 && tHit < left)) {
      x += vx * left; y += vy * left; z += vz * left - (g * left * left) / 2; vz -= g * left;
      left = 0;
      break;
    }
    x += vx * tHit; y += vy * tHit; vz = -(vz - g * tHit) * e; z = fz; vx *= roll; vy *= roll;
    left -= tHit;
  }
  if (left > 0) { x += vx * left; y += vy * left; } // (bounces too small to follow: roll on)
  if (z < fz) { z = fz; if (vz < 0) vz = 0; }
  return [x, y, z, vx, vy, vz];
}

function initKF3(k, x, y, z, sigma, cov, tMs) {
  k.D = 3;
  const R = R3(sigma, cov);
  k.s = [x, y, z, 0, 0, 0];
  k.P = zerosN(6);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) k.P[i][j] = R[i][j];
  for (let i = 3; i < 6; i++) k.P[i][i] = V0 * V0;
  k.t = tMs;
  k.ready = true;
}

function predictKF3(k, tMs, accelNoise) {
  const dt = Math.max(0, tMs - k.t) / 1000;
  if (dt > 0) {
    const s = k.s, g = k.g || 0;
    // estimators.gravity (k.g): the target is known to fall at g whenever nothing holds it up.
    k.s = k.floor ? flyWithBounces(s, dt, g, k.floor)
      : [s[0] + s[3] * dt, s[1] + s[4] * dt, s[2] + s[5] * dt - (g * dt * dt) / 2, s[3], s[4], s[5] - g * dt];
    const F = identityN(6);
    for (let i = 0; i < 3; i++) F[i][i + 3] = dt;
    const q = accelNoise * accelNoise;
    const q11 = (q * dt ** 3) / 3, q12 = (q * dt ** 2) / 2, q22 = q * dt;
    const Q = zerosN(6);
    for (let i = 0; i < 3; i++) {
      Q[i][i] = q11; Q[i][i + 3] = q12; Q[i + 3][i] = q12; Q[i + 3][i + 3] = q22;
    }
    k.P = addN(mulN(mulN(F, k.P), transposeN(F)), Q);
  }
  k.t = Math.max(k.t, tMs);
}

/** Innovation v = z - Hs, its covariance S = HPH' + R and its inverse, and d2 = v' S^-1 v. */
function innovation3(k, zm, R) {
  const P = k.P;
  const S = [0, 1, 2].map((i) => [0, 1, 2].map((j) => P[i][j] + R[i][j]));
  const Si = inv3(S);
  const v = [zm[0] - k.s[0], zm[1] - k.s[1], zm[2] - k.s[2]];
  let d2 = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) d2 += v[i] * Si[i][j] * v[j];
  return { v, Si, d2 };
}

function updateKF3(k, zm, R) {
  const { v, Si } = innovation3(k, zm, R);
  const P = k.P;
  // K = P H' S^-1 (6x3); P H' is the first three columns of P
  const K = P.map((row) => [0, 1, 2].map((j) => row[0] * Si[0][j] + row[1] * Si[1][j] + row[2] * Si[2][j]));
  k.s = k.s.map((x, i) => x + K[i][0] * v[0] + K[i][1] * v[1] + K[i][2] * v[2]);
  const IKH = identityN(6);
  for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) IKH[i][j] -= K[i][j];
  const Pn = mulN(IKH, P);
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) {
    const m = (Pn[i][j] + Pn[j][i]) / 2;
    Pn[i][j] = m; Pn[j][i] = m;
  }
  k.P = Pn;
}

function inv3(A) {
  const [[a, b, c], [d, e, f], [g, h, i]] = A;
  const A0 = e * i - f * h, B0 = -(d * i - f * g), C0 = d * h - e * g;
  const det = a * A0 + b * B0 + c * C0;
  return [
    [A0 / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B0 / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C0 / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

// Chi-square with 3 dof: CDF F(x) = erf(sqrt(x/2)) - sqrt(2x/pi) exp(-x/2).
function erf(x) {
  // Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7), enough for thresholds.
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const chi2Cdf3 = (x) => (x <= 0 ? 0 : erf(Math.sqrt(x / 2)) - Math.sqrt((2 * x) / Math.PI) * Math.exp(-x / 2));
/** The x with chi2Cdf3(x) = p (bisection). */
export function chi2Quantile3(p) {
  let lo = 0, hi = 200;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (chi2Cdf3(mid) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
const sameCache = new Map();
/** The 3-dof threshold with the same tail probability as g has with 2 dof (9.21 -> 11.34). */
function chi2Same3(g) {
  if (!sameCache.has(g)) sameCache.set(g, chi2Quantile3(1 - Math.exp(-g / 2)));
  return sameCache.get(g);
}

function zerosN(n) {
  return Array.from({ length: n }, () => new Array(n).fill(0));
}
function identityN(n) {
  const I = zerosN(n);
  for (let i = 0; i < n; i++) I[i][i] = 1;
  return I;
}
function mulN(A, B) {
  const n = A.length, m = B[0].length, p = B.length;
  const C = Array.from({ length: n }, () => new Array(m).fill(0));
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
    let sum = 0;
    for (let k = 0; k < p; k++) sum += A[i][k] * B[k][j];
    C[i][j] = sum;
  }
  return C;
}
function transposeN(A) {
  return A[0].map((_, j) => A.map((row) => row[j]));
}
function addN(A, B) {
  return A.map((row, i) => row.map((v, j) => v + B[i][j]));
}
