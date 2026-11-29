import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, mergeConfig } from '../src/contracts.js';
import {
  PERCEPTION_OFF, ROBOT_CAMERA, perceptionPatch, perceptionState, normalizePerception, perceptionAvailability,
} from '../src/ui/perception.js';

const on = (ids) => ({ ...PERCEPTION_OFF, ...Object.fromEntries(ids.map((k) => [k, true])) });

test('all switches off: every live.* key is written as off', () => {
  assert.deepEqual(perceptionPatch(PERCEPTION_OFF), {
    live: { sceneryMap: false, localAppearance: false, localIdentity: false, remoteMirror: null, camera: null },
  });
  assert.deepEqual(perceptionState(DEFAULTS.live), PERCEPTION_OFF); // opt-in: off by default
});

test('each switch maps to the config the benches use', () => {
  const l = (ids, ctx) => perceptionPatch(on(ids), ctx).live;
  assert.equal(l(['scenery']).sceneryMap, true);
  assert.equal(l(['appearance']).localAppearance, true);
  assert.equal(l(['scenery', 'identity']).localIdentity, true);
  const m = l(['scenery', 'identity', 'mirror'], { remoteLive: true });
  assert.deepEqual(m.localIdentity, { views: 2 });
  assert.equal(m.remoteMirror, 'alternate');
  assert.deepEqual(l(['camera']).camera, {
    mode: 'robot', odometry: { scale: 0.03, walkM2PerM: 0.0004, jitterM: 0.01 }, register: { radiusPx: 3 },
  });
  assert.notEqual(l(['camera']).camera, ROBOT_CAMERA); // a copy, not the shared object
});

test('dependencies: identity needs the scenery map, the mirror test needs identity', () => {
  assert.equal(perceptionPatch(on(['identity'])).live.localIdentity, false);
  const noId = perceptionPatch(on(['scenery', 'mirror']), { remoteLive: true }).live;
  assert.equal(noId.remoteMirror, null);
  assert.equal(noId.localIdentity, false);
  assert.deepEqual(normalizePerception(on(['identity', 'mirror'])), PERCEPTION_OFF);
});

test('mirror test without a live remote model leaves identity plain', () => {
  const l = perceptionPatch(on(['scenery', 'identity', 'mirror']), { remoteLive: false }).live;
  assert.equal(l.localIdentity, true);
  assert.equal(l.remoteMirror, null);
});

test('patch round-trips through mergeConfig, and turning off really clears', () => {
  const full = on(['scenery', 'appearance', 'identity', 'mirror', 'camera']);
  let c = mergeConfig(DEFAULTS, perceptionPatch(full, { remoteLive: true }));
  assert.deepEqual(perceptionState(c.live), full);
  assert.equal(c.live.url, DEFAULTS.live.url); // other live.* untouched
  c = mergeConfig(c, perceptionPatch(PERCEPTION_OFF));
  assert.deepEqual(perceptionState(c.live), PERCEPTION_OFF);
  assert.equal(c.live.camera, null);
});

test('availability: each switch only where its live model runs', () => {
  const s = on(['scenery', 'identity']);
  const none = { fastLive: false, slowLive: false };
  for (const id of ['scenery', 'appearance', 'identity', 'mirror', 'camera']) {
    assert.equal(perceptionAvailability(id, s, none).enabled, false, id);
  }
  assert.equal(perceptionAvailability('scenery', s, { fastLive: true }).enabled, true);
  assert.equal(perceptionAvailability('camera', s, { slowLive: true }).enabled, true);
  assert.equal(perceptionAvailability('identity', PERCEPTION_OFF, { fastLive: true }).enabled, false);
  assert.equal(perceptionAvailability('mirror', s, { fastLive: true }).enabled, false); // remote not live
  assert.equal(perceptionAvailability('mirror', s, { fastLive: true, slowLive: true }).enabled, true);
  assert.match(perceptionAvailability('identity', PERCEPTION_OFF, { fastLive: true }).why, /Scenery map/);
});
