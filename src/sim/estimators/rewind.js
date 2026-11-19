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
// Same inputs in the same capture order -> same decisions -> the order-independence
// above still holds, recoveries included.

import { createKF, cloneKF, peekKF, applyGated } from './kf.js';

export function createRewind(getConfig) {
  // entries: [{ m, snap, gated, recovered }] sorted by (tCapture, id).
  //   snap      = the filter right after m was applied (or skipped)
  //   gated     = whether m was rejected as an outlier the last time it was applied
  //   recovered = whether applying m made the filter reset onto the authority
  let entries = [];
  let base = null;   // filter state after the last measurement pruned from the history
  let cur = createKF();
  let rewinds = 0, replayed = 0, dropped = 0;
  let prunedGated = 0, prunedRecoveries = 0; // decisions that have since left the history

  const q = () => getConfig().estimators.accelNoise;

  /** Apply m to filter k in place, at its capture time. Returns { gated, recovered }. */
  function apply(k, m) {
    // (The earliest measurement in capture order starts the filter, whichever sensor
    // it came from: there is no prediction to gate it on.)
    return applyGated(k, m, m.tCapture, getConfig().estimators);
  }

  function prune(nowMs) {
    const horizon = nowMs - getConfig().estimators.historyMs;
    while (entries.length && entries[0].m.tCapture < horizon) {
      const e = entries.shift();
      base = e.snap;
      // Its decisions are final now: it can't be replayed again.
      if (e.gated) prunedGated++;
      if (e.recovered) prunedRecoveries++;
    }
  }

  return {
    id: 'rewind',
    onMeasurement(m, nowMs) {
      const horizon = nowMs - getConfig().estimators.historyMs;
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
        entries.push({ m, snap: cloneKF(cur), gated: r.gated, recovered: r.recovered });
        return;
      }

      // Out of order: rewind to just before m, then replay.
      rewinds++;
      const k = i > 0 ? cloneKF(entries[i - 1].snap) : base ? cloneKF(base) : createKF();
      entries.splice(i, 0, { m, snap: null, gated: false, recovered: false });
      for (let j = i; j < entries.length; j++) {
        // Re-decide the gate (and any recovery) here: the filter at this capture time
        // may now be different.
        const r = apply(k, entries[j].m);
        entries[j].gated = r.gated;
        entries[j].recovered = r.recovered;
        entries[j].snap = cloneKF(k);
        if (j > i) replayed++;
      }
      cur = k;
    },
    estimate(nowMs) {
      return peekKF(cur, nowMs, q());
    },
    // gated = measurements currently rejected, using each one's LATEST decision (a
    // replay can flip it either way), plus the ones that left the history rejected.
    // recoveries is counted the same way.
    stats: () => ({
      rewinds, replayed, dropped,
      gated: prunedGated + entries.filter((e) => e.gated).length,
      recoveries: prunedRecoveries + entries.filter((e) => e.recovered).length,
    }),
    reset() {
      entries = [];
      base = null;
      cur = createKF();
      rewinds = replayed = dropped = prunedGated = prunedRecoveries = 0;
    },
    /** For tests/debugging: how many measurements are in the history right now. */
    historySize: () => entries.length,
  };
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}
