// Obstacles and a safety-biased authority (opt-in; only scripts/obstacle-bench.mjs and
// test/obstacles.test.js use this file, so nothing else in the sim changes).
//
// A robot drives forward along a straight path (1-D: position s in meters along the path).
// Obstacles appear on the path ahead of it and later go away; the robot must stop when it
// believes one is within stopDistM ahead. Two sensors report obstacles:
//   fast  (local model)  on time, misses some obstacles altogether and some frames, and
//                        sees short-lived ghosts (a shadow, a reflection) that aren't there
//   slow  (remote model) about 1.2 s late, about once a second, rarely misses, and now and
//                        then hallucinates one obstacle that isn't there (never twice in a row)
// A reading is what one capture saw: { sensor, n, tCapture, tArrive, from, to, dets }, where
// [from, to] is the stretch of path the sensor looked at (from its capture position) and
// dets the positions it reported there. Everything else in [from, to] it reports as clear.
//
// Rules for turning readings into "is there an obstacle ahead" (createBelief):
//   newest   the newest reading to ARRIVE wins (the repo's naive baseline; in practice the
//            fast sensor, since it arrives 30 times a second)
//   fast     the newest fast reading (by capture time)
//   remote   the newest remote reading (by capture time)
//   or       an obstacle if the newest fast OR the newest remote reading reports one
//   safety   every reported obstacle (either sensor) is believed until a NEWER measurement
//            from a sensor trusted to see that spot rules it out. Each sensor's claim (its
//            latest report of the spot: capture time and position) is cleared on its own; the
//            obstacle is believed while either claim stands. "Newer" means captured after
//            that claim's report. The clearing rule (belief options):
//              remoteClearN  this many remote readings captured after the report, covering
//                            the spot, with nothing there, clear either claim
//                            (0 = the remote never clears)
//              fastClearN    this many fast readings captured after the report, covering
//                            the spot, with nothing there, clear the fast sensor's own claim,
//                            and the remote's claim only if fastClears allows:
//              fastClears    'own' only where the fast sensor showed it sees the thing: it
//                            reported the spot (within ownM) at the moment the remote did
//                            (within ownWindowMs of the remote's capture). A fast sensor blind
//                            to an obstacle can't vouch for its absence.
//                            'any' always; 'none' never (not even its own claim)
//            A late report captured before the clearing evidence is not news: it is cleared
//            again on arrival by the same rule.
//
// Everything is in sim time (TICK_MS steps), deterministic per seed. Randomness that the
// robot's own motion could reshuffle (which frame misses which obstacle, sensor noise,
// latency) is a hash of (seed, sensor, frame, obstacle), not a stream, so every rule faces
// the same obstacles, ghosts, misses and latencies (common random numbers).

import { TICK_MS, mergeConfig } from '../contracts.js';
import { streamFor, deriveSeed } from './rng.js';
import { createSchedule } from './sensors.js';

export const OBSTACLE_DEFAULTS = {
  seconds: 60,
  // Robot: accelerate at maxAccel to maxSpeed, brake at maxDecel while it believes an
  // obstacle is within stopDistM ahead (center to center). contactM: closer than this is a
  // collision (robot half-length + obstacle radius). Braking from 1.5 m/s takes 0.375 m.
  robot: { maxSpeed: 1.5, maxAccel: 1.5, maxDecel: 3, stopDistM: 1.5, contactM: 0.5 },
  // Obstacles: one every meanGapMs on average (Poisson), placed aheadM (uniform) in front of
  // wherever the robot is. transientFrac of them (a person stepping in) last transientMs, the
  // rest (a parked cart) staticMs; none move. The robot has no planner, so it can only wait.
  obstacles: { meanGapMs: 4000, aheadM: [1, 10], transientFrac: 0.4, transientMs: [1000, 4000], staticMs: [6000, 15000] },
  sensors: {
    // blindRate: fraction of obstacles this sensor never sees (e.g. a class it wasn't
    // trained on). missRate: per-frame misses of the ones it can see. ghostsPerSec: false
    // objects that last ghostMs at one spot aheadM in front (the fast sensor's phantoms).
    // phantomRate: per reading, one false obstacle uniformly in view (the remote's).
    fast: { rateHz: 30, latencyMs: 40, jitterMs: 15, rangeM: 8, sigmaM: 0.15, blindRate: 0.2, missRate: 0.1,
            ghostsPerSec: 0.3, ghostMs: [100, 600], ghostAheadM: [0.5, 8], phantomRate: 0 },
    slow: { rateHz: 1, latencyMs: 1200, jitterMs: 300, rangeM: 10, sigmaM: 0.05, blindRate: 0.02, missRate: 0.05,
            ghostsPerSec: 0, ghostMs: [100, 600], ghostAheadM: [0.5, 8], phantomRate: 0.03 },
  },
  // matchM: a report within this of a believed obstacle is the same obstacle.
  belief: { matchM: 0.6, fastClearN: 5, fastClears: 'own', ownWindowMs: 200, ownM: 0.35, remoteClearN: 1, historyMs: 6000 },
  // A false stop: the robot comes to a halt (speed below haltMps, after having been above
  // goMps since its last halt) with no real obstacle within stopDistM + slackM ahead.
  // False-stop time: time told to stop with no real obstacle within stopDistM + slackM ahead
  // (it includes waiting on after an obstacle has gone, and brief brakes that never halt).
  falseStop: { slackM: 0.5, haltMps: 0.05, goMps: 0.3 },
};

export const RULES = ['oracle', 'newest', 'fast', 'remote', 'or', 'safety'];

// ---------------------------------------------------------------------------------------
// The rules.

/**
 * @param {'newest'|'fast'|'remote'|'or'|'safety'} rule
 * @param {object} [opts] belief options (OBSTACLE_DEFAULTS.belief)
 */
export function createBelief(rule, opts = {}) {
  if (!RULES.includes(rule) || rule === 'oracle') throw new Error(`unknown rule ${rule}`);
  const o = { ...OBSTACLE_DEFAULTS.belief, ...opts };
  let newest = null, newestFast = null, newestSlow = null;
  let hyps = [];          // safety: { p, claims: { fast: { t, p } | null, slow: { t, p } | null } }
  const history = [];     // safety: readings, arrival order

  const covers = (r, p) => r.from <= p && p <= r.to;
  const near = (r, p) => r.dets.some((d) => Math.abs(d - p) <= o.matchM);

  /** Clear readings of one sensor captured after time t (and after its latest report near p). */
  function clears(sensor, t, p) {
    let tBlock = t;
    for (const r of history) if (r.sensor === sensor && r.tCapture > tBlock && near(r, p)) tBlock = r.tCapture;
    let n = 0;
    for (const r of history) if (r.sensor === sensor && r.tCapture > tBlock && covers(r, p)) n++;
    return n;
  }

  // 'own': the fast sensor reported this spot (within ownM) at the moment the remote did
  // (within ownWindowMs of its capture). Time-local and tight on purpose: one ghost frame
  // near an obstacle the fast sensor is blind to must not make it a trusted witness there.
  function fastSaw(t, p) {
    return history.some((r) => r.sensor === 'fast' && Math.abs(r.tCapture - t) <= o.ownWindowMs && r.dets.some((d) => Math.abs(d - p) <= o.ownM));
  }

  /** Is this sensor's claim ({ t, p }: its latest report) ruled out by a newer trusted measurement? */
  function claimRuledOut(sensor, c) {
    if (o.remoteClearN > 0 && clears('slow', c.t, c.p) >= o.remoteClearN) return true;
    if (o.fastClears === 'none') return false;
    // The fast sensor may always withdraw its own claim; the remote's only where it is trusted.
    const trusted = sensor === 'fast' || o.fastClears === 'any' || fastSaw(c.t, c.p);
    return trusted && clears('fast', c.t, c.p) >= o.fastClearN;
  }

  function safetyPush(r) {
    history.push(r);
    const tNewest = history.reduce((m, x) => Math.max(m, x.tCapture), -Infinity);
    while (history.length && history[0].tCapture < tNewest - o.historyMs) history.shift();
    for (const p of r.dets) {
      let best = null, bd = o.matchM;
      for (const h of hyps) { const d = Math.abs(h.p - p); if (d <= bd) { bd = d; best = h; } }
      if (!best) hyps.push((best = { p, claims: { fast: null, slow: null } }));
      const c = best.claims[r.sensor];
      if (!c || r.tCapture >= c.t) best.claims[r.sensor] = { t: r.tCapture, p };
      const { fast, slow } = best.claims;
      best.p = !slow || (fast && fast.t > slow.t) ? fast.p : slow.p; // the newer report's position
    }
    // Drop what is behind this reading's view (it can never be covered again), then clear
    // each sensor's claim separately; an obstacle is believed while either claim stands.
    hyps = hyps.filter((h) => {
      if (h.p < r.from - 1) return false;
      for (const s of ['fast', 'slow']) if (h.claims[s] && claimRuledOut(s, h.claims[s])) h.claims[s] = null;
      return h.claims.fast || h.claims.slow;
    });
  }

  const byCapture = (cur, r) => (!cur || r.tCapture > cur.tCapture ? r : cur);

  return {
    rule,
    /** A reading arrives. */
    push(r) {
      newest = r;
      if (r.sensor === 'fast') newestFast = byCapture(newestFast, r);
      else newestSlow = byCapture(newestSlow, r);
      if (rule === 'safety') safetyPush(r);
    },
    /** Positions of the obstacles this rule believes are there. */
    believed() {
      switch (rule) {
        case 'newest': return newest ? newest.dets : [];
        case 'fast': return newestFast ? newestFast.dets : [];
        case 'remote': return newestSlow ? newestSlow.dets : [];
        case 'or': return [...(newestFast?.dets ?? []), ...(newestSlow?.dets ?? [])];
        default: return hyps.map((h) => h.p);
      }
    },
    /** Should a robot at s stop? */
    blocked(s, stopDistM, contactM) {
      return this.believed().some((p) => p - s > -contactM && p - s <= stopDistM);
    },
    hypotheses() { return hyps.map((h) => ({ ...h })); },
  };
}

// ---------------------------------------------------------------------------------------
// Hash randomness: identical for every rule, whatever the robot does.

function fmix(h) {
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
function hashU(base, a, b = 0) {
  return fmix(fmix(base ^ Math.imul(a + 1, 0x9e3779b1)) ^ Math.imul(b + 1, 0x85ebca77)) / 4294967296;
}
function hashNormal(base, a, b = 0) {
  const u = Math.max(hashU(base, a, 2 * b), 1e-12), v = hashU(base, a, 2 * b + 1);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const lerp = ([lo, hi], u) => lo + (hi - lo) * u;

/** Obstacles (or ghosts) as a schedule in time, drawn from a stream independent of the robot. */
function schedule(rng, meanGapMs, untilMs, draw) {
  const out = [];
  let t = 0;
  for (let id = 0; ; id++) {
    t += -meanGapMs * Math.log(1 - rng.next());
    const item = draw(rng); // always the same number of draws per item
    if (t > untilMs) return out;
    out.push({ id, tSpawn: t, ...item });
  }
}

// ---------------------------------------------------------------------------------------
// One run.

/**
 * @param {object} a
 * @param {number} a.seed
 * @param {string} a.rule  one of RULES
 * @param {object} [a.patch] deep-merged over OBSTACLE_DEFAULTS
 * @param {(c: object) => void} [a.onCollision] called with the details of each collision
 * @param {(r: object, s: number, v: number) => void} [a.onReading] called with each reading as it
 *   is delivered (with the robot's position and speed); not called for the oracle
 * @returns metrics for the run
 */
export function runObstacleSim({ seed, rule, patch, onCollision, onReading }) {
  const cfg = mergeConfig(OBSTACLE_DEFAULTS, patch ?? {});
  const { robot: rb, obstacles: ob, sensors: sp, falseStop: fs } = cfg;
  const untilMs = cfg.seconds * 1000;
  const belief = rule === 'oracle' ? null : createBelief(rule, cfg.belief);

  const obstacles = schedule(streamFor(seed, 'obstacles'), ob.meanGapMs, untilMs, (r) => {
    const ahead = lerp(ob.aheadM, r.next());
    const transient = r.next() < ob.transientFrac;
    const lifeU = r.next();
    const blindFast = r.next() < sp.fast.blindRate;
    const blindSlow = r.next() < sp.slow.blindRate;
    return { ahead, transient, life: lerp(transient ? ob.transientMs : ob.staticMs, lifeU), blind: { fast: blindFast, slow: blindSlow } };
  });
  const ghosts = {};
  for (const name of ['fast', 'slow']) {
    const g = sp[name];
    ghosts[name] = g.ghostsPerSec > 0
      ? schedule(streamFor(seed, `obstacles:ghost:${name}`), 1000 / g.ghostsPerSec, untilMs, (r) => ({ ahead: lerp(g.ghostAheadM, r.next()), life: lerp(g.ghostMs, r.next()) }))
      : [];
  }
  const base = {};
  for (const name of ['fast', 'slow']) {
    for (const k of ['miss', 'noise', 'lat', 'ph', 'phPos', 'gmiss', 'gnoise']) base[`${name}:${k}`] = deriveSeed(seed, `obstacles:${name}:${k}`);
  }

  let s = 0, v = 0;
  const live = [];                         // spawned obstacles: { ...o, p, tEnd, hit }
  const liveGhosts = { fast: [], slow: [] };
  let nextOb = 0;
  const nextGhost = { fast: 0, slow: 0 };
  const clocks = { fast: createSchedule('fast'), slow: createSchedule('slow') };
  const frame = { fast: 0, slow: 0 };
  let inFlight = [];

  const m = { rule, seed, collisions: 0, halts: 0, falseStops: 0, falseStopMs: 0, stoppedMs: 0, blockedMs: 0, progressM: 0, encountered: 0, spawned: 0 };
  let armed = false; // moving faster than goMps since the last halt
  const present = (o, t) => !o.hit && t < o.tEnd;
  const realWithin = (t, dist) => live.some((o) => present(o, t) && o.p - s > -rb.contactM && o.p - s <= dist);

  function capture(name, t) {
    const c = sp[name];
    const n = frame[name]++;
    const from = s - rb.contactM, to = s + c.rangeM;
    const dets = [];
    for (const o of live) {
      if (!present(o, t) || o.p < from || o.p > to || o.blind[name]) continue;
      if (hashU(base[`${name}:miss`], o.id, n) < c.missRate) continue;
      dets.push(o.p + c.sigmaM * hashNormal(base[`${name}:noise`], o.id, n));
    }
    for (const g of liveGhosts[name]) {
      if (t >= g.tEnd || g.p < from || g.p > to) continue;
      if (hashU(base[`${name}:gmiss`], g.id, n) < c.missRate) continue;
      dets.push(g.p + c.sigmaM * hashNormal(base[`${name}:gnoise`], g.id, n));
    }
    if (c.phantomRate > 0 && hashU(base[`${name}:ph`], n) < c.phantomRate) dets.push(from + (to - from) * hashU(base[`${name}:phPos`], n));
    const latency = Math.max(0, Math.round(c.latencyMs + c.jitterMs * hashNormal(base[`${name}:lat`], n)));
    return { sensor: name, n, tCapture: t, tArrive: t + latency, from, to, dets };
  }

  for (let t = TICK_MS; t <= untilMs; t += TICK_MS) {
    // 1. obstacles and ghosts appear (placed relative to the robot) and expire
    while (nextOb < obstacles.length && obstacles[nextOb].tSpawn <= t) {
      const o = obstacles[nextOb++];
      live.push({ ...o, p: s + o.ahead, tEnd: t + o.life, hit: false, met: false });
      m.spawned++;
    }
    for (const name of ['fast', 'slow']) {
      const gs = ghosts[name];
      while (nextGhost[name] < gs.length && gs[nextGhost[name]].tSpawn <= t) {
        const g = gs[nextGhost[name]++];
        liveGhosts[name].push({ id: g.id, p: s + g.ahead, tEnd: t + g.life });
      }
      liveGhosts[name] = liveGhosts[name].filter((g) => t < g.tEnd);
    }
    // 2. captures go in flight; 3. arrivals are delivered in (tArrive, tCapture, sensor) order
    for (const name of ['fast', 'slow']) if (clocks[name].due(t, sp[name].rateHz)) inFlight.push(capture(name, t));
    if (belief) {
      const due = inFlight.filter((r) => r.tArrive <= t);
      if (due.length) {
        inFlight = inFlight.filter((r) => r.tArrive > t);
        due.sort((a, b) => a.tArrive - b.tArrive || a.tCapture - b.tCapture || (a.sensor < b.sensor ? -1 : 1));
        for (const r of due) { onReading?.(r, s, v); belief.push(r); }
      }
    } else inFlight.length = 0;
    // 4. decide, 5. drive
    const blocked = belief ? belief.blocked(s, rb.stopDistM, rb.contactM) : realWithin(t, rb.stopDistM);
    const dt = TICK_MS / 1000;
    v = blocked ? Math.max(0, v - rb.maxDecel * dt) : Math.min(rb.maxSpeed, v + rb.maxAccel * dt);
    s += v * dt;
    // 6. collisions: a real obstacle closer than contactM (counted once; it is then removed,
    //    so the run can go on: in reality the run would be over)
    for (const o of live) {
      if (!present(o, t)) continue;
      if (!o.met && o.p - s <= rb.stopDistM) { o.met = true; m.encountered++; }
      if (o.p - s < rb.contactM) {
        o.hit = true;
        m.collisions++;
        onCollision?.({ t, id: o.id, p: o.p, s, ahead: o.ahead, ageMs: t - o.tSpawn, transient: o.transient, blind: o.blind, v, believed: belief ? belief.believed().map((p) => p - s) : null });
      }
    }
    // 7. metrics
    const realNear = realWithin(t, rb.stopDistM + fs.slackM);
    if (v < fs.haltMps) m.stoppedMs += TICK_MS;
    if (blocked) m.blockedMs += TICK_MS;
    if (blocked && !realNear) m.falseStopMs += TICK_MS;
    if (v > fs.goMps) armed = true;
    else if (armed && v < fs.haltMps) {
      armed = false;
      m.halts++;
      if (!realNear) m.falseStops++;
    }
    for (let i = live.length - 1; i >= 0; i--) if (!present(live[i], t)) live.splice(i, 1);
  }
  m.progressM = s;
  return m;
}
