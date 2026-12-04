// Shared contract for Lag Lab. Every module codes against this file.
// Owned by the integrator: agents read it, they do not change it.
//
// Units: time in integer milliseconds, distance in meters, velocity in m/s.
// The world origin is the top-left corner, x to the right, y down (matches canvas).

/** Fixed simulation step. The world only ever advances in whole ticks. */
export const TICK_MS = 10;

/** Default configuration. `createWorld(config)` deep-merges a patch over this. */
export const DEFAULTS = {
  seed: 1,
  // dims 3: the target, the readings, the estimates and the robots get a z (height, 0 to
  // depth). The cameras then sit at camera3d.pos and see depth much worse than direction
  // (sensors.*.depthNoiseM at camera3d.rangeRefM; src/sim/sensors.js measure3d).
  world: { width: 20, height: 12, dims: 2, depth: 6, camera3d: { pos: [10, -1, 4], rangeRefM: 8, cov: true } },

  // How the true target moves.
  //  'wander'  smooth random maneuvers (Ornstein-Uhlenbeck acceleration), bounces off walls
  //  'loop'    a figure-eight (Lissajous) at constant period
  //  'zigzag'  straight legs with sharp 90-120 degree turns every ~1.5 s (punishes extrapolation)
  //  'pointer' follows the mouse/finger position set with world.setPointer(), speed-limited
  //  'throw'   3D only (world.dims 3): a ball thrown, falling under gravity, bouncing
  //  (in 3D the others get a changing height too: src/sim/target3d.js)
  target: { motion: 'wander', speed: 2.5 },

  // Two cameras/detectors watching the target. Each measurement is captured at tCapture,
  // gets a per-message latency ~ max(0, latencyMs + N(0, jitterMs)), and arrives at
  // tCapture + latency. Because latency is sampled per message, a later capture can
  // arrive before an earlier one (out of order) when jitter is large relative to the period.
  sensors: {
    fast: { label: 'Local model',  enabled: true, source: 'sim', rateHz: 30, latencyMs: 40,  jitterMs: 15, noiseM: 0.30, dropRate: 0.02, depthNoiseM: 0.8 },
    slow: { label: 'Remote model', enabled: true, source: 'sim', rateHz: 10, latencyMs: 220, jitterMs: 90, noiseM: 0.05, dropRate: 0.05, depthNoiseM: 0.25 },
  },

  // Each estimator drives its own robot so chase quality can be compared too.
  // Robot: desiredVel = gain * (est - pos) + estVel, clamped to maxSpeed; accel clamped to maxAccel.
  robot: { maxSpeed: 3.5, maxAccel: 8, gain: 3 },

  // Which estimator the "main" robot (drawn solid in the UI) uses.
  active: 'rewind',

  estimators: {
    interpDelayMs: 300,   // 'interp' renders the target this far in the past
    accelNoise: 4,        // Kalman process noise (m/s^2 spectral density) for both filters
    historyMs: 1500,      // 'rewind' keeps this much history; measurements captured earlier are dropped
    // 'rewind' (and 'adaptive') raise historyMs to at least p95 lag + intervals x the median
    // authority capture interval, capped at maxMs, once they have seen 8 readings. A slow
    // sensor (a VLM, ~1.3 s late, ~1 Hz) then keeps its answers and enough of them for
    // adaptive to learn from. It never lowers historyMs. null = off (fixed historyMs).
    autoHistory: { intervals: 10, maxMs: 20000 },
    delayHorizonMs: 300,  // 'delayed' fuses readings this far behind now (PX4's delayed horizon); later ones are dropped
    // Outlier gating for the two Kalman filters (kf-arrival, rewind). A measurement whose
    // squared Mahalanobis innovation d2 = v' S^-1 v exceeds gateChi2 is rejected (counted
    // in stats.gated). 9.21 = chi-square 99% for 2 dof. 0 turns gating off.
    // The `authority` sensor (null = none) wins by PERSISTENCE, not by any single reading:
    // its readings are gated like any other, but after `authorityRecover` CONSECUTIVE gated
    // authority readings the filter resets onto the latest one (position from it, velocity
    // from the last two authority readings if they are < 500 ms apart, else 0; P large),
    // counted in stats.recoveries. That rejects a one-off false detection from the GPU, yet
    // still pulls back a filter that drifted onto a decoy. authorityRecover = 0 restores the
    // old rule: the authority is never gated. Rewind decides this in capture order during
    // replay, so its result stays independent of arrival order.
    gateChi2: 9.21,
    authority: 'slow',
    authorityRecover: 3,
    // Physical speed limit: nothing in this world moves faster than maxSpeedMps (the target
    // peaks at 3.65 m/s on 'loop' at the default speed). 0 turns all three uses off:
    //  1. Reachability. Remember the last authority reading the filter ACCEPTED (or reset
    //     onto). A gated authority reading only counts toward the authorityRecover streak if
    //     it could have been reached from there: distance <= maxSpeedMps * dt + 3 * hypot(sigmas).
    //     An unreachable one (a teleport, e.g. the GPU picking a decoy 10 m away) is counted
    //     in stats.implausible and neither advances nor clears the streak.
    //  2. A reset (recovery) starts with velocity 0 if the two readings it would take its
    //     velocity from imply more than maxSpeedMps.
    //  3. No estimator reports or carries a velocity above maxSpeedMps: the two Kalman filters
    //     scale their velocity down after every update/reset, and dead reckoning scales down
    //     the velocity it projects with.
    // Rewind decides all of this in capture order during replay, so it stays order-independent.
    maxSpeedMps: 6,
    // Data association (the fix for the GPU's streaks of wrong picks: its top detection is
    // sometimes a pale ball for several frames in a row, while the real ball is still in its
    // list, scored lower). A measurement may carry `alts`: the other candidates from the same
    // frame (Measurement.alts). With associate on, the two Kalman filters use alts as a
    // FALLBACK that may update the filter but never speaks for the authority:
    //   - the primary is gated first, exactly as without alts. Passes: update with it, done
    //     (alts are ignored even if one is nearer).
    //   - primary gated: take the alt with the smallest d2 (ties: higher score). If it passes
    //     the gate, update with it and count stats.associated. The reading still counts as
    //     gated (its primary was rejected).
    //   - the authority bookkeeping then follows the PRIMARY alone, as if there were no alts:
    //     reachability (rule 1) of the primary, implausible / streak advance, lastAuth, the
    //     anchor, and a recovery reset onto the primary (which overrides any alt update made
    //     on that same reading; that reading is then not counted as associated).
    //   - a filter that is not started yet starts from the primary.
    // Why alts can't vouch: every GPU frame carries low-scored junk all over the floor, so a
    // filter that drifted (the local detector dragged it onto a dark square) almost always
    // finds an alt next to itself. Measured on live recordings (data/recordings/alts,
    // estimate-zigzag-s1): when accepting an alt reset the streak, the filter never got
    // pulled back (11.6 s more than 1 m off, rmse 21 -> 219 cm). Nearest-neighbour
    // association confirms what the filter already believes; only the primary's
    // persistence can overrule it. (An alt can still update a drifted filter while its
    // reachable primary builds that streak, so drift can grow for a few readings; the
    // recovery bounds it. And filter on arrival inherits its own bug here: each extra tight
    // GPU update makes the next stale readings look like outliers to it, so on live data
    // association can add 20-40 cm to its worst moment. Rewind never regressed.)
    // associate off, or a measurement without alts: exactly the rule without association.
    // The other three estimators always use the primary. Rewind re-decides all of it during
    // replay, so it stays order-independent.
    associate: true,
    // Cross-check of the local detector against the GPU (the fix for the local detector's
    // decoy lock-ons). The live local detector has two modes: on the ball (about 1-2 cm
    // off) or locked onto a dark square (0.3-3 m off), never "30 cm off" like its sigma
    // says. Once it has dragged the filter onto a decoy its readings look normal to the
    // gate, and when the GPU goes quiet the gate widens until it lets any decoy in. The
    // GPU is a second opinion it can't drag, so the two Kalman filters judge one against
    // the other (textbook: fault detection and isolation with a redundant reference sensor):
    //   1. Every local reading is remembered (the last 16), whether the gate took it or not.
    //   2. Check: a GPU primary that is reachable (speed-limit rule 1), on a started filter,
    //      is compared with the stored local reading nearest in capture time, within
    //      maxDtMs. They disagree by r meters. Tolerance = max(3 * GPU sigma, mult * the
    //      median of the last `window` disagreements that PASSED); until 5 have passed, the
    //      median comes from the sigmas (sqrt(2 ln 2) * hypot(local, GPU)). r <= tolerance
    //      passes. Only passes are learned, so a decoy is never learned as normal noise.
    //      No local reading that close in time: the verdict stays as it was.
    //   3. After a failed check, local readings captured within muteMs of that GPU photo are
    //      rejected before the gate (counted in stats.gated). Later ones, until a check
    //      passes again, must also pass the gate computed as if the filter's position sigma
    //      were at most rejoinSigmaM (an absolute yardstick: the normal gate widens while the
    //      GPU is quiet, which is when a decoy slips in). Why the mute expires: live, GPU
    //      answers sometimes arrive 900 ms late; a mute that waits for the next GPU answer
    //      left the filter coasting blind while the local detector was right on the ball
    //      (localcheck/on-estimate-wander-s1: rewind 11.9 cm with the check off, 16.3 with a
    //      mute that never expires, 11.1 with muteMs 300). muteMs Infinity = never expires.
    //   4. The GPU reading that failed the check is accepted without the gate (streak
    //      reset, new anchor) if the anchor is at most freshMs old: the filter disagreed
    //      with it only because the local detector, now caught, had dragged it. With an
    //      older anchor (a stale anchor makes a pale ball 3 m away "reachable") the usual
    //      gate, association and recovery decide.
    // On live data the learned spread is 1-2 cm, so the tolerance sits at the 0.15 m floor;
    // on the simulated local detector (honest 0.3 m noise) it is about 1.4 m and almost never
    // fails. Measured on the 22 live recordings in data/recordings (replay, open loop:
    // the local detector's search hint came from the old estimate), rewind: rmse median /
    // worst 18.3 / 36.0 -> 14.9 / 20.8 cm, max error 148 / 274 -> 93 / 185 cm, worst time
    // more than 1 m off 1.6 -> 0.25 s; better on 19 files, none worse, no file's max worse
    // by more than 0.2 cm; filter on arrival rmse 37.0 / 49.5 -> 36.3 / 49.1 cm. The sim
    // bench is unchanged to within 0.01 cm (it has no decoys to catch). It costs about 1%
    // of on-ball local readings (muted for ~100 ms after one bad frame).
    // Live A/B (data/recordings/localcheck, 6 usable runs, 2 spoiled by GPU timeouts) and
    // replay on all 28 recordings with muteMs 300 / rejoinSigmaM 0.3: rewind rmse median /
    // worst 18.3 / 36.0 -> 14.9 / 20.8 cm, max 149 / 274 -> 95 / 182 cm, no file worse
    // than with the check off; flat for muteMs 150-500 and rejoinSigmaM 0.2-0.4.
    // Filter on arrival pays for its own bug here: a caught GPU answer is believed at
    // ARRIVAL time, and the local detector (its only fresh sensor) is muted, so on two live
    // runs with long GPU latency it got worse (worst rmse 53 -> 89 cm). Both filters keep
    // the same rules on purpose: the only difference between them stays WHEN they apply.
    // It needs the speed limit: with maxSpeedMps 0 it is off too. localCheck null (or
    // mult 0) turns it off and restores the previous behaviour exactly. Rewind re-decides
    // all of it in capture order on every replay (its memory is in the snapshots), so it
    // stays order-independent.
    // isolate (opt-in, src/sim/estimators/kf.js): null = the rule above (the GPU is believed).
    // 'persist' = one disagreement mutes nothing, two in a row with consistent GPU answers
    // isolate the local detector. 'auto' = the rule above while the GPU's record says it is
    // reliable, 'persist' (mult 6) once more than 5% of checks are one-off failures. Grounding
    // DINO stays at 0-3.7% (all 30 live recordings identical); a VLM reaches 6.7-16%. Off by
    // default: on 5 closed-loop VLM runs it did not shorten the local detector's lock-ons,
    // which last about as long as two VLM answers plus its lag, whatever the rule.
    localCheck: { mult: 4, window: 20, maxDtMs: 50, freshMs: 350, muteMs: 300, rejoinSigmaM: 0.3 },
    // learnSigma (opt-in, kf.js): learn the local detector's 1-sigma from its disagreement
    // with the authority at the same moment (median over `window` checks, the authority's
    // own sigma taken off), instead of trusting the configured one. null = off (the reading's
    // own sigma, as before). e.g. { window: 100 }. Only with a fast detector that checks itself:
    // with one that locks onto decoys it makes things worse (kf.js, learnSigma).
    learnSigma: null,
    // 3D only: a known downward acceleration (m/s^2) the Kalman filters predict with, for a
    // target that falls when nothing holds it up (target.motion 'throw': 9.81). 0 = constant velocity.
    gravity: 0,
    // 3D only, with gravity: a floor at height z the target bounces on, keeping `restitution`
    // of its vertical speed and `roll` of its horizontal speed (the 'throw' ball: z 0.11,
    // restitution 0.6, roll 0.85). null = it can fall through.
    floor: null,
    // maxCoastMs (opt-in): with no reading for this long, the estimate stops extrapolating:
    // it stays where the motion model put it maxCoastMs after the newest capture, with zero
    // velocity (sigma keeps growing). null = predict forward forever, as before.
    maxCoastMs: null,
  },

  chartWindowMs: 10000,   // rolling window for rmse and series

  // Split brain (src/live/protocol.js). Only used when a sensor's source is 'live'.
  // sensors.<name>.source defaults to 'sim' (absent = 'sim').
  live: {
    url: 'http://localhost:8765', query: 'a black ball', minScore: 0.15, maxInFlight: 4,
    remoteSigmaM: 0.05, localSigmaM: 0.30, localGateM: 3.0, localThreshold: 80,
    localHint: 'estimate',  // local detector searches near: 'estimate' (active estimator, feeds back) | 'own' (its last hit)
    // Remote alts: the driver attaches the GPU's other detections (dets after the best one)
    // with score >= altMinScore, best first, at most maxAlts, to the remote measurement as
    // Measurement.alts. The primary still needs minScore; a frame whose best det is below
    // minScore is a miss and sends nothing, alts included.
    altMinScore: 0.10, maxAlts: 5,
    // sceneryMap (absent = false): the local detector learns a background from its own
    // frames and ignores dark blobs that never move (src/live/sceneryMap.js; tuning in
    // live.scenery, defaults in SCENERY_DEFAULTS there).
    // localIdentity (absent = false; true or options over IDENTITY_DEFAULTS, with sceneryMap):
    // track every candidate and let each slow answer vote, at its capture time, for which
    // track is the target (src/live/identity.js). For moving decoys that look like the target.
    // remoteMirror (absent = off; 'alternate'): every other frame sent to the slow model is
    // mirrored left-right, its answer mirrored back and tagged Measurement.view 1. With
    // localIdentity { views: 2 }, identity trusts the votes only while the two views agree
    // (a VLM that picks by position flips when mirrored). See src/live/driver.js.
  },
};

/** The ladder of strategies, in teaching order. ids are stable keys used everywhere. */
export const ESTIMATORS = [
  { id: 'naive',      label: 'Newest arrival',   game: 'none',                   summary: 'Use whatever measurement arrived last, as if it were taken now.' },
  { id: 'interp',     label: 'Interpolate',      game: 'entity interpolation',   summary: 'Show the target a fixed delay in the past, blending between two measurements.' },
  { id: 'extrap',     label: 'Dead reckoning',   game: 'dead reckoning',         summary: 'Take the newest capture and push it forward at its estimated velocity.' },
  { id: 'kf-arrival', label: 'Filter on arrival', game: 'none (common bug)',     summary: 'A Kalman filter that applies each measurement when it arrives, ignoring when it was taken.' },
  { id: 'rewind',     label: 'Rewind & replay',  game: 'reconciliation + lag compensation', summary: 'Rewind the filter to the capture time, apply the measurement there, replay everything after, predict to now.' },
  { id: 'delayed',    label: 'Delayed horizon',  game: 'delay-based netcode',    summary: 'Run the filter a fixed time in the past so readings arrive in order, then predict up to now. Too-late readings are dropped.' },
  { id: 'adaptive',   label: 'Adaptive predict', game: 'none',                   summary: 'Rewind & replay, but predict ahead only as far as recent readings show prediction across this delay has paid off.' },
];

export const ESTIMATOR_IDS = ESTIMATORS.map((e) => e.id);

/**
 * @typedef {{t:number, x:number, y:number, vx:number, vy:number, z?:number, vz?:number}} TruthState   (z, vz: 3D only)
 *
 * @typedef {Object} Measurement
 * @property {number} id         unique, increasing in capture order across all sensors
 * @property {'fast'|'slow'} sensor
 * @property {number} tCapture   ms, when the photo was taken
 * @property {number} tArrive    ms, when the result reaches the robot
 * @property {number} x          measured position (truth at tCapture + noise)
 * @property {number} y
 * @property {number} sigma      the sensor's noiseM (1-sigma, meters) — estimators may use it
 * @property {number} [z]        3D only (world.dims 3): measured height
 * @property {number[][]} [cov]  3D only: the reading's 3x3 covariance (depth is worse than direction)
 * @property {{x:number, y:number, score:number}[]} [alts]  optional: other candidates from the
 *   same frame, best first, same sigma as the primary (estimators.associate). Simulated sensors
 *   never set it. world.inject passes it through, view().recent and recordings keep it.
 * @property {number} [view]     optional: 1 if the frame was sent to the slow model mirrored, 0
 *   if not (live.remoteMirror). world.inject passes it through; recordings don't keep it.
 *
 * @typedef {Object} Estimate
 * @property {number} x
 * @property {number} y
 * @property {number} vx         0 if the estimator has no velocity
 * @property {number} vy
 * @property {number} sigma      rough 1-sigma position uncertainty in meters (0 if unknown)
 * @property {number} [z]        3D only: height, and vz its rate
 * @property {number} [vz]
 *
 * @typedef {Object} Estimator   created by createEstimator(id, config) in src/sim/estimators/index.js
 * @property {string} id
 * @property {(m:Measurement, nowMs:number) => void} onMeasurement   called in arrival order
 * @property {(nowMs:number) => (Estimate|null)} estimate           null until it has data
 * @property {() => {rewinds:number, replayed:number, dropped:number, gated:number, recoveries:number, implausible:number, associated:number}} stats
 * @property {() => void} reset
 *
 * @typedef {Object} WorldView    returned by world.view(); plain data, safe to read every frame
 * @property {number} t
 * @property {typeof DEFAULTS} config
 * @property {TruthState} truth
 * @property {{t:number,x:number,y:number}[]} trail           last 3000 ms of truth, oldest first
 * @property {Measurement[]} inFlight                          captured, not yet arrived
 * @property {Measurement[]} recent                            arrived in the last 1000 ms
 * @property {Object<string, Estimate|null>} est               keyed by estimator id
 * @property {Object<string, {x:number,y:number,vx:number,vy:number}>} robots
 * @property {Object<string, number|null>} err                 |est - truth| now, meters
 * @property {Object<string, number|null>} rmse                over the last chartWindowMs
 * @property {Object<string, number>} chase                    |robot - truth| now, meters
 * @property {Object<string, {rewinds:number,replayed:number,dropped:number,gated:number,recoveries:number,implausible:number,associated:number}>} stats
 * @property {{t:number[], err:Object<string, (number|null)[]>}} series   sampled every 50 ms over chartWindowMs
 */

/**
 * Headless benchmark API, implemented in src/sim/bench.js (pure, runs in node and the browser):
 *
 *   runBench({ config?, durationMs = 60000, seeds = [1,2,3,4,5], warmupMs = 2000 })
 *     -> [{ id, label, rmse, p95, chaseRmse, rewinds, dropped }]   one row per estimator, ESTIMATORS order
 *     rmse/p95 are estimation error |est - truth| in meters, pooled over seeds, skipping the first warmupMs.
 *
 *   runSweep({ path (or param): 'sensors.slow.latencyMs', values: [0, 100, ...], config?, durationMs = 30000, seeds = [1,2,3], metric = 'rmse' })
 *     -> { path, param, values, metric, rmse, rows }   rows (= rmse alias) is metric per estimator per value
 */

/** Deep-merge plain objects. Arrays and primitives in `patch` replace. Returns a new object. */
export function mergeConfig(base, patch) {
  if (patch === undefined) return structuredClone(base);
  if (!isPlainObject(base) || !isPlainObject(patch)) return structuredClone(patch);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? mergeConfig(out[k], v) : structuredClone(v);
  }
  return out;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
