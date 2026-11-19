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

import { createKF, cloneKF, initKF, predictKF, updateKF, peekKF } from './kf.js';

export function createRewind(getConfig) {
  let entries = [];  // [{ m, snap }] sorted by (tCapture, id); snap = filter after applying m
  let base = null;   // filter state after the last measurement pruned from the history
  let cur = createKF();
  let rewinds = 0, replayed = 0, dropped = 0;

  const q = () => getConfig().estimators.accelNoise;

  function apply(k, m) {
    if (!k.ready) {
      initKF(k, m.x, m.y, m.sigma, m.tCapture);
    } else {
      predictKF(k, m.tCapture, q());
      updateKF(k, m.x, m.y, m.sigma);
    }
  }

  function prune(nowMs) {
    const horizon = nowMs - getConfig().estimators.historyMs;
    while (entries.length && entries[0].m.tCapture < horizon) {
      base = entries.shift().snap;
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
        apply(cur, m);
        entries.push({ m, snap: cloneKF(cur) });
        return;
      }

      // Out of order: rewind to just before m, then replay.
      rewinds++;
      const k = i > 0 ? cloneKF(entries[i - 1].snap) : base ? cloneKF(base) : createKF();
      entries.splice(i, 0, { m, snap: null });
      for (let j = i; j < entries.length; j++) {
        apply(k, entries[j].m);
        entries[j].snap = cloneKF(k);
        if (j > i) replayed++;
      }
      cur = k;
    },
    estimate(nowMs) {
      return peekKF(cur, nowMs, q());
    },
    stats: () => ({ rewinds, replayed, dropped }),
    reset() {
      entries = [];
      base = null;
      cur = createKF();
      rewinds = replayed = dropped = 0;
    },
    /** For tests/debugging: how many measurements are in the history right now. */
    historySize: () => entries.length,
  };
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}
