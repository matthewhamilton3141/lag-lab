// Track identity from late answers (opt-in: config.live.localIdentity, with live.sceneryMap).
//
// The perception checks (scenery map, appearance) tell the ball from things that don't
// move or don't look like a ball. They can't tell it from an identical ball that also
// moves (the bench's twin, a second robot, the shoes in the juggle clip). Each frame looks
// the same; only the history tells them apart. And the history comes from the SLOW sensor:
// it is late but usually right about which object is the target, while the fast detector
// is on time but has no idea which of two balls it wants.
//
// So the fast side keeps a track of EVERY candidate (nearest-neighbour association with a
// constant-velocity prediction) and remembers each track's path for historyMs. When a
// late answer arrives, it is matched against where each track WAS at the answer's capture
// time, not where it is now: the nearest track within voteM gets one vote, unless a second
// track was nearly as close (then nobody does). Votes decay (halfLifeMs), so an early
// wrong identity can be outvoted. The detector reports the candidate of the track with
// the most votes, wherever it is: the hint (the estimate) no longer chooses, which breaks
// the feedback loop where a fooled estimate makes the detector look at the decoy.
//
// When two tracks come within mixM (touching balls, a merged blob) the tracker can't be
// sure it kept them apart, so their votes are averaged: identity becomes a tie, and the
// next late answers after they separate settle it. A scored track that is lost (no
// candidate for dropMs) is remembered for reviveMs; a new track that starts within reach
// of it inherits its votes.
//
// Until some track has minVotes, it has no opinion and the caller uses its usual hint rule
// (pick returns null). waitIfSeveral instead gives no reading while there are several
// candidates; on the bench that was worse (the estimator has nothing until the first
// vote). Once it has an opinion, an unseen target gives no reading at all rather than the
// nearest other blob.
//
// "No target in this frame" is an answer too (absent(), opt-in by calling it): every track
// that was inside the answered frame at its capture time gets absentWeight votes AGAINST it.
// A track whose score falls to rejectBelow or less is known not to be the target: with no
// opinion yet, the fallback rule skips it (rejected(i)), and if every candidate is rejected
// there is no reading at all. That is what stops a camera that follows a decoy from
// following it forever once the real target has left the view.
//
// views (opt-in, 2): is the slow sensor's "which one" worth anything? A VLM asked for "the
// black ball" with two in view may pick by POSITION: Qwen2.5-VL-3B picked the right-hand one
// 75% of the time, so its votes follow whichever ball is on the right, and identity follows
// them onto the twin. The caller sends every other frame mirrored (and mirrors the answer
// back), and tags each answer with its view (0 or 1). Each answer and the one before it, if
// they are from different views and close in time, are a mirror test: a sensor that picks by
// appearance picks the same track both times, one that picks by position flips. Only tests
// with another track there count (with one candidate, agreeing is trivial). Identity has an
// opinion only while both of these hold, with the counts decaying like the votes:
//   consistency (agree + 1) / (tests + 3) >= minConsistency. Expected: 0.82 for a sensor right
//     90% of the time, 0.38 for one picking the right-hand ball 75% of the time. Measured
//     offline on Qwen (robot camera crop at 2x): 0.45 for "the black ball", 0.82 for "the
//     all-black ball, not the one with a white rim". The prior is sceptical on purpose: a
//     position-picker agrees with itself by chance often enough that trusting one agreeing
//     test sent the estimate to the twin, and once it is there, continuity keeps it there.
//   purity (lead + 1) / (votes + 2) >= minPurity: the share of contested votes that went to
//     the track already leading. The mirror test misses a sensor whose mistakes come in
//     streaks (live, Qwen on the fixed camera's whole frame: 50/50 on which ball overall, but
//     61% consistent with itself). Purity alone misses a position-picker (it is decisive).
// Otherwise pick() returns null and the caller's usual rule (continuity) decides. A sensor
// that is decisive, mirror-consistent and wrong passes both: no check without ground truth
// can catch that (live, Qwen once picked the twin 11 times in a row).
//
// This is generic: candidates in meters with a timestamp, answers with a capture time.
// Nothing about the scene or the renderer.

export const IDENTITY_DEFAULTS = {
  assocM: 0.5,        // a candidate this close to a track's prediction continues it ...
  assocGrowM: 1.0,    // ... plus up to this, growing with maxSpeedMps x time unseen
  maxSpeedMps: 1.5,   // the driver passes estimators.maxSpeedMps
  velAlpha: 0.2,      // EMA weight of a new velocity sample
  dropMs: 1000,       // a track with no candidate this long ends ...
  reviveMs: 3000,     // ... and, if it had votes, can be continued by a new track this long
  historyMs: 5000,    // each track's path kept this long (must cover the slow sensor's delay)
  voteM: 0.6,         // a late answer this close to a track (at capture time) votes for it ...
  voteSepM: 0.3,      // ... if the runner-up track was at least this much further
  halfLifeMs: 30000,  // votes decay by half in this long
  minVotes: 1.5,      // no opinion until some track has this many: two recent votes (one answer can be wrong)
  switchMargin: 1,    // change target only when another track leads by this many votes
  mixM: 0.8,          // tracks this close have their votes averaged (identity uncertain)
  maxTracks: 16,
  waitIfSeveral: false, // no opinion yet and more than one candidate: no reading (don't guess)
  absentWeight: 1,    // absent(): votes against each track inside the answered frame ...
  rejectBelow: -1.5,  // ... and a track at or below this score is not the target (two net
                      //     absent answers: one false "nothing here" must not reject the target)
  views: 0,           // 2: answers are tagged view 0 / 1 (every other frame mirrored), and
                      //     identity needs them to agree with each other (0 = off) ...
  minConsistency: 0.65, // ... this often (between 0.82, right 90% of the time, and 0.38-0.45, by position)
  pairMs: 3000,       // two answers this close in capture time make a mirror test
  minPurity: 0.7,     // ... and this share of contested votes must go to the leading track
  priorAgree: 1,      // consistency = (agree + priorAgree) / (tests + priorAgree + priorDisagree):
  priorDisagree: 2,   //     sceptical, so trust takes 3 agreeing tests in a row (one agrees by chance often)
  mirrorHalfLifeMs: 120000, // the mirror tests' and purity's counts decay by half in this long (null:
                      //     halfLifeMs, 30 s). Whether a model picks by position is a property of the model and
                      //     query, not of the moment: with 30 s, quiet stretches send trust back to the prior
                      //     (bench, swap twin, moving camera: 132 -> 106 s >1 m off; position-picker unchanged).
};

/**
 * @param {Partial<typeof IDENTITY_DEFAULTS>} [opts]
 */
export function createIdentityTracker(opts = {}) {
  const o = { ...IDENTITY_DEFAULTS, ...(opts ?? {}) };
  let tracks = [];
  let lost = [];
  let nextId = 1;
  let targetId = null;
  let lastT = null;
  let assigned = [];   // this frame: track for each candidate index
  const stats = { frames: 0, tracks: 0, votes: 0, ambiguous: 0, unmatched: 0, switches: 0, mixes: 0, revived: 0, noTarget: 0, waited: 0, absent: 0, against: 0, rejected: 0 };
  if (o.views > 1) Object.assign(stats, { agree: 0, disagree: 0, lead: 0, off: 0, untrusted: 0 });

  const decay = (s, dt) => (dt > 0 ? s * 0.5 ** (dt / o.halfLifeMs) : s);
  // views: mirror tests (decaying counts) and the last answer, waiting for its pair.
  const nv = o.views > 1;
  const mirror = { agree: 0, disagree: 0, lead: 0, off: 0, t: null };
  let pending = null;
  function age(t) {
    for (const tr of tracks) { tr.score = decay(tr.score, t - tr.scoreT); tr.scoreT = t; }
    for (const l of lost) { l.score = decay(l.score, t - l.scoreT); l.scoreT = t; }
    if (nv && mirror.t !== null) {
      const dt = t - mirror.t;
      const md = (x) => (dt > 0 ? x * 0.5 ** (dt / (o.mirrorHalfLifeMs ?? o.halfLifeMs)) : x);
      mirror.agree = md(mirror.agree);
      mirror.disagree = md(mirror.disagree);
      mirror.lead = md(mirror.lead);
      mirror.off = md(mirror.off);
    }
    if (nv) mirror.t = t;
  }
  /** With views: how often answers in different views picked the same track (with the prior). */
  const consistency = () => (mirror.agree + o.priorAgree) / (mirror.agree + mirror.disagree + o.priorAgree + o.priorDisagree);
  /** With views: the share of contested votes that went to the track already leading. */
  const purity = () => (mirror.lead + 1) / (mirror.lead + mirror.off + 2);
  const trusted = () => !nv || (consistency() >= o.minConsistency && purity() >= o.minPurity);
  const predict = (tr, t) => {
    const dt = Math.min(t - tr.last, 500) / 1000;
    return { x: tr.x + tr.vx * dt, y: tr.y + tr.vy * dt };
  };
  const gate = (tr, t) => o.assocM + Math.min(o.assocGrowM, (o.maxSpeedMps * (t - tr.last)) / 1000);

  /** Where a track was at time tc (interpolated), or null if it didn't exist then. */
  function at(tr, tc) {
    const h = tr.hist;
    if (!h.length || tc < h[0].t - 50 || tc > h.at(-1).t + 200) return null;
    if (tc <= h[0].t) return h[0];
    for (let i = h.length - 1; i >= 0; i--) {
      if (h[i].t <= tc) {
        const a = h[i], b = h[i + 1];
        if (!b) return a;
        const u = (tc - a.t) / (b.t - a.t || 1);
        return { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) };
      }
    }
    return h[0];
  }

  /**
   * One frame: candidates in meters ({x, y, ...}). Continues, starts and ends tracks.
   * @param {number} t  capture time, ms
   * @param {{x:number,y:number}[]} cands
   */
  function update(t, cands) {
    stats.frames++;
    if (lastT !== null && t < lastT) reset();
    lastT = t;
    age(t);
    // Greedy nearest pairs, closest first, each within the track's gate.
    const pairs = [];
    tracks.forEach((tr, ti) => {
      const p = predict(tr, t), g = gate(tr, t);
      cands.forEach((c, ci) => {
        const d = Math.hypot(c.x - p.x, c.y - p.y);
        if (d <= g) pairs.push([d, ti, ci]);
      });
    });
    pairs.sort((a, b) => a[0] - b[0]);
    assigned = new Array(cands.length).fill(null);
    const usedT = new Set();
    for (const [, ti, ci] of pairs) {
      if (usedT.has(ti) || assigned[ci]) continue;
      usedT.add(ti);
      const tr = tracks[ti], c = cands[ci];
      const dt = (t - tr.last) / 1000;
      if (dt > 0) {
        const a = o.velAlpha;
        tr.vx = (1 - a) * tr.vx + a * ((c.x - tr.x) / dt);
        tr.vy = (1 - a) * tr.vy + a * ((c.y - tr.y) / dt);
        const v = Math.hypot(tr.vx, tr.vy), vmax = 2 * o.maxSpeedMps;
        if (v > vmax) { tr.vx *= vmax / v; tr.vy *= vmax / v; }
      }
      tr.x = c.x; tr.y = c.y; tr.last = t;
      tr.hist.push({ t, x: c.x, y: c.y });
      assigned[ci] = tr;
    }
    // New tracks; one may continue a lost scored track.
    cands.forEach((c, ci) => {
      if (assigned[ci] || tracks.length >= o.maxTracks) return;
      const tr = { id: nextId++, x: c.x, y: c.y, vx: 0, vy: 0, last: t, born: t, hist: [{ t, x: c.x, y: c.y }], score: 0, scoreT: t };
      let bi = -1, bd = Infinity;
      lost.forEach((l, li) => {
        const d = Math.hypot(c.x - l.x, c.y - l.y);
        if (d <= o.assocM + Math.min(o.assocGrowM * 2, (o.maxSpeedMps * (t - l.last)) / 1000) && d < bd) { bd = d; bi = li; }
      });
      if (bi >= 0) {
        const l = lost.splice(bi, 1)[0];
        tr.score = l.score;
        if (l.id === targetId) targetId = tr.id;
        stats.revived++;
      }
      tracks.push(tr);
      stats.tracks++;
      assigned[ci] = tr;
    });
    // End stale tracks; remember scored ones.
    tracks = tracks.filter((tr) => {
      while (tr.hist.length && tr.hist[0].t < t - o.historyMs) tr.hist.shift();
      if (t - tr.last <= o.dropMs) return true;
      if (tr.score > 0.05) lost.push({ id: tr.id, x: tr.x, y: tr.y, last: tr.last, score: tr.score, scoreT: t, hist: tr.hist });
      return false;
    });
    lost = lost.filter((l) => t - l.last <= o.reviveMs);
    // Close tracks: identity uncertain, average their votes.
    for (let i = 0; i < tracks.length; i++) {
      for (let j = i + 1; j < tracks.length; j++) {
        const a = tracks[i], b = tracks[j];
        if (Math.hypot(a.x - b.x, a.y - b.y) > o.mixM) continue;
        if (Math.abs(a.score - b.score) > 0.01) stats.mixes++;
        a.score = b.score = (a.score + b.score) / 2;
      }
    }
  }

  /**
   * A late answer: which track was at (x, y) at capture time tc?
   * Lost tracks still vote (their path is kept), so an answer about a moment when the
   * target was visible counts even if it is hidden now.
   * view: with opts.views, which view (0 or 1) the answer was about; otherwise ignored.
   */
  function vote(tc, x, y, view = 0) {
    if (lastT === null) return;
    age(lastT);
    const rows = [];
    for (const tr of [...tracks, ...lost]) {
      const p = at(tr, tc);
      if (p) rows.push([Math.hypot(p.x - x, p.y - y), tr]);
    }
    rows.sort((a, b) => a[0] - b[0]);
    if (!rows.length || rows[0][0] > o.voteM) { stats.unmatched++; return; }
    if (rows[1] && rows[1][0] - rows[0][0] < o.voteSepM) { stats.ambiguous++; return; }
    if (nv && rows.length > 1) {
      // Purity: did this contested vote go to the track already leading (no lead: a tie, or none yet)?
      let lead = null, second = -Infinity;
      for (const tr of [...tracks, ...lost]) {
        if (!lead || tr.score > lead.score) { if (lead) second = Math.max(second, lead.score); lead = tr; }
        else second = Math.max(second, tr.score);
      }
      if (lead && lead.score > 0 && lead.score - second > 0.01) {
        const k = lead === rows[0][1] ? 'lead' : 'off';
        mirror[k] += 1;
        stats[k]++;
      }
    }
    rows[0][1].score += 1;
    stats.votes++;
    if (nv) pairUp(tc, view, rows[0][1].id, rows.length > 1);
  }

  /** views: this answer and the previous one, if they make a mirror test, are one (each answer is in two). */
  function pairUp(tc, view, id, contested) {
    const a = pending;
    pending = { tc, view, id, contested };
    if (!a || a.view === view || Math.abs(tc - a.tc) > o.pairMs) return;
    if (!a.contested && !contested) return;
    const same = a.id === id;
    mirror[same ? 'agree' : 'disagree'] += 1;
    stats[same ? 'agree' : 'disagree']++;
  }

  /**
   * A late answer about the frame captured at tc found no target. inside(p) tells whether a
   * world point was inside that frame (leave a margin: a target at the edge may be missed).
   * Every track that was inside then gets absentWeight votes against it.
   */
  function absent(tc, inside) {
    if (lastT === null) return;
    age(lastT);
    stats.absent++;
    for (const tr of [...tracks, ...lost]) {
      const p = at(tr, tc);
      if (p && inside(p)) { tr.score -= o.absentWeight; stats.against++; }
    }
  }

  /** After update(): whether candidate i's track is known not to be the target. */
  const rejected = (i) => Boolean(assigned[i] && assigned[i].score <= o.rejectBelow);

  /**
   * After update(): the index of the target's candidate, -1 if the target is not seen
   * this frame, or null when there is no opinion yet (use the usual rule).
   */
  function pick() {
    let best = null;
    for (const tr of tracks) if (!best || tr.score > best.score) best = tr;
    const cur = tracks.find((tr) => tr.id === targetId) ?? null;
    let curLost = !cur && lost.find((l) => l.id === targetId);
    if (best && best.score >= o.minVotes && !trusted()) {
      // views: the slow sensor isn't consistent between views (it picks by position): its
      // votes say nothing about which one. No opinion.
      stats.untrusted++;
      best = null;
      curLost = null;
    }
    if (!best || best.score < o.minVotes) {
      if (curLost && curLost.score >= o.minVotes) { stats.noTarget++; return -1; }
      if (o.waitIfSeveral && assigned.filter(Boolean).length > 1) { stats.waited++; return -1; }
      if (assigned.length && assigned.every((tr, i) => rejected(i))) { stats.rejected++; return -1; }
      return null;
    }
    const curScore = cur?.score ?? curLost?.score ?? -Infinity;
    if (best !== cur && best.score >= curScore + (Number.isFinite(curScore) ? o.switchMargin : 0)) {
      if (targetId !== null) stats.switches++;
      targetId = best.id;
    }
    const i = assigned.findIndex((tr) => tr && tr.id === targetId);
    if (i < 0) stats.noTarget++;
    return i;
  }

  function reset() {
    tracks = []; lost = []; targetId = null; lastT = null; assigned = [];
    mirror.agree = 0; mirror.disagree = 0; mirror.lead = 0; mirror.off = 0; mirror.t = null; pending = null;
  }

  return {
    opts: o,
    update,
    vote,
    absent,
    rejected,
    pick,
    reset,
    target: () => {
      const tr = tracks.find((z) => z.id === targetId);
      return tr ? { id: tr.id, x: tr.x, y: tr.y, score: tr.score } : null;
    },
    tracks: () => tracks.map((tr) => ({ id: tr.id, x: tr.x, y: tr.y, score: tr.score })),
    stats: () => ({ ...stats, live: tracks.length, target: targetId, ...(nv ? { consistency: consistency(), purity: purity() } : {}) }),
  };
}
