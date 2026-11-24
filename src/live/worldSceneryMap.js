// The scenery map for a MOVING camera: the learned background is kept in world
// coordinates and each frame is warped in by the camera's pose (opt-in:
// config.live.camera.mode 'robot', which uses this instead of sceneryMap.js's pixel map).
//
// The fixed-camera map (sceneryMap.js) keeps one background value per image pixel. On a
// camera that moves, every image pixel sees a different patch of floor each frame, so
// that map calls the whole scene "moving" and filters nothing. Here the background is a
// grid over the world (same 2x-downsampled resolution, 16 cells per meter), and
//   - view(small, originM, keepOut): before detecting, place this frame in the world at its
//     estimated origin (the world position of its top-left corner). With `register` on,
//     the origin is first refined by aligning the frame to the map: a small search over
//     sub-pixel shifts around the estimate, minimising a truncated absolute difference on
//     a sparse grid of known, non-foreground pixels away from the ball. This is frame-to-map
//     registration (scan matching, for a camera): it corrects odometry drift, so the map and
//     the detections stay where the world is. Cells seen for the first time are learned
//     from this frame at once (first sight = scenery, as on the fixed map's first frame),
//     except near the search hint, where the ball may be.
//   - background(): the map warped into this frame (bilinear), then min-filtered over
//     +-tolPx cells, so that the edge of a dark square that is off by a fraction of a
//     pixel (pose error, resampling) is not mistaken for something new and dark.
//   - update(small, tMs, keepOut, rPx, unknown): learn this frame into the world cells it
//     covers, sampled at the sub-pixel position of each cell, with the fixed map's rates.
//     A cell's time step is capped (maxDtS), so a patch that was out of view for a minute
//     doesn't jump to whatever is there now.
// Same interface as createSceneryMap otherwise, so detectWithScenery uses either.
//
// The camera may turn: a pose is { x, y, heading } (the frame's top-left corner in the world,
// and the rotation of the frame's axes, radians). Frame pixel (x, y) is world cell
//   corner + R(heading) (x, y).
// With heading 0 every formula below reduces exactly to the translation-only one.
// register.angleStepRad (opt-in) also refines the heading, about the frame's centre.
// Assumes a flat floor seen from above (no perspective). A tilted camera needs a floor
// homography per frame; things off the floor plane have parallax and look like they move.

import { SCENERY_DEFAULTS } from './sceneryMap.js';

export const WORLD_SCENERY_DEFAULTS = {
  ...SCENERY_DEFAULTS,
  cellsPerM: 16,       // must match the downsampled frame (FRAME.pxPerM / 2)
  bounds: { x0: -6, y0: -4, x1: 26, y1: 16 }, // world area the map covers, meters (frames may see past the walls)
  tolPx: 1,            // background(): min over +-tolPx cells (0 = exact)
  maxDtS: 0.25,        // a cell's learning step is at most this long
  register: null,      // { radiusPx: 3, step: 2, truncGray: 30, minSamples: 300, coarse: 4, angleStepRad: null } to refine the pose against the map
  refN: 20,            // registration reference: each cell's mean over its first refN sightings, then frozen
};

export function createWorldSceneryMap(opts = {}) {
  const o = { ...WORLD_SCENERY_DEFAULTS, ...opts, bounds: { ...WORLD_SCENERY_DEFAULTS.bounds, ...(opts.bounds ?? {}) } };
  const cpm = o.cellsPerM;
  const GW = Math.ceil((o.bounds.x1 - o.bounds.x0) * cpm);
  const GH = Math.ceil((o.bounds.y1 - o.bounds.y0) * cpm);
  const bg = new Float32Array(GW * GH).fill(255);
  // Registration aligns frames to `ref`, not to bg: each cell's mean over its first refN
  // sightings, then frozen. bg adapts fast (it brightens in 0.1 s, to forget objects that
  // left), so if frames were aligned to bg, every small registration error would be learned
  // into the map at once and the next frame aligned to that: the map and the pose would
  // drift together (measured: 0.3 m median pose error after 30 s with PERFECT odometry).
  const ref = new Float32Array(GW * GH);
  const refN = new Uint8Array(GW * GH);
  const seen = new Uint8Array(GW * GH);
  const lastT = new Float64Array(GW * GH);
  let frames = 0;
  let w = 0, h = 0;
  let ou = 0, ov = 0;           // this frame's origin in grid cells (fractional)
  let th = 0, C = 1, S = 0;      // this frame's heading (radians), its cos and sin
  let BU = 0, BV = 0;            // the cell index of frame pixel index (0, 0): see baseOf
  let originM = null;            // this frame's origin, meters (after registration)
  let view = null, fg = null;    // background() of this frame, foreground mask
  const reg = { frames: 0, used: 0, shiftPx: [], turnRad: [], lastCost: null };
  let smooth = null; // this frame, blurred: what registration and its reference use

  /**
   * Two passes of a separable [1 2 1] / 4 blur (sigma ~1 px). Registration works on blurred
   * images: on a sharp one (1 px grid lines), bilinear interpolation blurs the map more at
   * some sub-pixel phases than others, and the best match "locks" onto whole pixels (the
   * same frame registered against its own map was 1.6 cm off).
   */
  function blur(src) {
    let a = Float32Array.from(src.data), b = new Float32Array(a.length);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, l = x > 0 ? a[i - 1] : a[i], r = x < w - 1 ? a[i + 1] : a[i];
        b[i] = (l + 2 * a[i] + r) / 4;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, u = y > 0 ? b[i - w] : b[i], dn = y < h - 1 ? b[i + w] : b[i];
        a[i] = (u + 2 * b[i] + dn) / 4;
      }
    }
    return a;
  }

  const toCells = (m) => ({ u: (m.x - o.bounds.x0) * cpm, v: (m.y - o.bounds.y0) * cpm });

  /** Bilinear sample of the world grid at fractional cell (gx, gy); unknown or outside = 255. */
  function sample(gx, gy) {
    const ix = Math.floor(gx), iy = Math.floor(gy);
    if (ix < 0 || iy < 0 || ix + 1 >= GW || iy + 1 >= GH) return 255;
    const fx = gx - ix, fy = gy - iy, i = iy * GW + ix;
    return (1 - fy) * ((1 - fx) * bg[i] + fx * bg[i + 1]) + fy * ((1 - fx) * bg[i + GW] + fx * bg[i + GW + 1]);
  }
  function sampleRef(gx, gy) {
    const ix = Math.floor(gx), iy = Math.floor(gy);
    if (ix < 0 || iy < 0 || ix + 1 >= GW || iy + 1 >= GH) return 255;
    const fx = gx - ix, fy = gy - iy, i = iy * GW + ix;
    return (1 - fy) * ((1 - fx) * ref[i] + fx * ref[i + 1]) + fy * ((1 - fx) * ref[i + GW] + fx * ref[i + GW + 1]);
  }
  const known = (gx, gy) => {
    const ix = Math.floor(gx), iy = Math.floor(gy);
    if (ix < 0 || iy < 0 || ix + 1 >= GW || iy + 1 >= GH) return false;
    const i = iy * GW + ix;
    return refN[i] && refN[i + 1] && refN[i + GW] && refN[i + GW + 1];
  };
  /** Teach cell i's registration reference one more sighting (until it has refN of them). */
  function learnRef(i, g) {
    const n = refN[i];
    if (n >= (o.refN ?? 20)) return;
    ref[i] = n ? ref[i] + (g - ref[i]) / (n + 1) : g;
    refN[i] = n + 1;
  }
  const near = (pts, rPx, x, y) => pts.some((p) => Math.abs(x - p.cx) <= rPx && Math.abs(y - p.cy) <= rPx);
  const setHeading = (t) => { th = t; C = Math.cos(t); S = Math.sin(t); };
  /**
   * Pixel indices are pixel CENTRES minus 0.5, in the frame and in the grid alike, and the
   * frame turns about its corner: centre (x + 0.5, y + 0.5) -> corner + R (x + 0.5, y + 0.5),
   * so index (x, y) -> base + R (x, y) with base = corner + R (0.5, 0.5) - 0.5. Unturned, the
   * base is the corner itself (kept exact).
   */
  const baseOf = (u, v, c, s) => (s === 0 && c === 1 ? [u, v] : [u + 0.5 * (c - s) - 0.5, v + 0.5 * (s + c) - 0.5]);
  const syncBase = () => { [BU, BV] = baseOf(ou, ov, C, S); };

  /**
   * The cells this frame covers: for each grid row in the frame's bounding box, the range of
   * columns, and the frame pixel (x, y) of a cell. With heading 0 this is the plain box.
   */
  function eachCell(fn) {
    if (S === 0 && C === 1) {
      // No rotation: the plain box, with exactly the translation-only arithmetic.
      const gx0 = Math.max(0, Math.ceil(ou)), gx1 = Math.min(GW - 1, Math.floor(ou + w - 1));
      const gy0 = Math.max(0, Math.ceil(ov)), gy1 = Math.min(GH - 1, Math.floor(ov + h - 1));
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) if (fn(gx, gy, gx - ou, gy - ov) === false) return;
      }
      return;
    }
    const xs = [0, w - 1, 0, w - 1], ys = [0, 0, h - 1, h - 1];
    let ax = Infinity, bx = -Infinity, ay = Infinity, by = -Infinity;
    for (let k = 0; k < 4; k++) {
      const gx = BU + C * xs[k] - S * ys[k], gy = BV + S * xs[k] + C * ys[k];
      if (gx < ax) ax = gx; if (gx > bx) bx = gx; if (gy < ay) ay = gy; if (gy > by) by = gy;
    }
    const gx0 = Math.max(0, Math.ceil(ax)), gx1 = Math.min(GW - 1, Math.floor(bx));
    const gy0 = Math.max(0, Math.ceil(ay)), gy1 = Math.min(GH - 1, Math.floor(by));
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const dx = gx - BU, dy = gy - BV;
        const x = C * dx + S * dy, y = C * dy - S * dx;
        if (x < 0 || x > w - 1 || y < 0 || y > h - 1) continue; // rotated: outside the frame
        if (fn(gx, gy, x, y) === false) return;
      }
    }
  }

  /** Registration: refine (ou, ov) by aligning `small` to the map. */
  function register(small, keepOut, rPx) {
    const r = o.register;
    const d = smooth, raw = small.data;
    const R = r.radiusPx ?? 3, trunc = r.truncGray ?? 30;
    const pts = [];
    // A point counts only if the map knows it at EVERY shift tried: a point that falls off
    // the known map at some shifts makes those shifts look worse, and the map's edge (its
    // frontier, where the robot is exploring) would then pull the estimate one way.
    // With an angle search, a point also moves by up to (reach in radians) x (its distance
    // from the centre).
    const angStep = r.angleStepRad ?? null;
    const angReach = angStep ? 2 * angStep : 0;
    const W2 = w / 2, H2 = h / 2;
    const E = R + 1 + Math.ceil(angReach * Math.hypot(W2, H2));
    const okAll = (x, y) => {
      const gx = BU + C * x - S * y, gy = BV + S * x + C * y;
      return known(gx - E, gy - E) && known(gx + E, gy - E) && known(gx - E, gy + E) && known(gx + E, gy + E);
    };
    // Points on a staggered lattice: a plain one aligned with the floor's grid lines makes the
    // cost lopsided around its minimum (every sampled row next to a line), and biased.
    const step = r.step ?? 2;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1 + (y % step); x < w - 1; x += step) {
        if (near(keepOut, rPx, x, y)) continue;
        if (!okAll(x, y)) continue;
        // Not on anything new and dark (the ball, a moving decoy): it would drag the pose along.
        if (sample(BU + C * x - S * y, BV + S * x + C * y) - raw[y * w + x] > o.deltaGray) continue;
        pts.push(y * w + x, x, y);
      }
    }
    reg.frames++;
    if (pts.length / 3 < (r.minSamples ?? 300)) return;
    // For heading th + da, the corner that keeps the frame's centre where it is.
    const gcx = ou + C * W2 - S * H2, gcy = ov + S * W2 + C * H2;
    const cornerAt = (c, sn) => [gcx - (c * W2 - sn * H2), gcy - (sn * W2 + c * H2)];
    const cost = (du, dv, every = 1, da = 0) => {
      let s = 0;
      const t2 = trunc * trunc, stride = 3 * every;
      let c = C, sn = S, bu = BU + du, bv = BV + dv;
      if (da !== 0) {
        c = Math.cos(th + da); sn = Math.sin(th + da);
        const [cu, cv] = cornerAt(c, sn);
        const [b0, b1] = baseOf(cu, cv, c, sn);
        bu = b0 + du; bv = b1 + dv;
      }
      for (let k = 0; k < pts.length; k += stride) {
        const x = pts[k + 1], y = pts[k + 2];
        const e = d[pts[k]] - sampleRef(bu + c * x - sn * y, bv + sn * x + c * y);
        const e2 = e * e;
        s += e2 < t2 ? e2 : t2;
      }
      return s;
    };
    // Whole pixels first, on every `coarse`-th point only: this stage just finds the basin
    // (most of the evaluations, so most of the time); the fractional stage uses every point.
    const coarse = r.coarse ?? 4;
    let best = Infinity, bu = 0, bv = 0;
    for (let dv = -R; dv <= R; dv++) for (let du = -R; du <= R; du++) {
      const c = cost(du, dv, coarse);
      if (c < best) { best = c; bu = du; bv = dv; }
    }
    if (coarse !== 1) best = cost(bu, bv);
    // Sub-pixel: search the cost itself at fractional shifts (bilinear), halving the step,
    // rather than fitting a parabola (a truncated, sampled cost isn't symmetric about its
    // minimum, so a parabola's vertex is biased).
    let su = bu, sv = bv, sa = 0;
    for (let st = 0.5, as = angStep ?? 0; st >= 0.03125; st /= 2, as /= 2) {
      const moves = [[st, 0, 0], [-st, 0, 0], [0, st, 0], [0, -st, 0]];
      if (as) moves.push([0, 0, as], [0, 0, -as]);
      // Heading and position are coupled, so with an angle search each step size is repeated
      // until nothing improves (at most 4 passes); without one, a single pass (as before).
      for (let pass = 0, moved = true; moved && pass < (as ? 4 : 1); pass++) {
        moved = false;
        for (const [a, b, g] of moves) {
          const c = cost(su + a, sv + b, 1, sa + g);
          if (c < best) { best = c; su += a; sv += b; sa += g; moved = true; }
        }
      }
    }
    if (sa !== 0) {
      const t = th + sa, c = Math.cos(t), sn = Math.sin(t);
      const [cu, cv] = cornerAt(c, sn);
      ou = cu + su; ov = cv + sv;
      setHeading(t);
      reg.turnRad.push(Math.abs(sa));
      if (reg.turnRad.length > 500) reg.turnRad.shift();
    } else { ou += su; ov += sv; }
    syncBase();
    reg.used++;
    reg.lastCost = best / (pts.length / 3);
    reg.shiftPx.push(Math.hypot(su, sv));
    if (reg.shiftPx.length > 500) reg.shiftPx.shift();
  }

  /** Learn never-seen cells of this view from the frame (except near keepOut). */
  function seed(small, keepOut, rPx) {
    const d = small.data;
    eachCell((gx, gy, x, y) => {
      const i = gy * GW + gx;
      if (seen[i]) return;
      if (near(keepOut, rPx, x, y)) return;
      bg[i] = frameAt(d, x, y);
      seen[i] = 1;
      lastT[i] = NaN;
      if (smooth) learnRef(i, frameAt(smooth, x, y));
    });
  }

  function frameAt(d, x, y) {
    const ix = Math.min(w - 2, Math.max(0, Math.floor(x))), iy = Math.min(h - 2, Math.max(0, Math.floor(y)));
    const fx = Math.min(1, Math.max(0, x - ix)), fy = Math.min(1, Math.max(0, y - iy)), i = iy * w + ix;
    return (1 - fy) * ((1 - fx) * d[i] + fx * d[i + 1]) + fy * ((1 - fx) * d[i + w] + fx * d[i + w + 1]);
  }

  /** Build background() for the current view. */
  function render() {
    const raw = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * w + x] = sample(BU + C * x - S * y, BV + S * x + C * y);
    const t = o.tolPx | 0;
    if (t <= 0) { view = raw; return; }
    // Separable min filter over +-t cells.
    const tmp = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = raw[y * w + x];
      for (let k = Math.max(0, x - t); k <= Math.min(w - 1, x + t); k++) if (raw[y * w + k] < m) m = raw[y * w + k];
      tmp[y * w + x] = m;
    }
    view = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = tmp[y * w + x];
      for (let k = Math.max(0, y - t); k <= Math.min(h - 1, y + t); k++) if (tmp[k * w + x] < m) m = tmp[k * w + x];
      view[y * w + x] = m;
    }
  }

  return {
    opts: o,
    get frames() { return frames; },
    /**
     * Place this frame (downsampled) at its estimated origin (meters). keepOut: points in
     * this frame's cells ({cx, cy}) where the ball may be (radius rPx). Returns the origin
     * used, after registration (meters).
     */
    view(small, origin, keepOut = [], rPx = 0) {
      w = small.width; h = small.height;
      ({ u: ou, v: ov } = toCells(origin));
      setHeading(origin.heading || 0);
      syncBase();
      smooth = o.register ? blur(small) : null;
      if (frames > 0 && o.register) register(small, keepOut, rPx);
      originM = { x: o.bounds.x0 + ou / cpm, y: o.bounds.y0 + ov / cpm };
      if (th !== 0 || origin.heading !== undefined) originM.heading = th;
      if (frames > 0) seed(small, keepOut, rPx);
      if (frames > 0) render(); else view = null;
      return { ...originM };
    },
    /** The origin of the current frame after registration, meters (null before view()). */
    origin: () => (originM ? { ...originM } : null),
    background: () => (view ? { width: w, height: h, data: view } : null),
    foreground(small) {
      if (!view) return null;
      if (!fg || fg.length !== w * h) fg = new Uint8Array(w * h);
      for (let i = 0; i < view.length; i++) fg[i] = view[i] - small.data[i] > o.deltaGray ? 1 : 0;
      return fg;
    },
    /** Learn this frame into the world (same meaning as createSceneryMap's update). */
    update(small, tMs, keepOut = [], rPx = 0, unknown = []) {
      const d = small.data;
      const stride = Math.max(1, o.stride);
      const phase = frames % stride;
      const first = frames === 0;
      frames++;
      const aUpOf = (dt) => 1 - Math.exp(-dt / o.forgetS), aDownOf = (dt) => 1 - Math.exp(-dt / o.learnS);
      eachCell((gx, gy, x, y) => {
        if (!first && gy % stride !== phase) return;
        const i = gy * GW + gx;
        if (first) {
          // An unknown box (where the ball may be resting) starts white, as on the fixed
          // map: seen, so it isn't learned at first sight, and it darkens only slowly.
          if (unknown.some((b) => x >= b.x0 - 1 && x < b.x1 + 1 && y >= b.y0 - 1 && y < b.y1 + 1)) {
            bg[i] = 255; seen[i] = 1; lastT[i] = tMs;
            return;
          }
          bg[i] = frameAt(d, x, y); seen[i] = 1; lastT[i] = tMs;
          if (smooth) learnRef(i, frameAt(smooth, x, y));
          return;
        }
        if (rPx > 0 && near(keepOut, rPx, x, y)) return;
        const g = frameAt(d, x, y);
        if (!seen[i]) { bg[i] = g; seen[i] = 1; lastT[i] = tMs; if (smooth) learnRef(i, frameAt(smooth, x, y)); return; }
        // The registration reference learns only what agrees with the background (scenery),
        // never something new on it (the ball, a decoy passing by).
        if (smooth && Number.isFinite(lastT[i]) && Math.abs(g - bg[i]) <= o.deltaGray) learnRef(i, frameAt(smooth, x, y));
        const prev = lastT[i];
        lastT[i] = tMs;
        if (!Number.isFinite(prev)) return; // seeded this frame by view()
        const dt = Math.min(o.maxDtS, Math.max(0, (tMs - prev) / 1000));
        const e = g - bg[i];
        bg[i] += (e > 0 ? aUpOf(dt) : aDownOf(dt)) * e;
      });
    },
    stats: () => {
      const s = [...reg.shiftPx].sort((a, b) => a - b);
      const a = [...reg.turnRad].sort((x, y) => x - y);
      return { frames, registered: reg.used, regFrames: reg.frames, shiftP50Px: s.length ? s[s.length >> 1] : null, turnP50Rad: a.length ? a[a.length >> 1] : null, lastCost: reg.lastCost };
    },
  };
}
