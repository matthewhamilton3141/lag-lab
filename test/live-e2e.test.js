// End to end: the live driver against the in-process mock remote over real HTTP, with
// the world running on the wall clock, so remote answers arrive with real async delay.
// Rewind & replay must still beat the filter-on-arrival bug.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockRemote, decodeGrayPng, detectDarkestBall } from '../scripts/mock-remote.mjs';
import { runSplitBrain } from '../scripts/split-brain.mjs';
import { renderFrame } from '../src/live/scene.js';
import { encodeGrayPng } from '../src/live/png.js';
import { replayRecording } from '../src/sim/replay.js';

const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

test('mock remote: protocol (health, CORS, echo, detection, stale skip)', async () => {
  const mock = await startMockRemote({ port: 0, inferMs: 120, staleMs: 150 });
  try {
    const h = await (await fetch(`${mock.url}/health`)).json();
    assert.equal(h.ok, true);
    for (const k of ['model', 'device', 'dtype', 'query']) assert.equal(typeof h[k], 'string');

    const pre = await fetch(`${mock.url}/detect`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5190', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:5190');
    const evil = await fetch(`${mock.url}/health`, { headers: { Origin: 'https://example.com' } });
    assert.equal(evil.headers.get('access-control-allow-origin'), null);

    const f = renderFrame({ seed: 1, t: 0, x: 10.3, y: 6.2 });
    const png = await encodeGrayPng(f);
    assert.deepEqual(decodeGrayPng(png).data, f.data);
    // Three frames at once: the GPU takes one at a time (120 ms each), so the third
    // waits > 150 ms and is skipped as stale.
    const post = (id) => fetch(`${mock.url}/detect?id=${id}&t=${id * 100}&q=a%20black%20ball`, { method: 'POST', body: png, headers: { 'content-type': 'image/png' } }).then((r) => r.json());
    const [a, b, c] = await Promise.all([post(1), post(2), post(3)]);
    assert.deepEqual([a.id, a.t, b.id, c.id, c.t], [1, 100, 2, 3, 300]);
    assert.ok(a.dets.length >= 1 && a.inferMs >= 100 && a.queueMs < 50);
    assert.ok(b.queueMs > 80, `queue ${b.queueMs}`);
    assert.equal(c.skipped, 'stale');
    const best = a.dets[0];
    assert.ok(Math.hypot(best.cx / 32 - 10.3, best.cy / 32 - 6.2) < 0.05, `best det ${best.cx},${best.cy}`);
    assert.ok(best.score > 0.6 && a.dets.slice(1).every((d) => d.score < 0.4), 'squares score low');
    assert.deepEqual(detectDarkestBall(f)[0].cx, best.cx);
    const bad = await fetch(`${mock.url}/detect?id=9&t=9`, { method: 'POST', body: 'nope' });
    assert.equal(bad.status, 400);
  } finally {
    await mock.close();
  }
});

test('driver end to end over HTTP: real async delay, rewind still beats filter-on-arrival', async () => {
  const mock = await startMockRemote({ port: 0, delayMs: 170, jitterMs: 50, inferMs: 15, seed: 3 });
  try {
    const url = `http://localhost:${mock.port}`;
    const [remoteOnly, both] = await Promise.all([
      runSplitBrain({ url, seconds: 7, motion: 'wander', seed: 1, remoteOnly: true }),
      runSplitBrain({ url, seconds: 7, motion: 'wander', seed: 2, remoteOnly: false, record: true, date: 'test' }),
    ]);
    for (const [name, run] of [['remote only', remoteOnly], ['both live', both]]) {
      const r = run.stats.remote;
      assert.equal(run.health.ok, true, name);
      assert.ok(r.received >= 50, `${name}: ${r.received} answers`);
      assert.equal(r.errors, 0, `${name}: ${r.lastError}`);
      assert.ok(r.rttMs.p50 > 120 && r.rttMs.p50 < 400, `${name}: rtt p50 ${r.rttMs.p50}`);
      assert.ok(r.latencyMs.p50 > 150, `${name}: capture -> arrival ${r.latencyMs.p50} ms`);
      assert.ok(r.errM.p50 < 0.05, `${name}: remote error ${r.errM.p50}`);
      const rows = byId(run.rows);
      assert.ok(rows.rewind.rewinds > 10, `${name}: late answers really were out of order`);
      assert.ok(rows.rewind.rmse < rows['kf-arrival'].rmse, `${name}: rewind ${rows.rewind.rmse} vs kf-arrival ${rows['kf-arrival'].rmse}`);
      assert.ok(rows.rewind.rmse < rows.naive.rmse, `${name}: rewind vs naive`);
    }
    const l = both.stats.local;
    assert.ok(l.frames > 150 && l.hits > 0.8 * l.frames, `local ${l.hits}/${l.frames}`);
    // The recording of the live run replays to the same scores (to within the 0.1 mm
    // rounding of the recording), with the settings it pinned.
    const rec = JSON.parse(JSON.stringify(both.recording));
    assert.equal(remoteOnly.recording, null, 'no recording unless asked');
    assert.equal(rec.meta.date, 'test');
    assert.equal(rec.meta.configPatch.estimators.authorityRecover, 3);
    assert.equal(rec.truth.length, 700);
    assert.ok(rec.measurements.some((m) => m.sensor === 'slow') && rec.measurements.some((m) => m.sensor === 'fast'));
    const replayed = byId(replayRecording(rec));
    for (const row of both.rows) {
      assert.ok(Math.abs(replayed[row.id].rmse - row.rmse) < 2e-3, `${row.id}: replay ${replayed[row.id].rmse} vs live ${row.rmse}`);
    }
  } finally {
    await mock.close();
  }
});
