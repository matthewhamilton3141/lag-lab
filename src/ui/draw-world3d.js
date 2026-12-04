// The world in 3D (config.world.dims 3), drawn in perspective on the same 2D canvas: no
// libraries. The floor is the 2D map (x, y) with its grid; z is height. Every object gets
// a shadow on the floor and a dotted line down to it, which is what lets the eye read
// height from a flat picture. Drag to turn the view (unless the target follows the
// pointer: then dragging steers it across the floor); double-click to reset the view.
import { ESTIMATOR_IDS } from '../contracts.js';
import { DASH, theme, fitCanvas } from './style.js';
import { placeLabels } from './draw-world.js';

const VIEW0 = { yaw: -1.2, pitch: 0.7 };

export function createWorld3dRenderer(canvas) {
  const cam = { ...VIEW0 };
  let proj = null; // the last projection, for toMeters

  function setup(view, cssW, cssH) {
    const { width: W, height: H, depth: D } = view.config.world;
    const C = [W / 2, H / 2, D * 0.3];
    const R = Math.max(W, H) * 1.3;
    const cp = Math.cos(cam.pitch);
    const eye = [C[0] + R * cp * Math.cos(cam.yaw), C[1] + R * cp * Math.sin(cam.yaw), C[2] + R * Math.sin(cam.pitch)];
    const f = norm(sub(C, eye));
    const r = norm(cross(f, [0, 0, 1]));
    const u = cross(r, f);
    const raw = (p) => { const d = sub(p, eye); const zc = dot(d, f); return [dot(d, r) / zc, dot(d, u) / zc, zc]; };
    // Fit the room's eight corners into the canvas.
    const corners = [];
    for (const x of [0, W]) for (const y of [0, H]) for (const z of [0, D]) corners.push(raw([x, y, z]));
    const minX = Math.min(...corners.map((c) => c[0])), maxX = Math.max(...corners.map((c) => c[0]));
    const minY = Math.min(...corners.map((c) => c[1])), maxY = Math.max(...corners.map((c) => c[1]));
    const F = Math.min((cssW - 24) / (maxX - minX), (cssH - 24) / (maxY - minY));
    const ox = cssW / 2 - (F * (minX + maxX)) / 2, oy = cssH / 2 + (F * (minY + maxY)) / 2;
    const P = (x, y, z) => { const q = raw([x, y, z]); return { x: ox + F * q[0], y: oy - F * q[1], zc: q[2], s: F / q[2] }; };
    proj = { eye, f, r, u, F, ox, oy };
    return P;
  }

  function draw(view, { compare = false } = {}) {
    const { width: W, height: H, depth: D } = view.config.world;
    const cssW = canvas.parentElement.clientWidth || 600;
    const cssH = Math.round(cssW * 0.62);
    const { ctx } = fitCanvas(canvas, cssW, cssH);
    const c = theme();
    const P = setup(view, cssW, cssH);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, cssW, cssH);

    // Floor grid, then the room's edges.
    ctx.lineWidth = 1;
    for (let x = 0; x <= W; x++) seg(ctx, P(x, 0, 0), P(x, H, 0), c.line, x % 5 === 0 || x === W ? 1 : 0.55);
    for (let y = 0; y <= H; y++) seg(ctx, P(0, y, 0), P(W, y, 0), c.line, y % 5 === 0 || y === H ? 1 : 0.55);
    for (const [x, y] of [[0, 0], [W, 0], [0, H], [W, H]]) seg(ctx, P(x, y, 0), P(x, y, D), c.line, 0.8);
    ctx.setLineDash([3, 4]);
    for (const [a, b] of [[[0, 0], [W, 0]], [[W, 0], [W, H]], [[W, H], [0, H]], [[0, H], [0, 0]]]) seg(ctx, P(a[0], a[1], D), P(b[0], b[1], D), c.line, 0.8);
    ctx.setLineDash([]);
    ctx.font = '11px Inter, system-ui, sans-serif'; ctx.fillStyle = c.ink2; ctx.textBaseline = 'middle';
    const tick = P(0, 0, D);
    ctx.globalAlpha = 0.8; ctx.fillText(`${D} m`, tick.x + 5, tick.y);
    ctx.globalAlpha = 0.6; ctx.fillText('drag to turn', 10, cssH - 10);

    // Cameras (world.camera3d.pos, or a sensor's own pos).
    const camAt = (name) => view.config.sensors[name]?.pos ?? view.config.world.camera3d?.pos ?? [W / 2, -1, 4];
    const cams = new Map();
    for (const n of ['fast', 'slow']) if (view.config.sensors[n]?.enabled) cams.set(camAt(n).join(','), camAt(n));
    for (const p of cams.values()) {
      const q = P(p[0], p[1], p[2]);
      ctx.globalAlpha = 0.85; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2;
      ctx.strokeRect(q.x - 6, q.y - 4, 12, 8);
      ctx.beginPath(); ctx.moveTo(q.x + 6, q.y); ctx.lineTo(q.x + 11, q.y - 4); ctx.lineTo(q.x + 11, q.y + 4); ctx.closePath(); ctx.stroke();
      ctx.globalAlpha = 0.6; ctx.fillStyle = c.ink2; ctx.fillText('camera', q.x - 18, q.y - 12);
    }

    // Trail, with its shadow.
    const trail = view.trail;
    if (trail.length > 1) {
      const t0 = trail[0].t, span = Math.max(1, view.t - t0);
      ctx.lineCap = 'round';
      for (let i = 1; i < trail.length; i++) {
        const a = trail[i - 1], b = trail[i], k = (b.t - t0) / span;
        ctx.globalAlpha = 0.05 + 0.4 * k; ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5;
        line(ctx, P(a.x, a.y, a.z ?? 0), P(b.x, b.y, b.z ?? 0));
        ctx.globalAlpha = 0.04 + 0.12 * k; ctx.lineWidth = 1;
        line(ctx, P(a.x, a.y, 0), P(b.x, b.y, 0));
      }
    }

    // Everything else, far to near.
    const items = [];
    for (const m of view.recent) {
      const age = Math.max(0, view.t - m.tArrive);
      items.push({ p: [m.x, m.y, m.z ?? 0], kind: 'recent', m, alpha: Math.max(0, 0.7 * (1 - age / 1000)) });
    }
    for (const m of view.inFlight) {
      const dur = Math.max(1, m.tArrive - m.tCapture);
      items.push({ p: [m.x, m.y, m.z ?? 0], kind: 'flight', m, prog: Math.min(1, Math.max(0, (view.t - m.tCapture) / dur)) });
    }
    const active = view.config.active;
    const ids = compare ? ESTIMATOR_IDS : [active];
    for (const id of ids) {
      const on = id === active;
      const e = view.est[id], rb = view.robots[id];
      if (e) items.push({ p: [e.x, e.y, e.z ?? 0], kind: 'est', id, on });
      if (rb) items.push({ p: [rb.x, rb.y, rb.z ?? 0], kind: 'robot', id, on, r: rb });
    }
    const tr = view.truth;
    items.push({ p: [tr.x, tr.y, tr.z ?? 0], kind: 'truth' });
    for (const it of items) it.q = P(...it.p);
    items.sort((a, b) => b.q.zc - a.q.zc);

    // Shadows and drop lines first, so no object is hidden by another's shadow.
    for (const it of items) {
      if (it.kind === 'recent' || it.kind === 'flight') continue;
      const g = P(it.p[0], it.p[1], 0);
      const big = it.kind === 'truth' || it.on;
      ctx.globalAlpha = big ? 0.18 : 0.08; ctx.fillStyle = c.ink;
      ctx.beginPath(); ctx.ellipse(g.x, g.y, Math.max(2.5, g.s * 0.16), Math.max(1.2, g.s * 0.07), 0, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = big ? 0.35 : 0.15; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
      line(ctx, it.q, g); ctx.setLineDash([]);
    }

    // The active estimate's error line.
    const ea = view.est[active];
    if (ea) {
      ctx.globalAlpha = 0.5; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
      line(ctx, P(ea.x, ea.y, ea.z ?? 0), P(tr.x, tr.y, tr.z ?? 0)); ctx.setLineDash([]);
    }

    const labels = [];
    for (const it of items) {
      const { q } = it;
      ctx.setLineDash([]);
      if (it.kind === 'recent') {
        ctx.globalAlpha = it.alpha; ctx.fillStyle = c.ink; mark(ctx, it.m.sensor, q.x, q.y, 2.4, true);
      } else if (it.kind === 'flight') {
        ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2;
        ctx.globalAlpha = 0.85; mark(ctx, it.m.sensor, q.x, q.y, 3.4, false);
        ctx.globalAlpha = 0.25; ctx.beginPath(); ctx.arc(q.x, q.y, 7, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(q.x, q.y, 7, -Math.PI / 2, -Math.PI / 2 + it.prog * Math.PI * 2); ctx.stroke();
      } else if (it.kind === 'truth') {
        const rad = Math.max(6, q.s * 0.3);
        ctx.globalAlpha = 1; ctx.fillStyle = c.ink;
        ctx.beginPath(); ctx.arc(q.x, q.y, rad, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = c.bg; ctx.lineWidth = 1.5; ctx.stroke();
      } else if (it.kind === 'est') {
        const k = it.on ? 10 : 7;
        ctx.globalAlpha = it.on ? 1 : 0.5; ctx.strokeStyle = c.ink; ctx.lineWidth = it.on ? 2 : 1.2;
        ctx.setLineDash(it.on ? [] : DASH[it.id]);
        ctx.beginPath(); ctx.moveTo(q.x - k, q.y); ctx.lineTo(q.x + k, q.y); ctx.moveTo(q.x, q.y - k); ctx.lineTo(q.x, q.y + k); ctx.stroke();
        if (!it.on) labels.push({ id: it.id, ax: q.x, ay: q.y });
      } else if (it.kind === 'robot') {
        // A drone: four rotors on a cross, seen from above in perspective.
        const s = Math.max(7, q.s * (it.on ? 0.5 : 0.4));
        ctx.globalAlpha = it.on ? 1 : 0.5; ctx.strokeStyle = c.ink; ctx.lineWidth = it.on ? 1.6 : 1;
        ctx.setLineDash(it.on ? [] : [2, 2]);
        ctx.beginPath(); ctx.moveTo(q.x - s, q.y - s * 0.45); ctx.lineTo(q.x + s, q.y + s * 0.45);
        ctx.moveTo(q.x - s, q.y + s * 0.45); ctx.lineTo(q.x + s, q.y - s * 0.45); ctx.stroke();
        for (const [dx, dy] of [[-1, -0.45], [1, 0.45], [-1, 0.45], [1, -0.45]]) {
          ctx.beginPath(); ctx.ellipse(q.x + dx * s, q.y + dy * s, s * 0.42, s * 0.2, 0, 0, Math.PI * 2);
          if (it.on) { ctx.fillStyle = c.ink; ctx.fill(); } else ctx.stroke();
        }
      }
    }
    ctx.setLineDash([]);
    placeLabels(ctx, labels, c, cssW, cssH);
    ctx.globalAlpha = 1;
  }

  /** Canvas pixel -> the point on the floor under it (z = 0), for 'pointer' motion. */
  function toMeters(cx, cy) {
    if (!proj) return { x: 0, y: 0 };
    const { eye, f, r, u, F, ox, oy } = proj;
    const a = (cx - ox) / F, b = -(cy - oy) / F;
    const d = [f[0] + a * r[0] + b * u[0], f[1] + a * r[1] + b * u[1], f[2] + a * r[2] + b * u[2]];
    const t = d[2] < -1e-6 ? -eye[2] / d[2] : 1e6;
    return { x: eye[0] + t * d[0], y: eye[1] + t * d[1] };
  }

  function orbit(dx, dy) {
    cam.yaw -= dx * 0.008;
    cam.pitch = Math.min(1.45, Math.max(0.08, cam.pitch + dy * 0.006));
  }
  function resetView() { Object.assign(cam, VIEW0); }

  return { draw, toMeters, orbit, resetView };
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const n = Math.hypot(...a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };

function seg(ctx, a, b, color, alpha) {
  ctx.globalAlpha = alpha; ctx.strokeStyle = color;
  line(ctx, a, b);
}
function line(ctx, a, b) {
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
}
/** fast sensor = circle, slow sensor = square (as in 2D) */
function mark(ctx, sensor, x, y, r, filled) {
  ctx.beginPath();
  if (sensor === 'slow') ctx.rect(x - r, y - r, r * 2, r * 2);
  else ctx.arc(x, y, r, 0, Math.PI * 2);
  filled ? ctx.fill() : ctx.stroke();
}
