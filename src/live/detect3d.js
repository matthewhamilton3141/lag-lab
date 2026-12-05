// The cheap local detector in 3D: find the dark ball in a perspective frame, then turn the
// blob into a 3D reading.
//
//   direction  the ray through the blob's centroid: as good as the centroid (a fraction of
//              a pixel), so across the line of sight the error is about range x 0.5 px / f.
//   distance   from apparent size, for a ball of known radius R. A sphere at distance d,
//              seen at angle theta off the optical axis, has angular radius alpha = asin(R/d),
//              and its image is an ellipse of area pi (f alpha)^2 / cos^3 theta. So from the
//              blob's area A: alpha = sqrt(A / pi) cos^1.5 theta / f, d = R / sin(alpha).
//              A blob a few pixels across can only be measured to a fraction of a pixel, so
//              the relative depth error is (size error) / (radius in px), which grows with d:
//              the depth sigma grows with d^2. This is where measure3d's model comes from.
// The reading carries its covariance: sigLat^2 across the ray, sigDepth^2 along it.

import { findBlobs } from './localDetector.js';

// threshold: midway between the floor (~200) and the ball (30-95), so the blob is the whole
// ball and its area measures its size. centroidPx, radiusPx and depthFloorM are the 1-sigma
// errors the reading claims, set from `node scripts/vision3d.mjs calib` (README: Three
// dimensions): the centroid is good to a few hundredths of a pixel, the size to about 0.07-0.09 px,
// and the highlight (a light hole in the blob) biases the range by up to ~10 cm.
export const DETECT3D_DEFAULTS = { threshold: 135, minAreaPx: 5, minCompact: 0.45, centroidPx: 0.1, radiusPx: 0.09, depthFloorM: 0.1, gatePx: 60 };

/**
 * @param frame  { width, height, data } from renderFrame3d
 * @param cam    createPinhole(...)
 * @param opts   { radiusM, hint: {x,y,z} | null (meters: pick the blob nearest its projection), ...DETECT3D_DEFAULTS }
 * @returns { x, y, z, sigma, cov, rangeM, rPx, u, v } or null
 */
export function detect3d(frame, cam, { radiusM, hint = null, ...o } = {}) {
  const c = { ...DETECT3D_DEFAULTS, ...o };
  const blobs = ballBlobs(frame, c);
  if (!blobs.length) return null;
  let best = null;
  if (hint) {
    const p = cam.project(hint);
    if (p.depth > 0) {
      let bd = Infinity;
      for (const b of blobs) {
        const d = Math.hypot(b.cx - p.u, b.cy - p.v);
        if (d < bd && d <= c.gatePx) { bd = d; best = b; }
      }
    }
  }
  if (!best) for (const b of blobs) if (!best || b.compact > best.compact) best = b;
  return fromBlob(best, cam, radiusM, c);
}

/** Every ball-like blob in the frame, each as a 3D reading (for pairing across two cameras). */
export function detectAll3d(frame, cam, { radiusM, ...o } = {}) {
  const c = { ...DETECT3D_DEFAULTS, ...o };
  return ballBlobs(frame, c).map((b) => fromBlob(b, cam, radiusM, c));
}

// A blob that touches the edge of the picture is a ball cut off by it: too small, so its
// range would come out far too long (meters, not centimeters). Leave it out.
function ballBlobs(frame, c) {
  return findBlobs(frame, c.threshold).filter((b) => b.area >= c.minAreaPx && b.compact >= c.minCompact
    && b.x0 > 0 && b.y0 > 0 && b.x1 < frame.width && b.y1 < frame.height);
}

/** One blob -> a 3D reading with its covariance. */
export function fromBlob(b, cam, radiusM, c = DETECT3D_DEFAULTS) {
  const dir = cam.ray(b.cx, b.cy);
  const cosT = dir[0] * cam.forward[0] + dir[1] * cam.forward[1] + dir[2] * cam.forward[2];
  const rPx = Math.sqrt(b.area / Math.PI);
  const alpha = (rPx * cosT ** 1.5) / cam.f;
  const range = radiusM / Math.sin(Math.min(alpha, 1.5));
  const x = cam.pos[0] + range * dir[0], y = cam.pos[1] + range * dir[1], z = cam.pos[2] + range * dir[2];
  const sl = (range * c.centroidPx) / cam.f;      // across: centroid error, in meters at this range
  const sd = Math.max(sl, Math.hypot((range * c.radiusPx) / rPx, c.depthFloorM)); // along: d = R / alpha, so dd / d = dr / r
  const cov = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? sl * sl : 0) + (sd * sd - sl * sl) * dir[i] * dir[j]));
  return { x, y, z, sigma: Math.sqrt((2 * sl * sl + sd * sd) / 3), cov, rangeM: range, rPx, u: b.cx, v: b.cy };
}

/**
 * A remote detector's box (pixels in the frame it was sent, `scale` times the camera's) ->
 * a 3D reading. Boxes are not tight, so the ball's radius in pixels is predicted from the
 * box's, r = boxGain x boxR + boxOffsetPx, fitted by `vision3d.mjs remote-calib` (on the even
 * frames, checked on the odd ones). radiusPx / centroidPx / depthFloorM are the box's size
 * and centre errors from the same run, so the covariance says how much worse a box's range
 * is than a blob's. Grounding DINO on the wide camera (6 m up, 120 degrees): its boxes are
 * about 1.5 px too big in radius, a fixed margin rather than a proportion.
 */
export const BOX3D = {
  'IDEA-Research/grounding-dino-tiny': { boxGain: 1.058, boxOffsetPx: -1.53, centroidPx: 0.3, radiusPx: 0.2, depthFloorM: 0.05 },
};
export function fromBox(det, cam, radiusM, { scale = 1, model = null, ...o } = {}) {
  const c = { ...DETECT3D_DEFAULTS, ...(BOX3D[model] ?? { boxGain: 1, boxOffsetPx: 0, centroidPx: 0.5, radiusPx: 0.3, depthFloorM: 0.1 }), ...o };
  const r = Math.max(0.5, c.boxGain * (((det.w + det.h) / 4) / scale) + c.boxOffsetPx);
  return fromBlob({ cx: det.cx / scale, cy: det.cy / scale, area: Math.PI * r * r }, cam, radiusM, c);
}
