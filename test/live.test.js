// Split brain, the parts that need no network: world.inject and the source switch,
// the camera renderer, the PNG encoder, the local detector, the remote client (fake
// fetch) and the driver's timing (fake clock).
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { createWorld } from '../src/sim/world.js';
import { ESTIMATOR_IDS, DEFAULTS } from '../src/contracts.js';
import { FRAME, SCENE, LIVE_DEFAULTS } from '../src/live/protocol.js';
import { renderFrame, sceneLayout } from '../src/live/scene.js';
import { encodeGrayPng, encodePng } from '../src/live/png.js';
import { detectLocal, findBlobs } from '../src/live/localDetector.js';
import { createRemoteClient } from '../src/live/remoteClient.js';
import { createLiveDriver } from '../src/live/driver.js';
import { makeRng } from '../src/sim/rng.js';

const PX = FRAME.pxPerM;

// ------------------------------------------------------------------ world.inject

test('inject: id now, delivered on the next step with tArrive = that t, shows in recent', () => {
  // delayHorizonMs 0: 'delayed' would otherwise (by design) wait 300 ms before using a reading.
  const w = createWorld({ sensors: { fast: { source: 'live' }, slow: { source: 'live' } }, estimators: { delayHorizonMs: 0 } });
  w.advance(1000);
  assert.equal(w.view().recent.length, 0, 'live sensors capture nothing by themselves');
  for (const id of ESTIMATOR_IDS) assert.equal(w.view().est[id], null);

  const id1 = w.inject({ sensor: 'slow', tCapture: 800, x: 4, y: 5, sigma: 0.05 });
  const id2 = w.inject({ sensor: 'fast', tCapture: 1000, x: 4.1, y: 5 }); // no sigma -> live.localSigmaM
  assert.ok(Number.isInteger(id1) && id2 > id1);
  assert.equal(w.view().recent.length, 0, 'not delivered before the next step');
  assert.equal(w.view().inFlight.length, 0);

  w.step();
  const v = w.view();
  assert.equal(v.t, 1010);
  assert.deepEqual(v.recent.map((m) => [m.id, m.sensor, m.tCapture, m.tArrive]), [[id1, 'slow', 800, 1010], [id2, 'fast', 1000, 1010]]);
  assert.equal(v.recent[1].sigma, DEFAULTS.live.localSigmaM);
  for (const m of v.recent) assert.deepEqual(Object.keys(m).sort(), ['id', 'sensor', 'sigma', 'tArrive', 'tCapture', 'x', 'y']);
  for (const id of ESTIMATOR_IDS) assert.ok(v.est[id], `${id} got the injected measurement`);

  w.step();
  assert.equal(w.view().recent.length, 2, 'delivered once');
  assert.throws(() => w.inject({ sensor: 'slow', tCapture: 1030, x: 1, y: 1 }), /after world t/);
  assert.throws(() => w.inject({ sensor: 'side', tCapture: 0, x: 1, y: 1 }), /unknown sensor/);
  assert.throws(() => w.inject({ sensor: 'slow', tCapture: 10, x: NaN, y: 1 }));
  w.inject({ sensor: 'slow', tCapture: 1020, x: 1, y: 1 }); // == t is fine
  w.reset();
  w.step();
  assert.equal(w.view().recent.length, 0, 'a reset forgets queued injections');
});

test('source switch: a live sensor captures nothing, the rest of the run is unchanged', () => {
  const sim = createWorld({ seed: 3 });
  const live = createWorld({ seed: 3, sensors: { slow: { source: 'live' } } });
  const live2 = createWorld({ seed: 3, sensors: { slow: { source: 'live' } } });
  sim.advance(4000); live.advance(4000); live2.advance(4000);
  assert.deepEqual(live.view().trail, sim.view().trail, 'target path does not depend on sources');
  const lv = live.view();
  assert.ok(lv.recent.length > 0 && lv.recent.every((m) => m.sensor === 'fast'));
  assert.ok(lv.inFlight.every((m) => m.sensor === 'fast'));
  assert.deepEqual(live.view(), live2.view(), 'still deterministic');

  live.setConfig({ sensors: { slow: { source: 'sim' } } });
  live.advance(1000);
  assert.ok(live.view().recent.some((m) => m.sensor === 'slow' && m.tCapture > 4000), 'back to sim resumes captures');
});

// ------------------------------------------------------------------ scene

const ballArea = Math.PI * (SCENE.target.radiusM * PX) ** 2;
function farFromDistractors(seed, x, y, minM = 1.6) {
  return sceneLayout(seed).distractors.every((d) => Math.hypot(d.x - x, d.y - y) > minM);
}
function darkestRoundBlob(frame) {
  const blobs = findBlobs(frame, 130).filter((b) => b.area > 0.6 * ballArea && b.area < 1.4 * ballArea);
  return blobs.sort((a, b) => b.compact - a.compact)[0];
}

test('scene: the ball is drawn where the truth is (round dark blob centroid within 1 px)', () => {
  const rng = makeRng(11);
  let checked = 0;
  for (const seed of [1, 2, 7]) {
    for (let i = 0; i < 40 && checked < 30 * (1 + [1, 2, 7].indexOf(seed)); i++) {
      const x = 1.5 + rng.next() * 17, y = 1.5 + rng.next() * 9;
      if (!farFromDistractors(seed, x, y)) continue;
      const f = renderFrame({ seed, t: i * 10, x, y });
      assert.equal(f.width, FRAME.width); assert.equal(f.height, FRAME.height);
      assert.ok(f.data instanceof Uint8Array && f.data.length === FRAME.width * FRAME.height);
      const b = darkestRoundBlob(f);
      assert.ok(b && b.compact > 0.75, `seed ${seed} at ${x},${y}`);
      assert.ok(Math.hypot(b.cx - x * PX, b.cy - y * PX) < 1, `centroid ${b.cx},${b.cy} vs ${x * PX},${y * PX}`);
      checked++;
    }
  }
  assert.ok(checked >= 20, `only ${checked} positions checked`);
});

test('scene: static layer fixed per seed, noise per frame, layout follows SCENE', () => {
  const a = renderFrame({ seed: 4, t: 100, x: 10, y: 6 });
  const b = renderFrame({ seed: 4, t: 100, x: 10, y: 6 });
  const c = renderFrame({ seed: 4, t: 110, x: 10, y: 6 });
  assert.deepEqual(a.data, b.data, 'same (seed, t, x, y) -> same pixels');
  // Noise: frames differ by two independent sd-4 noises -> diff sd ~ 4 * sqrt(2).
  let s2 = 0;
  for (let i = 0; i < a.data.length; i++) s2 += (a.data[i] - c.data[i]) ** 2;
  const sd = Math.sqrt(s2 / a.data.length / 2);
  assert.ok(Math.abs(sd - SCENE.pixelNoiseSd) < 0.3, `noise sd ${sd}`);
  // Distractors: counts, inside the margins, far enough apart, and visible.
  const L = sceneLayout(4).distractors;
  assert.equal(L.filter((d) => d.kind === 'square').length, SCENE.distractors.squares.count);
  assert.equal(L.filter((d) => d.kind === 'pale').length, SCENE.distractors.paleBalls.count);
  const m = SCENE.distractors.marginM;
  for (const d of L) {
    assert.ok(d.x - d.reach >= m - 1e-9 && d.x + d.reach <= 20 - m + 1e-9 && d.y - d.reach >= m - 1e-9 && d.y + d.reach <= 12 - m + 1e-9);
    for (const e of L) if (e !== d) assert.ok(Math.hypot(d.x - e.x, d.y - e.y) - d.reach - e.reach >= m - 1e-9);
    const g = a.data[Math.floor(d.y * PX) * FRAME.width + Math.floor(d.x * PX)];
    if (d.kind === 'square') assert.ok(Math.abs(g - SCENE.distractors.squares.gray) < 16, `square gray ${g}`);
    else assert.ok(g > 120 && g < 200, `pale ball gray ${g}`);
  }
  assert.notDeepEqual(sceneLayout(5).distractors, L, 'another seed, another layout');
  // The floor away from everything is near base, the ball body is near bodyGray.
  const f = renderFrame({ seed: 4, t: 0, x: 10, y: 6, noise: false });
  const at = (xm, ym) => f.data[Math.floor(ym * PX) * FRAME.width + Math.floor(xm * PX)];
  assert.ok(at(10, 6 - 0.1) < 50, `ball body ${at(10, 5.9)}`);
  assert.ok(at(10 - 0.14, 6 - 0.14) > 200, 'specular highlight');
});

// ------------------------------------------------------------------ png

function decodeWithZlib(png) {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let o = 8, ihdr = null;
  const idat = [], types = [];
  while (o < png.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    types.push(type);
    const crc = dv.getUint32(o + 8 + len);
    assert.equal(crc, zlibCrc32(png.subarray(o + 4, o + 8 + len)), `${type} crc`);
    if (type === 'IHDR') ihdr = png.subarray(o + 8, o + 8 + len);
    if (type === 'IDAT') idat.push(png.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
  const hv = new DataView(ihdr.buffer, ihdr.byteOffset, 13);
  const width = hv.getUint32(0), height = hv.getUint32(4);
  assert.deepEqual([...ihdr.subarray(8)], [8, 0, 0, 0, 0], '8-bit gray, no interlace');
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, (width + 1) * height);
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (width + 1)], 0, 'filter 0');
    data.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
  }
  return { width, height, data };
}

test('png: a camera frame round-trips through node:zlib', async () => {
  const f = renderFrame({ seed: 2, t: 50, x: 7.3, y: 4.1 });
  const png = await encodeGrayPng(f);
  assert.ok(png instanceof Uint8Array && png.length < f.data.length);
  const d = decodeWithZlib(png);
  assert.equal(d.width, f.width); assert.equal(d.height, f.height);
  assert.deepEqual(d.data, f.data);
  // odd sizes too
  const small = { width: 3, height: 2, data: Uint8Array.of(0, 128, 255, 1, 2, 3) };
  assert.deepEqual(decodeWithZlib(await encodePng(small)).data, small.data);
  await assert.rejects(encodeGrayPng({ width: 4, height: 4, data: new Uint8Array(3) }));
});

// ------------------------------------------------------------------ local detector

test('local detector: accurate on frames where the ball is clear of distractors', () => {
  const rng = makeRng(5);
  let n = 0, worst = 0;
  while (n < 25) {
    const x = 1.5 + rng.next() * 17, y = 1.5 + rng.next() * 9;
    if (!farFromDistractors(1, x, y, 2)) continue;
    const f = renderFrame({ seed: 1, t: n * 10, x, y });
    const noHint = detectLocal(f);
    const hinted = detectLocal(f, { hint: { x: x + 0.8, y: y - 0.5 } });
    for (const d of [noHint, hinted]) {
      assert.ok(d, `found at ${x},${y}`);
      worst = Math.max(worst, Math.hypot(d.x - x, d.y - y));
    }
    const far = detectLocal(f, { hint: { x: x + 3.5, y }, gateM: 3 });
    assert.ok(!far || Math.hypot(far.x - x, far.y - y) > 1, 'a hint more than gateM away never returns the ball');
    n++;
  }
  assert.ok(worst < 0.15, `worst local error ${worst} m`);
});

test('local detector: locks onto a dark square near the ball when the hint is closer to it', () => {
  // A square with room beside it: the ball sits 1.3 m to its side, clear of everything else.
  const L = sceneLayout(1).distractors;
  let sq = null, dir = 0;
  for (const d of L.filter((e) => e.kind === 'square')) {
    for (const s of [1, -1]) {
      const bx = d.x + s * 1.3;
      if (!sq && bx > 1.5 && bx < 18.5 && L.every((e) => e === d || Math.hypot(e.x - bx, e.y - d.y) > 1.5)) { sq = d; dir = s; }
    }
  }
  assert.ok(sq, 'a square with room beside it');
  const ball = { x: sq.x + dir * 1.3, y: sq.y };
  const f = renderFrame({ seed: 1, t: 0, ...ball });
  const good = detectLocal(f, { hint: { x: ball.x - dir * 0.2, y: ball.y } });
  assert.ok(Math.hypot(good.x - ball.x, good.y - ball.y) < 0.15, 'a hint near the ball finds the ball');
  const fooled = detectLocal(f, { hint: { x: sq.x + dir * 0.5, y: sq.y } });
  assert.ok(Math.hypot(fooled.x - sq.x, fooled.y - sq.y) < 0.1, `locked on ${fooled.x},${fooled.y} vs square ${sq.x},${sq.y}`);
  assert.ok(Math.hypot(fooled.x - ball.x, fooled.y - ball.y) > 1, 'a >1 m outlier');
  // Without a hint, the round ball beats the square.
  const free = detectLocal(f);
  assert.ok(Math.hypot(free.x - ball.x, free.y - ball.y) < 0.15);
});

// ------------------------------------------------------------------ remote client

function fakeFetch() {
  const calls = [];
  const fn = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    calls.push({ url: u, init, resolve, reject, id: Number(u.searchParams.get('id')), t: Number(u.searchParams.get('t')) });
  });
  const reply = (call, body, status = 200) => call.resolve({ ok: status < 300, status, json: async () => body });
  return { fn, calls, reply };
}
const tick = () => new Promise((r) => setImmediate(r));

test('remote client: out-of-order answers, maxInFlight drops, misses, skips, errors', async () => {
  const ff = fakeFetch();
  let clock = 0;
  const live = { ...LIVE_DEFAULTS, url: 'http://box:1/', maxInFlight: 3, minScore: 0.2 };
  const c = createRemoteClient({ getConfig: () => live, fetchImpl: ff.fn, nowMs: () => clock });
  const png = Uint8Array.of(1, 2, 3);
  const pA = c.send({ id: 1, tCapture: 100, png });
  const pB = c.send({ id: 2, tCapture: 200, png: Promise.resolve(png) });
  let lazyCalled = 0;
  const pC = c.send({ id: 3, tCapture: 300, png: () => { lazyCalled++; return png; } });
  let dropCalled = 0;
  const pD = c.send({ id: 4, tCapture: 400, png: () => { dropCalled++; return png; } });
  assert.equal(await pD, null, 'saturated: dropped');
  assert.equal(dropCalled, 0, 'a dropped frame is never encoded');
  assert.equal(c.stats().dropped, 1);
  assert.equal(c.inFlight, 3);
  await tick(); await tick();
  assert.equal(ff.calls.length, 3);
  assert.equal(lazyCalled, 1);
  // Encoders finish in their own time, so requests may go out in any order: find them by id.
  const [cA, cB, cC] = [1, 2, 3].map((id) => ff.calls.find((c) => c.id === id));
  assert.equal(cA.url.origin + cA.url.pathname, 'http://box:1/detect');
  assert.equal(cA.url.searchParams.get('q'), LIVE_DEFAULTS.query);
  assert.equal(cA.init.method, 'POST');
  assert.equal(cA.init.headers['content-type'], 'image/png');

  // B answers first (out of order), with a det in pixels; A answers later.
  clock = 180;
  ff.reply(cB, { id: 2, t: 200, model: 'm', inferMs: 40, queueMs: 5, dets: [{ cx: 160, cy: 96, w: 25, h: 24, score: 0.3, label: 'x' }, { cx: 320, cy: 192, score: 0.9 }] });
  const rB = await pB;
  assert.equal(rB.id, 2); assert.equal(rB.tCapture, 200);
  assert.deepEqual([rB.det.x, rB.det.y, rB.det.score], [10, 6, 0.9], 'best score wins, pixels -> meters');
  assert.equal(rB.dets[1].w, 25 / 32);
  assert.equal(rB.rttMs, 180);
  clock = 400;
  ff.reply(cA, { id: 1, t: 100, inferMs: 30, queueMs: 0, dets: [{ cx: 10, cy: 10, score: 0.1 }] });
  const rA = await pA;
  assert.equal(rA.det, null, 'below minScore is a miss');
  assert.equal(rA.dets.length, 1);
  cC.reject(new TypeError('fetch failed'));
  const rC = await pC;
  assert.equal(rC.ok, false);
  let s = c.stats();
  assert.deepEqual([s.sent, s.received, s.misses, s.errors, s.dropped, s.inFlight], [3, 2, 1, 1, 1, 0]);
  assert.match(s.lastError, /fetch failed/);
  assert.equal(s.model, 'm');
  assert.equal(s.rttMs.p50 !== null && s.rttMs.p95, 400);
  assert.equal(s.inferMs.last, 30);

  // stale skip, HTTP error, bad JSON, wrong id echo, synchronous throw
  const p1 = c.send({ id: 5, tCapture: 500, png });
  const p2 = c.send({ id: 6, tCapture: 600, png });
  const p3 = c.send({ id: 7, tCapture: 700, png });
  await tick(); await tick();
  ff.reply(ff.calls[3], { id: 5, t: 500, skipped: 'stale', dets: [] });
  ff.reply(ff.calls[4], { error: 'boom' }, 500);
  ff.calls[5].resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } });
  assert.equal((await p1).skipped, 'stale');
  assert.equal((await p2).ok, false);
  assert.equal((await p3).ok, false);
  const p4 = c.send({ id: 8, tCapture: 800, png });
  await tick(); await tick();
  ff.reply(ff.calls[6], { id: 99, t: 800, dets: [] });
  assert.equal((await p4).ok, false);
  const bad = createRemoteClient({ getConfig: () => live, fetchImpl: () => { throw new Error('sync'); } });
  assert.equal((await bad.send({ id: 1, tCapture: 0, png })).ok, false);
  assert.equal(bad.stats().errors, 1);
  s = c.stats();
  assert.deepEqual([s.skipped, s.errors, s.misses, s.inFlight], [1, 4, 1, 0]);

  // health never rejects
  const h = createRemoteClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await h.health(), { ok: false, error: 'ECONNREFUSED' });
  const h2 = createRemoteClient({ fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, model: 'owl', device: 'cuda', dtype: 'fp16', query: 'q' }) }) });
  assert.deepEqual(await h2.health(), { ok: true, model: 'owl', device: 'cuda', dtype: 'fp16', query: 'q' });
});

test('remote client: an encoder that never settles (or throws) times out and frees its slot', async () => {
  const ff = fakeFetch();
  const live = { ...LIVE_DEFAULTS, url: 'http://box:1', maxInFlight: 1 };
  const c = createRemoteClient({ getConfig: () => live, fetchImpl: ff.fn, timeoutMs: 40 });
  // node:test fails a test whose event loop goes empty; the client's timers are unref'd.
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const hung = c.send({ id: 1, tCapture: 0, png: () => new Promise(() => {}) });
    assert.equal(c.inFlight, 1);
    assert.equal(await c.send({ id: 2, tCapture: 10, png: Uint8Array.of(1) }), null, 'slot busy: dropped');
    const r = await hung;
    assert.equal(r.ok, false);
    assert.match(r.error, /encode: timeout/);
    assert.equal(c.inFlight, 0, 'slot freed');
    assert.equal(ff.calls.length, 0, 'nothing was posted for the hung frame');
    // A throwing encoder (sync throw) is an error too, and frees the slot.
    const thrown = await c.send({ id: 3, tCapture: 20, png: () => { throw new Error('bad frame'); } });
    assert.match(thrown.error, /encode: bad frame/);
    assert.equal(c.inFlight, 0);
    // Later frames still go out.
    const next = c.send({ id: 4, tCapture: 30, png: Uint8Array.of(1) });
    await tick(); await tick();
    assert.equal(ff.calls.length, 1);
    ff.reply(ff.calls[0], { id: 4, t: 30, dets: [] });
    assert.equal((await next).ok, true);
    // abortAll also frees a slot stuck in encoding.
    const stuck = c.send({ id: 5, tCapture: 40, png: () => new Promise(() => {}) });
    c.abortAll();
    assert.match((await stuck).error, /encode: stopped/);
    assert.equal(c.inFlight, 0);
    assert.equal(c.stats().errors, 3);
  } finally {
    clearTimeout(keepAlive);
  }
});

// ------------------------------------------------------------------ driver timing

test('driver: a local result arrives on the first tick at or after its release time', () => {
  // A constant clock makes compute 0 ms, so release = tCapture + latencyMs exactly.
  for (const [latencyMs, want] of [[0, 10], [20, 20], [25, 30], [40, 40]]) {
    const world = createWorld({ sensors: { fast: { source: 'live', latencyMs, rateHz: 10 }, slow: { enabled: false } } });
    const driver = createLiveDriver({
      world, nowMs: () => 0, fetchImpl: () => new Promise(() => {}),
      renderFrame: () => ({ width: FRAME.width, height: FRAME.height, data: new Uint8Array(0) }),
      detectLocal: () => ({ x: 1, y: 1 }),
    });
    for (let i = 0; i < 60; i++) { world.step(); driver.tick(); }
    const fast = world.view().recent.filter((m) => m.sensor === 'fast');
    assert.ok(fast.length >= 4, `latency ${latencyMs}: ${fast.length} arrivals`);
    for (const m of fast) assert.equal(m.tArrive - m.tCapture, want, `latency ${latencyMs}: ${m.tCapture} -> ${m.tArrive}`);
    driver.stop();
  }
});

test('driver: live.localHint "own" uses only the detector\'s last hit; default uses the estimate', () => {
  for (const mode of [undefined, 'estimate', 'own']) {
    const world = createWorld({ sensors: { fast: { source: 'live', latencyMs: 0 }, slow: { enabled: false } }, live: mode ? { localHint: mode } : {} });
    const hints = [];
    let n = 0;
    const driver = createLiveDriver({
      world, nowMs: () => 0, fetchImpl: () => new Promise(() => {}),
      renderFrame: () => ({ width: FRAME.width, height: FRAME.height, data: new Uint8Array(0) }),
      // Hits drift 1 cm per frame; nothing else feeds the estimator, so estimate != last hit.
      detectLocal: (f, o) => { hints.push(o.hint); n++; return { x: 5 + n / 100, y: 5 }; },
    });
    for (let i = 0; i < 100; i++) { world.step(); driver.tick(); }
    const own = mode === 'own';
    assert.equal(hints[0], null, 'no hint before the first hit');
    for (let i = 2; i < hints.length; i++) {
      const lastHit = { x: 5 + (i) / 100, y: 5 };
      const same = Math.abs(hints[i].x - lastHit.x) < 1e-12 && hints[i].y === 5;
      assert.equal(same, own, `${mode ?? 'default'} frame ${i}: hint ${JSON.stringify(hints[i])}`);
    }
    driver.stop();
  }
});

test('driver: local results arrive after real compute + latencyMs; frames shared; reset-safe', async () => {
  const world = createWorld({ sensors: { fast: { source: 'live', latencyMs: 40 }, slow: { source: 'live' } } });
  const ff = fakeFetch();
  let clock = 0;
  let renders = 0;
  const driver = createLiveDriver({
    world, fetchImpl: ff.fn, nowMs: () => (clock += 3), // every clock read costs 3 ms -> compute = 3 ms
    encodePng: async () => Uint8Array.of(1),
    renderFrame: (o) => { renders++; return renderFrame(o); },
  });
  const captureTicks = [];
  for (let i = 0; i < 100; i++) {
    const before = renders;
    world.step();
    driver.tick();
    if (renders > before) captureTicks.push(world.view().t);
  }
  // fast at 30 Hz (phase 0) + slow at 10 Hz (phase 5): t=10 is a capture for both, one render.
  const lf = driver.lastFrame();
  assert.ok(lf.frame && lf.frame.data.length === FRAME.width * FRAME.height);
  const st = driver.stats();
  assert.ok(st.local.frames === 30 || st.local.frames === 31, `${st.local.frames} local frames in 1 s at 30 Hz`);
  assert.equal(captureTicks[0], 10);
  assert.equal(renders, captureTicks.length);
  assert.ok(renders < st.local.frames + 10, 'shared frames when both capture');
  assert.equal(st.local.computeMs.p50, 3);
  const fast = world.view().recent.filter((m) => m.sensor === 'fast');
  assert.ok(fast.length > 20);
  // release time tCapture + 3 + 40 -> arrives on the first tick at or after it: + 50
  for (const m of fast) assert.equal(m.tArrive - m.tCapture, 50, `${m.tCapture} -> ${m.tArrive}`);
  assert.ok(st.local.errM.p50 < 0.15);

  // remote: answers for in-flight frames land between ticks
  assert.equal(driver.inFlight().length, 4, 'maxInFlight frames out, the rest dropped');
  assert.ok(driver.inFlight().every((m) => m.sensor === 'slow' && Number.isFinite(m.x)));
  await tick(); await tick();
  const first = ff.calls[0];
  const tc = first.t;
  const truth = world.view().trail.find((p) => p.t === tc);
  ff.reply(first, { id: first.id, t: tc, inferMs: 10, queueMs: 0, dets: [{ cx: truth.x * 32, cy: truth.y * 32, score: 0.8 }] });
  await tick(); await tick();
  world.step(); driver.tick();
  const got = world.view().recent.find((m) => m.sensor === 'slow');
  assert.ok(got && got.tCapture === tc && got.tArrive === world.view().t);
  assert.ok(driver.stats().remote.errM.p50 < 1e-9);
  assert.equal(driver.lastFrame().remote.tCapture, tc);

  // a reset with frames still in flight: late answers are ignored, nothing throws
  world.reset();
  for (const c of ff.calls.slice(1)) ff.reply(c, { id: c.id, t: c.t, dets: [{ cx: 100, cy: 100, score: 1 }] });
  await tick(); await tick();
  world.step(); driver.tick();
  assert.equal(world.view().recent.filter((m) => m.sensor === 'slow').length, 0);
  assert.deepEqual(driver.inFlight().map((m) => m.tCapture), [10], 'only the new run\'s first frame is in flight');
  driver.stop();
  assert.equal(driver.inFlight().length, 0);
  driver.tick();
});
