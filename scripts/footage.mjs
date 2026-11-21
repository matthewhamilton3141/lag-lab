// Real footage as the camera. Takes a video of one moving object and turns it into a
// Lag Lab recording (src/sim/recording.js), with the real GPU detector as the late camera.
//
//   node scripts/footage.mjs extract <name>   video -> frames (det/: 640 px colour PNGs for the detector, view/: JPEGs for clips)
//   node scripts/footage.mjs detect  <name>   every frame through the GPU, no clock -> dets.json (offline, for the reference)
//   node scripts/footage.mjs ref     <name>   dets.json -> ref.json, the reference track ("truth")
//   node scripts/footage.mjs live    <name> [runs]   play the footage in real time against the GPU -> data/recordings/footage/
//   node scripts/footage.mjs all     <name>   the four steps in order
//
// Each footage lives in data/footage/<name>/ with a footage.json:
//   { "source": "source-1080.mp4",      video file in that folder
//     "query": "a soccer ball",          what the GPU detector is asked for
//     "objectWidthM": 0.22,              the object's real width; sets the scale (meters per pixel) at the object
//     "noun": "ball", "credit": "...",
//     "slowEvery": 2 }                   send every Nth frame to the GPU in the live run
//
// Time base: frames are treated as exactly 40 ms apart (25 fps), so every frame sits on a
// world tick (10 ms). A 23.976 fps source therefore plays 4% fast, a 30 fps one is
// resampled by ffmpeg. meta.footage.fps records the source rate.
//
// What "truth" means here: nobody measured where the object really was. The reference
// track is the same GPU detector run offline on EVERY frame with no time pressure,
// joined into one track by a smoothness-aware search (so a one-frame jump to a
// look-alike is not followed) and checked by eye (scripts/footage.mjs ref writes a
// contact sheet). The live run sees only every Nth frame, and sees it late.
//
// Needs ffmpeg, and the detector reachable at http://localhost:8765 (ssh tunnel, see remote/README.md).

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, TICK_MS } from '../src/contracts.js';
import { RECORDING_FORMAT, RECORDING_VERSION } from '../src/sim/recording.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FRAME_MS = 40;            // see "Time base" above
const DET_W = 640;              // width of the frame the detectors see
const VIEW_W = 1280;            // width of the frames kept for drawing clips
const URL_BASE = process.env.LAG_LAB_URL ?? DEFAULTS.live.url;

const dirOf = (name) => join(ROOT, 'data', 'footage', name);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const pad = (i) => String(i).padStart(5, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load(name) {
  const dir = dirOf(name);
  if (!existsSync(join(dir, 'footage.json'))) throw new Error(`no ${join(dir, 'footage.json')}`);
  const cfg = { slowEvery: 2, noun: 'object', ...readJson(join(dir, 'footage.json')) };
  const frames = existsSync(join(dir, 'det')) ? readdirSync(join(dir, 'det')).filter((f) => f.endsWith('.png')).length : 0;
  return { dir, cfg, frames };
}

// ------------------------------------------------------------------ extract
function extract(name) {
  const { dir, cfg } = load(name);
  const src = join(dir, cfg.source);
  const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'csv=p=0', src]).toString().trim().split(',');
  const [w, h] = probe.map(Number);
  const [num, den] = probe[2].split('/').map(Number);
  const fps = num / (den || 1);
  // Up to 26 fps the frames are used one for one (played at 25 fps); faster sources are resampled.
  const fpsFilter = fps > 26 ? 'fps=25,' : '';
  const cut = [...(cfg.from != null ? ['-ss', String(cfg.from)] : []), ...(cfg.to != null ? ['-to', String(cfg.to)] : [])];
  const detH = Math.round((DET_W * h) / w / 2) * 2, viewH = Math.round((VIEW_W * h) / w / 2) * 2;
  for (const d of ['det', 'view']) { rmSync(join(dir, d), { recursive: true, force: true }); mkdirSync(join(dir, d)); }
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...cut, '-i', src, '-vf', `${fpsFilter}scale=${DET_W}:${detH}:flags=area,format=rgb24`, '-start_number', '0', join(dir, 'det', '%05d.png')]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...cut, '-i', src, '-vf', `${fpsFilter}scale=${VIEW_W}:${viewH}:flags=lanczos`, '-q:v', '3', '-start_number', '0', join(dir, 'view', '%05d.jpg')]);
  const n = readdirSync(join(dir, 'det')).length;
  writeJson(join(dir, 'frames.json'), { frames: n, frameMs: FRAME_MS, sourceFps: fps, sourceW: w, sourceH: h, detW: DET_W, detH, viewW: VIEW_W, viewH });
  console.log(`${name}: ${n} frames (${fps.toFixed(3)} fps source, ${w}x${h}) -> det ${DET_W}x${detH}, view ${VIEW_W}x${viewH}`);
}

// ------------------------------------------------------------------ the detector
async function detectOne(png, id, t, query) {
  const t0 = performance.now();
  const res = await fetch(`${URL_BASE}/detect?id=${id}&t=${t}&q=${encodeURIComponent(query)}`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png, signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`detector answered ${res.status}`);
  const j = await res.json();
  return { ...j, rttMs: performance.now() - t0 };
}

async function health() {
  try { return await (await fetch(`${URL_BASE}/health`, { signal: AbortSignal.timeout(3000) })).json(); }
  catch (err) { throw new Error(`detector not reachable at ${URL_BASE} (${err.message}). Open the tunnel: ssh -N -L 8765:localhost:8765 ubuntu@<box>`); }
}

// ------------------------------------------------------------------ detect (offline, every frame)
async function detect(name) {
  const { dir, cfg, frames } = load(name);
  const h = await health();
  const out = [];
  const rtt = [];
  for (let k = 0; k < frames; k++) {
    const r = await detectOne(readFileSync(join(dir, 'det', `${pad(k)}.png`)), k, k * FRAME_MS, cfg.query);
    out.push((r.dets ?? []).map((d) => [d.cx, d.cy, d.w, d.h, d.score]));
    rtt.push(r.rttMs);
    if (k % 25 === 0) process.stdout.write(`\rdetect ${k + 1}/${frames}`);
  }
  rtt.sort((a, b) => a - b);
  writeJson(join(dir, 'dets.json'), { model: h.model, query: cfg.query, frames: out });
  console.log(`\rdetect: ${frames} frames, ${h.model}, round trip p50 ${rtt[rtt.length >> 1].toFixed(0)} ms p95 ${rtt[Math.floor(rtt.length * 0.95)].toFixed(0)} ms`);
}

// ------------------------------------------------------------------ ref (the reference track)
/**
 * One track through the per-frame candidates. Dynamic programming (Viterbi): each frame
 * picks one candidate or "not seen"; the cost prefers high scores and small jumps
 * between consecutive picks, and a jump of more than 2 * jumpPx per frame is not allowed
 * at all, so a look-alike elsewhere in the frame is never followed. Gaps (the object left the frame, or is hidden) are filled by linear
 * interpolation and flagged as not seen: there is no truth there, and nothing is scored there.
 */
function buildRef(dets, { minScore = 0.2, jumpPx = 60, missCost = 3, minSizePx = 0, maxSizePx = 200 } = {}) {
  const n = dets.length;
  const cand = dets.map((f) => f.filter((d) => d[4] >= minScore && Math.max(d[2], d[3]) >= minSizePx && d[2] <= maxSizePx && d[3] <= maxSizePx));
  // State per frame: index of a candidate, or -1 (missing). For a miss we carry the last seen position.
  let prev = [{ cost: 0, pos: null, gap: 0, path: null, pick: -1 }];
  const layers = [];
  for (let k = 0; k < n; k++) {
    const cur = [];
    const opts = [...cand[k].map((d, i) => ({ i, d })), { i: -1, d: null }];
    for (const o of opts) {
      let best = null;
      for (const p of prev) {
        let c = p.cost;
        if (o.d) {
          c += -Math.log(o.d[4]);
          if (p.pos) {
            const allowed = jumpPx * (p.gap + 1);
            const dist = Math.hypot(o.d[0] - p.pos[0], o.d[1] - p.pos[1]);
            if (dist > 2 * allowed) continue; // too far to be the same object: never switch to a look-alike
            c += (dist / allowed) ** 2;
          }
        } else c += missCost;
        if (!best || c < best.cost) best = { cost: c, pos: o.d ? [o.d[0], o.d[1]] : p.pos, gap: o.d ? 0 : p.gap + 1, from: p, pick: o.i };
      }
      if (best) cur.push(best);
    }
    layers.push(cur);
    prev = cur;
  }
  let node = prev.reduce((a, b) => (a.cost <= b.cost ? a : b));
  const picks = new Array(n);
  for (let k = n - 1; k >= 0; k--) { picks[k] = node.pick; node = node.from; }
  const track = picks.map((i, k) => (i >= 0 ? { x: cand[k][i][0], y: cand[k][i][1], w: cand[k][i][2], h: cand[k][i][3], score: cand[k][i][4], seen: true } : null));
  // Fill gaps.
  for (let k = 0; k < n; k++) {
    if (track[k]) continue;
    let a = k - 1, b = k + 1;
    while (a >= 0 && !track[a]?.seen) a--;
    while (b < n && !track[b]?.seen) b++;
    const A = track[a], B = track[b];
    if (A && B) { const u = (k - a) / (b - a); track[k] = { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u, w: A.w + (B.w - A.w) * u, h: A.h + (B.h - A.h) * u, score: 0, seen: false }; }
    else { const E = A ?? B; track[k] = { ...E, score: 0, seen: false }; }
  }
  return track;
}

function ref(name) {
  const { dir, cfg } = load(name);
  const { frames: dets } = readJson(join(dir, 'dets.json'));
  const fr = readJson(join(dir, 'frames.json'));
  const track = buildRef(dets, cfg.ref ?? {});
  const widths = track.filter((p) => p.seen).map((p) => Math.max(p.w, p.h)).sort((a, b) => a - b);
  const widthPx = widths[widths.length >> 1];
  const pxPerM = widthPx / cfg.objectWidthM;
  const seen = track.filter((p) => p.seen).length;
  // Speeds, for the physical speed limit and the report.
  const sp = [];
  for (let k = 1; k < track.length; k++) sp.push(Math.hypot(track[k].x - track[k - 1].x, track[k].y - track[k - 1].y) / pxPerM / (FRAME_MS / 1000));
  const sorted = [...sp].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const r2 = (v) => Math.round(v * 100) / 100;
  writeJson(join(dir, 'ref.json'), {
    query: cfg.query, frameMs: FRAME_MS, detW: fr.detW, detH: fr.detH, pxPerM: r2(pxPerM), widthPx: r2(widthPx),
    seen, frames: track.length, speedMps: { p50: r2(q(0.5)), p95: r2(q(0.95)), max: r2(q(1)) },
    track: track.map((p) => [r2(p.x), r2(p.y), r2(p.w), r2(p.h), p.seen ? r2(p.score) : 0]),
  });
  console.log(`ref: seen in ${seen}/${track.length} frames; ${cfg.noun} is ${widthPx.toFixed(1)} px wide at ${fr.detW} px -> ${pxPerM.toFixed(1)} px per m, frame is ${(fr.detW / pxPerM).toFixed(2)} x ${(fr.detH / pxPerM).toFixed(2)} m at the ${cfg.noun}`);
  console.log(`     speed p50 ${q(0.5).toFixed(1)}  p95 ${q(0.95).toFixed(1)}  max ${q(1).toFixed(1)} m/s`);
  sheet(dir, track, fr);
}

/** Contact sheet with the reference track drawn on, to check it by eye: ref-sheet.jpg. */
function sheet(dir, track, fr) {
  const step = Math.max(1, Math.ceil(track.length / 48));
  const tmp = join(dir, 'sheet-tmp');
  rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp);
  const s = fr.viewW / fr.detW;
  let i = 0;
  for (let k = 0; k < track.length; k += step) {
    const p = track[k];
    const bw = Math.round(p.w * s) + 8, bh = Math.round(p.h * s) + 8;
    const x = Math.max(0, Math.round(p.x * s - bw / 2)), y = Math.max(0, Math.round(p.y * s - bh / 2));
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(dir, 'view', `${pad(k)}.jpg`), '-vf',
      `drawbox=x=${x}:y=${y}:w=${bw}:h=${bh}:color=${p[4] === 0 || !p.seen ? 'red' : 'yellow'}:t=4,scale=320:-1`, join(tmp, `${pad(i++)}.jpg`)]);
  }
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '1', '-i', join(tmp, '%05d.jpg'), '-vf', `tile=8x${Math.ceil(i / 8)}`, '-frames:v', '1', join(dir, 'ref-sheet.jpg')]);
  rmSync(tmp, { recursive: true, force: true });
  console.log(`     check it by eye: ${join(dir, 'ref-sheet.jpg')} (every ${step}th frame; red = filled in, not seen)`);
}

// ------------------------------------------------------------------ live (real time against the GPU)
/**
 * Play the footage on the wall clock, one frame every 40 ms. Every `slowEvery`-th frame
 * is posted to the GPU the moment it is "captured"; its answer is stamped with the
 * tick on which it really came back. Nothing is simulated: the lateness in the
 * recording is the lateness that happened.
 */
async function live(name, run) {
  const { dir, cfg, frames } = load(name);
  const R = readJson(join(dir, 'ref.json'));
  const h = await health();
  const L = { ...DEFAULTS.live, ...(cfg.live ?? {}) };
  const pngs = Array.from({ length: frames }, (_, k) => readFileSync(join(dir, 'det', `${pad(k)}.png`)));
  for (let i = 0; i < 5; i++) await detectOne(pngs[0], -1, 0, cfg.query); // warm the connection and the text cache
  const m = (px) => Math.round((px / R.pxPerM) * 1e4) / 1e4;

  const measurements = [];
  const lat = [];
  let sent = 0, dropped = 0, misses = 0, errors = 0, inFlight = 0;
  const pending = [];
  const t0 = performance.now();
  const now = () => performance.now() - t0;
  for (let k = 0; k < frames; k++) {
    const tCapture = k * FRAME_MS;
    const wait = tCapture - now();
    if (wait > 0) await sleep(wait);
    if (k % cfg.slowEvery !== 0) continue;
    if (inFlight >= L.maxInFlight) { dropped++; continue; }
    inFlight++; sent++;
    pending.push(detectOne(pngs[k], k, tCapture, cfg.query).then((r) => {
      // Delivered on the first world tick after the answer is back, like world.inject().
      const tArrive = (Math.floor(now() / TICK_MS) + 1) * TICK_MS;
      const dets = r.dets ?? [];
      if (!dets.length || dets[0].score < L.minScore) { misses++; return; }
      const rec = { sensor: 'slow', tCapture, tArrive, x: m(dets[0].cx), y: m(dets[0].cy), sigma: cfg.remoteSigmaM ?? L.remoteSigmaM };
      const alts = dets.slice(1).filter((d) => d.score >= L.altMinScore).slice(0, L.maxAlts).map((d) => ({ x: m(d.cx), y: m(d.cy), score: d.score }));
      if (alts.length) rec.alts = alts;
      measurements.push(rec);
      lat.push(tArrive - tCapture);
    }, () => { errors++; }).finally(() => { inFlight--; }));
  }
  await Promise.all(pending);
  measurements.sort((a, b) => a.tArrive - b.tArrive || a.tCapture - b.tCapture);
  measurements.forEach((r, i) => { r.id = i + 1; });

  // Truth on every tick: the reference track, linear between frames.
  const lastT = Math.max((frames - 1) * FRAME_MS, ...measurements.map((r) => r.tArrive));
  const truth = [];
  for (let t = 0; t <= lastT; t += TICK_MS) {
    const f = Math.min(t / FRAME_MS, frames - 1), a = Math.floor(f), b = Math.min(a + 1, frames - 1), u = f - a;
    truth.push([t, m(R.track[a][0] + (R.track[b][0] - R.track[a][0]) * u), m(R.track[a][1] + (R.track[b][1] - R.track[a][1]) * u)]);
  }
  // Stretches where the reference never saw the object: [[fromMs, toMs], ...], not scored.
  const unseen = [];
  R.track.forEach((p, k) => {
    if (p[4] > 0) return;
    const last = unseen[unseen.length - 1];
    if (last && last[1] === (k - 1) * FRAME_MS) last[1] = k * FRAME_MS; else unseen.push([k * FRAME_MS, k * FRAME_MS]);
  });
  lat.sort((a, b) => a - b);
  const fr = readJson(join(dir, 'frames.json'));
  const configPatch = {
    world: { width: m(R.detW), height: m(R.detH) },
    sensors: { fast: { enabled: false }, slow: { source: 'live', rateHz: 1000 / (FRAME_MS * cfg.slowEvery) } },
    ...(cfg.configPatch ?? {}),
  };
  const recording = {
    format: RECORDING_FORMAT, version: RECORDING_VERSION,
    meta: {
      durationMs: lastT, tickMs: TICK_MS, date: new Date().toISOString(), url: URL_BASE, model: h.model, query: cfg.query,
      footage: { name, credit: cfg.credit ?? null, noun: cfg.noun, frames, frameMs: FRAME_MS, sourceFps: fr.sourceFps, pxPerM: R.pxPerM, detW: R.detW, detH: R.detH, objectWidthM: cfg.objectWidthM, unseen },
      truth: 'reference track: the same detector run offline on every frame, joined into one track (scripts/footage.mjs)',
      remote: { sent, received: measurements.length, dropped, misses, errors, latencyMs: { p50: lat[lat.length >> 1] ?? null, p95: lat[Math.floor(lat.length * 0.95)] ?? null, max: lat[lat.length - 1] ?? null } },
      configPatch,
    },
    truth, measurements,
  };
  const outDir = join(ROOT, 'data', 'recordings', 'footage');
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${name}-s${run}.json`);
  writeFileSync(out, JSON.stringify(recording));
  console.log(`live run ${run}: sent ${sent}, answers ${measurements.length}, misses ${misses}, dropped ${dropped}, errors ${errors}; lateness p50 ${recording.meta.remote.latencyMs.p50} ms, max ${recording.meta.remote.latencyMs.max} ms -> ${out}`);
}

function writeJson(p, v) { writeFileSync(p, JSON.stringify(v)); }

const [cmd, name, arg] = process.argv.slice(2);
const steps = {
  extract: () => extract(name),
  detect: () => detect(name),
  ref: () => ref(name),
  live: async () => { for (let i = 1; i <= Number(arg ?? 1); i++) await live(name, i); },
  all: async () => { extract(name); await detect(name); ref(name); await live(name, 1); },
};
if (!steps[cmd] || !name) { console.error('usage: node scripts/footage.mjs <extract|detect|ref|live|all> <name> [runs]'); process.exit(1); }
try { await steps[cmd](); } catch (err) { console.error(err.message); process.exit(1); }
