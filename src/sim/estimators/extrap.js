// Dead reckoning: take the newest capture (by capture time, so it does respect
// timestamps) and push it forward at the target's recent velocity.
//
// Position and velocity both come from a weighted (1/sigma^2) least-squares line
// through the captures in the last REGRESS_MS, read at the newest capture time —
// so one noisy frame doesn't throw it off. Then: estimate = that point + velocity
// × (now − newest capture time). Great while the target goes straight; at a sharp
// turn it keeps going the old way (overshoot) until the line catches up.

const REGRESS_MS = 250;
const MIN_SPAN_MS = 30;

export function createExtrap() {
  let buf = []; // sorted by (tCapture, id)

  return {
    id: 'extrap',
    onMeasurement(m) {
      let i = buf.length;
      while (i > 0 && cmp(buf[i - 1], m) > 0) i--;
      buf.splice(i, 0, m);
      const newest = buf[buf.length - 1].tCapture;
      while (buf.length > 2 && buf[0].tCapture < newest - REGRESS_MS) buf.shift();
    },
    estimate(nowMs) {
      if (buf.length === 0) return null;
      const newest = buf[buf.length - 1];
      const f = fit(buf, newest.tCapture) ?? { x: newest.x, y: newest.y, vx: 0, vy: 0 };
      const age = Math.max(0, nowMs - newest.tCapture) / 1000;
      return {
        x: f.x + f.vx * age,
        y: f.y + f.vy * age,
        vx: f.vx,
        vy: f.vy,
        sigma: newest.sigma,
      };
    },
    stats: () => ({ rewinds: 0, replayed: 0, dropped: 0, gated: 0, recoveries: 0 }), // no filter, nothing to gate or recover
    reset() {
      buf = [];
    },
  };
}

function cmp(a, b) {
  return a.tCapture - b.tCapture || a.id - b.id;
}

/** Weighted line through pts, read at time tAt. null if too little data. */
function fit(pts, tAt) {
  if (pts.length < 2) return null;
  const span = pts[pts.length - 1].tCapture - pts[0].tCapture;
  if (span < MIN_SPAN_MS) return null;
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
  if (stt <= 1e-12) return null;
  const vx = stx / stt, vy = sty / stt;
  const d = (tAt - tm) / 1000;
  return { x: xm + vx * d, y: ym + vy * d, vx, vy };
}
