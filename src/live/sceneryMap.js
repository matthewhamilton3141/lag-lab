// A learned background (static scenery map) for the local detector. Opt-in:
// config.live.sceneryMap = true (default off; tuning in config.live.scenery, see
// SCENERY_DEFAULTS).
//
// Why: the threshold detector (localDetector.js) cannot tell the ball from a dark square
// of the same size and darkness. Seen over time they differ: a square never moves. The
// camera is static, so the textbook fix is background subtraction: keep a per-pixel
// background B on the 2x downsampled frame, learned from the frames themselves (no scene
// layout, no truth), and call a pixel FOREGROUND when it is deltaGray darker than B.
//
// The background (one Float32 per downsampled pixel, 61 440 at the default size):
//   - starts as the first frame: every square is scenery from frame 1, except the roundest
//     ball-sized blob (seedRound), which starts unlearned so a ball at rest is still seen
//     (a ball that starts merged with a square is learned with it until it moves off);
//     the first frame itself reports nothing;
//   - rises fast where the frame is brighter (time constant forgetS): something dark that
//     left (the ball's start spot, a ghost) is forgotten within a few frames;
//   - sinks slowly where the frame is darker (learnS): a new dark object becomes scenery
//     only after sitting still for ~1.7 learnS;
//   - is NOT updated within keepOutM of this frame's detection or of the search hint
//     (selective update), so the tracked ball is never learned, however long it stops,
//     and the ball's highlight/rim passing over a square does not lighten the square.
//
// Detection ('gate' mode, the default): the usual threshold blobs, but a blob needs at
// least minFgFrac x the ball's area of foreground pixels, so a learned square is ignored
// outright. A blob bigger than splitArea x the ball (the ball merged with a square) is
// placed at the centroid of its foreground pixels only (background subtraction splits
// it). 'subtract' mode skips the threshold and finds blobs in the foreground mask itself.
//
// Moving robot camera: worldSceneryMap.js keeps the background in world coordinates and
// warps each frame in by the camera pose (refined by registration to the map). It has the
// same interface plus view(), and detectWithScenery uses it when given one.

import { FRAME, SCENE } from './protocol.js';
import { downsample2x, findBlobs } from './localDetector.js';

export const SCENERY_DEFAULTS = {
  mode: 'gate',      // 'gate': threshold blobs gated by foreground | 'subtract': blobs of the foreground mask
  deltaGray: 45,     // foreground: at least this much darker than the background
  minFgFrac: 0.03,   // a blob needs this x ball area of foreground pixels (~4 px; a learned square has 0)
  splitArea: 1.4,    // blobs above this x ball area are placed at their foreground centroid
  learnS: 10,        // time constant: a darker pixel sinks into the background
  forgetS: 0.1,      // time constant: a brighter pixel rises into the background
  keepOutM: 0.8,     // no background update within this distance of the detection and the hint
  seedRound: 0.72,   // first frame: the most compact ball-sized blob, if at least this compact, is left
                     // unlearned, so a ball that starts at rest is still seen (0 = off). Measured
                     // compactness on the 2x frame: the ball 0.75-0.76 (its highlight and pale rim
                     // are not dark), a square 0.67.
  stride: 3,         // update 1 row in `stride` per frame, interleaved (cost / stride; the rates allow it)
  movingFrac: 0.8,   // with live.localAppearance: only a blob at least this fraction foreground
                     // (wholly moving) is judged by its appearance; less is the ball on scenery
  reacquireFrac: 0.5, // nothing inside the gate: take the blob with the most foreground anywhere,
                      // if it has at least this x ball area of it (0 = off, keep the gate)
};

/**
 * @param {Partial<typeof SCENERY_DEFAULTS>} [opts]
 */
export function createSceneryMap(opts = {}) {
  const o = { ...SCENERY_DEFAULTS, ...opts };
  let bg = null, fg = null, w = 0, h = 0, frames = 0;
  let rowT = null; // per row phase: the time that row was last updated

  /** Foreground mask of a downsampled frame against the current background (null before the first frame). */
  function foreground(small) {
    if (!bg || small.width !== w || small.height !== h) return null;
    const d = small.data;
    for (let i = 0; i < d.length; i++) fg[i] = bg[i] - d[i] > o.deltaGray ? 1 : 0;
    return fg;
  }

  /**
   * Learn from a downsampled frame. keepOut: points in pixels of `small` ({cx, cy}) whose
   * surroundings (radius rPx) are left untouched. On the first frame, `unknown` boxes
   * ({x0, y0, x1, y1}, pixels, x1/y1 exclusive) start as white (unlearned) instead.
   */
  function update(small, tMs, keepOut = [], rPx = 0, unknown = []) {
    const d = small.data;
    if (!bg || small.width !== w || small.height !== h) {
      w = small.width; h = small.height;
      bg = Float32Array.from(d);
      for (const b of unknown) {
        for (let y = Math.max(0, b.y0 - 1); y < Math.min(h, b.y1 + 1); y++) {
          for (let x = Math.max(0, b.x0 - 1); x < Math.min(w, b.x1 + 1); x++) bg[y * w + x] = 255;
        }
      }
      fg = new Uint8Array(w * h);
      rowT = new Float64Array(Math.max(1, o.stride)).fill(tMs);
      frames = 1;
      return;
    }
    const stride = rowT.length, phase = frames % stride;
    const dt = Math.max(0, (tMs - rowT[phase]) / 1000);
    rowT[phase] = tMs; frames++;
    const aUp = 1 - Math.exp(-dt / o.forgetS);
    const aDown = 1 - Math.exp(-dt / o.learnS);
    // Save the keep-out boxes, update everything, put the boxes back (cheaper than a test per pixel).
    const saved = keepOut.map(({ cx, cy }) => {
      const x0 = Math.max(0, Math.floor(cx - rPx)), x1 = Math.min(w, Math.ceil(cx + rPx));
      const y0 = Math.max(0, Math.floor(cy - rPx)), y1 = Math.min(h, Math.ceil(cy + rPx));
      if (x1 <= x0 || y1 <= y0) return null;
      const buf = new Float32Array((x1 - x0) * (y1 - y0));
      for (let y = y0, k = 0; y < y1; y++) for (let x = x0; x < x1; x++) buf[k++] = bg[y * w + x];
      return { x0, x1, y0, y1, buf };
    });
    for (let y = phase; y < h; y += stride) {
      for (let i = y * w, end = i + w; i < end; i++) {
        const e = d[i] - bg[i];
        bg[i] += (e > 0 ? aUp : aDown) * e;
      }
    }
    for (const s of saved) {
      if (!s) continue;
      for (let y = s.y0, k = 0; y < s.y1; y++) for (let x = s.x0; x < s.x1; x++) bg[y * w + x] = s.buf[k++];
    }
  }

  return {
    opts: o,
    foreground,
    update,
    get frames() { return frames; },
    background: () => (bg ? { width: w, height: h, data: bg } : null),
  };
}

/**
 * A point in a camera frame's own meters -> world meters, for a frame whose top-left corner is
 * at `org` and whose axes are turned by org.heading (radians; absent or 0 = not turned).
 */
export function frameToWorld(org, x, y) {
  const h = org.heading || 0;
  if (!h) return { x: x + org.x, y: y + org.y };
  const c = Math.cos(h), s = Math.sin(h);
  return { x: org.x + c * x - s * y, y: org.y + s * x + c * y };
}

/** A world point -> that frame's own meters (the inverse of frameToWorld). */
export function worldToFrame(org, p) {
  const dx = p.x - org.x, dy = p.y - org.y;
  const h = org.heading || 0;
  if (!h) return { x: dx, y: dy };
  const c = Math.cos(h), s = Math.sin(h);
  return { x: c * dx + s * dy, y: c * dy - s * dx };
}

/**
 * detectLocal (localDetector.js) with a scenery map: same inputs, same output, and it
 * teaches the map this frame afterwards. The very first frame only seeds the map (null).
 * @param {{width:number, height:number, data:Uint8Array}} frame
 * @param {ReturnType<typeof createSceneryMap>} map
 * @param {{hint?:{x:number,y:number}|null, threshold?:number, gateM?:number, tMs?:number, judge?:object|null,
 *          radiusM?:number, minAreaRatio?:number, maxAreaRatio?:number}} [opts]
 *   judge: an appearance judge (appearance.js createAppearanceJudge), or null for none.
 *   identity: a track identity tracker (identity.js createIdentityTracker), or null. With
 *     one, every candidate is tracked and, once late answers have voted, the target track's
 *     candidate is the reading (or none), not the one nearest the hint.
 *   origin: a moving camera's frame: the world position (meters) of its top-left corner, and
 *     its heading (radians, optional), as estimated by the robot. With a world map (worldSceneryMap.js) it is refined first.
 *     Default (0, 0): a fixed frame of the whole world.
 * @returns {{x:number, y:number}|null}  world meters
 */
export function detectWithScenery(frame, map, {
  hint = null,
  threshold = 80,
  gateM = 3,
  tMs = 0,
  judge = null,
  identity = null,
  origin = null,
  radiusM = SCENE.target.radiusM,
  minAreaRatio = 0.4,
  maxAreaRatio = 2.5,
} = {}) {
  const o = map.opts;
  const small = downsample2x(frame);
  const ppm = (frame.pxPerM ?? FRAME.pxPerM) * (small.width / frame.width);
  const ballArea = Math.PI * (radiusM * ppm) ** 2;
  // A moving camera (worldSceneryMap.js): place the frame in the world map first. The hint
  // is in world meters; everything below works in this frame's own meters, and the result
  // goes back to the world through `org` (the frame's top-left corner, after registration).
  let org = origin ?? { x: 0, y: 0 };
  const hintOk = hint && Number.isFinite(hint.x) && Number.isFinite(hint.y);
  if (typeof map.view === 'function') {
    const hf = hintOk ? worldToFrame(org, hint) : null;
    const hp = hf ? [{ cx: hf.x * ppm, cy: hf.y * ppm }] : [];
    org = map.view(small, org, hp, o.keepOutM * ppm);
  }
  if (hintOk && (org.x !== 0 || org.y !== 0 || org.heading)) hint = worldToFrame(org, hint);
  const bgImg = map.background();
  if (!bgImg || bgImg.width !== small.width || bgImg.height !== small.height) {
    // First frame: everything in it is scenery so far, except the roundest ball-sized blob
    // if it is round enough (the ball may start at rest; a square is never that round).
    // Nothing is reported yet.
    let roundest = null;
    if (o.seedRound > 0) {
      for (const b of findBlobs(small, threshold)) {
        if (b.area < minAreaRatio * ballArea || b.area > maxAreaRatio * ballArea) continue;
        if (b.compact >= o.seedRound && (!roundest || b.compact > roundest.compact)) roundest = b;
      }
    }
    map.update(small, tMs, [], 0, roundest ? [roundest] : []);
    return null;
  }
  const okHint = hint && Number.isFinite(hint.x) && Number.isFinite(hint.y);

  const labelsOut = judge ? {} : null;     // gets the label image, for the appearance judge
  const geo = { ballArea, radiusPx: radiusM * ppm };
  let cands;
  if (o.mode === 'subtract') {
    // The foreground mask as an image: 0 = foreground, so "darker than 1" picks it.
    const fg = map.foreground(small);
    const img = { width: small.width, height: small.height, data: fg.map((v) => (v ? 0 : 255)) };
    cands = findBlobs(img, 1)
      .filter((b) => b.area >= minAreaRatio * ballArea && b.area <= maxAreaRatio * ballArea);
  } else {
    cands = [];
    for (const b of findBlobs(small, threshold, { bg: bgImg.data, fgDelta: o.deltaGray, keep: labelsOut })) {
      if (b.fgArea < o.minFgFrac * ballArea) continue;               // learned scenery
      if (judge) { const c = judged(b); if (c) cands.push(c); continue; }
      if (b.area > o.splitArea * ballArea) {                          // merged: keep the moving part
        if (b.fgArea < minAreaRatio * ballArea || b.fgArea > maxAreaRatio * ballArea) continue;
        cands.push({ ...b, cx: b.fgcx, cy: b.fgcy });
      } else if (b.area >= minAreaRatio * ballArea) {
        cands.push(b);
      }
    }
  }

  /**
   * With the appearance check (live.localAppearance): the scenery map separates moving
   * from static, the appearance judge decides whether a moving blob is the ball.
   */
  function judged(b) {
    if (b.area < minAreaRatio * ballArea) return null;
    if (b.fgArea > o.splitArea * ballArea) {
      // The moving part alone is bigger than a ball: the ball touching another MOVING dark
      // blob, which the background can't separate. Split at the highlight, or drop it.
      const j = judge.judge(small, b, labelsOut.labels, geo);
      return j.split && j.score >= judge.opts.minScore ? { ...b, cx: j.cx, cy: j.cy } : null;
    }
    if (b.area > o.splitArea * ballArea) {
      // Partly learned scenery (the ball beside a static square): its moving part, as without the judge.
      if (b.fgArea < minAreaRatio * ballArea || b.fgArea > maxAreaRatio * ballArea) return null;
      return { ...b, cx: b.fgcx, cy: b.fgcy };
    }
    // Mostly scenery (the ball over a static square, so few of its pixels are darker than
    // the learned square): the whole blob, as without the judge. Its shape is the square's.
    if (b.fgArea < o.movingFrac * b.area) return b;
    // One moving blob: is it ball-like? (a moving dark square isn't)
    const j = judge.judge(small, b, labelsOut.labels, geo);
    return j.score >= judge.opts.minScore ? { ...b, cx: j.cx, cy: j.cy } : null;
  }

  let best = null;
  let chosen = null;
  if (identity) {
    identity.update(tMs, cands.map((b) => frameToWorld(org, b.cx / ppm, b.cy / ppm)));
    chosen = identity.pick();
    if (chosen !== null) best = chosen >= 0 ? cands[chosen] : null;
  }
  // With no opinion, the usual rule, minus any track identity knows is not the target.
  const ok = (b) => !identity || !identity.rejected(cands.indexOf(b));
  if (chosen !== null) {
    // the identity tracker decided
  } else if (okHint) {
    let bestD = Infinity;
    for (const b of cands.filter(ok)) {
      const dd = Math.hypot(b.cx / ppm - hint.x, b.cy / ppm - hint.y);
      if (dd <= gateM && dd < bestD) { bestD = dd; best = b; }
    }
    if (!best && o.reacquireFrac > 0) {
      // Scenery is filtered out, so a strong foreground blob is the ball even far from a
      // stale hint: re-acquire it instead of coasting blind.
      for (const b of cands.filter(ok)) {
        const f = b.fgArea ?? b.area;
        if (f >= o.reacquireFrac * ballArea && (!best || f > (best.fgArea ?? best.area))) best = b;
      }
    }
  } else {
    for (const b of cands.filter(ok)) if (!best || b.compact > best.compact) best = b;
  }

  const keep = [];
  if (best) keep.push({ cx: best.cx, cy: best.cy });
  if (okHint) keep.push({ cx: hint.x * ppm, cy: hint.y * ppm });
  map.update(small, tMs, keep, o.keepOutM * ppm);
  return best ? frameToWorld(org, best.cx / ppm, best.cy / ppm) : null;
}
