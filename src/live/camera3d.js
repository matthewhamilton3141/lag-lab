// A pinhole camera in the 3D world (world.dims 3): where a point lands in the picture, and
// which ray a pixel looks along. World: x, y on the floor, z up. Camera: it sits at `pos`,
// looks at `lookAt`, and its picture is widthPx x heightPx with a horizontal field of view
// hfovDeg (square pixels, no lens distortion).

export const CAMERA3D_DEFAULTS = { widthPx: 640, heightPx: 384, hfovDeg: 100, lookAt: [10, 4.5, 0] };

export function createPinhole({ pos, lookAt = CAMERA3D_DEFAULTS.lookAt, widthPx = CAMERA3D_DEFAULTS.widthPx,
  heightPx = CAMERA3D_DEFAULTS.heightPx, hfovDeg = CAMERA3D_DEFAULTS.hfovDeg } = {}) {
  const f = norm(sub(lookAt, pos));            // forward (optical axis)
  const r = norm(cross(f, [0, 0, 1]));         // right
  const d = cross(f, r);                       // down (image v grows downward)
  const fx = widthPx / 2 / Math.tan((hfovDeg * Math.PI) / 360);
  const cx = widthPx / 2, cy = heightPx / 2;

  return {
    pos: pos.slice(), forward: f, right: r, down: d, f: fx, cx, cy, widthPx, heightPx,
    /** World point -> { u, v, depth } (depth along the optical axis; <= 0: behind the camera). */
    project(p) {
      const q = sub([p.x ?? p[0], p.y ?? p[1], p.z ?? p[2]], pos);
      const zc = dot(q, f);
      return { u: cx + (fx * dot(q, r)) / zc, v: cy + (fx * dot(q, d)) / zc, depth: zc };
    },
    /** Pixel (u, v), pixel centres at +0.5 -> unit ray direction in the world. */
    ray(u, v) {
      const a = (u - cx) / fx, b = (v - cy) / fx;
      return norm([f[0] + a * r[0] + b * d[0], f[1] + a * r[1] + b * d[1], f[2] + a * r[2] + b * d[2]]);
    },
  };
}

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a) => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
