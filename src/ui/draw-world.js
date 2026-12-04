// Top-down world view. Meters → CSS pixels with one uniform scale.
import { ESTIMATORS, ESTIMATOR_IDS } from '../contracts.js';
import { DASH, theme, fitCanvas } from './style.js';
import { PROTOCOL } from '../live/protocol.js';

const STALE_MS = PROTOCOL.staleMs;

const LABEL = Object.fromEntries(ESTIMATORS.map((e) => [e.id, e.label]));
const heading = {}; // last known robot heading per estimator, so a stopped robot keeps pointing somewhere

export function createWorldRenderer(canvas) {
  let scale = 1;

  /**
   * liveInFlight: frames at the remote model right now, from driver.inFlight() ([{sensor, tCapture, x, y}]).
   * Drawn hollow at the capture spot like simulated ones. Their arrival time is unknown, so instead of a
   * progress arc they get a dashed ring that closes over one second (the server skips frames older than that).
   */
  function draw(view, { compare = false, liveInFlight = [] } = {}) {
    const { width: W, height: H } = view.config.world;
    const cssW = canvas.parentElement.clientWidth || 600;
    const cssH = Math.round(cssW * H / W);
    const { ctx } = fitCanvas(canvas, cssW, cssH);
    scale = cssW / W;
    const c = theme();
    const px = (m) => m * scale;

    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, cssW, cssH);

    // Grid: every meter faint, every 5 m a little stronger.
    ctx.lineWidth = 1;
    for (let x = 1; x < W; x++) line(ctx, px(x), 0, px(x), cssH, c.line, x % 5 === 0 ? 1 : 0.55);
    for (let y = 1; y < H; y++) line(ctx, 0, px(y), cssW, px(y), c.line, y % 5 === 0 ? 1 : 0.55);

    // Scale bar
    ctx.globalAlpha = 1;
    ctx.strokeStyle = c.ink2; ctx.fillStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([]);
    const sx = 12, sy = cssH - 12;
    ctx.beginPath(); ctx.moveTo(sx, sy - 4); ctx.lineTo(sx, sy); ctx.lineTo(sx + px(1), sy); ctx.lineTo(sx + px(1), sy - 4); ctx.stroke();
    ctx.font = '11px Inter, system-ui, sans-serif'; ctx.textBaseline = 'bottom';
    ctx.fillText('1 m', sx + px(1) + 6, sy + 2);

    // Truth trail, fading toward the past.
    const trail = view.trail;
    if (trail.length > 1) {
      ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5; ctx.lineCap = 'round';
      const t0 = trail[0].t, span = Math.max(1, view.t - t0);
      for (let i = 1; i < trail.length; i++) {
        ctx.globalAlpha = 0.05 + 0.4 * ((trail[i].t - t0) / span);
        ctx.beginPath(); ctx.moveTo(px(trail[i - 1].x), px(trail[i - 1].y)); ctx.lineTo(px(trail[i].x), px(trail[i].y)); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Recently arrived measurements: small filled marks that fade over a second.
    for (const m of view.recent) {
      const age = Math.max(0, view.t - m.tArrive);
      ctx.globalAlpha = Math.max(0, 0.7 * (1 - age / 1000));
      ctx.fillStyle = c.ink;
      mark(ctx, m.sensor, px(m.x), px(m.y), 2.6, true);
    }
    ctx.globalAlpha = 1;

    // In flight: hollow at capture position, with an arc showing progress through its latency.
    for (const m of view.inFlight) {
      const dur = Math.max(1, m.tArrive - m.tCapture);
      const p = Math.min(1, Math.max(0, (view.t - m.tCapture) / dur));
      const x = px(m.x), y = px(m.y);
      ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2; ctx.setLineDash([]);
      ctx.globalAlpha = 0.85;
      mark(ctx, m.sensor, x, y, 3.6, false);
      ctx.globalAlpha = 0.25;
      ctx.beginPath(); ctx.arc(x, y, 7.5, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 0.9;
      ctx.beginPath(); ctx.arc(x, y, 7.5, -Math.PI / 2, -Math.PI / 2 + p * Math.PI * 2); ctx.stroke();
    }
    for (const m of liveInFlight) {
      const age = Math.max(0, view.t - m.tCapture);
      const p = Math.min(1, age / STALE_MS);
      const x = px(m.x), y = px(m.y);
      ctx.strokeStyle = c.ink; ctx.lineWidth = 1.2; ctx.setLineDash([]);
      ctx.globalAlpha = 0.85;
      mark(ctx, m.sensor || 'slow', x, y, 3.6, false);
      ctx.setLineDash([2, 2.5]);
      ctx.globalAlpha = 0.8;
      ctx.beginPath(); ctx.arc(x, y, 7.5, -Math.PI / 2, -Math.PI / 2 + p * Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;

    // Estimates + robots. Others first (faint), active last.
    const active = view.config.active;
    const others = compare ? ESTIMATOR_IDS.filter((id) => id !== active) : [];
    const labels = [];
    for (const id of others) drawAgent(ctx, view, id, false, c, px, labels);
    placeLabels(ctx, labels, c, cssW, cssH);

    // Truth on top of the faint layer, under the active layer.
    const tr = view.truth;
    ctx.fillStyle = c.ink; ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.arc(px(tr.x), px(tr.y), 6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = c.bg; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(px(tr.x), px(tr.y), 6, 0, Math.PI * 2); ctx.stroke();

    if (ESTIMATOR_IDS.includes(active)) drawAgent(ctx, view, active, true, c, px);
    ctx.globalAlpha = 1; ctx.setLineDash([]);
  }

  function drawAgent(ctx, view, id, isActive, c, px, labels) {
    const e = view.est[id];
    const r = view.robots[id];
    const alpha = isActive ? 1 : 0.5;
    const dash = isActive ? [] : DASH[id];

    if (e) {
      const ex = px(e.x), ey = px(e.y);
      // error line estimate → truth
      if (isActive) {
        ctx.globalAlpha = 0.5; ctx.strokeStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
        ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(px(view.truth.x), px(view.truth.y)); ctx.stroke();
      }
      ctx.globalAlpha = alpha; ctx.strokeStyle = c.ink; ctx.lineWidth = isActive ? 2 : 1.2; ctx.setLineDash([]);
      const k = isActive ? 9 : 6;
      ctx.beginPath(); ctx.moveTo(ex - k, ey); ctx.lineTo(ex + k, ey); ctx.moveTo(ex, ey - k); ctx.lineTo(ex, ey + k); ctx.stroke();
      const sr = px(e.sigma || 0);
      if (sr > 2) {
        ctx.setLineDash(isActive ? [] : dash); ctx.lineWidth = isActive ? 1.2 : 1;
        ctx.globalAlpha = isActive ? 0.6 : 0.4;
        ctx.beginPath(); ctx.arc(ex, ey, Math.min(sr, 400), 0, Math.PI * 2); ctx.stroke();
      }
      if (!isActive && labels) labels.push({ id, ax: ex, ay: ey });
    }

    if (r) {
      const sp = Math.hypot(r.vx, r.vy);
      if (sp > 0.05) heading[id] = Math.atan2(r.vy, r.vx);
      const a = heading[id] ?? 0;
      const x = px(r.x), y = px(r.y), s = isActive ? 9 : 7;
      ctx.save();
      ctx.translate(x, y); ctx.rotate(a);
      ctx.beginPath(); ctx.moveTo(s, 0); ctx.lineTo(-s * 0.7, s * 0.62); ctx.lineTo(-s * 0.35, 0); ctx.lineTo(-s * 0.7, -s * 0.62); ctx.closePath();
      ctx.globalAlpha = alpha; ctx.setLineDash(isActive ? [] : [2, 2]);
      if (isActive) { ctx.fillStyle = c.ink; ctx.fill(); }
      else { ctx.strokeStyle = c.ink; ctx.lineWidth = 1; ctx.stroke(); }
      ctx.restore();
    }
    ctx.setLineDash([]); ctx.globalAlpha = 1;
  }

  /** CSS-pixel offset inside the canvas → meters. */
  function toMeters(cx, cy) { return { x: cx / scale, y: cy / scale }; }

  return { draw, toMeters };
}

/** Labels stack in a column beside their cluster, with a leader line when nudged off their mark. */
export function placeLabels(ctx, labels, c, W, H) {
  if (!labels.length) return;
  ctx.font = '11px Inter, system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.setLineDash([]);
  const cx = labels.reduce((a, l) => a + l.ax, 0) / labels.length;
  const right = cx < W - 130;
  const colX = right ? Math.max(...labels.map((l) => l.ax)) + 22 : Math.min(...labels.map((l) => l.ax)) - 22;
  labels.sort((a, b) => a.ay - b.ay);
  const gap = 14;
  const mid = labels.reduce((a, l) => a + l.ay, 0) / labels.length;
  let y = Math.min(Math.max(mid - ((labels.length - 1) * gap) / 2, 10), H - 10 - (labels.length - 1) * gap);
  for (const l of labels) { l.ty = y; y += gap; }
  for (const l of labels) {
    const tw = ctx.measureText(LABEL[l.id]).width;
    const tx = right ? colX : colX - tw;
    ctx.globalAlpha = 0.35; ctx.strokeStyle = c.ink2; ctx.lineWidth = 0.75;
    ctx.beginPath(); ctx.moveTo(l.ax, l.ay); ctx.lineTo(right ? tx - 4 : tx + tw + 4, l.ty); ctx.stroke();
    ctx.globalAlpha = 0.85; ctx.fillStyle = c.ink2;
    ctx.fillText(LABEL[l.id], tx, l.ty);
  }
  ctx.globalAlpha = 1;
}

function line(ctx, x1, y1, x2, y2, color, alpha) {
  ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.setLineDash([]);
  ctx.beginPath(); ctx.moveTo(Math.round(x1) + 0.5, Math.round(y1) + 0.5); ctx.lineTo(Math.round(x2) + 0.5, Math.round(y2) + 0.5); ctx.stroke();
}

/** fast sensor = circle, slow sensor = square */
function mark(ctx, sensor, x, y, r, filled) {
  ctx.beginPath();
  if (sensor === 'slow') ctx.rect(x - r, y - r, r * 2, r * 2);
  else ctx.arc(x, y, r, 0, Math.PI * 2);
  filled ? ctx.fill() : ctx.stroke();
}
