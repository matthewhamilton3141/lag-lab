# lag-layer

A latency layer for robots that use slow or cloud AI perception (a VLM, a GPU detector across a network) as a late sensor, together with a fast local detector. It has no dependencies. It is plain JavaScript (ES modules, Node 20+ or any browser), with types in `index.d.ts`.

You give it readings stamped with their **capture time**. They can arrive in any order and up to seconds late. You ask it where the target is **now**:

```js
import { createLagLayer } from 'lag-layer';

const layer = createLagLayer({ authority: 'vlm', maxSpeedMps: 1.5 });

// whenever any answer reaches you (nowMs = your clock at arrival):
layer.push({ sensor: 'vlm', tCapture: 41200, x: 2.31, y: 0.84, sigma: 0.05 }, nowMs);
layer.push({ sensor: 'cam', tCapture: 42370, x: 2.40, y: 0.80, sigma: 0.03 }, nowMs);

// every control tick:
const e = layer.estimate(nowMs); // { x, y, vx, vy, sigma } or null
```

What it is not: a general sensor-fusion stack (use robot_localization, PX4's EKF or Autoware for odometry, IMU and GPS). It handles one job, a target seen by sensors that answer late, and it does that job well.

## What it does

- **Rewind & replay.** A late reading is applied at its capture time, and everything after it is replayed. For a reading that is 1.2 s late, this is the textbook-best way to handle out-of-sequence measurements ("reprocessing"). It is also what robot_localization's `smooth_lagged_data` and fighting-game rollback do. The answer depends only on what was captured when, not on arrival order (readings with the same capture time are applied in arrival order).
- **Adaptive prediction** (`estimator: 'adaptive'`, the default). It predicts ahead to now only as far as recent readings show that predicting across this delay has paid off. On smooth motion it predicts fully, and on a kicked ball it backs off.
- **Self-sizing history.** The history grows to fit the slowest sensor's lag (a 1 Hz VLM that answers 1.3 s late still fits).
- **The authority wins by persistence.** The slow sensor (`authority`) is gated like any sensor, so one wrong answer can't wreck the estimate. After 3 rejected answers in a row, the filter resets onto it. A speed limit means an answer that would need the target to teleport doesn't count.
- **Identity from late answers** (`identity`). The fast detector hands over *every* candidate it sees. The layer tracks each one, and each slow answer votes for the track that was where the answer says, *at the answer's capture time*. The most-voted track is the target. This is what tells the target from an identical-looking decoy: the slow sensor knows *which* object it means, and the fast one knows *where* it is now.
- **Optional:** a cross-check of the fast sensor against the slow one (`localCheck`), and learning the fast sensor's noise online (`learnSigma`).
- **3D.** Give readings a `z` and the filter tracks [x, y, z] (the first reading decides). A reading may carry its 3x3 covariance `cov`, for a camera that is much less sure of depth than of direction; the filter then weighs each axis by it. For a falling target, `gravity` (m/s²) and `floor` ({ z, restitution, roll }) let it predict a fall and a bounce. The estimate then has `z` and `vz` too. Not in 3D: `candidates()` and identity.

## Which options to use

| Your situation | Setting | Why (measured in Lag Lab, see the repo README) |
|---|---|---|
| Always | `maxSpeedMps`: the target's real top speed | Teleporting answers are rejected only if this is set. The default of 6 m/s fits a fast ball. |
| Always | `authority`: the slow sensor's name | Default `'slow'`. |
| The fast detector can lock onto decoys and nothing else checks it | keep `localCheck` (the default) | On 22 live recordings it cut the worst rmse from 36 to 21 cm. |
| Moving decoys that look like the target (a second ball, another robot, a player's shoes), **and a slow sensor you have checked can tell them apart** | `identity: { objectWidthM }`, and `localCheck: null` | Sim twin: 277 s more than 1 m off -> 13 s (all of it start-up). Real juggling footage: bad fast readings 37 -> 1. Live, with a VLM that picked the twin on 14-88% of its answers, identity turned 1.6-5.7 cm into up to 10 m: it hands the slow sensor's confusion to the fast detector. |
| Moving decoys, and you haven't checked the slow sensor's "which one" | `identity: { objectWidthM, views: 2 }`, send every other frame to the slow model mirrored left-right (mirror its answer back) and push it with `view: 1` (the others `view: 0`) | Identity has an opinion only while answers from the two views pick the same track and are decisive. Live, Qwen2.5-VL picked by position (the right-hand ball 75% of the time); with this, 5 failed runs in 10 became 0, because Qwen never passed and identity stayed out (the same result as identity off). Cost: a slower start with an honest sensor (sim twin 13 -> 34 s >1 m off), and much of identity's gain when the fast side is the one fooled: live, a twin that swaps places with the target and Qwen2.5-VL-7B (right on 92% of its answers), identity alone cut local readings on the twin by 64% (10 seeds), with `views: 2` by 53% (it was 25% before its counts got their own, longer half-life, `mirrorHalfLifeMs` 120 s). |
| The fast detector checks itself (identity, or your own perception checks) | `localCheck: null` | The cross-check then mostly hurts. It believes the slow sensor's wrong answers and mutes a correct fast detector. |
| You don't know the fast sensor's noise | `learnSigma: { window: 100 }`, **only** with a self-checking fast side | Clean detector: 9.8 -> 6.2 cm. With a detector that locks onto decoys: worse (15.2 -> 20.3 cm). |
| Motion that isn't predictable over the delay | `estimator: 'adaptive'` (default) | It backs off prediction. Even so, on a juggled ball the newest reading is still best (16.4 vs 17.6 cm): no estimator can predict what isn't predictable. |
| The target can leave the sensors' view | `maxCoastMs: 1000`; with identity, call `absent()` when the slow sensor finds nothing | With no readings the estimate stops instead of flying off. A "nothing in this frame" answer votes against the tracks that were in that frame, so a camera following a decoy stops following it. In Lag Lab, with a search on top, a fast target that left a robot camera's view cost 3.9 s >1 m off instead of 35 s. |
| You want each reading fused exactly once, at a fixed delay | `estimator: 'delayed'`, `delayHorizonMs` | PX4-style. A fresh reading waits the horizon, and later ones are dropped. |

With identity, a fast detector calls `candidates()` instead of `push()`:

```js
const layer = createLagLayer({ authority: 'vlm', maxSpeedMps: 1.5, localCheck: null, identity: { objectWidthM: 0.2 } });

// each fast frame: every candidate the detector found (meters, best first)
const used = layer.candidates('cam', tCapture, [{ x, y }, { x, y }], { sigma: 0.03, nowMs });
// slow answers still go through push(): they vote and they update the filter
layer.push({ sensor: 'vlm', tCapture, x, y, sigma: 0.05 }, nowMs);
```

`candidates()` pushes the candidate it picks and returns it (use it to aim your detector's search window), or returns null. Until two answers have voted, it takes the candidate nearest the estimate (within `gateM`). After that it takes the target track's candidate, or none if the target isn't among them.

## Example

`node examples/two-sensors.mjs [seconds] [seed]` runs a self-contained scene with no Lag Lab code. A fast detector (33 ms, 2 cm) sees the ball and an identical twin, unlabelled. A VLM answers 1.2 s late every 1.2 s, and 10% of its answers are about the twin. Totals over seeds 1-10, 60 s each:

| | Median error (median of seeds) | Time > 0.5 m off, total | Seeds with any |
|---|---|---|---|
| Newest arrival | 3.8 cm | 72.3 s | 10 |
| Layer, no checks | 102.6 cm | 309.1 s | 7 |
| Layer, default cross-check | 3.2 cm | 11.5 s | 7 |
| **Layer, identity, cross-check off** | **3.2 cm** | **6.6 s** | **2** |
| Layer, identity + cross-check | 3.2 cm | 11.5 s | 7 |

The cross-check rescues the lock-ons, but it believes the VLM's wrong answers (0.6 s on most seeds). Identity removes both problems. Its 6.6 s comes from two seeds whose start-up guess was the twin, before enough answers had voted.

## API

`createLagLayer(options?)` returns a layer with these methods:

- `push(reading, nowMs)`: reading = `{ sensor, tCapture, x, y, sigma, alts?, view? }`. `nowMs` is when it reached you. `view` (with `identity: { views: 2 }`): 1 if the frame was sent mirrored, else 0.
- `candidates(sensor, tCapture, cands, { sigma, nowMs })`: one fast frame. Frames must come in capture order.
- `estimate(nowMs)` returns `{ x, y, vx, vy, sigma }`, or null before the first reading.
- `stats()` returns `{ rewinds, replayed, dropped, gated, recoveries, implausible, associated, identity? }`.
- `absent(tCapture, inside)`: the slow sensor looked at the frame captured at tCapture and found nothing. `inside(p)` says whether a point was in that frame (leave a margin). With identity on, every track that was inside gets a vote against it, and at `rejectBelow` (-1.5) it is never picked. Returns false without identity.
- `reset()`, `options()`, `identity()` (the tracker, for debugging).

`createPoseHistory({ historyMs = 30000, maxGapMs = 1000 })` keeps the camera's (or robot's) pose over time, for sensors that move. `add(t, { x, y, heading? })` stores a pose. `at(t)` interpolates (heading the short way round), or returns null outside the history or inside a gap longer than `maxGapMs`. `toWorld(t, p)` and `toCamera(t, p)` convert a point with the pose at time t. Convert a slow answer with `toWorld(tCapture, p)`, the pose when the frame was taken, before you `push()` it:

```js
const poses = createPoseHistory();
poses.add(tFrame, cameraPose);                       // every frame
const w = poses.toWorld(answer.tCapture, answer.xy); // when the late answer lands
if (w) layer.push({ sensor: 'vlm', tCapture: answer.tCapture, ...w, sigma: 0.05 }, nowMs);
```

Options: `estimator`, `identity`, `gateM`, plus every key of `LAYER_DEFAULTS` (`src/defaults.js`, each one commented). An unknown key throws, and `undefined` means the default. The identity tracker is also exported on its own (`createIdentityTracker`, `lag-layer/identity`) for use with a different filter.

## Limits

- **2D position, constant velocity, one target.** The motion model is a constant-velocity Kalman filter. A bounce or a kick makes it lag, whatever the timing.
- **One authority.** Every other sensor counts as "fast" for the cross-check and for learnSigma.
- **One clock.** `tCapture` must be on the robot's clock. A capture stamp that is off by 100 ms rewinds to the wrong moment, and the layer doesn't estimate clock offsets.
- **History.** Readings older than the history (1.5 s, or more once it has sized itself) are dropped (`stats().dropped`).
- **Identity is only as good as the slow sensor's "which one".** The layer can't tell a slow sensor that is consistently wrong about which object is the target from one that is right: both give clean, decisive votes. Measure it offline on your scene first (how often its answer is the target and not the decoy), at the image size you will send. `views: 2` catches two failures without ground truth: a sensor that picks by position (mirrored, it picks the other object) and one that is undecided (votes split between tracks). It can't catch a sensor that is decisive, mirror-consistent and wrong: live, Qwen once picked the twin 11 times in a row, and identity followed. Naming the difference in the query helps more than any guard (Qwen on the 2x crop: 60% -> 79% right), and only if the difference is visible at the size sent. On the fixed camera's whole frame it was close to chance.
- **Identity start-up.** With two identical candidates, nothing can tell them apart before the first two votes (two slow answers plus their lag). The start-up guess can be wrong.
- **Moving camera.** The layer works in whatever frame you give it. With a moving camera, convert detections to a world frame using the camera's pose *at capture time* (`createPoseHistory`), not at arrival. The pose itself has to be good: in Lag Lab, odometry alone drifted to a 31 cm median pose error and a 48 cm tracking error, and registering each frame against a world-frame scenery map brought both back to about 1 and 3 cm. That registration is perception, so it lives outside the package (`src/live/worldSceneryMap.js`).
- **Losing the target.** If the camera's view follows the estimate, a wrong start-up guess can take the real target out of view before any slow answer can vote, and then neither sensor sees it again. Holding the robot still while identity has no target yet (Lag Lab's `holdUntilIdentified`) fixes that for slow targets, but not for one that leaves the view before the first votes. `absent()` takes a decoy away from the detector, but the layer doesn't search: driving the camera back to where the target could be is up to the robot (Lag Lab's `camera.search`). Set `maxCoastMs` so the estimate doesn't fly off meanwhile. See the moving-camera section of the Lag Lab README.
- **Perception-side checks** (background maps, appearance tests) depend on the sensor, so they stay in your detector. The layer needs a fast side that doesn't fail silently. Identity gives it that for moving decoys, and the cross-check gives a weaker version.

## Tests

`npm test` here runs the self-contained API tests. In the Lag Lab repo, `test/lag-layer.test.js` also checks that the layer gives bit-identical estimates and stats to the sim's estimators on live and real-footage recordings. The sim now imports its estimators from this package, so every number above comes from this code.
