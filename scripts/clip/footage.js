// Split-screen clip on real footage. Both halves show the same video frames; each half
// draws where one estimator believes the object is right now (its "digital twin") on
// top of them. The readings are a real run of the footage against the GPU detector
// (scripts/footage.mjs), replayed here: both halves get exactly the same late answers.
//
// Like clip.js, nothing runs on its own clock: drawFrame(i) is a pure function of i, so
// scripts/make-clip.mjs can step it frame by frame.
//
// URL params: rec, from, to, speed, title, sub, a, b (as in clip.js).
//
// The twin is drawn as a ghost: the object's own pixels, lifted from the current frame
// and painted where the estimator thinks the object is. When the estimate is right the
// ghost lands on the object and only the brackets show; when it is wrong there are
// visibly two of them.

import { createEstimator } from '../../src/sim/estimators/index.js';
import { recordingMeasurements, replayConfig } from '../../src/sim/replay.js';

const W = 1920, H = 1080, FPS = 30;
const FONT = '"Helvetica Neue", Helvetica, Arial, sans-serif';
const INK = '#111', INK2 = '#666', INK3 = '#aaa', LINE = '#ececec', BG = '#fff';
const TWIN = '#ffd60a';

const q = new URLSearchParams(location.search);
const recPath = q.get('rec');
const from = Number(q.get('from')), to = Number(q.get('to'));
const speed = Number(q.get('speed') ?? 1);
const title = q.get('title') ?? '', sub = q.get('sub') ?? '';
const sides = [JSON.parse(q.get('a')), JSON.parse(q.get('b'))];

const canvas = document.getElementById('c');
canvas.width = W; canvas.height = H;
const ctx = canvas.getContext('2d');

const rec = await (await fetch('/' + recPath)).json();
const F = rec.meta.footage;
const dir = `/data/footage/${F.name}`;
const ref = await (await fetch(`${dir}/ref.json`)).json();
const info = await (await fetch(`${dir}/frames.json`)).json();
const frameMs = F.frameMs, ppm = F.pxPerM;       // ppm: detector-frame pixels per meter
const truthByT = new Map(rec.truth.map(([t, x, y]) => [t, { x, y }]));
const ms = recordingMeasurements(rec);
const unseen = F.unseen ?? [];
const isSeen = (t) => !unseen.some(([a, b]) => t >= a && t <= b);

// Replay each side over the whole recording (the filter needs its history).
for (const s of sides) {
  const config = replayConfig(rec, s.patch ?? {});
  const est = createEstimator(s.id, () => config);
  s.track = new Map();
  let next = 0;
  for (const [t, x, y] of rec.truth) {
    while (next < ms.length && ms[next].tArrive <= t) est.onMeasurement(ms[next++], t);
    if (t > to + 50) break;
    const e = est.estimate(t);
    s.track.set(t, e ? { x: e.x, y: e.y, err: Math.hypot(e.x - x, e.y - y) } : null);
  }
  s.peak = 0;
}
const chartMax = Number(q.get('max') ?? niceMax(Math.max(...sides.flatMap((s) => [...s.track].filter(([t]) => t >= from && t <= to).map(([, p]) => p?.err ?? 0)))));

// The video frames of the window.
const kFrom = Math.floor(from / frameMs), kTo = Math.min(F.frames - 1, Math.ceil(to / frameMs));
const images = new Map();
await Promise.all(Array.from({ length: kTo - kFrom + 1 }, (_, i) => new Promise((res, rej) => {
  const k = kFrom + i, im = new Image();
  im.onload = () => { images.set(k, im); res(); };
  im.onerror = () => rej(new Error(`missing frame ${k}`));
  im.src = `${dir}/view/${String(k).padStart(5, '0')}.jpg`;
})));

const frameCount = Math.floor(((to - from) / speed) * FPS / 1000) + 1;
/** Output frame i shows video frame k; everything drawn on it is taken at that frame's own time. */
const frameAt = (i) => Math.min(kTo, Math.floor((from + (i * 1000 * speed) / FPS) / frameMs));

const PW = 920, PH = Math.round((PW * info.viewH) / info.viewW), X0 = 30, GAP = 20, Y0 = 200;

function drawFrame(i) {
  const k = frameAt(i), t = k * frameMs;
  ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  text(title, X0, 84, 50, INK, 'bold');
  text(sub, X0, 130, 25, INK2);
  text(`${(t / 1000).toFixed(2)} s${speed !== 1 ? `   ·   ${speed}× speed` : ''}`, W - X0, 84, 26, INK2, '', 'right');

  sides.forEach((s, n) => {
    const x0 = X0 + n * (PW + GAP);
    text(s.label, x0, Y0 - 16, 30, INK, 'bold');
    drawPanel(s, k, t, x0, Y0);
    const cur = s.track.get(t);
    if (i === 0) s.peak = 0;
    if (cur && isSeen(t)) s.peak = Math.max(s.peak, cur.err);
    text(cur ? `twin is ${fmtErr(cur.err)} off` : 'no twin yet', x0, Y0 + PH + 54, 40, INK, 'bold');
    text(`worst so far ${fmtErr(s.peak)}`, x0 + PW, Y0 + PH + 54, 26, INK2, '', 'right');
  });
  drawChart(t, X0, Y0 + PH + 132, W - 2 * X0 - 60, H - (Y0 + PH + 132) - 76);
  drawLegend(X0, H - 24);
  if (F.credit) text(F.credit, W - X0, H - 24, 18, INK3, '', 'right');
}

function drawPanel(s, k, t, x0, y0) {
  const im = images.get(k);
  const sv = PW / info.detW;                       // detector-frame pixels -> panel pixels
  const P = (xm, ym) => [x0 + xm * ppm * sv, y0 + ym * ppm * sv];
  ctx.save();
  ctx.beginPath(); ctx.rect(x0, y0, PW, PH); ctx.clip();
  ctx.drawImage(im, x0, y0, PW, PH);

  // GPU answers that arrived in the last 400 ms: where the object WAS when the photo was taken.
  for (const m of ms) {
    const age = t - m.tArrive;
    if (age < 0 || age >= 400) continue;
    const [mx, my] = P(m.x, m.y);
    ctx.globalAlpha = 1 - age / 400;
    ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.strokeRect(mx - 8, my - 8, 16, 16);
    ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.strokeRect(mx - 8, my - 8, 16, 16);
  }
  ctx.globalAlpha = 1;

  const cur = s.track.get(t), box = ref.track[k], truth = truthByT.get(t);
  if (cur && box && truth) {
    const [bx, by] = P(truth.x, truth.y);
    let [ex, ey] = P(cur.x, cur.y);
    const bw = box[2] * sv + 10, bh = box[3] * sv + 10;
    const off = Math.hypot(ex - bx, ey - by);
    // The ghost: the object's pixels from this frame, painted at the estimate.
    if (off > 3) {
      const r = info.viewW / info.detW;            // detector-frame pixels -> view-image pixels
      const sx = Math.max(0, (box[0] - box[2] / 2) * r - 5 * r / sv), sy = Math.max(0, (box[1] - box[3] / 2) * r - 5 * r / sv);
      const sw = Math.min(im.width - sx, bw * r / sv), sh = Math.min(im.height - sy, bh * r / sv);
      ctx.globalAlpha = 0.8;
      ctx.drawImage(im, sx, sy, sw, sh, ex - bw / 2, ey - bh / 2, sw * sv / r, sh * sv / r);
      ctx.globalAlpha = 1;
      ctx.fillStyle = 'rgba(255,214,10,0.16)'; ctx.fillRect(ex - bw / 2, ey - bh / 2, bw, bh);
    }
    if (off > Math.max(bw, bh) * 0.35) {            // tie the twin to the real one
      ctx.setLineDash([9, 7]);
      for (const [c, w] of [['rgba(0,0,0,0.6)', 5], [TWIN, 2.5]]) { ctx.strokeStyle = c; ctx.lineWidth = w; seg(bx, by, ex, ey); }
      ctx.setLineDash([]);
    }
    brackets(ex, ey, bw, bh);
    // Label, kept inside the panel.
    ctx.font = `bold 20px ${FONT}`;
    const label = 'twin', lw = ctx.measureText(label).width + 16;
    const lx = Math.min(Math.max(ex - bw / 2, x0 + 4), x0 + PW - lw - 4), ly = ey - bh / 2 - 30 < y0 + 4 ? ey + bh / 2 + 6 : ey - bh / 2 - 30;
    ctx.fillStyle = TWIN; ctx.fillRect(lx, ly, lw, 26);
    text(label, lx + 8, ly + 20, 20, INK, 'bold');
  }
  ctx.restore();
  ctx.strokeStyle = INK; ctx.lineWidth = 2; ctx.strokeRect(x0, y0, PW, PH);
}

/** Corner brackets around the twin, dark underlay so they read on any footage. */
function brackets(cx, cy, w, h) {
  const l = Math.min(w, h) * 0.3, x = cx - w / 2, y = cy - h / 2;
  for (const [c, lw] of [['rgba(0,0,0,0.75)', 8], [TWIN, 4]]) {
    ctx.strokeStyle = c; ctx.lineWidth = lw; ctx.lineCap = 'square';
    ctx.beginPath();
    ctx.moveTo(x, y + l); ctx.lineTo(x, y); ctx.lineTo(x + l, y);
    ctx.moveTo(x + w - l, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + l);
    ctx.moveTo(x + w, y + h - l); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - l, y + h);
    ctx.moveTo(x + l, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - l);
    ctx.stroke();
  }
  ctx.lineCap = 'butt';
}

function drawChart(t, x0, y0, w, h) {
  text('how far the twin is from the real ' + F.noun, x0, y0 - 14, 22, INK2);
  ctx.lineWidth = 1;
  const stepM = chartMax / 3;
  for (let n = 1; n <= 3; n++) {
    const y = y0 + h - (n / 3) * h;
    ctx.strokeStyle = LINE; seg(x0, y, x0 + w, y);
    text(fmtErr(n * stepM), x0 + w + 8, y + 7, 18, INK3);
  }
  ctx.strokeStyle = INK; seg(x0, y0 + h, x0 + w, y0 + h);
  const X = (tt) => x0 + ((tt - from) / (to - from)) * w;
  const Y = (e) => y0 + h - (Math.min(e, chartMax) / chartMax) * h;
  sides.forEach((s, n) => {
    ctx.strokeStyle = n === 0 ? INK2 : INK; ctx.lineWidth = n === 0 ? 3 : 4;
    ctx.setLineDash(n === 0 ? [10, 8] : []);
    ctx.beginPath();
    let first = true;
    for (let tt = Math.ceil(from / frameMs) * frameMs; tt <= t; tt += frameMs) {
      const p = s.track.get(tt); if (!p) continue;
      first ? ctx.moveTo(X(tt), Y(p.err)) : ctx.lineTo(X(tt), Y(p.err)); first = false;
    }
    ctx.stroke(); ctx.setLineDash([]);
    const lx = x0 + w - 520 + n * 270;
    ctx.strokeStyle = n === 0 ? INK2 : INK; ctx.lineWidth = n === 0 ? 3 : 4; ctx.setLineDash(n === 0 ? [10, 8] : []);
    seg(lx, y0 - 22, lx + 40, y0 - 22); ctx.setLineDash([]);
    text(s.short ?? s.label, lx + 50, y0 - 14, 22, INK);
  });
  ctx.strokeStyle = INK3; ctx.lineWidth = 1.5; seg(X(t), y0, X(t), y0 + h);
}

function drawLegend(x, y) {
  let cx = x;
  const item = (draw, label) => { draw(cx + 14, y - 8); cx += 36; text(label, cx, y, 21, INK2); cx += ctx.measureText(label).width + 34; };
  item((a, b) => { brackets(a, b, 24, 18); }, `twin: where the robot believes the ${F.noun} is right now`);
  item((a, b) => { ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.strokeRect(a - 7, b - 7, 14, 14); ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.strokeRect(a - 7, b - 7, 14, 14); },
    `GPU answer, about ${Math.round((rec.meta.remote?.latencyMs?.p50 ?? 240) / 10) * 10} ms old on arrival`);
}

// --- helpers ------------------------------------------------------------------
function text(s, x, y, size, color, weight = '', align = 'left') {
  ctx.font = `${weight} ${size}px ${FONT}`; ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(s, x, y); ctx.textAlign = 'left';
}
function seg(a, b, c, d) { ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(c, d); ctx.stroke(); }
function fmtErr(e) { return e >= 1 ? `${e.toFixed(2)} m` : `${Math.round(e * 100)} cm`; }
function niceMax(v) { for (const m of [0.3, 0.6, 0.9, 1.5, 3, 6]) if (v <= m) return m; return Math.ceil(v / 3) * 3; }

window.clip = { frameCount, drawFrame, png: () => canvas.toDataURL('image/png') };
window.clipReady = true;
