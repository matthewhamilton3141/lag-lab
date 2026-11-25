// Moving camera: the camera window renderer, the world-frame scenery map and its
// registration (src/live/worldSceneryMap.js), and the driver's moving camera (live.camera).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCameraFrame, renderFrame, sceneLayout } from '../src/live/scene.js';
import { createWorldSceneryMap } from '../src/live/worldSceneryMap.js';
import { detectWithScenery, createSceneryMap } from '../src/live/sceneryMap.js';
import { downsample2x } from '../src/live/localDetector.js';
import { runPerceptionBench } from '../scripts/perception-bench.mjs';
import { mergeConfig } from '../src/contracts.js';
import { createWorld } from '../src/sim/world.js';
import { createLiveDriver } from '../src/live/driver.js';

const OFF = { x: 30, y: 30 }; // the ball off the world: scenery only

test('renderCameraFrame at a whole-pixel origin is the world frame cropped', () => {
  const full = renderFrame({ seed: 3, t: 0, x: 7, y: 4, noise: false });
  const cam = renderCameraFrame({ seed: 3, t: 0, x: 7, y: 4, noise: false, origin: { x: 5, y: 2 }, widthPx: 64, heightPx: 32 });
  assert.equal(cam.pxPerM, 32);
  for (let v = 0; v < 32; v++) for (let u = 0; u < 64; u++) {
    assert.equal(cam.data[v * 64 + u], full.data[(2 * 32 + v) * 640 + 5 * 32 + u]);
  }
  const out = renderCameraFrame({ seed: 3, t: 0, ...OFF, noise: false, origin: { x: -5, y: 0 }, widthPx: 8, heightPx: 8 });
  assert.ok(out.data.every((g) => g === 150), 'outside the world: the wall');
});

test('registration recovers a wrong pose to within half a centimetre', () => {
  const map = createWorldSceneryMap({ register: { radiusPx: 3 } });
  const pose = (k) => ({ x: 4 + 0.02 * k, y: 3 + 0.013 * k });
  let t = 0;
  for (let k = 0; k < 40; k++, t += 33) {
    const s = downsample2x(renderCameraFrame({ seed: 1, t, ...OFF, origin: pose(k) }));
    const got = map.view(s, pose(k));
    assert.ok(Math.hypot(got.x - pose(k).x, got.y - pose(k).y) < 0.005, `frame ${k}`);
    map.update(s, t);
  }
  for (const [dx, dy] of [[0.05, 0], [0, -0.08], [0.1, 0.1], [-0.15, 0.05]]) {
    const o = pose(40);
    const s = downsample2x(renderCameraFrame({ seed: 1, t, ...OFF, origin: o }));
    const got = map.view(s, { x: o.x + dx, y: o.y + dy });
    assert.ok(Math.hypot(got.x - o.x, got.y - o.y) < 0.005, `offset ${dx}, ${dy}: ${got.x - o.x}, ${got.y - o.y}`);
  }
});

test('a moving camera: the world map ignores scenery, the pixel map does not', () => {
  // The camera pans over a static dark square; nothing moves in the world.
  const sq = sceneLayout(1).distractors.find((d) => d.kind === 'square');
  const run = (map) => {
    let hits = 0;
    for (let k = 0; k < 60; k++) {
      const o = { x: sq.x - 5 + 0.03 * k, y: sq.y - 3 };
      const f = renderCameraFrame({ seed: 1, t: k * 33, ...OFF, origin: o });
      if (detectWithScenery(f, map, { tMs: k * 33, origin: o, hint: { x: sq.x, y: sq.y } })) hits++;
    }
    return hits;
  };
  assert.equal(run(createWorldSceneryMap()), 0);
  // The fixed camera's pixel map sees the square slide across its pixels: "new", so a candidate.
  assert.ok(run(createSceneryMap()) > 20);
});

test('perception bench, moving camera with odometry drift: registration keeps the pose within a few cm', () => {
  const live = { sceneryMap: true, localAppearance: true, localIdentity: true };
  const odometry = { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01 };
  const base = { live: { ...live, camera: { mode: 'robot', odometry } }, estimators: { localCheck: null } };
  const reg = { live: { ...live, camera: { mode: 'robot', odometry, register: { radiusPx: 3 } } }, estimators: { localCheck: null } };
  const a = runPerceptionBench({ seed: 2, seconds: 20, patch: base });
  const b = runPerceptionBench({ seed: 2, seconds: 20, patch: reg });
  assert.ok(a.camera.poseErrM.p50 > 0.05, `odometry alone drifts: ${a.camera.poseErrM.p50}`);
  assert.ok(b.camera.poseErrM.p95 < 0.03, `registered: ${b.camera.poseErrM.p95}`);
  assert.ok(b.adaptive < 0.08 && b.out === 0, JSON.stringify({ adaptive: b.adaptive, out: b.out }));
});

test('moving camera with a twin: holding until identity is settled keeps the ball in view', () => {
  // Seed 4: at t=0 the window holds the ball and the twin, and the first pick is the twin.
  // Chasing it takes the ball out of view before any late answer can vote (README).
  const camera = { mode: 'robot', odometry: { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01 }, register: { radiusPx: 3 } };
  const live = { sceneryMap: true, localAppearance: true, localIdentity: true };
  const run = (extra) => runPerceptionBench({ seed: 4, seconds: 10, stress: ['twin'], patch: { live: { ...live, camera: { ...camera, ...extra } }, estimators: { localCheck: null } } });
  const chase = run({});
  const hold = run({ holdUntilIdentified: true });
  assert.ok(chase.camera.inView < 0.1 && chase.adaptive > 3, JSON.stringify({ inView: chase.camera.inView, adaptive: chase.adaptive }));
  assert.ok(hold.camera.heldMs > 1000, `held ${hold.camera.heldMs} ms`);
  assert.ok(hold.camera.inView > 0.9 && hold.adaptive < 0.15, JSON.stringify({ inView: hold.camera.inView, adaptive: hold.adaptive }));
});

test('moving camera, fast target that leaves the view: absent answers + search find it again', () => {
  // GDINO profile, seed 4: the 2.5 m/s ball leaves the window before the first votes and the
  // robot follows the twin. Without a search it stays lost until the ball happens by (16 s).
  const camera = { mode: 'robot', odometry: { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01 }, register: { radiusPx: 3 }, holdUntilIdentified: true };
  const live = { sceneryMap: true, localAppearance: true, localIdentity: true };
  const run = (extra, liveExtra) => runPerceptionBench({ profile: 'gdino', seed: 4, seconds: 10, stress: ['twin'],
    patch: { live: { ...live, ...liveExtra, camera: { ...camera, ...extra } }, estimators: { localCheck: null, maxCoastMs: 1000 } } });
  const lost = run({}, {});
  const found = run({ search: true }, { absentVotes: true });
  assert.ok(lost.over1s > 7, `no search: ${lost.over1s} s >1 m off`);
  assert.equal(found.camera.search.losses, 1);
  assert.ok(found.over1s < 3 && found.camera.inView > 0.6, JSON.stringify({ over1s: found.over1s, inView: found.camera.inView }));
});

test('moving camera: the slow model gets the crop upscaled 2x, and its answer lands in the world', async () => {
  // A mock server that answers "the centre of the image you sent", in that image's pixels.
  const sizes = [];
  const fetchImpl = async (url, { body }) => {
    const png = await body;
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const w = dv.getUint32(16), h = dv.getUint32(20); // PNG IHDR
    sizes.push([w, h]);
    const id = Number(new URL(url).searchParams.get('id'));
    return { ok: true, json: async () => ({ id, model: 'mock', dets: [{ cx: w / 2, cy: h / 2, w: 10, h: 10, score: 0.9, label: 'ball' }] }) };
  };
  const run = async (camera) => {
    sizes.length = 0;
    const world = createWorld(mergeConfig({ seed: 2, target: { speed: 0.6, motion: 'wander' } }, {
      sensors: { fast: { source: 'live' }, slow: { source: 'live' } }, live: { maxInFlight: 1, camera } }));
    const slow = [], robotAt = new Map();
    world.tap({ onDeliver(m) { if (m.sensor === 'slow') slow.push({ ...m, robot: robotAt.get(m.tCapture) }); } });
    const driver = createLiveDriver({ world, fetchImpl, nowMs: () => world.peek().t });
    for (let k = 0; k < 150; k++) {
      world.step();
      const p = world.peek();
      robotAt.set(p.t, { x: p.robot.x, y: p.robot.y });
      driver.tick();
      await new Promise((r) => setImmediate(r));
    }
    driver.stop();
    return slow;
  };
  const got = await run({ mode: 'robot' });
  assert.deepEqual(sizes[0], [640, 384], 'the 320 x 192 crop, sent at 2x');
  assert.ok(got.length > 3);
  // The image centre is where the robot was at capture (exact odometry), in world meters.
  for (const m of got) assert.ok(Math.hypot(m.x - m.robot.x, m.y - m.robot.y) < 0.02, JSON.stringify(m));
  await run({ mode: 'robot', remoteScale: 1 });
  assert.deepEqual(sizes[0], [320, 192]);
});

/** Decode a PNG from encodeGrayPng (8-bit gray, filter 0, one IDAT) back to its pixels. */
async function decodeGray(png) {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const w = dv.getUint32(16), h = dv.getUint32(20);
  let off = 8, idat = null;
  while (off < png.length) {
    const len = dv.getUint32(off), type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    if (type === 'IDAT') idat = png.subarray(off + 8, off + 8 + len);
    off += 12 + len;
  }
  const raw = new Uint8Array(await new Response(new Blob([idat]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
  const data = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) data.set(raw.subarray(y * (w + 1) + 1, (y + 1) * (w + 1)), y * w);
  return { width: w, height: h, data };
}

test('remoteMirror: every other frame goes mirrored, and its answer comes back un-mirrored', async () => {
  // A mock model that answers "the centre of the dark pixels" of the image it was sent. The
  // scene is left-right asymmetric, so a frame sent mirrored gets a mirrored answer; mirrored
  // back, both views must name the same world point.
  // It answers 1.5 s (sim time) after capture, longer than the slow period, so with
  // maxInFlight 1 the next due frame is dropped, as live: views must alternate over the
  // frames actually SENT.
  let world = null, over = false;
  const fetchImpl = async (url, { body }) => {
    const tc = Number(new URL(url).searchParams.get('t'));
    while (!over && world.peek().t < tc + 1500) await new Promise((r) => setImmediate(r));
    if (over) throw new Error('run over'); // don't keep the event loop spinning after the run
    const img = await decodeGray(await body);
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      if (img.data[y * img.width + x] < 60) { sx += x + 0.5; sy += y + 0.5; n++; }
    }
    const id = Number(new URL(url).searchParams.get('id'));
    return { ok: true, json: async () => ({ id, model: 'mock', dets: [{ cx: sx / n, cy: sy / n, w: 10, h: 10, score: 0.9, label: 'ball' }] }) };
  };
  const run = async (live) => {
    over = false;
    world = createWorld(mergeConfig({ seed: 2, target: { speed: 0, motion: 'wander' } }, {
      sensors: { fast: { source: 'live' }, slow: { source: 'live' } }, live: { maxInFlight: 1, ...live } }));
    const slow = [];
    world.tap({ onDeliver(m) { if (m.sensor === 'slow') slow.push(m); } });
    const driver = createLiveDriver({ world, fetchImpl, nowMs: () => world.peek().t });
    for (let k = 0; k < 900; k++) { world.step(); driver.tick(); await new Promise((r) => setImmediate(r)); }
    const dropped = driver.stats().remote.dropped;
    driver.stop();
    over = true;
    await new Promise((r) => setImmediate(r));
    return Object.assign(slow, { dropped });
  };
  const plain = await run({});
  const mir = await run({ remoteMirror: 'alternate' });
  assert.ok(plain.length >= 4 && mir.length >= 4, `${plain.length} ${mir.length}`);
  assert.ok(Math.abs(plain[0].x - 10) > 0.5, `the dark centre is off the mid-line: ${plain[0].x}`);
  assert.ok(plain.every((m) => m.view === undefined), 'no view tag without remoteMirror');
  assert.ok(mir.dropped > 0, 'some due frames were dropped');
  assert.deepEqual(mir.map((m) => m.view), mir.map((m, i) => i & 1), 'views alternate over the answers');
  for (const m of mir) assert.ok(Math.abs(m.x - plain[0].x) < 0.05 && Math.abs(m.y - plain[0].y) < 0.05, JSON.stringify({ m, plain: plain[0] }));
});

test('turning camera: a 90 degree frame is the world turned about pixel centres', () => {
  const full = renderFrame({ seed: 3, t: 0, ...OFF, noise: false });
  const cam = renderCameraFrame({ seed: 3, t: 0, ...OFF, noise: false, origin: { x: 10, y: 2, heading: Math.PI / 2 }, widthPx: 40, heightPx: 24 });
  // centre (u + .5, v + .5) -> (320, 64) + R90 (u + .5, v + .5) = (320 - v - .5, 64 + u + .5): pixel (319 - v, 64 + u)
  for (let v = 0; v < 24; v++) for (let u = 0; u < 40; u++) {
    assert.ok(Math.abs(cam.data[v * 40 + u] - full.data[(64 + u) * 640 + 319 - v]) <= 1, `${u},${v}`);
  }
});

test('turning camera: registration recovers a wrong heading and position', () => {
  const map = createWorldSceneryMap({ register: { radiusPx: 3, angleStepRad: 0.01 } });
  const pose = (k) => ({ x: 4 + 0.02 * k, y: 3 + 0.013 * k, heading: 0.3 + 0.004 * k });
  let t = 0;
  for (let k = 0; k < 40; k++, t += 33) {
    const s = downsample2x(renderCameraFrame({ seed: 1, t, ...OFF, origin: pose(k) }));
    map.view(s, pose(k));
    map.update(s, t);
  }
  const o = pose(40);
  const s = downsample2x(renderCameraFrame({ seed: 1, t, ...OFF, origin: o }));
  // 0.6 degrees and 4 cm off; the centre stays put while the heading turns, so compare centres.
  const centre = (p) => ({ x: p.x + Math.cos(p.heading) * 5 - Math.sin(p.heading) * 3, y: p.y + Math.sin(p.heading) * 5 + Math.cos(p.heading) * 3 });
  const got = map.view(s, { x: o.x + 0.04, y: o.y - 0.02, heading: o.heading + 0.01 });
  assert.ok(Math.abs(got.heading - o.heading) < 0.002, `heading off by ${got.heading - o.heading}`);
  const a = centre(got), b = centre(o);
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 0.006, `centre off by ${a.x - b.x}, ${a.y - b.y}`);
});

test('perception bench, turning camera with a drifting gyro: registration holds heading and position', () => {
  const live = { sceneryMap: true, localAppearance: true, localIdentity: true };
  const odometry = { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01, yawScale: 0.02, yawBiasRadPerS: 0.01, yawWalkRad2PerS: 0.0001 };
  const run = (register) => runPerceptionBench({ seed: 2, seconds: 20, patch: { live: { ...live, camera: { mode: 'robot', heading: 'velocity', odometry, register } }, estimators: { localCheck: null } } });
  const a = run(null), b = run({ radiusPx: 3 });
  assert.ok(a.camera.yawErrDeg.p50 > 3 && a.camera.poseErrM.p50 > 0.1, JSON.stringify({ yaw: a.camera.yawErrDeg, pose: a.camera.poseErrM }));
  assert.ok(b.camera.yawErrDeg.p95 < 0.3 && b.camera.poseErrM.p95 < 0.03, JSON.stringify({ yaw: b.camera.yawErrDeg, pose: b.camera.poseErrM }));
  assert.ok(b.adaptive < 0.08 && b.out === 0, JSON.stringify({ adaptive: b.adaptive, out: b.out }));
});

test('ball styles: a thin white ring still reads as a ball-sized dark blob to the local detector', async () => {
  const { findBlobs } = await import('../src/live/localDetector.js');
  const at = { x: 8, y: 5 };
  const plain = renderFrame({ seed: 1, t: 0, ...at, noise: false });
  assert.deepEqual(renderFrame({ seed: 1, t: 0, ...at, noise: false, targetStyle: {} }).data, plain.data, 'an empty style changes nothing');
  const ringed = renderFrame({ seed: 1, t: 0, ...at, noise: false, targetStyle: { ringGray: 225, ringFrom: 0.9 } });
  const ballArea = Math.PI * (0.3 * 16) ** 2;
  const blob = (f) => findBlobs(downsample2x(f), 80).find((b) => Math.hypot(b.cx / 16 - at.x, b.cy / 16 - at.y) < 0.2);
  const a = blob(plain), b = blob(ringed);
  assert.ok(a && b, 'both found');
  assert.ok(b.area < a.area && b.area >= 0.4 * ballArea, `${b.area} vs ${a.area}`);
});
