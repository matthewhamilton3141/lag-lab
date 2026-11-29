// The live driver: the robot side of the split brain (protocol.js).
//
// Every world tick it checks each sensor whose source is 'live'. At a capture instant
// it renders ONE camera frame of the truth (shared if both sensors capture together),
//   fast (local model): runs the cheap detector right now, measures how long that
//     really took, and the result reaches the estimators on the first world tick at or
//     after tCapture + compute + sensors.fast.latencyMs (its "release time");
//   slow (remote model): encodes the frame as PNG and posts it to the GPU box; the
//     answer is injected whenever the fetch resolves (between ticks), stamped with
//     the original capture time. The best detection is the measurement; the GPU's
//     other detections ride along as Measurement.alts (live.altMinScore, live.maxAlts,
//     picked in remoteClient.js) so the filters can pick the real ball when the GPU's
//     top pick is a decoy. A miss (best det below minScore) sends nothing, alts included.
// world.inject() delivers on the next step, so every estimator faces the real delay.
// tick() never blocks and never throws.
//
// Where the local detector looks (config.live.localHint, not in DEFAULTS yet):
//   'estimate' (default): near the active estimator's current estimate. Helpful, but it
//     is a feedback loop: if the estimator gets fooled, the detector looks in the wrong
//     place, finds the decoy again, and fools the estimator some more.
//   'own': near the detector's own last hit. No feedback from the estimator at all.
//
// Perception-side checks on the local detector (both opt-in, default off; only with the
// default detector, not a detectLocal from a test). Their state resets with the driver and
// is rebuilt when their options change:
//   config.live.sceneryMap: true  the detector learns a background from its own frames and
//     ignores blobs that are scenery (sceneryMap.js; tuning in config.live.scenery).
//   config.live.localAppearance: true | options over APPEARANCE_DEFAULTS  blobs that don't
//     look like the ball (no highlight, boxy, not round) are dropped and a ball merged with
//     another dark blob is split at its highlight (appearance.js).
//   Both on: the scenery map finds the moving blobs, the appearance check judges them.
//   Static scenery is the scenery map's job, moving decoys the appearance check's.
//   config.live.localIdentity: true | options over IDENTITY_DEFAULTS (with sceneryMap only)
//     every candidate is tracked, each late (slow) answer votes for the track that was
//     there at its capture time, and the most-voted track is the reading (identity.js).
//     For a moving decoy that looks just like the target.
//   config.live.absentVotes: true (opt-in, with localIdentity)  a late answer that found no
//     target ("not in this frame": a remote reply with no detection at minScore, or
//     driver.slowAbsent(tCapture) from an injected slow sensor) votes AGAINST every track that
//     was inside that frame at its capture time; a rejected track is never the reading.
//   config.live.remoteMirror: 'alternate' (opt-in)  every other frame goes to the slow model
//     mirrored left-right, its answer is mirrored back, and the answer is tagged with its view
//     (Measurement.view 0 / 1). With localIdentity { views: 2 }, identity then has an opinion
//     only when the same track leads in both views. Why: a VLM asked for "the black ball" with
//     two in view picks by POSITION (Qwen2.5-VL-3B: the right-hand one 75% of the time), so its
//     votes follow whichever ball is on the right; mirrored, they go to the other one.
//
// Moving camera (config.live.camera, absent = the fixed camera that sees the whole world):
//   { mode: 'robot', widthPx, heightPx, odometry, register, worldMap, convertAt }
//   The camera rides on the active estimator's robot, looking straight down, centred on it:
//   each frame is a widthPx x heightPx window of the world (scene.js renderCameraFrame). The
//   robot doesn't know its true pose, only odometry: the true motion scaled by (1 + scale),
//   plus a random walk (variance walkM2PerM per meter travelled), plus per-frame jitterM.
//   Detections are placed in the world at that estimated pose. With the scenery map on, the
//   map is kept in world coordinates (worldSceneryMap.js; worldMap: false keeps the fixed
//   camera's pixel map, to show why it fails), and `register` refines the pose against it
//   each frame; the refinement is kept as a correction on top of odometry.
//   Every frame's pose goes into a pose history (lag-layer createPoseHistory). A remote
//   answer is in the frame it was about, so it goes to the world through the pose at its
//   CAPTURE time (convertAt 'capture', the default); 'arrival' uses the pose when it
//   arrives instead, which is the bug that shows why.
//   holdUntilIdentified: { maxMs } (opt-in, needs localIdentity): while identity has no
//   target yet and sees more than one candidate track, the robot stays put (world.setHold),
//   so a start-up guess can't drive the real target out of view before the late answers
//   have voted. At most maxMs (default 10000) of holding in all.
//   heading: 'fixed' (default: the frame's axes stay the world's) | 'velocity': the body turns
//   toward where it is going at up to turnRadPerS (1.5), when moving faster than turnMinSpeed
//   (0.3 m/s), and the camera turns with it. Odometry then has a gyro: yawScale, yawBiasRadPerS
//   and yawWalkRad2PerS (variance per second), and each step is integrated with odometry's
//   heading, so a heading error bends the path. Registration also refines the heading
//   (register.angleStepRad, 0.01 by default when turning). Poses carry the heading, so late
//   answers are turned into the world with the heading at capture too.
//   remoteScale (default 2): the frame sent to the slow model is upscaled this many times
//   (nearest neighbour; pxPerM scaled to match). Qwen2.5-VL on the 320 x 192 crop: median
//   error 97.5 cm, 12 of 16 answers >0.5 m off; the same crops at 2x: 1.5 cm, 1 of 16.
//   1 sends the crop as it is.
//   search: true | { lostAfter, lostMs, dwellMs, overlap } (opt-in, needs absentVotes): the
//   target is lost after lostAfter (2) "not in this frame" answers in a row, spanning at least
//   lostMs (1000), with no answer that found it. The robot then searches instead of chasing
//   the estimate (world.setGoal): first where the target was last reported, then a sweep of
//   camera-sized views over the whole world, nearest first (views overlap by `overlap`,
//   0.2). It moves on from a view once an answer about a frame taken there found nothing,
//   or after dwellMs (4000). Any answer that finds a target ends the search.

import { TICK_MS } from '../contracts.js';
import { LIVE_DEFAULTS, FRAME } from './protocol.js';
import { createSchedule } from '../sim/sensors.js';
import { renderFrame as defaultRender } from './scene.js';
import { detectLocal as defaultDetect } from './localDetector.js';
import { createSceneryMap, detectWithScenery, frameToWorld, worldToFrame } from './sceneryMap.js';
import { createAppearanceDetector, createAppearanceJudge } from './appearance.js';
import { createIdentityTracker } from './identity.js';
import { createWorldSceneryMap } from './worldSceneryMap.js';
import { renderCameraFrame as defaultRenderCamera } from './scene.js';
import { createPoseHistory } from '../../packages/lag-layer/src/pose.js';
import { streamFor } from '../sim/rng.js';
import { encodeGrayPng } from './png.js';
import { createRemoteClient, pct } from './remoteClient.js';

const TRUTH_KEEP_MS = 10000;  // truth history for scoring late answers
const ERR_WINDOW = 3000;   // error samples kept (about 100 s of local frames)
const OUTLIER_M = 1;

/**
 * @param {object} opts
 * @param {object} opts.world                 a world from createWorld()
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(frame) => Promise<Uint8Array>} [opts.encodePng]
 * @param {() => number} [opts.nowMs]         wall clock, ms
 * @param {Function} [opts.renderFrame]       for tests
 * @param {Function} [opts.renderCamera]      a moving camera's renderer (live.camera), for tests
 * @param {Function} [opts.detectLocal]       for tests
 * @param {number} [opts.timeoutMs]           remote request timeout
 */
export function createLiveDriver({
  world,
  fetchImpl = globalThis.fetch?.bind(globalThis),
  encodePng = encodeGrayPng,
  nowMs = () => performance.now(),
  renderFrame = defaultRender,
  renderCamera = defaultRenderCamera,
  detectLocal = defaultDetect,
  timeoutMs = 5000,
  onAbsent = null, // (tCapture, inside(q)) for each absent vote: lets a harness score them
} = {}) {
  if (!world) throw new Error('createLiveDriver needs a world');
  let cfg = readConfig();
  const client = createRemoteClient({ getConfig: () => cfg.live, fetchImpl, nowMs, timeoutMs });

  let stopped = false;
  let epoch = 0;
  let seq = 0;               // request id sent to the server (echoed back)
  let lastT = -1;
  let schedules, truthHist, held, flying, last, localStats, remoteErr, remoteLag, lastLocalHit, lastInjectError, checks;
  let cam; // moving-camera state (live.camera), null for the fixed camera
  let absentCount = 0; // late answers that found no target (absentVotes)
  let mirrorSent = 0;  // frames sent to the slow model (live.remoteMirror alternates on it)

  function resetState() {
    epoch++;
    schedules = { fast: createSchedule('fast'), slow: createSchedule('slow') };
    absentCount = 0;
    truthHist = new Map();   // t -> {x, y}
    held = [];               // local results waiting for their release time
    flying = new Map();      // remote frames in flight: key -> {sensor, tCapture, x, y}
    last = { t: null, frame: null, local: null, remote: null };
    localStats = { frames: 0, hits: 0, misses: 0, compute: [], err: [], outliers: 0 };
    remoteErr = [];
    remoteLag = [];          // world ms from capture to arrival (tArrive - tCapture)
    lastLocalHit = null;
    checks?.untap?.();
    checks = null;           // perception-side checks (localChecks), built on first use
    cam = null;
  }
  resetState();

  const CAMERA_DEFAULTS = {
    mode: 'fixed', widthPx: 320, heightPx: 192,
    odometry: { scale: 0, walkM2PerM: 0, jitterM: 0, yawScale: 0, yawBiasRadPerS: 0, yawWalkRad2PerS: 0 },
    register: null, worldMap: true, convertAt: 'capture', holdUntilIdentified: null, search: null, remoteScale: 2,
    heading: 'fixed', turnRadPerS: 1.5, turnMinSpeed: 0.3,
  };
  const SEARCH_DEFAULTS = { lostAfter: 2, lostMs: 1000, dwellMs: 4000, overlap: 0.2, arriveM: 0.5 };
  /** live.camera with defaults, or null for the fixed camera. */
  function cameraConfig() {
    const c = cfg.live.camera;
    if (!c || c.mode !== 'robot') return null;
    const out = { ...CAMERA_DEFAULTS, ...c, odometry: { ...CAMERA_DEFAULTS.odometry, ...(c.odometry ?? {}) } };
    out.turning = out.heading === 'velocity';
    // A turning camera's registration also refines the heading (unless told otherwise).
    if (out.turning && out.register && out.register.angleStepRad === undefined) out.register = { ...out.register, angleStepRad: 0.01 };
    return out;
  }
  const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  /** R(h) (x, y) */
  const rot = (h, x, y) => (h ? { x: Math.cos(h) * x - Math.sin(h) * y, y: Math.sin(h) * x + Math.cos(h) * y } : { x, y });

  /** Track the robot's odometry (every tick) for a moving camera. */
  function trackPose(p) {
    const cc = cameraConfig();
    if (!cc || !p.robot) return;
    if (!cam) {
      cam = {
        rng: streamFor(cfg.seed, 'camera:odometry'),
        lastTrue: { x: p.robot.x, y: p.robot.y },
        odo: { x: p.robot.x, y: p.robot.y },   // where odometry says the robot is
        corr: { x: 0, y: 0 },                   // registration's correction on top of odometry
        poses: createPoseHistory({ historyMs: 30000 }),
        err: [], regShift: [], frames: 0,
        // heading 'velocity': the true heading, odometry's, registration's correction on top
        trueH: 0, odoH: 0, corrH: 0, yawRng: streamFor(cfg.seed, 'camera:yaw'), yawErr: [],
        heldMs: 0, holding: false, lastHoldT: null, // holdUntilIdentified
        // search: absent answers since the last answer that found something, the search
        search: { streak: 0, firstAbsentT: null, lastFound: null, active: false, goal: null, queue: [], arriveT: null, losses: 0, ms: 0, views: 0, lastT: null },
      };
    }
    const o = cc.odometry;
    let dx = p.robot.x - cam.lastTrue.x, dy = p.robot.y - cam.lastTrue.y;
    const d = Math.hypot(dx, dy);
    if (cc.turning) {
      // The body turns toward where it is going, at most turnRadPerS; a gyro measures the turn
      // with a scale error, a bias and a random walk.
      const dt = TICK_MS / 1000;
      const sp = Math.hypot(p.robot.vx ?? 0, p.robot.vy ?? 0);
      let dh = 0;
      if (sp > cc.turnMinSpeed) {
        const lim = cc.turnRadPerS * dt;
        dh = Math.max(-lim, Math.min(lim, wrapAngle(Math.atan2(p.robot.vy, p.robot.vx) - cam.trueH)));
      }
      cam.trueH = wrapAngle(cam.trueH + dh);
      cam.odoH += dh * (1 + o.yawScale) + o.yawBiasRadPerS * dt
        + (o.yawWalkRad2PerS > 0 ? cam.yawRng.normal(0, Math.sqrt(o.yawWalkRad2PerS * dt)) : 0);
      // Wheel odometry measures the step in the body frame and integrates it with ITS heading:
      // a heading error turns every step the wrong way.
      ({ x: dx, y: dy } = rot(cam.odoH - cam.trueH, dx, dy));
    }
    cam.odo.x += dx * (1 + o.scale);
    cam.odo.y += dy * (1 + o.scale);
    if (o.walkM2PerM > 0 && d > 0) {
      const sd = Math.sqrt(o.walkM2PerM * d);
      cam.odo.x += cam.rng.normal(0, sd);
      cam.odo.y += cam.rng.normal(0, sd);
    }
    cam.lastTrue = { x: p.robot.x, y: p.robot.y };
  }

  /** The perception-side checks for the current options, or null when none is on. */
  function localChecks() {
    const { sceneryMap, scenery: sceneryOpts, localAppearance: app, localIdentity: idn } = cfg.live;
    if ((!sceneryMap && !app) || detectLocal !== defaultDetect) { dropChecks(); return null; }
    const key = JSON.stringify([Boolean(sceneryMap), sceneryOpts ?? {}, app ?? false, idn ?? false, cfg.estimators?.maxSpeedMps ?? null, cameraConfig()]);
    if (checks?.key !== key) {
      dropChecks();
      const appOpts = typeof app === 'object' && app ? app : {};
      const cc = cameraConfig();
      const worldMap = cc && cc.worldMap !== false;
      const map = worldMap
        ? createWorldSceneryMap({ ...(sceneryOpts ?? {}), register: cc.register ?? null })
        : createSceneryMap(sceneryOpts ?? {});
      checks = sceneryMap
        ? { key, map, judge: app ? createAppearanceJudge(appOpts) : null, identity: null }
        : { key, appearance: createAppearanceDetector(appOpts) };
      if (sceneryMap && idn) {
        const id = createIdentityTracker({
          ...(cfg.estimators?.maxSpeedMps > 0 ? { maxSpeedMps: cfg.estimators.maxSpeedMps } : {}),
          ...(typeof idn === 'object' ? idn : {}),
        });
        checks.identity = id;
        // Late answers vote as they reach the estimators, whoever injected them.
        if (typeof world.tap === 'function') {
          checks.untap = world.tap({ onDeliver(m) { if (m.sensor === 'slow') { id.vote(m.tCapture, m.x, m.y, m.view); slowFound(m); } } });
        }
      }
    }
    return checks;
  }

  function dropChecks() {
    checks?.untap?.();
    checks = null;
  }

  function readConfig() {
    const p = typeof world.peek === 'function' ? world.peek() : null;
    const c = p ? p.config : world.view().config;
    return { ...c, live: { ...LIVE_DEFAULTS, ...(c.live ?? {}) } };
  }

  function peek() {
    if (typeof world.peek === 'function') return world.peek();
    const v = world.view();
    return { t: v.t, truth: v.truth, est: v.est[v.config.active] ?? null, config: v.config };
  }

  /** Inject unless the world has moved on (reset) since `ep`. Never throws. */
  function safeInject(ep, m) {
    if (stopped || ep !== epoch) return false;
    try {
      const t = peek().t;
      if (t < lastT) return false;       // the world restarted since this capture
      world.inject(m);
      if (m.sensor === 'slow') push(remoteLag, t + TICK_MS - m.tCapture); // delivered on the next step
      return true;
    } catch (err) {
      lastInjectError = err?.message ?? String(err);
      return false;
    }
  }

  function tick() {
    if (stopped) return;
    try { tickInner(); } catch (err) { lastInjectError = `tick: ${err?.message ?? err}`; }
  }

  function tickInner() {
    const p = peek();
    cfg = { ...p.config, live: { ...LIVE_DEFAULTS, ...(p.config.live ?? {}) } };
    const t = p.t;
    if (t < lastT) resetState();   // world.reset(), a seed or motion change
    lastT = t;
    truthHist.set(t, { x: p.truth.x, y: p.truth.y });
    trackPose(p);
    if (truthHist.size > TRUTH_KEEP_MS / TICK_MS) {
      for (const k of truthHist.keys()) { if (k < t - TRUTH_KEEP_MS) truthHist.delete(k); else break; }
    }

    try {
      capture(p, t);
    } finally {
      releaseHeld(t);
    }
  }

  /**
   * Hand local results to the world. world.inject() delivers on the NEXT step (at
   * t + TICK_MS), so a result is injected on the tick just before its release time is
   * reached: it then arrives on the first tick >= releaseAt. Runs after this tick's
   * capture, so a result due right away still goes out on the very next tick (that is
   * the earliest possible: this tick's estimators have already run).
   */
  function releaseHeld(t) {
    if (!held.length) return;
    const keep = [];
    for (const h of held) {
      if (t + TICK_MS >= h.releaseAt) safeInject(epoch, { sensor: 'fast', tCapture: h.tCapture, x: h.x, y: h.y, sigma: cfg.live.localSigmaM });
      else keep.push(h);
    }
    held = keep;
  }

  /**
   * A late answer about the frame captured at tCapture found no target (absentVotes):
   * tracks inside that frame get votes against them, and the search counts it.
   */
  function slowAbsent(tCapture) {
    if (stopped || !cfg.live.absentVotes) return false;
    const id = localChecks()?.identity;
    if (!id) return false;
    const cc = cameraConfig();
    let inside = () => true; // the fixed camera sees the whole world
    if (cc) {
      const o = cam?.poses.at(tCapture);
      if (!o) return false;
      const W = cc.widthPx / 32, H = cc.heightPx / 32, m = Math.min(0.3, W / 4, H / 4); // a margin: the edge may be missed
      if (cc.turning) {
        inside = (q) => { const f = worldToFrame(o, q); return f.x >= m && f.x <= W - m && f.y >= m && f.y <= H - m; };
      } else {
        inside = (q) => q.x >= o.x + m && q.x <= o.x + W - m && q.y >= o.y + m && q.y <= o.y + H - m;
      }
    }
    id.absent(tCapture, inside);
    onAbsent?.(tCapture, inside);
    absentCount++;
    if (cam) {
      const s = cam.search;
      if (s.streak === 0) s.firstAbsentT = tCapture;
      s.streak++;
      if (s.active && s.arriveT !== null && tCapture >= s.arriveT) nextView(s); // looked here: nothing
    }
    return true;
  }

  /** A slow answer that found a target (delivered to the world): the search is over. */
  function slowFound(m) {
    if (!cam) return;
    const s = cam.search;
    s.streak = 0; s.firstAbsentT = null; s.lastFound = { x: m.x, y: m.y };
    if (s.active) { s.active = false; s.goal = null; s.queue = []; world.setGoal?.(null); }
  }

  function searchOpts(cc) {
    const v = cc?.search;
    return v ? { ...SEARCH_DEFAULTS, ...(typeof v === 'object' ? v : {}) } : null;
  }

  /** Camera-sized views covering the world, nearest-first from `from`, then `from` itself first. */
  function searchViews(cc, so, from) {
    const W = cc.widthPx / 32, H = cc.heightPx / 32;
    const { width: WW, height: WH } = cfg.world;
    const axis = (L, w) => {
      const n = Math.max(1, Math.ceil((L - w * so.overlap) / (w * (1 - so.overlap))));
      return n === 1 ? [L / 2] : Array.from({ length: n }, (_, i) => w / 2 + (i * (L - w)) / (n - 1));
    };
    let left = [];
    for (const y of axis(WH, H)) for (const x of axis(WW, W)) left.push({ x, y });
    const out = from ? [{ ...from }] : [];
    let at = from ?? { x: WW / 2, y: WH / 2 };
    while (left.length) {
      let bi = 0;
      for (let i = 1; i < left.length; i++) if (Math.hypot(left[i].x - at.x, left[i].y - at.y) < Math.hypot(left[bi].x - at.x, left[bi].y - at.y)) bi = i;
      at = left.splice(bi, 1)[0];
      out.push(at);
    }
    return out;
  }

  function nextView(s) {
    const cc = cameraConfig();
    if (!s.queue.length) s.queue = searchViews(cc, searchOpts(cc), null);
    s.goal = s.queue.shift();
    s.arriveT = null;
    s.views++;
    world.setGoal?.(s.goal);
  }

  /** Moving camera, search: start a search once the target is lost; track arrival at each view. */
  function searchStep(cc, t) {
    const so = searchOpts(cc);
    const s = cam.search;
    if (!so || !cfg.live.absentVotes || typeof world.setGoal !== 'function') {
      if (s.active) { s.active = false; world.setGoal?.(null); }
      return;
    }
    if (s.active) s.ms += s.lastT === null ? 0 : t - s.lastT;
    s.lastT = t;
    if (!s.active && s.streak >= so.lostAfter && s.firstAbsentT !== null && t - s.firstAbsentT >= so.lostMs) {
      s.active = true; s.losses++;
      s.queue = searchViews(cc, so, s.lastFound);
      nextView(s);
    }
    if (!s.active || !last.estOrigin) return;
    const hh = rot(last.estOrigin.heading || 0, cam.half.x, cam.half.y);
    const here = { x: last.estOrigin.x + hh.x, y: last.estOrigin.y + hh.y };
    if (s.arriveT === null && Math.hypot(here.x - s.goal.x, here.y - s.goal.y) <= so.arriveM) s.arriveT = t;
    if (s.arriveT !== null && t - s.arriveT >= so.dwellMs) nextView(s);
  }

  /** Moving camera, holdUntilIdentified: keep still while identity can't tell the tracks apart. */
  function holdIfAmbiguous(cc, p, t) {
    if (typeof world.setHold !== 'function') return;
    const h = cc.holdUntilIdentified;
    const id = checks?.identity;
    let want = false;
    if (cc && h && id) {
      const maxMs = (typeof h === 'object' && h.maxMs) || 10000;
      want = !cam.search.active && id.stats().target === null && id.tracks().length > 1 && cam.heldMs < maxMs;
    }
    if (want) cam.heldMs += cam.lastHoldT === null ? 0 : t - cam.lastHoldT;
    cam.lastHoldT = want ? t : null;
    if (want !== cam.holding) { cam.holding = want; world.setHold(want); }
  }

  function capture(p, t) {
    const live = (name) => cfg.sensors[name]?.source === 'live';
    const due = {};
    for (const name of ['fast', 'slow']) {
      const sp = cfg.sensors[name];
      due[name] = schedules[name].due(t, sp.rateHz, Boolean(sp.enabled) && live(name));
    }
    if (!due.fast && !due.slow) return;

    const cc = cameraConfig();
    let frame, estOrigin = null, trueOrigin = null;
    if (cc && cam) {
      const half = { x: cc.widthPx / 2 / 32, y: cc.heightPx / 2 / 32 };
      // The frame's top-left corner: the centre minus the turned half-size.
      const th = rot(cc.turning ? cam.trueH : 0, half.x, half.y);
      trueOrigin = { x: p.robot.x - th.x, y: p.robot.y - th.y };
      if (cc.turning) trueOrigin.heading = cam.trueH;
      frame = renderCamera({ seed: cfg.seed, t, x: p.truth.x, y: p.truth.y, origin: trueOrigin, widthPx: cc.widthPx, heightPx: cc.heightPx });
      const j = cc.odometry.jitterM;
      const hEst = cc.turning ? wrapAngle(cam.odoH + cam.corrH) : 0;
      const eh = rot(hEst, half.x, half.y);
      estOrigin = {
        x: cam.odo.x + cam.corr.x - eh.x + (j > 0 ? cam.rng.normal(0, j) : 0),
        y: cam.odo.y + cam.corr.y - eh.y + (j > 0 ? cam.rng.normal(0, j) : 0),
      };
      if (cc.turning) estOrigin.heading = hEst;
      cam.half = half;
    } else {
      frame = renderFrame({ seed: cfg.seed, t, x: p.truth.x, y: p.truth.y });
    }
    last = { t, frame, local: null, remote: last.remote, origin: trueOrigin };

    if (due.fast) {
      localStats.frames++;
      // 'own': only the detector's own last hit; 'estimate' (default): the active
      // estimator's estimate, or the last hit before the estimator has any data.
      const hintMode = cfg.live.localHint === 'own' ? 'own' : 'estimate';
      const hint = hintMode === 'estimate' && p.est ? { x: p.est.x, y: p.est.y } : lastLocalHit;
      const t0 = nowMs();
      let det = null;
      try {
        const opts = { hint, threshold: cfg.live.localThreshold, gateM: cfg.live.localGateM };
        const c = localChecks();
        if (c?.map) {
          det = detectWithScenery(frame, c.map, { ...opts, tMs: t, judge: c.judge, identity: c.identity, origin: estOrigin });
          // A world map may have refined the pose (registration): use that from now on.
          if (estOrigin && typeof c.map.origin === 'function' && c.map.origin()) estOrigin = c.map.origin();
        } else {
          // Plain detectors work in the frame's own meters: move the hint in, the result out.
          const o = estOrigin ?? { x: 0, y: 0 };
          const local = estOrigin ? { ...opts, hint: hint ? worldToFrame(o, hint) : null } : opts;
          det = c ? c.appearance.detect(frame, local) : detectLocal(frame, local);
          if (det && estOrigin) det = { ...det, ...frameToWorld(o, det.x, det.y) };
        }
      } catch (err) {
        lastInjectError = `local: ${err?.message ?? err}`;
      }
      const computeMs = Math.max(0, nowMs() - t0);
      push(localStats.compute, computeMs);
      if (det) {
        localStats.hits++;
        lastLocalHit = det;
        last.local = { ...det };
        const e = Math.hypot(det.x - p.truth.x, det.y - p.truth.y);
        push(localStats.err, e);
        if (e > OUTLIER_M) localStats.outliers++;
        held.push({ tCapture: t, x: det.x, y: det.y, releaseAt: t + computeMs + Math.max(0, cfg.sensors.fast.latencyMs || 0) });
      } else {
        localStats.misses++;
      }
    }

    if (cc && cam && estOrigin) {
      // This frame's pose: into the history (for late answers about it), and the
      // registration's correction kept on top of odometry for the next frame.
      const hh = rot(estOrigin.heading || 0, cam.half.x, cam.half.y);
      cam.corr = { x: estOrigin.x + hh.x - cam.odo.x, y: estOrigin.y + hh.y - cam.odo.y };
      if (cc.turning) {
        cam.corrH = wrapAngle(estOrigin.heading - cam.odoH);
        push(cam.yawErr, Math.abs(wrapAngle(estOrigin.heading - cam.trueH)));
      }
      cam.poses.add(t, estOrigin);
      cam.frames++;
      // Pose error: of the frame's CENTRE (the corner moves with the heading).
      const th2 = rot(trueOrigin.heading || 0, cam.half.x, cam.half.y);
      push(cam.err, Math.hypot(estOrigin.x + hh.x - trueOrigin.x - th2.x, estOrigin.y + hh.y - trueOrigin.y - th2.y));
      last.estOrigin = { ...estOrigin };
    }
    if (cam) searchStep(cc, t);
    if (cam) holdIfAmbiguous(cc, p, t);

    if (due.slow) {
      const ep = epoch;
      const key = ++seq;
      const before = client.inFlight;
      // png is lazy: a frame dropped for maxInFlight is never encoded.
      // A moving camera's frame is small; the slow model may localize badly on it, so it can
      // be sent upscaled (camera.remoteScale), with pixels per meter scaled to match.
      const sc = cc && cc.remoteScale > 1 ? Math.round(cc.remoteScale) : 1;
      // live.remoteMirror 'alternate': every other frame SENT goes mirrored (the view is
      // decided when the client encodes it: frames dropped for maxInFlight never are, and
      // live that is most of them); answers come back in mirrored meters, x -> width - x.
      let view = 0;
      const sendFrame = () => {
        if (cfg.live.remoteMirror === 'alternate') view = mirrorSent++ & 1;
        const g = sc > 1 ? upscale(frame, sc) : frame;
        return view ? mirror(g) : g;
      };
      const wM = frame.width / (frame.pxPerM ?? FRAME.pxPerM * (frame.width / FRAME.width));
      const unmirror = (q) => (view ? { ...q, x: wM - q.x } : q);
      const req = client.send({ id: key, tCapture: t, png: () => encodePng(sendFrame()),
        width: frame.width * sc, pxPerM: frame.pxPerM ? frame.pxPerM * sc : null });
      if (client.inFlight > before) flying.set(key, { sensor: 'slow', tCapture: t, x: p.truth.x, y: p.truth.y });
      req.then((r) => {
        flying.delete(key);
        if (!r || stopped || ep !== epoch) return;
        if (r.ok && !r.skipped) last.remote = { tCapture: r.tCapture, dets: r.dets.map((d) => unmirror({ ...d })) };
        if (r.ok && !r.skipped && !r.det) slowAbsent(r.tCapture); // looked, found nothing
        if (!r.det) return;
        // A moving camera's answer is in that frame's meters: to the world by its pose.
        const w = (q) => (cc && cam ? toWorld(r.tCapture, unmirror(q)) : unmirror(q));
        const det = w(r.det);
        if (!det) return;
        const truth = truthHist.get(r.tCapture);
        if (truth) push(remoteErr, Math.hypot(det.x - truth.x, det.y - truth.y));
        const m = { sensor: 'slow', tCapture: r.tCapture, x: det.x, y: det.y, sigma: cfg.live.remoteSigmaM };
        if (cfg.live.remoteMirror === 'alternate') m.view = view;
        if (r.alts?.length) m.alts = r.alts.map((a) => ({ ...w(a), score: a.score })).filter((a) => Number.isFinite(a.x));
        safeInject(ep, m);
      }, () => { flying.delete(key); });
    }
  }

  /**
   * A point in the frame captured at tCapture (its own meters) -> world meters, through the
   * pose at capture time (convertAt 'capture') or the newest pose ('arrival', the bug).
   * null when that frame's pose is no longer known.
   */
  function toWorld(tCapture, q) {
    const cc = cameraConfig();
    if (!cam) return null;
    if (cc?.convertAt === 'arrival') {
      const o = last.estOrigin;
      return o ? frameToWorld(o, q.x, q.y) : null;
    }
    return cam.poses.toWorld(tCapture, q);
  }

  function stats() {
    const r = client.stats();
    return {
      remote: {
        sent: r.sent, received: r.received, dropped: r.dropped, skipped: r.skipped, misses: r.misses,
        errors: r.errors, inFlight: r.inFlight,
        withAlts: r.withAlts, // answers that came with at least one alt (runner-up detection)
        rttMs: r.rttMs, inferMs: r.inferMs, queueMs: r.queueMs,
        errM: errSummary(remoteErr),
        model: r.model, lastError: r.lastError,
        encodeMs: r.encodeMs, pngBytes: r.pngBytes,
        latencyMs: { p25: pct(remoteLag, 0.25), p50: pct(remoteLag, 0.5), p75: pct(remoteLag, 0.75) },
      },
      local: {
        frames: localStats.frames, hits: localStats.hits, misses: localStats.misses,
        computeMs: { p50: pct(localStats.compute, 0.5) },
        errM: errSummary(localStats.err),
        outliers: localStats.outliers,
        appearance: checks?.appearance ? checks.appearance.stats() : null,
        identity: checks?.identity ? checks.identity.stats() : null,
      },
      camera: cam ? {
        frames: cam.frames,
        poseErrM: { p50: pct(cam.err, 0.5), p95: pct(cam.err, 0.95), max: cam.err.length ? Math.max(...cam.err) : null },
        yawErrDeg: cam.yawErr.length ? { p50: pct(cam.yawErr, 0.5) * 180 / Math.PI, p95: pct(cam.yawErr, 0.95) * 180 / Math.PI, max: Math.max(...cam.yawErr) * 180 / Math.PI } : null,
        map: checks?.map?.stats ? checks.map.stats() : null,
        heldMs: cam.heldMs,
        search: { losses: cam.search.losses, ms: cam.search.ms, views: cam.search.views, active: cam.search.active },
      } : null,
      absentAnswers: absentCount,
      lastError: lastInjectError ?? null,
    };
  }

  return {
    tick,
    slowAbsent,
    /** For diagnostics: the identity tracker (live.localIdentity), or null. Read-only use. */
    identity: () => checks?.identity ?? null,
    health: () => client.health(),
    stats,
    lastFrame() {
      return {
        t: last.t,
        frame: last.frame,
        local: last.local ? { ...last.local } : null,
        remote: last.remote ? { tCapture: last.remote.tCapture, dets: last.remote.dets.map((d) => ({ ...d })) } : null,
      };
    },
    inFlight() {
      return [...flying.values()].map((m) => ({ ...m }));
    },
    /** Moving camera: a point in the frame captured at tCapture -> world (see toWorld), or null. */
    cameraToWorld: (tCapture, q) => toWorld(tCapture, q),
    /** Moving camera: the newest frame's true and estimated origin, or null. */
    cameraFrame: () => (cam && last.origin ? { t: last.t, origin: { ...last.origin }, estOrigin: last.estOrigin ? { ...last.estOrigin } : null, width: last.frame.width, height: last.frame.height } : null),
    stop() {
      stopped = true;
      if (cam?.holding) world.setHold?.(false);
      if (cam?.search.active) world.setGoal?.(null);
      dropChecks();
      client.abortAll();
      flying.clear();
      held = [];
    },
  };
}

function push(arr, v) {
  arr.push(v);
  if (arr.length > ERR_WINDOW) arr.shift();
}

function errSummary(arr) {
  if (!arr.length) return { p50: null, rms: null };
  return { p50: pct(arr, 0.5), rms: Math.sqrt(arr.reduce((s, v) => s + v * v, 0) / arr.length) };
}

/** A gray frame mirrored left-right. */
function mirror(f) {
  const w = f.width, out = new Uint8Array(f.data.length);
  for (let y = 0; y < f.height; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) out[o + x] = f.data[o + w - 1 - x];
  }
  return { ...f, data: out };
}

/** Nearest-neighbour upscale of a gray frame by an integer factor (pxPerM scaled to match). */
function upscale(f, k) {
  const w = f.width * k, h = f.height * k, out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = ((y / k) | 0) * f.width, o = y * w;
    for (let x = 0; x < w; x++) out[o + x] = f.data[row + ((x / k) | 0)];
  }
  return { ...f, width: w, height: h, data: out, pxPerM: (f.pxPerM ?? 32) * k };
}
