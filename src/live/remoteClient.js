// HTTP client for the remote detector (PROTOCOL in protocol.js). It posts frames,
// keeps at most maxInFlight requests open (extra frames are dropped and counted),
// turns the best detection into meters (plus the runners-up, as `alts`) and keeps
// latency stats. It never throws and its promises never reject: every failure is a
// counted result.

import { FRAME, PROTOCOL, LIVE_DEFAULTS } from './protocol.js';
import { DEFAULTS } from '../contracts.js';

// LIVE_DEFAULTS (protocol.js) predates alts, so altMinScore/maxAlts come from the
// contract's DEFAULTS.live underneath it.
const BASE = { ...LIVE_DEFAULTS, altMinScore: DEFAULTS.live.altMinScore, maxAlts: DEFAULTS.live.maxAlts };

const WINDOW = 300; // samples kept for percentiles

/**
 * @param {object} [opts]
 * @param {() => object} [opts.getConfig]   returns the live config ({url, query, minScore, maxInFlight}),
 *   read on every call so URL/query/limits can change live. Defaults to LIVE_DEFAULTS.
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.nowMs]       wall clock in ms
 * @param {number} [opts.timeoutMs]         a request open this long is aborted and counted as an error
 */
export function createRemoteClient({
  getConfig = () => LIVE_DEFAULTS,
  fetchImpl = globalThis.fetch,
  nowMs = () => performance.now(),
  timeoutMs = 5000,
} = {}) {
  const cfg = () => ({ ...BASE, ...(getConfig() ?? {}) });
  let sent = 0, received = 0, dropped = 0, skipped = 0, misses = 0, errors = 0, inFlight = 0;
  let withAlts = 0; // answers whose best det came with at least one alt
  let model = null, lastError = null;
  const rtt = [], infer = [], queue = [], encode = [];
  let lastRtt = null, lastInfer = null, lastBytes = null;
  const open = new Set(); // AbortControllers of requests in flight

  function fail(message) {
    errors++;
    lastError = message;
  }

  /**
   * Send one frame. The slot is taken right away (so maxInFlight counts frames still
   * being encoded), the request goes out once `png` resolves. The timeout covers the
   * encode too, so a slot is always given back within about timeoutMs.
   * @param {{id:number, tCapture:number, png:Uint8Array|Promise<Uint8Array>|(() => Promise<Uint8Array>), width?:number}} frame
   *   png may be a function: it is only called (the frame only encoded) when a slot is free.
   *   width: pixel width of the PNG (default FRAME.width), used to convert pixels to meters.
   *   pxPerM: the PNG's pixels per meter, when it is not a picture of the whole world (a moving
   *     camera's window). Then the answers are in that frame's own meters, from its top-left corner.
   * @returns {Promise<null | {id, tCapture, ok:boolean, det:Det|null, dets:Det[], alts:Alt[], skipped?:string,
   *   rttMs?:number, inferMs?:number|null, queueMs?:number|null, model?:string, error?:string}>}
   *   null when the frame was dropped because maxInFlight requests were already open.
   *   Det = { x, y, score, w, h, label } in meters.
   *   alts: see pickAlts(); always [] when det is null (a miss sends nothing at all).
   */
  function send({ id, tCapture, png, width = FRAME.width, pxPerM = null }) {
    const c = cfg();
    if (inFlight >= Math.max(1, c.maxInFlight)) {
      dropped++;
      return Promise.resolve(null);
    }
    inFlight++;
    sent++;
    return run(c, id, tCapture, png, pxPerM ?? FRAME.pxPerM * (width / FRAME.width)).finally(() => { inFlight--; });
  }

  async function run(c, id, tCapture, png, ppm) {
    const base = { id, tCapture, ok: false, det: null, dets: [], alts: [] };
    // One timeout/abort guard covers the encode AND the request. If either one hangs
    // (an encoder that never finishes, a server that never answers), the guard gives
    // up after timeoutMs, the result is a counted error, and send()'s finally frees
    // the in-flight slot so later frames can still go out.
    const guard = abortable(timeoutMs);
    open.add(guard);
    try {
      return await runGuarded(c, id, tCapture, png, ppm, base, guard);
    } finally {
      guard.done();
      open.delete(guard);
    }
  }

  async function runGuarded(c, id, tCapture, png, ppm, base, guard) {
    let body;
    try {
      const t0 = nowMs();
      // Calling png() inside the async arrow turns a synchronous throw into a rejection.
      body = await guard.race((async () => (typeof png === 'function' ? png() : png))());
      push(encode, nowMs() - t0);
      lastBytes = body?.length ?? null;
    } catch (err) {
      fail(`encode: ${msg(err)}`);
      return { ...base, error: lastError };
    }
    const url = `${trimSlash(c.url)}/detect?id=${encodeURIComponent(id)}&t=${encodeURIComponent(tCapture)}`
      + (c.query ? `&q=${encodeURIComponent(c.query)}` : '');
    const tSend = nowMs();
    let json;
    try {
      json = await guard.race((async () => {
        const res = await fetchImpl(url, {
          method: 'POST', body, headers: { 'content-type': 'image/png' }, signal: guard.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })());
    } catch (err) {
      fail(`request: ${msg(err)}`);
      return { ...base, error: lastError };
    }
    const rttMs = nowMs() - tSend;
    if (!json || typeof json !== 'object') {
      fail('response: not a JSON object');
      return { ...base, rttMs, error: lastError };
    }
    if (json.id !== undefined && Number(json.id) !== Number(id)) {
      fail(`response: id ${json.id} does not match ${id}`);
      return { ...base, rttMs, error: lastError };
    }
    received++;
    lastRtt = rttMs;
    push(rtt, rttMs);
    if (typeof json.model === 'string') model = json.model;
    const inferMs = num(json.inferMs), queueMs = num(json.queueMs);
    if (inferMs !== null) { lastInfer = inferMs; push(infer, inferMs); }
    if (queueMs !== null) push(queue, queueMs);
    const out = { ...base, ok: true, rttMs, inferMs, queueMs, model: json.model ?? model };

    if (json.skipped) {
      skipped++;
      return { ...out, skipped: String(json.skipped) };
    }
    // (ppm: the sent image's pixels per meter; for a picture of the whole world, FRAME.pxPerM x width / FRAME.width)
    const dets = (Array.isArray(json.dets) ? json.dets : [])
      .filter((d) => d && Number.isFinite(d.cx) && Number.isFinite(d.cy))
      .map((d) => ({
        x: d.cx / ppm, y: d.cy / ppm,
        score: Number.isFinite(d.score) ? d.score : 0,
        w: Number.isFinite(d.w) ? d.w / ppm : undefined,
        h: Number.isFinite(d.h) ? d.h / ppm : undefined,
        label: d.label,
      }))
      .sort((a, b) => b.score - a.score);
    const det = dets.length && dets[0].score >= c.minScore ? dets[0] : null;
    if (!det) misses++;
    const alts = det ? pickAlts(dets, c) : [];
    if (alts.length) withAlts++;
    return { ...out, det, dets, alts };
  }

  /** GET /health. Never rejects. */
  async function health() {
    const c = cfg();
    const guard = abortable(timeoutMs);
    try {
      const j = await guard.race((async () => {
        const res = await fetchImpl(`${trimSlash(c.url)}/health`, { signal: guard.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })());
      if (!j || j.ok !== true) return { ok: false, error: j?.error ?? 'server says not ok' };
      if (typeof j.model === 'string') model = j.model;
      return { ok: true, model: j.model, device: j.device, dtype: j.dtype, query: j.query };
    } catch (err) {
      return { ok: false, error: msg(err) };
    } finally {
      guard.done();
    }
  }

  function stats() {
    return {
      sent, received, dropped, skipped, misses, errors, inFlight, withAlts,
      rttMs: { last: lastRtt, p50: pct(rtt, 0.5), p95: pct(rtt, 0.95), p25: pct(rtt, 0.25), p75: pct(rtt, 0.75) },
      inferMs: { last: lastInfer, p50: pct(infer, 0.5) },
      queueMs: { p50: pct(queue, 0.5) },
      encodeMs: { p50: pct(encode, 0.5) },
      pngBytes: { last: lastBytes },
      model, lastError,
    };
  }

  /** Abort every open request (their results come back as errors). */
  function abortAll() {
    for (const g of open) g.abort(new Error('stopped'));
    open.clear();
  }

  return { send, health, stats, abortAll, get inFlight() { return inFlight; } };
}

/**
 * The runners-up of one answer, for data association (estimators.associate in contracts.js).
 *
 * Why: the GPU's top pick is sometimes wrong for several frames in a row (a pale ball
 * looks enough like "a black ball" to it), but the real ball is usually still in its
 * list, just scored lower. Sending only the top pick throws that away. So the
 * measurement also carries the other detections, and the filter can pick whichever
 * one fits its prediction.
 *
 * Rule (DEFAULTS.live): every det after the best one whose score is >= altMinScore,
 * best first, at most maxAlts, as { x, y, score } in meters. altMinScore is lower than
 * minScore on purpose: a det too weak to trust on its own can still be the right
 * answer when it lands exactly where the filter expects the ball.
 * @param {{x:number, y:number, score:number}[]} dets  sorted best first, dets[0] is the primary
 * @param {{altMinScore?:number, maxAlts?:number}} c
 */
export function pickAlts(dets, c) {
  const minS = Number.isFinite(c.altMinScore) ? c.altMinScore : DEFAULTS.live.altMinScore;
  const max = Number.isFinite(c.maxAlts) ? Math.max(0, Math.floor(c.maxAlts)) : DEFAULTS.live.maxAlts;
  const out = [];
  for (let i = 1; i < dets.length && out.length < max; i++) {
    const d = dets[i];
    if (d.score >= minS) out.push({ x: d.x, y: d.y, score: d.score });
  }
  return out;
}

/**
 * A timeout + abort guard around one request. race(p) settles with p, or rejects on
 * timeout/abort even if the fetch implementation ignores the signal. The timer is
 * unref'd in node so an open request never keeps the process alive.
 */
function abortable(timeoutMs) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let rejectRace = null, timer = null;
  const stop = new Promise((_, reject) => { rejectRace = reject; });
  stop.catch(() => {});
  const abort = (reason) => {
    try { ac?.abort(reason); } catch {}
    rejectRace(reason);
  };
  timer = setTimeout(() => abort(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs);
  timer?.unref?.();
  return {
    signal: ac?.signal,
    race: (p) => Promise.race([p, stop]),
    abort,
    done: () => clearTimeout(timer),
  };
}

/** Percentile (nearest rank on a sorted copy) or null when empty. */
export function pct(arr, q) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))];
}

function push(arr, v) {
  arr.push(v);
  if (arr.length > WINDOW) arr.shift();
}

function num(v) {
  return Number.isFinite(v) ? v : null;
}

function trimSlash(u) {
  return String(u || PROTOCOL.defaultUrl).replace(/\/+$/, '');
}

function msg(err) {
  return err?.message ?? String(err);
}
