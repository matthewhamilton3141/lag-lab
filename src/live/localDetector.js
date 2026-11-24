// The cheap "local model" that runs on the robot: threshold + connected components.
// It is fast and it is dumb on purpose. Anything dark and about the ball's size is a
// candidate, so when the ball passes near a dark square it can lock onto the square.
// That failure is what the remote model (and the estimators) have to fix.

import { FRAME, SCENE, LIVE_DEFAULTS } from './protocol.js';

/** Average 2x2 blocks. A frame of W x H becomes floor(W/2) x floor(H/2). */
export function downsample2x({ width, height, data }) {
  const w = width >> 1, h = height >> 1;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const r0 = 2 * y * width, r1 = r0 + width;
    for (let x = 0; x < w; x++) {
      const i = 2 * x;
      out[y * w + x] = (data[r0 + i] + data[r0 + i + 1] + data[r1 + i] + data[r1 + i + 1] + 2) >> 2;
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * 8-connected components of pixels darker than `threshold`.
 * @returns {{area:number, cx:number, cy:number, compact:number, x0:number, y0:number, x1:number, y1:number}[]}
 *   cx, cy: centroid in pixel coordinates (pixel centres at +0.5);
 *   compact: area / area of the smallest centred circle holding the blob (disc ~1, square ~0.64).
 * @param {{bg?:Float32Array|null, fgDelta?:number, keep?:object|null}} [extra]  optional, no change without it:
 *   bg: a learned background (same size, see sceneryMap.js). A blob pixel more than fgDelta
 *     darker than bg is foreground, and each blob also gets fgArea (its foreground pixel
 *     count) and fgcx, fgcy (the centroid of those pixels; NaN when fgArea is 0).
 *   keep: an object that gets keep.labels, the label image (blob i has label i + 1,
 *     background -1), and every blob also gets `id` (its label) and `members` (pixel
 *     indices). For appearance checks (appearance.js).
 */
export function findBlobs({ width, height, data }, threshold, { bg = null, fgDelta = 0, keep = null } = {}) {
  const n = width * height;
  const label = new Int32Array(n); // 0 = unvisited, -1 = background
  const stack = new Int32Array(n);
  const blobs = [];
  for (let start = 0; start < n; start++) {
    if (label[start] !== 0) continue;
    if (data[start] >= threshold) { label[start] = -1; continue; }
    const id = blobs.length + 1;
    let sp = 0, area = 0, sx = 0, sy = 0, fa = 0, fx = 0, fy = 0;
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    const members = [];
    stack[sp++] = start;
    label[start] = id;
    while (sp > 0) {
      const p = stack[--sp];
      members.push(p);
      const px = p % width, py = (p - px) / width;
      area++; sx += px; sy += py;
      if (bg && bg[p] - data[p] > fgDelta) { fa++; fx += px; fy += py; }
      if (px < x0) x0 = px; if (px > x1) x1 = px;
      if (py < y0) y0 = py; if (py > y1) y1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        const qy = py + dy;
        if (qy < 0 || qy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const qx = px + dx;
          if ((dx === 0 && dy === 0) || qx < 0 || qx >= width) continue;
          const q = qy * width + qx;
          if (label[q] !== 0) continue;
          if (data[q] < threshold) { label[q] = id; stack[sp++] = q; } else label[q] = -1;
        }
      }
    }
    const mx = sx / area, my = sy / area;
    let r2 = 0;
    for (const p of members) {
      const px = p % width, py = (p - px) / width;
      const d2 = (px - mx) ** 2 + (py - my) ** 2;
      if (d2 > r2) r2 = d2;
    }
    const rmax = Math.sqrt(r2) + 0.5;
    const b = { area, cx: mx + 0.5, cy: my + 0.5, compact: area / (Math.PI * rmax * rmax), x0, y0, x1: x1 + 1, y1: y1 + 1 };
    if (bg) { b.fgArea = fa; b.fgcx = fa ? fx / fa + 0.5 : NaN; b.fgcy = fa ? fy / fa + 0.5 : NaN; }
    if (keep) { b.id = id; b.members = members; }
    blobs.push(b);
  }
  if (keep) keep.labels = label;
  return blobs;
}

/**
 * Find the ball in a camera frame, the cheap way.
 *  1. 2x downsample, 2. pixels darker than `threshold`, 3. connected components,
 *  4. keep blobs with area 0.4..2.5 x the ball's, 5. with a hint (the last estimate,
 *  meters): the blob nearest to it within gateM, else null; without one: the most
 *  compact blob.
 * @param {{width:number, height:number, data:Uint8Array}} frame  full-size gray frame
 * @param {{hint?:{x:number,y:number}|null, threshold?:number, gateM?:number, radiusM?:number,
 *          minAreaRatio?:number, maxAreaRatio?:number}} [opts]
 * @returns {{x:number, y:number}|null}  meters
 */
export function detectLocal(frame, {
  hint = null,
  threshold = LIVE_DEFAULTS.localThreshold,
  gateM = LIVE_DEFAULTS.localGateM,
  radiusM = SCENE.target.radiusM,
  minAreaRatio = 0.4,
  maxAreaRatio = 2.5,
} = {}) {
  const small = downsample2x(frame);
  const ppm = (frame.pxPerM ?? FRAME.pxPerM) * (small.width / frame.width); // 16 px per m at the default size
  const ballArea = Math.PI * (radiusM * ppm) ** 2;
  const blobs = findBlobs(small, threshold)
    .filter((b) => b.area >= minAreaRatio * ballArea && b.area <= maxAreaRatio * ballArea);
  if (!blobs.length) return null;

  let best = null;
  if (hint && Number.isFinite(hint.x) && Number.isFinite(hint.y)) {
    let bestD = Infinity;
    for (const b of blobs) {
      const d = Math.hypot(b.cx / ppm - hint.x, b.cy / ppm - hint.y);
      if (d <= gateM && d < bestD) { bestD = d; best = b; }
    }
  } else {
    for (const b of blobs) if (!best || b.compact > best.compact) best = b;
  }
  return best ? { x: best.cx / ppm, y: best.cy / ppm } : null;
}
