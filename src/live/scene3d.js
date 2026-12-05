// What a camera in the 3D room sees (world.dims 3): an 8-bit gray picture of the floor,
// the walls and a dark ball, in perspective. The room and its floor grid are fixed, so
// they are rendered once per camera; each frame adds the ball's soft shadow, the ball
// itself and pixel noise.
//
// The ball is ray-traced: every pixel near it shoots its own ray and asks whether it hits
// the sphere. So its outline is exactly what a pinhole camera sees (a circle straight
// ahead, a slightly stretched ellipse toward the edges of the picture), and a detector
// that measures its size gets the real perspective, not a drawing of it.

import { SCENE } from './protocol.js';
import { makeRng } from '../sim/rng.js';
import { sub, dot } from './camera3d.js';

export const BALL3D = { radiusM: 0.11, bodyGray: 30, rimGray: 95, highlightGray: 235 };
const FLOOR = SCENE.floor;
const WALL_GRAY = 172, CEILING_GRAY = 160;

const bgCache = new WeakMap();

/** The empty room as `cam` sees it (cached per camera). */
export function background3d(cam, world) {
  let bg = bgCache.get(cam);
  if (bg) return bg;
  const { widthPx: W, heightPx: H } = cam;
  const Wm = world.width, Hm = world.height, Dm = world.depth;
  bg = new Float32Array(W * H);
  for (let v = 0; v < H; v++) {
    for (let u = 0; u < W; u++) {
      const dir = cam.ray(u + 0.5, v + 0.5);
      // Nearest of: the floor (z = 0), the ceiling (z = D), the three far walls.
      let t = Infinity, kind = 'none', hit = null;
      const tryPlane = (axis, value, k) => {
        const dd = dir[axis];
        if (Math.abs(dd) < 1e-9) return;
        const tt = (value - cam.pos[axis]) / dd;
        if (!(tt > 1e-6 && tt < t)) return;
        const p = [cam.pos[0] + tt * dir[0], cam.pos[1] + tt * dir[1], cam.pos[2] + tt * dir[2]];
        if (p[0] < -1.5 || p[0] > Wm + 1.5 || p[1] < -1.5 || p[1] > Hm + 1e-6 || p[2] < -1e-6 || p[2] > Dm + 1e-6) return;
        t = tt; kind = k; hit = p;
      };
      // A camera mounted just outside a wall (x < 0, x > W, y > H) looks through it.
      tryPlane(2, 0, 'floor'); tryPlane(2, Dm, 'ceiling');
      if (cam.pos[0] >= 0) tryPlane(0, 0, 'wall');
      if (cam.pos[0] <= Wm) tryPlane(0, Wm, 'wall');
      if (cam.pos[1] <= Hm) tryPlane(1, Hm, 'wall');
      let g = WALL_GRAY;
      if (kind === 'floor') {
        g = FLOOR.base + FLOOR.noiseAmp * 0.5 * (Math.sin(hit[0] * 1.3) * Math.cos(hit[1] * 1.1));
        // 1 m grid lines, about a centimeter wide on the floor, antialiased by their width in pixels.
        const pxPerM = cam.f / t; // meters -> pixels at this distance (roughly)
        const lw = Math.max(0.01, 1 / pxPerM);
        const near = (a) => Math.abs(a - Math.round(a));
        const cov = Math.min(1, Math.max(0, 1 - Math.min(near(hit[0]), near(hit[1])) / lw));
        g += (FLOOR.gridGray - g) * cov * Math.min(1, 0.02 / lw + 0.3);
      } else if (kind === 'ceiling') g = CEILING_GRAY;
      bg[v * W + u] = g;
    }
  }
  bgCache.set(cam, bg);
  return bg;
}

/**
 * One frame: the room, the ball at `ball` = { x, y, z } (its centre), its shadow on the floor
 * (or every ball in `balls`).
 * noise: pixel noise from the stream for (seed, t). Returns { width, height, data: Uint8Array }.
 */
export function renderFrame3d({ cam, world, ball, balls = null, seed = 1, t = 0, noise = true, style = BALL3D }) {
  const W = cam.widthPx, H = cam.heightPx;
  const img = new Float32Array(background3d(cam, world));
  const R = style.radiusM;
  // balls: several look-alikes (a decoy); drawn far to near, so a nearer one hides a farther one.
  const all = (balls ?? [ball]).filter(Boolean)
    .map((b) => ({ b, d: (b.x - cam.pos[0]) ** 2 + (b.y - cam.pos[1]) ** 2 + (b.z - cam.pos[2]) ** 2 }))
    .sort((p, q) => q.d - p.d);
  for (const { b } of all) drawShadow3d(img, cam, b, R);
  for (const { b } of all) drawBall3d(img, cam, [b.x, b.y, b.z], R, style);
  const out = new Uint8Array(W * H);
  const rng = noise ? makeRng((seed * 1000003 + t) >>> 0) : null;
  if (noise === 'table') {
    // The same noise, read from a fixed table at a random offset: ~10x faster (for the browser).
    const tab = noiseTable(), mask = tab.length - 1, off = Math.floor(rng.next() * tab.length);
    for (let i = 0; i < out.length; i++) {
      const g = img[i] + tab[(i + off) & mask];
      out[i] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
    }
    return { width: W, height: H, data: out };
  }
  for (let i = 0; i < out.length; i++) {
    const g = img[i] + (rng ? SCENE.pixelNoiseSd * rng.normal() : 0);
    out[i] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
  }
  return { width: W, height: H, data: out };
}

let NOISE_TABLE = null;
function noiseTable() {
  if (!NOISE_TABLE) {
    const r = makeRng(0x5eed), n = 1 << 18; // longer than a frame, so no repeat inside one
    NOISE_TABLE = new Float32Array(n);
    for (let i = 0; i < n; i++) NOISE_TABLE[i] = SCENE.pixelNoiseSd * r.normal();
  }
  return NOISE_TABLE;
}

/** The ball, ray-traced: Lambert shading with light from above, a highlight, antialiased edge. */
function drawBall3d(img, cam, c, R, style) {
  const p = cam.project(c);
  if (!(p.depth > R)) return;
  const rPx = (cam.f * R) / p.depth;
  const span = Math.ceil(rPx * 1.6 + 2);
  const u0 = Math.max(0, Math.floor(p.u - span)), u1 = Math.min(cam.widthPx, Math.ceil(p.u + span));
  const v0 = Math.max(0, Math.floor(p.v - span)), v1 = Math.min(cam.heightPx, Math.ceil(p.v + span));
  const oc = sub(cam.pos, c);
  const light = [0.35, -0.45, 0.82];
  const SS = 3; // 3x3 samples per pixel for the edge
  for (let v = v0; v < v1; v++) {
    for (let u = u0; u < u1; u++) {
      let hits = 0, shade = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dir = cam.ray(u + (sx + 0.5) / SS, v + (sy + 0.5) / SS);
          const b = dot(oc, dir), cc = dot(oc, oc) - R * R;
          const disc = b * b - cc;
          if (disc < 0) continue;
          const tt = -b - Math.sqrt(disc);
          if (tt <= 0) continue;
          const n = [(cam.pos[0] + tt * dir[0] - c[0]) / R, (cam.pos[1] + tt * dir[1] - c[1]) / R, (cam.pos[2] + tt * dir[2] - c[2]) / R];
          const lam = Math.max(0, dot(n, light));
          let g = style.rimGray + (style.bodyGray - style.rimGray) * lam;
          // a small specular spot where the normal points halfway between light and camera
          const hv = [light[0] - dir[0], light[1] - dir[1], light[2] - dir[2]];
          const hn = Math.hypot(hv[0], hv[1], hv[2]);
          const spec = Math.pow(Math.max(0, dot(n, [hv[0] / hn, hv[1] / hn, hv[2] / hn])), 60);
          g += (style.highlightGray - g) * Math.min(1, spec * 1.5);
          hits++; shade += g;
        }
      }
      if (!hits) continue;
      const cov = hits / (SS * SS), i = v * cam.widthPx + u;
      img[i] += (shade / hits - img[i]) * cov;
    }
  }
}

/** A soft shadow on the floor straight under the ball, fainter the higher the ball is. */
function drawShadow3d(img, cam, c, R) {
  const k = Math.max(0, 1 - c.z / 4);
  if (k <= 0) return;
  const sr = R * (1.1 + c.z * 0.15);
  const p = cam.project({ x: c.x, y: c.y, z: 0 });
  if (!(p.depth > 0.1)) return;
  const s = (cam.f * sr) / p.depth;
  const span = Math.ceil(s * 2 + 2);
  for (let v = Math.max(0, Math.floor(p.v - span)); v < Math.min(cam.heightPx, Math.ceil(p.v + span)); v++) {
    for (let u = Math.max(0, Math.floor(p.u - span)); u < Math.min(cam.widthPx, Math.ceil(p.u + span)); u++) {
      // Back-project onto the floor and measure the distance there (the shadow is round on the floor).
      const dir = cam.ray(u + 0.5, v + 0.5);
      if (dir[2] >= 0) continue;
      const tt = -cam.pos[2] / dir[2];
      const d = Math.hypot(cam.pos[0] + tt * dir[0] - c.x, cam.pos[1] + tt * dir[1] - c.y);
      const a = Math.min(1, Math.max(0, (sr - d) / (0.5 * sr)));
      if (a > 0) img[v * cam.widthPx + u] -= 45 * k * a;
    }
  }
}
