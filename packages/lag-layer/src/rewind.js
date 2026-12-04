// Rewind & replay — the robotics version of game reconciliation + lag compensation.
//
// Keep every measurement from the last historyMs, sorted by when it was CAPTURED,
// with a snapshot of the filter right after each one was applied. When a late
// measurement arrives:
//   1. find where it belongs in capture order;
//   2. if it is older than the newest one already applied, restore the snapshot
//      from just before it (a "rewind");
//   3. apply it, then re-apply every later measurement in order (the "replay");
//   4. estimate(now) predicts from the newest state to now.
// Because the filter always sees measurements in capture order from the same
// starting point, the answer does not depend on the order they arrived in.
//
// Outlier gating and the authority rule (kf.js applyGated): whether a measurement is
// believable depends on what the filter thought at its capture time, and a late
// arrival can change that. So the accept/reject decision is not stored once and for
// all: it is made again every time a measurement is (re)applied during a replay.
// The authority's "rejected N times in a row" counter is part of the filter state, so
// it is saved in every snapshot and restored by a rewind: a recovery is also decided
// in capture order, as if every measurement had arrived on time.
// The speed limit (is this GPU answer even reachable?) and data association (which of
// the GPU's detections is the ball?) are decided the same way: by the filter at that
// capture time, again on every replay, and their memory (the anchor) lives in the
// snapshots too. So does the cross-check of the local detector against the GPU
// (estimators.localCheck): the recent local readings, the learned disagreements and
// the verdict are filter state, saved in every snapshot and re-decided on every replay.
// Same inputs in the same capture order -> same decisions -> the order-independence
// above still holds, recoveries, implausible readings and associations included.

import { createKF, cloneKF, peekKF, applyGated } from './kf.js';

export function createRewind(getConfig) {
  // entries: [{ m, snap, gated, recovered, implausible, associated }] sorted by (tCapture, id).
  //   snap        = the filter right after m was applied (or skipped)
  //   gated       = whether m was rejected as an outlier the last time it was applied
  //   recovered   = whether applying m made the filter reset onto the authority
  //   implausible = whether m was an unreachable authority reading (a teleport)
  //   associated  = whether the filter used one of m's alts instead of its primary
  // (all four are the LATEST decision: a replay can flip any of them)
  let entries = [];
  let base = null;   // filter state after the last measurement pruned from the history
  let cur = createKF();
  let rewinds = 0, replayed = 0, dropped = 0;
  // decisions that have since left the history
  let prunedGated = 0, prunedRecoveries = 0, prunedImplausible = 0, prunedAssociated = 0;

  const q = () => getConfig().estimators.accelNoise;

  // Self-sizing history (estimators.autoHistory). The 1.5 s default fits a GPU detector
  // that answers ~0.25 s late, 10 times a second. A vision-language model answering 1.3 s
  // late about once a second needs more: enough to hold its latest answers (or rewind
  // drops them), and enough authority answers for 'adaptive' to judge whether predicting
  // pays off. So the history is at least historyMs, and at least the p95 lag seen so far
  // plus `intervals` authority capture intervals (median), capped at maxMs. It only ever
  // raises historyMs, so sensors that fit the old default behave exactly as before.
  const LAG_RING = 32;
  let lags = [];      // recent tArrive - tCapture, all sensors
  let authCaps = [];  // recent authority capture times, in arrival order
  let autoMs = 0;     // the history autoHistory asks for (0 = not enough data yet)

  function learnTiming(m, nowMs) {
    const a = getConfig().estimators.autoHistory;
    if (!a) return;
    lags.push((m.tArrive ?? nowMs) - m.tCapture);
    if (lags.length > LAG_RING) lags.shift();
    if (m.sensor === getConfig().estimators.authority) {
      authCaps.push(m.tCapture);
      if (authCaps.length > 17) authCaps.shift();
    }
    if (lags.length < 8 || authCaps.length < 3) return;
    const sl = lags.slice().sort((x, y) => x - y);
    const p95 = sl[Math.min(sl.length - 1, Math.floor(sl.length * 0.95))];
    const caps = authCaps.slice().sort((x, y) => x - y);
    const gaps = caps.slice(1).map((t, i) => t - caps[i]).sort((x, y) => x - y);
    const gap = gaps[gaps.length >> 1];
    autoMs = Math.min(a.maxMs ?? 20000, p95 + (a.intervals ?? 10) * gap);
  }

  /** The history actually kept: historyMs, raised by autoHistory when the sensors need it. */
  const historyMs = () => Math.max(getConfig().estimators.historyMs, autoMs);

  /** Apply m to filter k in place, at its capture time. Returns { gated, recovered, implausible, associated }. */
  function apply(k, m) {
    // (The earliest measurement in capture order starts the filter, whichever sensor
    // it came from: there is no prediction to gate it on.)
    return applyGated(k, m, m.tCapture, getConfig().estimators);
  }

  function prune(nowMs) {
    const horizon = nowMs - historyMs();
    while (entries.length && entries[0].m.tCapture < horizon) {
      const e = entries.shift();
      base = e.snap;
      // Its decisions are final now: it can't be replayed again.
      if (e.gated) prunedGated++;
      if (e.recovered) prunedRecoveries++;
      if (e.implausible) prunedImplausible++;
      if (e.associated) prunedAssociated++;
    }
  }

  return {
    id: 'rewind',
    onMeasurement(m, nowMs) {
      learnTiming(m, nowMs); // (before the drop check: a too-late reading still teaches it)
      const horizon = nowMs - historyMs();
      if (m.tCapture < horizon) {
        dropped++; // too late: older than our history, like a game's max lag-comp window
        return;
      }
      prune(nowMs);

      let i = entries.length;
      while (i > 0 && cmp(entries[i - 1].m, m) > 0) i--;

      if (i === entries.length) {
        // In order: the normal fast path.
        const r = apply(cur, m);
        entries.push({ m, snap: cloneKF(cur), ...decisions(r) });
        return;
      }

      // Out of order: rewind to just before m, then replay.
      rewinds++;
      const k = i > 0 ? cloneKF(entries[i - 1].snap) : base ? cloneKF(base) : createKF();
      entries.splice(i, 0, { m, snap: null, ...decisions({}) });
      for (let j = i; j < entries.length; j++) {
        // Re-decide the gate (and any recovery, teleport or association) here: the filter
        // at this capture time may now be different.
        const r = apply(k, entries[j].m);
        Object.assign(entries[j], decisions(r));
        entries[j].snap = cloneKF(k);
        if (j > i) replayed++;
      }
      cur = k;
    },
    estimate(nowMs) {
      const mc = getConfig().estimators.maxCoastMs;
      if (mc != null && cur.ready && nowMs - cur.t > mc) {
        // Lost: stop where the motion model was maxCoastMs after the newest capture.
        const p = peekKF(cur, cur.t + mc, q());
        return { ...p, vx: 0, vy: 0, ...(p.z != null ? { vz: 0 } : {}), sigma: peekKF(cur, nowMs, q()).sigma };
      }
      return peekKF(cur, nowMs, q());
    },
    // gated = measurements currently rejected, using each one's LATEST decision (a
    // replay can flip it either way), plus the ones that left the history rejected.
    // recoveries, implausible and associated are counted the same way.
    stats: () => ({
      rewinds, replayed, dropped,
      gated: prunedGated + entries.filter((e) => e.gated).length,
      recoveries: prunedRecoveries + entries.filter((e) => e.recovered).length,
      implausible: prunedImplausible + entries.filter((e) => e.implausible).length,
      associated: prunedAssociated + entries.filter((e) => e.associated).length,
    }),
    reset() {
      entries = [];
      base = null;
      cur = createKF();
      rewinds = replayed = dropped = 0;
      lags = []; authCaps = []; autoMs = 0;
      prunedGated = prunedRecoveries = prunedImplausible = prunedAssociated = 0;
    },
    /** For tests/debugging: how many measurements are in the history right now. */
    historySize: () => entries.length,
    /** The history length in use right now (ms): historyMs, or more if autoHistory raised it. */
    historyMs: () => historyMs(),
    /**
     * Read-only view of the history, oldest capture first: [{ m, snap, gated, recovered }].
     * snap is the filter right after m was applied. Used by 'adaptive' to score, in
     * hindsight, how well predicting ahead would have worked. Do not change what it returns.
     */
    history: () => entries,
    /** The current filter (after the newest capture). Read-only, like history(). */
    filter: () => cur,
  };
}

/** The per-entry decision flags from an applyGated result (false when missing). */
function decisions(r) {
  return { gated: !!r.gated, recovered: !!r.recovered, implausible: !!r.implausible, associated: !!r.associated };
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}
