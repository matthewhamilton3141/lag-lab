// A stand-in for the GPU detector (remote/server.py) so the playground and the tests
// can run without the box. Same PROTOCOL as protocol.js: GET /health, POST /detect,
// CORS for localhost origins, id/t echoed, one frame at a time on the "GPU" with a
// queue, frames older than PROTOCOL.staleMs when the GPU frees up are skipped.
//
// It "detects" by decoding the PNG and picking the darkest round blob. Latency is
// configurable: --delay/--jitter is network-like time per request (half on the way in,
// half on the way out, not serialized), --infer is serialized "GPU" time per frame.
//
//   node scripts/mock-remote.mjs [--port 8766] [--delay 150] [--jitter 40] [--infer 20] [--seed 1]

import http from 'node:http';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, FRAME, SCENE } from '../src/live/protocol.js';
import { findBlobs } from '../src/live/localDetector.js';
import { makeRng } from '../src/sim/rng.js';

const MAX_BODY = 8 * 1024 * 1024;
const ORIGIN_OK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Decode an 8-bit grayscale, non-interlaced PNG (what src/live/png.js writes; all five
 * row filters are handled). Throws on anything else.
 * @returns {{width:number, height:number, data:Uint8Array}}
 */
export function decodeGrayPng(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 8 || sig.some((v, i) => b[i] !== v)) throw new Error('not a PNG');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 8, width = 0, height = 0;
  const idat = [];
  while (o + 8 <= b.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    const body = b.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(o + 8);
      height = dv.getUint32(o + 12);
      const depth = body[8], color = body[9], interlace = body[12];
      if (depth !== 8 || color !== 0 || interlace !== 0) throw new Error('only 8-bit gray, non-interlaced PNGs');
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  if (!width || !height || !idat.length) throw new Error('PNG has no IHDR or IDAT');
  const raw = inflateSync(Buffer.concat(idat.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
  const stride = width + 1;
  if (raw.length < stride * height) throw new Error('PNG data too short');
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * stride];
    const src = y * stride + 1, dst = y * width, up = dst - width;
    for (let x = 0; x < width; x++) {
      const v = raw[src + x];
      const a = x > 0 ? data[dst + x - 1] : 0;
      const c0 = y > 0 ? data[up + x] : 0;
      const c = x > 0 && y > 0 ? data[up + x - 1] : 0;
      let out;
      if (f === 0) out = v;
      else if (f === 1) out = v + a;
      else if (f === 2) out = v + c0;
      else if (f === 3) out = v + ((a + c0) >> 1);
      else if (f === 4) out = v + paeth(a, c0, c);
      else throw new Error(`bad PNG filter ${f}`);
      data[dst + x] = out & 255;
    }
  }
  return { width, height, data };
}

function roundness(c) {
  const knee = 0.68;
  return c < knee ? (0.1 * c) / knee : Math.min(1, 0.1 + (0.9 * (c - knee)) / 0.17);
}

function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * The mock "model": dark blobs about the ball's size, scored by roundness, best first.
 * The ball (compactness ~0.82) scores ~0.85; a square (~0.65) scores ~0.1, under
 * LIVE_DEFAULTS.minScore, so it is reported but never taken. A ball merged with a
 * square scores low too: an honest miss rather than a confident wrong answer.
 * Pixels in the given image.
 */
export function detectDarkestBall(img, { label = PROTOCOL.defaultQuery, threshold = 110 } = {}) {
  const ppm = FRAME.pxPerM * (img.width / FRAME.width);
  const ballArea = Math.PI * (SCENE.target.radiusM * ppm) ** 2;
  return findBlobs(img, threshold)
    .filter((b) => b.area >= 0.4 * ballArea && b.area <= 2.5 * ballArea)
    .map((b) => ({
      cx: b.cx, cy: b.cy, w: b.x1 - b.x0, h: b.y1 - b.y0,
      score: Math.round(roundness(b.compact) * 1000) / 1000,
      label,
    }))
    .filter((d) => d.score > 0.02)
    .sort((a, b) => b.score - a.score);
}

/**
 * Start the mock server.
 * @param {{port?:number, host?:string, delayMs?:number, jitterMs?:number, inferMs?:number,
 *          staleMs?:number, seed?:number, log?:(s:string)=>void}} [opts]
 * @returns {Promise<{server:http.Server, port:number, url:string, close:() => Promise<void>, counts:object}>}
 */
export function startMockRemote({
  port = 8766, host = '127.0.0.1', delayMs = 0, jitterMs = 0, inferMs = 15,
  staleMs = PROTOCOL.staleMs, seed = 1, log = () => {},
} = {}) {
  const rng = makeRng(seed);
  const counts = { health: 0, detect: 0, skipped: 0, errors: 0 };
  let gpu = Promise.resolve();         // one frame at a time
  const sockets = new Set();

  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
  const netDelay = () => Math.max(0, delayMs + jitterMs * rng.normal());

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && ORIGIN_OK.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj) => {
      if (res.writableEnded) return;
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type',
          'Access-Control-Max-Age': '600',
        });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        counts.health++;
        return send(200, { ok: true, model: 'mock-darkest-blob', device: 'cpu', dtype: 'uint8', query: PROTOCOL.defaultQuery });
      }
      if (req.method === 'POST' && url.pathname === '/detect') {
        counts.detect++;
        const tRecv = performance.now();
        const body = await readBody(req);
        const idRaw = url.searchParams.get('id'), tRaw = url.searchParams.get('t');
        const id = numOr(idRaw), t = numOr(tRaw);
        const q = url.searchParams.get('q') || PROTOCOL.defaultQuery;
        const d = netDelay();
        await sleep(d / 2);                       // uplink
        const tEnq = performance.now();
        const job = gpu.then(async () => {
          const tStart = performance.now();
          if (tStart - tRecv > staleMs) return { id, t, skipped: 'stale', dets: [], queueMs: tStart - tEnq };
          const img = decodeGrayPng(body);
          const dets = detectDarkestBall(img, { label: q });
          const spent = performance.now() - tStart;
          await sleep(inferMs - spent);
          return { id, t, model: 'mock-darkest-blob', inferMs: round1(performance.now() - tStart), queueMs: round1(tStart - tEnq), dets };
        });
        gpu = job.catch(() => {});
        let out;
        try { out = await job; } catch (err) {
          counts.errors++;
          await sleep(d / 2);
          return send(400, { id, t, error: err.message });
        }
        if (out.skipped) counts.skipped++;
        await sleep(d / 2);                       // downlink
        log(`detect id=${id} t=${t} ${out.skipped ?? `${out.dets.length} dets`} rtt-ish ${round1(performance.now() - tRecv)} ms`);
        return send(200, out);
      }
      send(404, { error: 'not found' });
    } catch (err) {
      counts.errors++;
      send(err.status ?? 500, { error: err.message });
    }
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const p = server.address().port;
      resolve({
        server, port: p, url: `http://${host}:${p}`, counts,
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
      });
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { const e = new Error('body too large'); e.status = 413; reject(e); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function numOr(v) {
  const n = Number(v);
  return v !== null && v !== '' && Number.isFinite(n) ? n : v;
}

const round1 = (v) => Math.round(v * 10) / 10;

// ------------------------------------------------------------------- CLI
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] !== undefined ? Number(process.argv[i + 1]) : def;
  };
  const verbose = process.argv.includes('--verbose');
  const opts = {
    port: arg('port', 8766), delayMs: arg('delay', 0), jitterMs: arg('jitter', 0),
    inferMs: arg('infer', 15), seed: arg('seed', 1), log: verbose ? (s) => console.log(s) : () => {},
  };
  const m = await startMockRemote(opts);
  console.log(`mock remote on ${m.url}  (pid ${process.pid}, delay ${opts.delayMs} ± ${opts.jitterMs} ms, infer ${opts.inferMs} ms)`);
  const quit = () => m.close().then(() => process.exit(0));
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}
