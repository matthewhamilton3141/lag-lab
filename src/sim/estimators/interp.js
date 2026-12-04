// Entity interpolation (what games do for other players): deliberately show the
// target interpDelayMs in the past. Late data has usually arrived by then, so the
// picture is consistent and smooth — but it is always behind on purpose.
//
// Games blend between the two exact server snapshots on either side of that moment.
// Robot measurements are noisy, so blending two raw points just draws the noise.
// Being in the past buys something a live estimator never has: data on BOTH sides
// of the moment. So we fit a short weighted line through the captures within
// ±HALF_WINDOW_MS of it and read the line at that moment (a fixed-lag smoother).
// With fewer than two captures in the window we fall back to plain blending
// between the bracketing pair, and we clamp to the newest capture if the moment
// is newer than everything we have.
//
// Speed limit (estimators.maxSpeedMps, rule 3): the velocity here is a slope between
// noisy captures, and two of them close together can "say" 30 m/s even though nothing
// in this world moves faster than the limit. The robot chasing this estimate adds the
// velocity to its command, so a wild slope makes it lunge. The reported velocity is
// scaled down to the limit, same direction (0 = limit off). Position is not touched:
// interp never projects forward with its velocity, it only reads between captures.
// Only the primary of a measurement is used; m.alts (other detections) are ignored.

const KEEP_EXTRA_MS = 1000;
const HALF_WINDOW_MS = 80;

export function createInterp(getConfig) {
  let buf = []; // sorted by (tCapture, id)

  return {
    id: 'interp',
    onMeasurement(m, nowMs) {
      let i = buf.length;
      while (i > 0 && cmp(buf[i - 1], m) > 0) i--;
      buf.splice(i, 0, m);
      const cutoff = nowMs - getConfig().estimators.interpDelayMs - KEEP_EXTRA_MS;
      while (buf.length > 2 && buf[1].tCapture < cutoff) buf.shift();
    },
    estimate(nowMs) {
      const e = raw(nowMs);
      if (!e) return null;
      const vmax = getConfig().estimators.maxSpeedMps;
      const v = e.z != null ? Math.hypot(e.vx, e.vy, e.vz) : Math.hypot(e.vx, e.vy);
      if (vmax > 0 && v > vmax) {
        e.vx *= vmax / v;
        e.vy *= vmax / v;
        if (e.z != null) e.vz *= vmax / v;
      }
      return e;
    },
    // No filter: nothing to gate, recover, rule implausible, or associate (alts are ignored).
    stats: () => ({ rewinds: 0, replayed: 0, dropped: 0, gated: 0, recoveries: 0, implausible: 0, associated: 0 }),
    reset() {
      buf = [];
    },
  };

  /** The estimate before the speed limit: a point on (or between) the captures, plus a slope. */
  function raw(nowMs) {
    if (buf.length === 0) return null;
    const tq = nowMs - getConfig().estimators.interpDelayMs;
    const newest = buf[buf.length - 1];
    if (tq >= newest.tCapture) return at(newest, buf.length >= 2 ? slope(buf[buf.length - 2], newest) : null);
    if (tq <= buf[0].tCapture) return at(buf[0], buf.length >= 2 ? slope(buf[0], buf[1]) : null);

    const win = buf.filter((m) => Math.abs(m.tCapture - tq) <= HALF_WINDOW_MS);
    const fit = win.length >= 2 ? lineFit(win, tq) : null;
    if (fit) return fit;

    // first capture strictly after tq
    let hi = 1;
    while (buf[hi].tCapture <= tq) hi++;
    const a = buf[hi - 1], b = buf[hi];
    const span = b.tCapture - a.tCapture;
    const u = span > 0 ? (tq - a.tCapture) / span : 1;
    const v = slope(a, b);
    return {
      x: a.x + (b.x - a.x) * u,
      y: a.y + (b.y - a.y) * u,
      vx: v ? v.vx : 0,
      vy: v ? v.vy : 0,
      sigma: Math.max(a.sigma, b.sigma),
      ...(a.z != null ? { z: a.z + (b.z - a.z) * u, vz: v ? v.vz : 0 } : {}),
    };
  }
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}

function slope(a, b) {
  const dt = (b.tCapture - a.tCapture) / 1000;
  if (dt < 0.005) return null;
  return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt, ...(a.z != null ? { vz: (b.z - a.z) / dt } : {}) };
}

function at(m, v) {
  return { x: m.x, y: m.y, vx: v ? v.vx : 0, vy: v ? v.vy : 0, sigma: m.sigma, ...(m.z != null ? { z: m.z, vz: v ? v.vz : 0 } : {}) };
}

/** Weighted (1/sigma^2) least-squares line through pts, evaluated at tq. */
function lineFit(pts, tq) {
  let sw = 0, st = 0, sx = 0, sy = 0;
  for (const p of pts) {
    const w = 1 / Math.max(p.sigma, 1e-3) ** 2;
    sw += w; st += w * p.tCapture; sx += w * p.x; sy += w * p.y;
  }
  const tm = st / sw, xm = sx / sw, ym = sy / sw;
  let stt = 0, stx = 0, sty = 0;
  for (const p of pts) {
    const w = 1 / Math.max(p.sigma, 1e-3) ** 2;
    const dt = (p.tCapture - tm) / 1000;
    stt += w * dt * dt; stx += w * dt * (p.x - xm); sty += w * dt * (p.y - ym);
  }
  const vx = stt > 1e-12 ? stx / stt : 0;
  const vy = stt > 1e-12 ? sty / stt : 0;
  const d = (tq - tm) / 1000;
  const out = { x: xm + vx * d, y: ym + vy * d, vx, vy, sigma: Math.sqrt(1 / sw) };
  if (pts[0].z != null) {
    const z = axisFit(pts, tm, (p) => p.z);
    out.z = z.m + z.v * d;
    out.vz = stt > 1e-12 ? z.v : 0;
  }
  return out;
}

/** One axis of the weighted line fit around tm: its weighted mean m and slope v (per s). */
export function axisFit(pts, tm, get) {
  let sw = 0, sz = 0;
  for (const p of pts) { const w = 1 / Math.max(p.sigma, 1e-3) ** 2; sw += w; sz += w * get(p); }
  const zm = sz / sw;
  let stt = 0, stz = 0;
  for (const p of pts) {
    const w = 1 / Math.max(p.sigma, 1e-3) ** 2;
    const dt = (p.tCapture - tm) / 1000;
    stt += w * dt * dt; stz += w * dt * (get(p) - zm);
  }
  return { m: zm, v: stt > 1e-12 ? stz / stt : 0 };
}
