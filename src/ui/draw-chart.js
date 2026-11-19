// Rolling error chart: one line per estimator, told apart by dash; active solid and thick.
import { ESTIMATORS, ESTIMATOR_IDS } from '../contracts.js';
import { DASH, theme, fitCanvas } from './style.js';

const LABEL = Object.fromEntries(ESTIMATORS.map((e) => [e.id, e.label]));
const SMOOTH = 6; // trailing mean over 6 samples = 0.3 s at the contract's 50 ms series step

/** Trailing mean over the last n non-null samples; a null breaks the run. Never looks ahead. */
function smooth(vs, n) {
  const out = new Array(vs.length);
  let sum = 0, run = [];
  for (let i = 0; i < vs.length; i++) {
    const v = vs[i];
    if (v == null || !Number.isFinite(v)) { out[i] = null; sum = 0; run = []; continue; }
    run.push(v); sum += v;
    if (run.length > n) sum -= run.shift();
    out[i] = sum / run.length;
  }
  return out;
}

export function createChartRenderer(canvas) {
  let yMaxSmooth = 1;

  function draw(view) {
    const cssW = canvas.clientWidth || canvas.parentElement.clientWidth || 600;
    const narrow = cssW < 520;
    const cssH = narrow ? 180 : 200;
    const { ctx } = fitCanvas(canvas, cssW, cssH);
    const c = theme();
    const pad = { l: 40, r: narrow ? 8 : 108, t: 8, b: 22 };
    const pw = cssW - pad.l - pad.r, ph = cssH - pad.t - pad.b;
    ctx.clearRect(0, 0, cssW, cssH);

    const win = view.config.chartWindowMs;
    const tEnd = view.t, tStart = tEnd - win;
    const { t: ts, err } = view.series;

    // y range: nice ceiling of the max, eased so the axis doesn't twitch.
    let max = 0;
    for (const id of ESTIMATOR_IDS) for (const v of smooth(err[id] ?? [], SMOOTH)) if (v != null && Number.isFinite(v) && v > max) max = v;
    const target = niceCeil(Math.max(0.2, Math.min(max * 1.1, 50)));
    yMaxSmooth = target > yMaxSmooth ? target : yMaxSmooth + (target - yMaxSmooth) * 0.05;
    const yMax = niceCeil(yMaxSmooth);

    const X = (t) => pad.l + ((t - tStart) / win) * pw;
    const Y = (v) => pad.t + ph - (Math.min(v, yMax) / yMax) * ph;

    // Axes + grid
    ctx.font = '11px Inter, system-ui, sans-serif';
    ctx.fillStyle = c.ink2; ctx.lineWidth = 1; ctx.setLineDash([]);
    const step = niceStep(yMax / 4);
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = 0; v <= yMax + 1e-9; v += step) {
      const y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = c.line; ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
      ctx.fillText(fmtTick(v, step), pad.l - 6, y);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const secs = Math.round(win / 1000);
    const every = secs > 12 ? 5 : 2;
    for (let s = 0; s <= secs; s += every) {
      const x = X(tEnd - s * 1000);
      ctx.fillText(s === 0 ? 'now' : `−${s} s`, Math.min(x, pad.l + pw - 10), pad.t + ph + 6);
    }
    ctx.strokeStyle = c.ink3;
    ctx.beginPath(); ctx.moveTo(pad.l + 0.5, pad.t); ctx.lineTo(pad.l + 0.5, pad.t + ph); ctx.lineTo(pad.l + pw, pad.t + ph + 0.5); ctx.stroke();

    // Lines
    const active = view.config.active;
    const order = [...ESTIMATOR_IDS.filter((id) => id !== active), active].filter((id) => err[id]);
    const ends = [];
    ctx.save();
    ctx.beginPath(); ctx.rect(pad.l, pad.t - 2, pw + 2, ph + 4); ctx.clip();
    for (const id of order) {
      const isActive = id === active;
      ctx.strokeStyle = c.ink; ctx.globalAlpha = isActive ? 1 : 0.6;
      ctx.lineWidth = isActive ? 2.25 : 1.2; ctx.setLineDash(isActive ? [] : DASH[id]);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let pen = false, last = null;
      const vs = smooth(err[id], SMOOTH);
      for (let i = 0; i < ts.length; i++) {
        const v = vs[i];
        if (v == null || !Number.isFinite(v) || ts[i] < tStart) { pen = false; continue; }
        const x = X(ts[i]), y = Y(v);
        pen ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        pen = true; last = { x, y, v };
      }
      ctx.stroke();
      if (last) ends.push({ id, y: last.y, active: isActive });
    }
    ctx.restore();

    // Direct labels at the right edge, nudged apart so they don't overlap.
    if (!narrow && ends.length) {
      ends.sort((a, b) => a.y - b.y);
      const gap = 13;
      for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < gap) ends[i].y = ends[i - 1].y + gap;
      const overflow = ends[ends.length - 1].y - (pad.t + ph);
      if (overflow > 0) for (const e of ends) e.y -= overflow;
      for (let i = ends.length - 2; i >= 0; i--) if (ends[i + 1].y - ends[i].y < gap) ends[i].y = ends[i + 1].y - gap;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.setLineDash([]);
      for (const e of ends) {
        ctx.globalAlpha = e.active ? 1 : 0.75;
        ctx.fillStyle = e.active ? c.ink : c.ink2;
        ctx.font = `${e.active ? 600 : 400} 11px Inter, system-ui, sans-serif`;
        ctx.fillText(LABEL[e.id], pad.l + pw + 8, e.y);
      }
    }
    ctx.globalAlpha = 1;
  }

  return { draw };
}

function niceCeil(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * e >= v - 1e-12) return m * e;
  return 10 * e;
}
function niceStep(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= v - 1e-12) return m * e;
  return 10 * e;
}
function fmtTick(v, step) {
  let d = 0;
  while (d < 4 && Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) > 1e-9) d++;
  return v.toFixed(d);
}
