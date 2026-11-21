// Before/after clip renderer. Replays one live recording twice (two estimators, or one
// estimator under two rule sets) and draws a 1920x1080 frame on demand, so a headless
// browser can be stepped frame by frame (scripts/make-clip.mjs) and the frames encoded
// to MP4. Nothing here runs on its own clock: drawFrame(i) is a pure function of i.
//
// URL params (all JSON-free except the patches):
//   rec     path of the recording, relative to the repo root
//   from,to window in ms of recording time
//   speed   playback speed (0.5 = half speed)
//   title, sub
//   a, b    each side as JSON: { "label": "...", "id": "rewind", "patch": {...} }

import { createEstimator } from '../../src/sim/estimators/index.js';
import { recordingMeasurements, replayConfig } from '../../src/sim/replay.js';
import { sceneLayout } from '../../src/live/scene.js';

const W = 1920, H = 1080, FPS = 30;
const FONT = '"Helvetica Neue", Helvetica, Arial, sans-serif';
const INK = '#111', INK2 = '#666', INK3 = '#aaa', LINE = '#ececec', BG = '#fff';
const CHART_MAX = 3; // meters; anything above is drawn at the top with its value

const q = new URLSearchParams(location.search);
const recPath = q.get('rec');
const from = Number(q.get('from')), to = Number(q.get('to'));
const speed = Number(q.get('speed') ?? 1);
const title = q.get('title') ?? '', sub = q.get('sub') ?? '';
const sides = [JSON.parse(q.get('a')), JSON.parse(q.get('b'))];
// view: width in meters of a camera that follows the ball (zoomed in), or absent for the
// whole room. Zooming in is what makes a 40 cm lag visible; the numbers don't change.
const viewW = q.has('view') ? Number(q.get('view')) : null;
// sim: a simulated recording. Tag it as such, and draw no decoys (the simulator has none).
const isSim = q.get('sim') === '1';

const canvas = document.getElementById('c');
canvas.width = W; canvas.height = H;
const ctx = canvas.getContext('2d');

const rec = await (await fetch('/' + recPath)).json();
const seed = rec.meta?.seed ?? 1;
const decoys = isSim ? [] : sceneLayout(seed).distractors;
const world = replayConfig(rec, {}).world;
const truthByT = new Map(rec.truth.map(([t, x, y]) => [t, { x, y }]));
const ms = recordingMeasurements(rec);

// Replay each side over the whole recording (the filter needs its history), keep the window.
for (const s of sides) {
  const config = replayConfig(rec, s.patch ?? {});
  const est = createEstimator(s.id, () => config);
  s.track = new Map(); // t -> { x, y, err }
  let next = 0;
  for (const [t, x, y] of rec.truth) {
    while (next < ms.length && ms[next].tArrive <= t) est.onMeasurement(ms[next++], t);
    if (t > to + 50) break;
    if (t >= from - 3000) {
      const e = est.estimate(t);
      s.track.set(t, e ? { x: e.x, y: e.y, err: Math.hypot(e.x - x, e.y - y) } : null);
    }
  }
  s.peak = 0;
}
const inWindow = ms.filter((m) => m.tArrive >= from - 1000 && m.tArrive <= to);

const frameCount = Math.floor(((to - from) / speed) * FPS / 1000) + 1;
const tickAt = (i) => Math.round((from + (i * 1000 * speed) / FPS) / 10) * 10;

function drawFrame(i) {
  const t = tickAt(i);
  ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';

  // Header
  text(title, 60, 92, 52, INK, 'bold');
  if (isSim) {
    ctx.font = `bold 52px ${FONT}`;
    const tx = 60 + ctx.measureText(title).width + 28;
    ctx.strokeStyle = INK; ctx.lineWidth = 2.5; ctx.strokeRect(tx, 52, 196, 50);
    text('SIMULATION', tx + 98, 87, 26, INK, 'bold', 'center');
  }
  text(sub, 60, 140, 26, INK2);
  text(`${(t / 1000).toFixed(2)} s${speed !== 1 ? `   ·   ${speed}× speed` : ''}`, W - 60, 92, 26, INK2, '', 'right');

  const pw = (W - 60 * 2 - 40) / 2, scale = pw / world.width, ph = world.height * scale;
  sides.forEach((s, k) => {
    const x0 = 60 + k * (pw + 40), y0 = 222;
    text(s.label, x0, y0 - 18, 30, INK, 'bold');
    drawPanel(s, t, x0, y0, pw, ph, scale);
    const cur = s.track.get(t);
    if (cur) s.peak = Math.max(i === 0 ? 0 : s.peak, cur.err);
    const e = cur ? cur.err : null;
    text(e == null ? 'error –' : `error ${fmtErr(e)}`, x0, y0 + ph + 56, 40, INK, 'bold');
    text(`worst so far ${fmtErr(s.peak)}`, x0 + pw, y0 + ph + 56, 26, INK2, '', 'right');
  });
  drawChart(t, 60, 860, W - 120, 150);
  drawLegend(60, H - 26);
}

/** Camera center at t: the ball, averaged over +-300 ms so the view glides, kept inside the room. */
function cameraAt(t, vw, vh) {
  let sx = 0, sy = 0, n = 0;
  for (let tt = t - 300; tt <= t + 300; tt += 10) { const p = truthByT.get(tt); if (p) { sx += p.x; sy += p.y; n++; } }
  const cx = n ? sx / n : world.width / 2, cy = n ? sy / n : world.height / 2;
  return [Math.min(Math.max(cx, vw / 2), world.width - vw / 2), Math.min(Math.max(cy, vh / 2), world.height - vh / 2)];
}

function drawPanel(s, t, x0, y0, pw, ph, fullScale) {
  const vw = viewW ?? world.width, vh = vw * world.height / world.width;
  const scale = pw / vw;
  const [ccx, ccy] = viewW ? cameraAt(t, vw, vh) : [world.width / 2, world.height / 2];
  const ox = ccx - vw / 2, oy = ccy - vh / 2;
  const P = (x, y) => [x0 + (x - ox) * scale, y0 + (y - oy) * scale];
  ctx.save();
  ctx.beginPath(); ctx.rect(x0, y0, pw, ph); ctx.clip();
  ctx.fillStyle = BG; ctx.fillRect(x0, y0, pw, ph);
  ctx.strokeStyle = LINE; ctx.lineWidth = 1;
  for (let x = 1; x < world.width; x++) seg(...P(x, 0), ...P(x, world.height));
  for (let y = 1; y < world.height; y++) seg(...P(0, y), ...P(world.width, y));
  if (viewW) { // the room's walls, when they are in view
    ctx.strokeStyle = INK3; ctx.lineWidth = 3; ctx.strokeRect(...P(0, 0), world.width * scale, world.height * scale);
  }

  // The scene: dark squares fool the local detector, pale balls fool the GPU.
  for (const d of decoys) {
    const [cx, cy] = P(d.x, d.y);
    if (d.kind === 'square') {
      const a = d.size * scale;
      ctx.fillStyle = '#3a3a3a'; ctx.fillRect(cx - a / 2, cy - a / 2, a, a);
    } else {
      ctx.beginPath(); ctx.arc(cx, cy, 0.4 * scale, 0, 2 * Math.PI);
      ctx.fillStyle = '#e2e2e2'; ctx.fill(); ctx.strokeStyle = '#b5b5b5'; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }

  // Truth: trail and the ball.
  ctx.strokeStyle = '#d4d4d4'; ctx.lineWidth = 7; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.beginPath();
  for (let tt = t - 2000, first = true; tt <= t; tt += 20) {
    const p = truthByT.get(tt); if (!p) continue;
    const [px, py] = P(p.x, p.y);
    first ? ctx.moveTo(px, py) : ctx.lineTo(px, py); first = false;
  }
  ctx.stroke();
  const ball = truthByT.get(t);

  // Readings that arrived recently: GPU = hollow squares, local camera = small dots.
  for (const m of inWindow) {
    const age = t - m.tArrive;
    if (age < 0) continue;
    const [mx, my] = P(m.x, m.y);
    if (m.sensor === 'slow' && age < 600) {
      ctx.globalAlpha = 1 - age / 600;
      ctx.strokeStyle = INK; ctx.lineWidth = 2.5; ctx.strokeRect(mx - 7, my - 7, 14, 14);
    } else if (m.sensor === 'fast' && age < 150) {
      ctx.globalAlpha = 1 - age / 150;
      ctx.fillStyle = '#777'; ctx.beginPath(); ctx.arc(mx, my, 4, 0, 2 * Math.PI); ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
  if (ball) {
    const [bx, by] = P(ball.x, ball.y);
    ctx.fillStyle = INK; ctx.beginPath(); ctx.arc(bx, by, 0.4 * scale, 0, 2 * Math.PI); ctx.fill();
  }

  // Where the estimate has been over the last second: a lagging estimate leaves a trail
  // behind the ball's own path.
  ctx.strokeStyle = INK; ctx.lineWidth = 2.5; ctx.globalAlpha = 0.55; ctx.beginPath();
  for (let tt = t - 1000, first = true; tt <= t; tt += 10) {
    const p = s.track.get(tt); if (!p) continue;
    const [px, py] = P(p.x, p.y);
    first ? ctx.moveTo(px, py) : ctx.lineTo(px, py); first = false;
  }
  ctx.stroke(); ctx.globalAlpha = 1;

  // The estimate: a ring with a cross, joined to the ball by a dashed line.
  const cur = s.track.get(t);
  if (cur && ball) {
    const [bx, by] = P(ball.x, ball.y);
    let [ex, ey] = P(cur.x, cur.y);
    const inside = ex >= x0 && ex <= x0 + pw && ey >= y0 && ey <= y0 + ph;
    if (!inside) [ex, ey] = clampToBox(bx, by, ex, ey, x0 + 24, y0 + 24, x0 + pw - 24, y0 + ph - 24);
    ctx.setLineDash([8, 7]); ctx.strokeStyle = INK; ctx.lineWidth = 2; seg(bx, by, ex, ey); ctx.setLineDash([]);
    // White halo first, so the ring still shows when it sits right on the (black) ball.
    for (const [color, width] of [[BG, 9], [INK, 4]]) {
      ctx.lineWidth = width; ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(ex, ey, 16, 0, 2 * Math.PI); ctx.stroke();
      seg(ex - 26, ey, ex - 8, ey); seg(ex + 8, ey, ex + 26, ey); seg(ex, ey - 26, ex, ey - 8); seg(ex, ey + 8, ex, ey + 26);
    }
    if (!inside) {
      const label = `estimate off screen: ${cur.err.toFixed(1)} m away`;
      ctx.font = `bold 24px ${FONT}`;
      const half = ctx.measureText(label).width / 2 + 14;
      const tx = Math.min(Math.max(ex, x0 + half + 6), x0 + pw - half - 6), ty = Math.min(Math.max(ey + (ey < y0 + ph / 2 ? 58 : -40), y0 + 40), y0 + ph - 20);
      ctx.fillStyle = 'rgba(255,255,255,0.92)'; ctx.fillRect(tx - half, ty - 30, 2 * half, 42);
      text(label, tx, ty, 24, INK, 'bold', 'center');
    }
  }
  ctx.restore();
  ctx.strokeStyle = INK; ctx.lineWidth = 2; ctx.strokeRect(x0, y0, pw, ph);
  // Scale bar: 1 m.
  const bx = x0 + 18, by = y0 + ph - 18;
  ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fillRect(bx - 8, by - 34, scale + 60, 44);
  ctx.strokeStyle = INK; ctx.lineWidth = 3; seg(bx, by, bx + scale, by); seg(bx, by - 7, bx, by + 1); seg(bx + scale, by - 7, bx + scale, by + 1);
  text('1 m', bx + scale + 10, by + 2, 20, INK);
}

function drawChart(t, x0, y0, w, h) {
  text('error over this clip', x0, y0 - 14, 22, INK2);
  ctx.strokeStyle = LINE; ctx.lineWidth = 1;
  for (const m of [1, 2, 3]) { const y = y0 + h - (m / CHART_MAX) * h; seg(x0, y, x0 + w, y); text(`${m} m`, x0 + w + 8, y + 7, 18, INK3); }
  ctx.strokeStyle = INK; seg(x0, y0 + h, x0 + w, y0 + h);
  const X = (tt) => x0 + ((tt - from) / (to - from)) * w;
  const Y = (e) => y0 + h - (Math.min(e, CHART_MAX) / CHART_MAX) * h;
  sides.forEach((s, k) => {
    ctx.strokeStyle = k === 0 ? INK2 : INK; ctx.lineWidth = k === 0 ? 3 : 4;
    ctx.setLineDash(k === 0 ? [10, 8] : []);
    ctx.beginPath();
    let first = true, top = null;
    for (let tt = from; tt <= t; tt += 10) {
      const p = s.track.get(tt); if (!p) continue;
      first ? ctx.moveTo(X(tt), Y(p.err)) : ctx.lineTo(X(tt), Y(p.err)); first = false;
      if (p.err > CHART_MAX && (!top || p.err > top.e)) top = { tt, e: p.err };
    }
    ctx.stroke(); ctx.setLineDash([]);
    if (top) text(`↑ ${top.e.toFixed(1)} m`, X(top.tt) + 8, y0 + 18, 20, INK, 'bold');
    const lx = x0 + w - 520 + k * 270;
    ctx.strokeStyle = k === 0 ? INK2 : INK; ctx.lineWidth = k === 0 ? 3 : 4; ctx.setLineDash(k === 0 ? [10, 8] : []);
    seg(lx, y0 - 22, lx + 40, y0 - 22); ctx.setLineDash([]);
    text(s.short ?? s.label.split(':')[0], lx + 50, y0 - 14, 22, INK);
  });
  ctx.strokeStyle = INK3; ctx.lineWidth = 1.5; seg(X(t), y0, X(t), y0 + h);
}

function drawLegend(x, y) {
  let cx = x;
  const item = (draw, label) => { draw(cx + 12, y - 8); cx += 32; text(label, cx, y, 21, INK2); cx += ctx.measureText(label).width + 30; };
  item((a, b) => { ctx.fillStyle = INK; ctx.beginPath(); ctx.arc(a, b, 10, 0, 2 * Math.PI); ctx.fill(); }, 'real ball');
  item((a, b) => { ctx.strokeStyle = '#d4d4d4'; ctx.lineWidth = 7; ctx.lineCap = 'round'; seg(a - 12, b, a + 12, b); }, 'its path');
  item((a, b) => { ctx.strokeStyle = INK; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(a, b, 9, 0, 2 * Math.PI); ctx.stroke(); }, 'robot’s guess');
  item((a, b) => { ctx.strokeStyle = INK; ctx.globalAlpha = 0.55; ctx.lineWidth = 2.5; seg(a - 12, b, a + 12, b); ctx.globalAlpha = 1; }, 'guess’s path');
  item((a, b) => { ctx.strokeStyle = INK; ctx.lineWidth = 2.5; ctx.strokeRect(a - 7, b - 7, 14, 14); }, isSim ? 'GPU answer (late)' : 'GPU answer (~200 ms late)');
  item((a, b) => { ctx.fillStyle = '#777'; ctx.beginPath(); ctx.arc(a, b, 5, 0, 2 * Math.PI); ctx.fill(); }, 'local camera');
  if (isSim) return;
  item((a, b) => { ctx.fillStyle = '#3a3a3a'; ctx.fillRect(a - 8, b - 8, 16, 16); }, 'fools local camera');
  item((a, b) => { ctx.fillStyle = '#e2e2e2'; ctx.strokeStyle = '#b5b5b5'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(a, b, 9, 0, 2 * Math.PI); ctx.fill(); ctx.stroke(); }, 'fools GPU');
}

// --- helpers ------------------------------------------------------------------
function text(s, x, y, size, color, weight = '', align = 'left') {
  ctx.font = `${weight} ${size}px ${FONT}`; ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(s, x, y);
}
function seg(a, b, c, d) { ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(c, d); ctx.stroke(); }
function fmtErr(e) { return e >= 10 ? `${e.toFixed(1)} m` : e >= 1 ? `${e.toFixed(2)} m` : `${Math.round(e * 100)} cm`; }
/** The point where the ray from (ax, ay) toward (bx, by) leaves the box. */
function clampToBox(ax, ay, bx, by, l, t, r, b) {
  let s = 1;
  const dx = bx - ax, dy = by - ay;
  if (dx > 0) s = Math.min(s, (r - ax) / dx); if (dx < 0) s = Math.min(s, (l - ax) / dx);
  if (dy > 0) s = Math.min(s, (b - ay) / dy); if (dy < 0) s = Math.min(s, (t - ay) / dy);
  return [ax + dx * Math.max(0, s), ay + dy * Math.max(0, s)];
}

window.clip = { frameCount, drawFrame, png: () => canvas.toDataURL('image/png') };
window.clipReady = true;
