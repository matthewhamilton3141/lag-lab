# Lag Lab

[![Split screen on real footage: without the technique the robot's estimate trails the RC car and jumps to a parked one; with it the estimate stays on the car](media/real-drift.gif)](media/real-drift.mp4)

*Real footage, real GPU detector answering about 240 ms late, half speed. Left: the newest answer, used as if it were now. Right: rewind & replay. The yellow brackets are where the robot believes the car is. [Full-quality video](media/real-drift.mp4). Footage: Mixkit (free licence).*

Game netcode ideas applied to a robot. A robot chases a moving target using two late, noisy cameras:

- a **local model**: fast (about 40 ms) but noisy
- a **remote model**: slow (about 220 ms with jitter) but accurate

Seven strategies run side by side on the exact same measurement stream. Each one drives its own robot:

| Strategy | Game twin |
|---|---|
| Newest arrival | none (the naive baseline) |
| Interpolate | entity interpolation |
| Dead reckoning | dead reckoning |
| Filter on arrival | none (a common bug) |
| Rewind & replay | rollback: rewind to the capture time (as lag compensation does), replay what came after, predict to now |
| Delayed horizon | delay-based netcode (PX4 drones, see below) |
| Adaptive predict | none (see below) |

## Run

```sh
npm start          # http://localhost:5190  (reading at /reading.html)
npm test           # headless sim tests
npm run bench      # RMSE table + latency sweep in the terminal
node scripts/perception-bench.mjs   # real local detector, closed loop, VLM-like referee (--profile gdino, --replay)
node scripts/obstacle-bench.mjs     # obstacles: collisions vs false stops for each disagreement rule
```

There are no dependencies. Node 20 or newer is enough.

## Layout

```
src/contracts.js        shared config, estimator list, WorldView shape (the contract)
src/sim/                deterministic sim: rng, target (and target3d), sensors, robot, world, bench
src/sim/estimators/     the seven strategies (rewind, adaptive, delayed and the Kalman filter
                        are re-exported from packages/lag-layer)
packages/lag-layer/     the latency layer as a dependency-free package: estimators, identity,
                        pose history
src/live/               real pixels: the 2D live driver, and in 3D the pinhole camera, rendered
                        room, blob/box -> 3D reading, two-camera fusion (camera3d, scene3d,
                        detect3d, stereo3d, pixels3d)
src/ui/                 canvas playground + error chart
reading.html            the long-form explainer
test/                   node:test suites
```

The headless UI check is at `/?smoke`, which sets `body[data-smoke]` to `pass` or `fail:<reason>`.

## Real footage

`scripts/footage.mjs` turns a video of one moving object into a recording, with the real GPU detector as the late camera (the detector must be reachable, see `remote/README.md`):

```sh
node scripts/footage.mjs all drift        # extract frames, reference track, one real-time run
node scripts/make-clip.mjs real-drift     # split-screen clip -> media/real-drift.mp4
```

Each footage has a folder in `data/footage/<name>/` with a `footage.json` (video file, what to ask the detector for, the object's real size). The video and its frames are not in git; `footage.json` has the source link.

Two things to know:

- There is no measured truth. The reference track is the same detector run offline on every frame and joined into one track, checked by eye (`ref-sheet.jpg`).
- Prediction only helps when motion is smooth over the delay. On `drift` (an RC car in smooth arcs) rewind & replay has a median error of 8.9 cm against 38.9 cm for "newest answer". On `juggle` (a ball kicked every half second) it is worse: 34.1 cm against 18.2 cm. (Median of each run's median error over the 5 live runs, frames the reference never saw left out; `test/adaptive.test.js` recomputes it.)

## Adaptive predict: knowing when not to predict

Same filter as rewind & replay (same gate, recovery, speed limit, association, cross-check). Only the last step changes: instead of pushing the newest state forward to now at full velocity, it pushes it forward by a gain `g` between 0 and 1. `g` is learned in hindsight from the history rewind already keeps: for each recent reading, "had we predicted across this same delay from the filter as it was back then, would it have landed closer than holding still?" The least-squares answer is the gain. Readings the gate rejected, and comparisons across a recovery, are left out. Each one is weighted by how sure the filter was, so a filter that has only just started doesn't count as evidence of unpredictable motion.

| Data | Newest arrival | Rewind & replay | Adaptive predict |
|---|---|---|---|
| `drift` footage, median error | 38.9 cm | 8.9 cm | 9.1 cm |
| `juggle` footage, median error | 18.2 cm | 34.1 cm | 19.6 cm |
| `juggle` footage, chase rmse (median run) | | 47.6 cm | 32.5 cm |
| 30 live ball recordings, rmse (median file) | 44.2 cm | 15.5 cm | 15.4 cm, no file worse by > 0.2 cm |
| sim bench rmse, wander / loop / zigzag | 48.5 / 49.1 / 48.1 cm | 25.4 / 24.4 / 27.5 cm | 24.6 / 23.7 / 26.6 cm |

The gain goes to about 0-0.4 on `juggle` and stays near 1 on smooth motion. Costs: on `juggle` it is still about 1.5 cm behind newest arrival (the learned gain trails each kick), and on the sim's `loop` the robot's chase is a little worse (47.7 vs 40.8 cm), because the estimate's velocity is scaled by the same gain. Textbook relatives: adaptive Kalman filtering and IMM (switching between motion models). The difference here is that the test is tied to the delay the robot actually has right now.

## Delayed horizon: is replay even the right core?

PX4 drones avoid replay: the filter runs a fixed `delayHorizonMs` (default 300) behind now, so every reading has arrived before it is fused, always in capture order, each exactly once. Then a prediction carries it forward to now. Readings older than one already fused are dropped. Given only the readings captured before now minus the horizon, it gives exactly rewind's estimate (`test/delayed.test.js`), so the two differ only in timing. On our data it never wins:

| Horizon | `drift` median | `juggle` median | sim wander rmse | sim zigzag rmse |
|---|---|---|---|---|
| rewind & replay | 8.9 cm | 34.1 cm | 25.4 cm | 27.5 cm |
| 0 ms (in order, drop the rest) | | | 28.3 cm | 29.9 cm |
| 100 ms | 8.9 cm | 34.1 cm | 33.1 cm | 36.1 cm |
| 200 ms | 11.1 cm | 38.8 cm | 39.3 cm | 46.7 cm |
| 300 ms | 15.5 cm | 42.9 cm | 45.4 cm | 57.8 cm |
| 400 ms | 17.2 cm | 46.3 cm | 58.3 cm | 75.5 cm |

A short horizon drops the GPU's late answers; a long one makes the fast local camera's fresh readings wait. PX4 gets away with it because its "carry forward to now" step integrates the drone's own IMU in real time; a target we only see through late cameras has no such sensor. What it saves is compute, and here there is little to save: rewind does 1.0 to 3.2 filter updates per reading and under 0.5 ms of CPU per second of data. Replay gets expensive with a big state (SLAM, many sensors, a 1 kHz IMU), which is where the delayed horizon earns its place.

## A second late sensor: a vision-language model

`remote/detectors.py` can also serve Qwen2.5-VL-3B (`MODEL=Qwen/Qwen2.5-VL-3B-Instruct ./run.sh`). You ask it to locate the target and it writes a box as JSON. On the scene it answers about 1.2 s late, about once a second (one frame in flight at a time), with a 5 cm median error and some answers more than 1 m off. Grounding DINO is about 0.25 s, 10 per second and 2 cm. Recordings are in `data/recordings/vlm/`: 10 live runs of 60 s, target at 0.6 m/s, speed limit 1.5 m/s, recorded on the GPU box itself so home upload speed plays no part (`tunnel/` holds earlier runs over a congested link).

Two changes were needed. `estimators.autoHistory` makes rewind keep at least the p95 lag plus 10 authority intervals of history (otherwise it drops the VLM's answers, and adaptive has nothing to learn from). It only ever raises `historyMs`, so the Grounding DINO results are unchanged. The speed limit has to fit the target: it is a physical fact the integrator supplies.

Note: `split-brain.mjs --remote-only` means the VLM plus a *simulated* local camera (honest, 30 cm noise, no decoys), not the VLM alone. "VLM alone" below is the same runs with the local readings removed.

| RMSE, median of 5 seeds | VLM alone | VLM + honest simulated camera | VLM + real local detector |
|---|---|---|---|
| Newest arrival | 131 cm | 44.7 cm | 75.0 cm |
| Rewind & replay | 215 cm | 26.2 cm | 74.5 cm |
| Adaptive predict | 147 cm | **22.2 cm** (best on every seed) | 74.5 cm |

- **VLM alone:** nothing beats newest arrival. At about 1.9 s of average staleness a 0.6 m/s wandering target is about a metre away, and it isn't predictable over that span. Adaptive gets back most of what rewind loses.
- **With an honest fast camera** the layer works: adaptive wins on every seed.
- **With the real local detector**, 3 of 5 runs fail: it locks onto decoys and a slow, sometimes-wrong VLM can't referee it. The default cross-check assumes the GPU is always right.

`estimators.localCheck.isolate: 'persist'` (opt-in) decides who is wrong by persistence instead. A VLM looks at every frame from scratch, so its mistakes rarely repeat; a tracking local detector stays on its decoy. One disagreement mutes nothing. Two in a row, with the two GPU answers consistent with each other, reset the filter onto the GPU and mute the local detector until a check passes (at most `muteMaxMs`). With `mult: 6`, so ordinary VLM noise isn't read as disagreement: VLM + local detector adaptive 74.8 / 74.5 / 12.1 / 103.5 / 1.8 -> 72.8 / 74.6 / 12.0 / 74.7 / 1.9 cm (s1-s5). That's a modest gain. Dropping exactly the local readings more than 30 cm off (an oracle) would give a 48.6 cm median, so most of the loss is the time before the second disagreement. On the 30 Grounding DINO recordings the same rule is slightly worse (median 15.4 -> 16.0 cm, worse on 21), because there the GPU really is right. So it stays off by default: no single fixed rule is right for both sensors.

`isolate: 'auto'` (also opt-in) picks the rule from the GPU's own record. A failed check that the very next check contradicts was a one-off: the local detector was fine just before and just after, so the GPU was wrong. Above 5% one-offs it switches to `persist` with `mult: 6`. Grounding DINO stays at 0-3.7% (all 30 recordings identical to the default rule); the VLM reaches 6.7-16% and switches after 17-44 s. Replayed, it gets most of `persist`'s gain. Live and closed loop (5 runs, `data/recordings/vlm/auto/`) it did not help: the median went 74.5 -> 64.1 cm but s1 got worse (74.8 -> 88.8), and time more than 1 m off was unchanged (about 39 s). The local detector's lock-ons last 3-5 s under either rule. That is about what isolating one costs with this referee: two VLM answers (2.4 s) plus its lag (1.25 s). So the limit is how fast and how often the referee looks, not which rule it uses. A shorter lock-on needs a faster check on the local detector itself, in perception rather than in the estimator.

## The fix was in perception: a learned scenery map

The local detector needed its own quick sanity check, one that doesn't wait for the referee. `scripts/perception-bench.mjs` is the yardstick: the real local detector on rendered frames, in closed loop (it searches near the estimate), with a simulated VLM-like referee calibrated on the live VLM runs. Answers come about 1.2 s late every 1.2 s, the median error is 5 cm, 12% are 15-40 cm off and 5% land on a decoy. It runs in sim time, with no GPU and no wall clock. Its baseline reproduces the live failure: local outliers on seeds 1-5 are 332 / 423 / 8 / 508 / 0, against 337 / 342 / 8 / 456 / 0 live. `--profile gdino` is the regression case, a fast, accurate referee with a 2.5 m/s target. `--replay` reruns the 30 Grounding DINO recordings.

Four approaches were tried, one each, all scored on that bench. All four removed every lock-on (VLM profile, seeds 1-10):

| | Adaptive rmse, median of seeds 1-10 | On-ball local readings | Assumes |
|---|---|---|---|
| None | 61 cm | 14,825 | |
| Motion consistency: only blobs that have moved | 4.3 cm | 17,092 | the ball moves (one that never has is invisible) |
| Appearance: highlight and round-vs-boxy score | 1.7 cm | 17,380 | the ball has a specular highlight (shape only: 6.3 s >1 m off, seeds 1-10) |
| Blob tracks: a blob still for 1.5 s is clutter | 4.0 cm | 17,139 | decoys are static |
| **Scenery map: background subtraction** | **2.6 cm** | **17,380** | a static camera |

`live.sceneryMap: true` (opt-in, `src/live/sceneryMap.js`) is the textbook fix for a static camera. The local detector keeps a per-pixel background learned from its own frames:

- It starts from the first frame. The roundest ball-sized blob is left out, so a ball at rest is still seen.
- The background brightens fast (0.1 s) and darkens slowly (10 s).
- It never learns within 0.8 m of the detection or the search hint, so the tracked ball isn't learned however long it stops.
- A threshold blob needs a few foreground pixels (45 gray levels darker than the background), so a learned square is ignored.
- A ball merged with a square is placed at the centroid of its foreground pixels.

It costs about 0.08 ms per frame. Results:

| Check | Without | With the scenery map |
|---|---|---|
| Live: real VLM, 5 runs recorded on the GPU box (`data/recordings/vlm/scenery/`), adaptive rmse s1-s5 | 74.8 / 74.5 / 12.1 / 103.5 / 1.8 cm | **4.6 / 4.2 / 1.8 / 5.7 / 1.8 cm** |
| Live: time more than 1 m off, total | 38.9 s | 0.0 s |
| Live: local readings more than 1 m off | 1143 | 0 |
| Bench, GDINO profile, adaptive median | 13.5 cm | 8.5 cm |
| Replay, 30 Grounding DINO recordings, adaptive median | 15.2 cm | 15.2 cm (perception-side, so replay can't change) |

What this means for the latency layer: once the fast sensor no longer fails silently, rewind + adaptive + self-sized history work with a 6x slower, sometimes-wrong referee. The VLM's own answers were as bad as before (on s2 the RMS error was 2 m), and the gate rejected the bad ones.

Limits:

- The camera here is fixed. On a camera that moves with the robot, the background has to be kept in world coordinates and warped in by the robot's pose, which is real work. Without it, the motion and appearance checks are the fallbacks.
- A new dark object counts as foreground for about 17 s.
- A ball partly over a square is biased by up to about 0.2 m.

### Harder scenes: which check covers what

All four approaches solve the plain bench, so `--stress` adds scenes that each break one assumption:

- `nohighlight`: dark balls are drawn without their specular spot.
- `movingsquare`: a dark square wanders at 0.5 m/s.
- `twin`: a second ball, identical to the target, wanders at 0.5 m/s, and the referee answers on it 10% of the time.

Time more than 1 m off, total over seeds 1-10 (VLM profile):

| Stress | None | Scenery map | Appearance | Blob tracks | Motion | Scenery + appearance | ...and `localCheck: null` |
|---|---|---|---|---|---|---|---|
| none | 64.8 s | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| nohighlight | 57.3 s | 0.0 | 6.2 | 0.0 | 0.0 | 0.0 | 0.0 |
| movingsquare | 84.4 s | 26.3 | 0.0 | 177.9 | 24.0 | 2.6 | 0.2 |
| movingsquare + nohighlight | 69.0 s | 18.5 | | | | 2.6 | 0.2 |
| twin | 103.2 s | 41.7 | 47.3 | 274.2 | 15.5 | 45.6 | |

The scenery map and appearance cover each other: static decoys of any look, and moving decoys that don't look like the ball. Set both `live.sceneryMap` and `live.localAppearance`. The scenery map then finds what moves (`detectWithScenery(..., { judge })`), and the appearance judge decides whether a moving blob is the ball. A ball touching a moving decoy is split at its highlight, or dropped. On the plain bench this scores exactly like the scenery map alone. Blob tracks follows a moving decoy and makes it worse than nothing, so it was not merged.

The remaining 2.6 s were not the detector, which had zero bad readings there. On seed 8 the very first VLM answer, 1.2 s in, lands on a square 8 m away. The default cross-check believes the GPU, so it mutes the correct local detector and coasts for 2.4 s until the next answer. The opt-in `isolate` rules make it worse (`persist` 1.8 s and `auto` 2.4 s even with no stress). With the cross-check off, it drops to 0.2 s, and the GDINO profile improves too (0.8 -> 0.0 s). Once the fast detector checks itself, the estimator's cross-check mostly hurts. It was built for a fast sensor that lies, and now the referee is the one that lies. It stays on by default, because the 30 replay recordings carry the old detector's lock-ons and need it. Live with the real VLM (5 runs, `data/recordings/vlm/scenery-appearance/`, both checks, `localCheck: null`), adaptive was 4.7 / 4.2 / 1.8 / 5.7 / 1.8 cm, the same as the scenery map alone, with 0 s more than 1 m off. Replaying those runs with the cross-check back on changes nothing by more than 0.1 cm. The live scene has no moving decoys, and on these seeds the VLM's early answers weren't far-off decoys, so this shows no regression, not the gain.

Still open:

- The twin. An identical moving decoy fools every per-frame check. Motion consistency (track continuity) does best (15.5 s), so that is the next piece. (Done since: see "Which ball? Identity from late answers" below; 13.1 s, all of it start-up.)
- A moving camera, for the scenery map.
- An object that is still when the map starts is learned as scenery, and for its first ~0.8 s of moving it isn't judged.

### A fast detector on real footage

`scripts/footage-local.mjs <name>` adds a fast local detector to the real-footage runs. It is closed loop: it searches near the adaptive estimate. The slow sensor is the real Grounding DINO, with exactly the answers and delays recorded live. The sim's dark-blob detector means nothing on a red car or a white ball, so each `footage.json` names an equally dumb one under `local`: red pixels for `drift`, bright pixels for `juggle`, with thresholds measured on the object versus the scene. Results are the median of 5 runs' median error, as in the table above:

| | `drift` adaptive | `drift` rewind | `drift` newest | `juggle` adaptive | `juggle` newest |
|---|---|---|---|---|---|
| GPU alone (as recorded) | 9.1 cm | 8.9 | 38.9 | 19.6 | 18.2 |
| + fast detector, told sigma 0.30 m (the sim default) | 9.8 | 9.5 | 6.7 | 20.9 | 18.1 |
| + fast detector, with the scenery map | 10.5 | 9.9 | 6.8 | 20.8 | 17.3 |
| + fast detector, sigma matched to its real error | 7.2 (0.03 m) | **6.0** | 6.8 | 17.9 (0.1 m) | 16.0 |

What real frames showed:

- **The scenery map has nothing to do on `drift`.** The red detector never locks onto a parked car: 105 of 115 frames are within half a car width, 0 are off by more than 2 widths, and the median error is 3.5 cm. The static decoys that dominate the sim aren't decoys to this detector.
- **The fast sensor's sigma decides who wins.** Told 30 cm, the filters smooth a 3.5 cm sensor and lose to newest arrival. Told the truth, rewind wins. The layer can't take sigma as a hand-set constant: it has to learn it per sensor, for example from the fast sensor's disagreement with the slow one. `localCheck` already learns that spread for its tolerance.
- **On `juggle` the decoys move.** They are the player's white shoes, plus floodlight flares that change the whole image (39 of 304 readings are more than 2 ball widths off). The scenery map can't help with moving decoys, as the stress test predicted. This clip needs an appearance or continuity check.

Caveats: the "truth" is the GPU's own offline track, the clips are 4.6 s and 12.4 s long, and the thresholds were set by looking at these clips.

### Learning the fast sensor's sigma: only for a detector that checks itself

`estimators.learnSigma` (opt-in) learns the fast sensor's 1-sigma from the one yardstick the robot has: at each GPU reading, its distance to the fast reading from the same moment. The median over a window, as a 2D gaussian's, gives the two sensors' noise combined, and the GPU's configured sigma is taken off. Effect on adaptive (`window: 100`):

| | Sigma fixed | Sigma learned |
|---|---|---|
| `drift`, clean red detector | 9.8 cm (0.30 m) | **6.2 cm** (it learns about 1 cm) |
| `juggle`, bright detector that jumps to shoes | 20.9 cm | 22.7 cm (17.9-22.1 over fixed sigmas: noisy) |
| Sim, both perception checks, VLM / GDINO profiles | 2.6 / 8.2 cm | 2.5 / 9.7 cm |
| Sim, plain detector with lock-ons, time >1 m off | 64.8 s | **110.5 s** |
| 30 GDINO recordings (replay, old detector with lock-ons) | 15.2 cm | **20.3 cm** |

It learns how noisy a detector is *when it is right*. A detector that also locks onto decoys is then trusted more while it drags the filter, so learning makes things worse. A tail test (a gaussian's 90th percentile is 1.82x its median; `tailRatio`) can't rescue it, because the referee's own mistakes make heavy tails too. A VLM's bad answers do, and so does the GPU jumping to a parked car on `drift`. With the test on, the `drift` win was gone and the replay was still worse (18.7 cm). So the order matters: first make the fast detector check itself (perception), then learning its sigma is safe and worth up to a third of the error on clean real footage. It stays off by default.

### Which ball? Identity from late answers

The twin defeats every per-frame check, because in any single frame it *is* the ball. What tells them apart is history, and the slow sensor has the history. It is late, but it is usually right about *which* object is the target. The fast detector is on time but has no idea which of two balls it wants.

`live.localIdentity` (opt-in, with `live.sceneryMap`; `src/live/identity.js`) splits the work that way:

- **Tracks.** The fast side keeps a track of every candidate the perception checks pass, with nearest-neighbour association and a constant-velocity prediction, and remembers each track's path for 5 s.
- **Votes, at capture time.** When a GPU answer arrives, it is matched to where each track *was* at the answer's capture time, not where it is now. The nearest track within 0.6 m gets a vote, unless the runner-up was nearly as close. A 1.2 s-old answer about the target matches the target's old position, even if the twin is standing there now.
- **The most-voted track is the reading**, wherever it is. The estimate no longer chooses (the hint is only used before there are two votes), so a fooled estimate can't steer the detector onto the decoy. Votes decay with a 30 s half-life, so one wrong answer can't flip it, and an early wrong identity gets outvoted.
- **Encounters.** When two tracks touch (within one ball width), the tracker can't be sure it kept them apart, so their votes are averaged. The next answers after they part settle it. A target that is hidden gives no reading, rather than the other blob, and its votes pass to a new track that starts where it could have gone.

Results, time more than 1 m off, seeds 1-10, with scenery map and appearance on:

| | Cross-check on | `localCheck: null` |
|---|---|---|
| twin, before | 45.6 s | 277.2 s (5 seeds follow the twin for the whole run) |
| twin, + identity | **14.6 s** | **13.1 s** |
| none / nohighlight / movingsquare, GDINO profile | unchanged | unchanged |

All of the remaining 13.1 s is start-up. Before the first two answers arrive (about 2.4 s), nothing can tell the balls apart. On 4 of the 10 seeds the start-up guess is the twin, and the votes move it to the target by 3.6-7.2 s. Not guessing (`waitIfSeveral`) was worse, 19.5 s, because the estimator then has nothing at all until the votes come.

On real footage, with the same tracker and distances scaled to the object's width:

| | Fast readings | Off by >2 widths | Error p50 | Adaptive | Adaptive, sigma learned |
|---|---|---|---|---|---|
| `juggle`, bright detector | 307 of 310 | 37 | 15.6 cm | 20.9 cm | 22.7 cm |
| `juggle`, + identity | 178 of 310 | **1** | **6.2 cm** | 18.8 cm | **17.6 cm** |
| `drift`, red detector | 105 of 115 | 0 | 3.5 cm | 9.8 cm | 6.2 cm |
| `drift`, + identity | 111 of 115 | 0 | 3.5 cm | 10.7 cm | 5.9 cm |

The detector on `juggle` stops jumping to the shoes: 1 bad reading instead of 37. It reports less often, because whenever the ball's track is lost it says nothing. And it confirms the sigma lesson: once the detector checks itself, learning its sigma helps on `juggle` too (18.8 -> 17.6 cm) instead of hurting. Newest arrival is still best on `juggle` (16.4 cm), because a juggled ball is not predictable over the GPU's delay. On `drift`, which has no moving decoys, identity changes nothing that matters.

What makes this general: it needs only candidates with a time stamp from the fast side, and answers with a capture time from the slow side. Identity comes from the slow sensor, geometry from the fast one, and the two meet in the past, at the capture time, which is the same move the estimators make with rewind and replay.

Live with the real VLM (5 runs on the GPU box, `data/recordings/vlm/identity/`, scenery map + appearance + identity, `localCheck: null`), adaptive was 4.7 / 4.2 / 1.7 / 5.7 / 1.7 cm, against 4.7 / 4.2 / 1.8 / 5.7 / 1.8 without identity, with 0 local outliers. The live scene has no twin, so this shows no regression with a real VLM's votes, not the gain.

## The latency layer as a package

`packages/lag-layer/` packages the general parts: rewind & replay, adaptive predict, delayed horizon, the gate, authority and speed-limit rules, `localCheck`, `learnSigma`, and identity from late answers. They sit behind one small API, with readings `{ sensor, tCapture, x, y, sigma }` in and the estimate now out:

```js
import { createLagLayer } from './packages/lag-layer/src/index.js';
const layer = createLagLayer({ authority: 'vlm', maxSpeedMps: 1.5, localCheck: null, identity: { objectWidthM: 0.2 } });
layer.candidates('cam', tCapture, blobs, { sigma: 0.03, nowMs }); // fast detector: all candidates
layer.push({ sensor: 'vlm', tCapture, x, y, sigma: 0.05 }, nowMs); // slow answer, whenever it lands
layer.estimate(nowMs);
```

It is not a copy. The sim's estimators and `src/live/identity.js` now re-export the package's modules, so every number in this README comes from the package's code. `test/lag-layer.test.js` drives live and real-footage recordings through the public API and through the sim's estimators, and checks that every tick's estimate and the final stats are identical. The perception-side checks (scenery map, appearance) depend on the sensor, so they stay in `src/live/`. The package's README has a "which options to use" table built from the results above, plus a self-contained example (`node packages/lag-layer/examples/two-sensors.mjs`: a twin and a VLM that is wrong 10% of the time; time >0.5 m off over 10 seeds was 309 s with no checks, 11.5 s with the cross-check and 6.6 s with identity).

## A moving camera

Everything above had a fixed camera that sees the whole scene. On a robot the camera moves, and that breaks two things: the scenery map (scenery slides across the pixels, so all of it looks new), and the meaning of a late answer (pixels in a 1.2 s old frame are relative to where the camera was 1.2 s ago). `live.camera: { mode: 'robot' }` puts a 10 x 6 m overhead camera (320 x 192 px, a quarter of the scene) on the robot that chases the estimate. Its pose comes from odometry with a 3% scale error, a random walk (0.0004 m²/m) and 1 cm jitter per frame. Both sensors see only that window. The slow answers are in camera pixels, and they are converted to the world with the pose at their capture time (`createPoseHistory` in the package).

Three pieces:

- **A world-frame scenery map** (`src/live/worldSceneryMap.js`). The background lives in world cells (16 per meter), not pixels. Each frame is warped into it with the camera's pose, and the background is warped back out to compare. Cells are learned from what the camera has seen. A cell never seen before is seeded from the current frame, except around the estimate, so the ball isn't learned as scenery.
- **Registration.** Odometry drifts, so each frame is matched against the map: a ±3 px integer search, then a fractional one, on blurred images, with a truncated squared cost. That gives a correction on top of odometry, like ROS's map -> odom. The whole-pixel stage uses every 4th point (it only has to find the basin), and the fractional stage uses all of them. On a laptop, the local detector then takes 3.3 ms per frame with registration (4.8 ms before the coarse stage), 0.9 ms with the world map alone, and 0.5 ms with the fixed camera's pixel map. The accuracy didn't change: pose p50 0.9 cm, the same per-seed errors.
- **Capture-time conversion.** Every frame's pose is stored. A late answer is converted with the pose when its frame was taken, not the pose when it lands.

Perception bench, VLM profile, seeds 1-10, 60 s, scenery map + appearance + identity, `localCheck: null`:

| | Adaptive rmse, median of seeds | Time >1 m off | Pose error p50 / p95 |
|---|---|---|---|
| fixed camera (the baseline) | 2.7 cm | 0 s | |
| moving, exact pose | 2.8 cm | 0 s | 0 |
| moving, odometry alone | 48.5 cm | 26.8 s | 31 / 151 cm |
| **moving, odometry + registration** | **2.9 cm** | **0 s** | **0.9 / 2.6 cm** |
| moving, no scenery map | 61.2 cm | 70.2 s | 0 |
| moving, the fixed camera's pixel map, no appearance check | 38.5 cm | 68.3 s | 0 |
| moving, world map + registration, no appearance check | 2.9 cm | 0 s | 0.9 / 2.6 cm |
| GDINO profile, fixed / moving + registration | 7.9 / 8.2 cm | 0 s | 1.2 / 2.8 cm |

Registration takes the moving camera back to the fixed camera's numbers. The world map does the work that the pixel map did: without the appearance check, the pixel map collapses on a moving camera (38.5 cm) and the world map doesn't (2.9 cm).

The bugs on the way are general:

- **Register against a frozen reference.** Registering against the map that the same frames are teaching drifts. The map and the pose move together, and even with perfect odometry they had drifted 0.3 m. The reference is the mean of each cell's first 20 sightings, and then it stops learning.
- **Blur before matching.** On sharp images, sub-pixel registration locks to whole pixels (1.6 cm off on an identical frame).
- **Keep the target out of the reference.** On one seed the ball's first position was seeded into the reference, registration then followed the ball, and the estimate ended 8 m off. Now the reference learns a cell only where the frame agrees with the background, and registration skips foreground points.
- **Use only points known at every shift.** Points that are known at some shifts and not others bias the search.
- **Convert at capture time.** Here, converting with the pose at arrival costs only 0.4 cm (3.3 vs 2.9 cm), because this camera follows the ball: the robot moves in the ball's direction during the lag, which cancels most of the error. A camera that pans away, or a robot that turns, doesn't get that luck. The package's pose test shows the full error: the distance driven during the lag.

**A wrong start-up guess was fatal.** With the twin, the moving camera first did far worse than the fixed one: 70.3 s >1 m off against 13.1 s. Two seeds had an rmse of 11 m and 2.3 m. With the moving square it was 58 s against 0.2 s, all from one seed. Traces of the two worst runs show that both are the start-up ambiguity from the identity section. At t=0 the window holds the ball and the decoy, and the first pick is the decoy. The robot drives after it, and the ball leaves the window at about 2 s, before the votes could correct anything. The VLM then finds no ball in 7 of 9 frames (47 of 49 with the square), and nothing ever brings the camera back. A fixed camera gets the same wrong guess, but the VLM still sees everything, and the votes fix it in a few seconds.

The fix is to not move on a guess. With `camera.holdUntilIdentified: true`, the robot stays put while identity has no target yet and sees more than one track, for at most 10 s (`world.setHold`; the estimate is not affected). The camera keeps both candidates in view until the late answers have voted:

| Moving camera + registration, seeds 1-10 | Time >1 m off, chasing at once | Holding until identified | Fixed camera |
|---|---|---|---|
| VLM profile, twin | 70.3 s | **13.5 s** (seed 4: 11 m -> 5.9 cm) | 13.1 s |
| VLM profile, moving square | 58.0 s | 0.5 s | 0.2 s |
| VLM profile, no decoy | 0 s | 0 s (never holds) | 0 s |
| GDINO profile, twin | 35.7 s | 35.2 s | 0.1 s |

The hold lasts 1.6-4.4 s on the twin seeds. Its remaining 13.5 s are seeds 6 and 8, which fail the same way with the fixed camera, so they are identity's problem, not the camera's. The moving square's rescue is not the hold. On that seed the tracker never saw two tracks, so the robot never held, and the run only changed by chance.

**A target that outruns the window.** In the GDINO profile the target moves at 2.5 m/s and leaves the 6 m-tall window in about a second, before the hold can matter (it lasts 370 ms on seed 4). The robot then followed the twin until the ball happened to cross the window again, 16 s later. Three opt-in pieces fix it:

- **"Not in this frame" is an answer** (`live.absentVotes`). A late answer that found nothing votes *against* every identity track that was inside that frame at its capture time. That is a remote reply with no detection at `minScore`, or `driver.slowAbsent(tCapture)` from an injected sensor. A track at -1.5 votes or less is known not to be the target, and the detector never falls back to it. Two net answers are needed, because a model sometimes says "nothing" when the target is there. At -0.5, one false "nothing" at start-up muted the real ball (3.3 -> 6.7 cm on one seed).
- **Search** (`camera.search`). Two "nothing" answers in a row, at least 1 s apart, with nothing found in between, mean the target is lost. The robot then stops chasing the estimate and drives the camera through views: first where the target was last reported, then camera-sized views over the world, nearest first. It leaves a view once an answer about a frame taken there found nothing. Any answer that finds something ends the search.
- **Stop coasting** (`estimators.maxCoastMs: 1000`). With no reading for 1 s, the estimate stays where the motion model put it and its velocity goes to zero, instead of flying off at the last velocity.

The bench's slow sensor now also says "nothing" about a frame where it didn't answer. That covers the ball out of view, and its random misses, read the harsh way: as false "nothing here" answers. Moving camera + registration + hold, seeds 1-10:

| Time >1 m off | Hold only | + absent votes | + search | + maxCoastMs (all) | Fixed camera |
|---|---|---|---|---|---|
| GDINO, twin | 35.2 s | 40.6 s | **3.9 s** | 3.9 s | 0.1 s |
| VLM, twin | 13.5 s | 12.4 s | 10.0 s | 10.4 s | 13.1 s |
| VLM, moving square | 0.5 s | | | 0.5 s | 0.2 s |
| VLM / GDINO, no decoy | 0 / 0 s | | | 0 / 0 s, identical per seed | 0 / 0 s |

(The absent-vote columns used a -0.5 threshold; the "all" column uses the -1.5 default.) Absent votes alone make the GDINO twin worse. They take the twin away from the detector, but nothing brings the ball back into view. They only pay off with the search. On GDINO seed 4 the search lasts 1.3 s and needs one view, where the ball was last reported, against 16 s lost before. On the VLM twin it also rescues part of seed 8. The coasting limit barely moves these numbers, because the search already decides where the robot goes, but a lost estimate no longer leaves the world. Still open: the VLM twin's seeds 6 and 8 fail with the fixed camera too. That is identity at start-up: on seed 8 the simulated VLM's first two answers are both about the twin (a 1% chance at its 10% twin rate), and on seed 6 the first answer matches no track, so the right identity comes at 4.8 s. Following a track that has a single vote, before there is an opinion, was tried and not kept. With the fixed camera it cut the twin's time >1 m off from 13.1 to 11.9 s, but it sent two good seeds to the twin (median rmse 4.8 -> 31.5 cm), because one vote is wrong too often. With the moving camera it changed nothing (10.4 s). The moving square's seed 8 (55 cm rmse, 0.5 s >1 m off) is start-up too, and the fixed camera has it as well (34 cm). For the first 2 s the moving square is the only candidate, until the ball's track appears, and then the detector moves to the ball and stays within 3 cm. The same trace shows why rejection needs two net answers: at 4 s a false "nothing here" puts the real ball's track at -1 votes.

**A camera that turns.** With `camera.heading: 'velocity'`, the body turns toward where it is going (up to 1.5 rad/s, when moving faster than 0.3 m/s), and the camera turns with it. Odometry then has a gyro with a 2% scale error, a 0.57°/s bias and a random walk, and each wheel step is integrated with odometry's own heading, so a heading error bends the path. Everything that maps between frame and world (the renderer, the world map, the detector, the identity tracks, "nothing in this frame", the search) now goes through the pose `{x, y, heading}`. Registration also searches the heading, a fractional search about the frame's centre starting at ±0.01 rad. With heading 0 every formula reduces to the old one exactly, and the earlier camera runs are bit-identical. Seeds 1-10, VLM profile:

| Turning camera | Adaptive rmse, median of seeds | Time >1 m off | Pose error p50 / p95 | Heading error p50 / p95 |
|---|---|---|---|---|
| exact pose | 2.9 cm | 0 s | 0 | 0 |
| odometry + gyro alone | 94.7 cm | 168.9 s | 55 / 358 cm | 17.2° / 35.4° |
| registration, position only | 86.0 cm | 125.2 s | 39 / 439 cm | 16.7° / 27.6° |
| **registration, position + heading** | **3.2 cm** | **0 s** | **1.0 / 2.7 cm** | **0.06° / 0.12°** |
| the same, converted at arrival | 3.5 cm | 0 s | 1.0 / 2.7 cm | 0.07° / 0.12° |
| GDINO profile, registered | 8.3 cm | 0 s | 1.2 / 4.1 cm | 0.08° / 0.13° |
| everything on, twin | 5.4 cm | 10.3 s (10.4 not turning) | 1.6 / 11.0 cm | 0.17° / 0.28° |
| everything on, GDINO twin | 11.5 cm | 6.3 s (3.9 not turning) | 2.5 / 22.8 cm | 0.15° / 0.30° |

Registering the position alone is no better than odometry: a heading error of a few degrees turns the whole frame, so no shift lines it up with the map. Two bugs on the way. First, turning pixel *indices* about the corner instead of pixel *centres*, which is off by R(½,½) - (½,½), up to 0.7 px. That was a near-constant 4.6 cm pose error (p95 5.4 cm), down to 1.0 cm once fixed. Second, a single pass per step size, which stopped 0.18° short on a 0.57° error, because heading and position are coupled. With an angle search each step size is now repeated until nothing improves. Costs: the fast-target twin case is worse while turning (6.3 vs 3.9 s >1 m off; the search drives at 3.5 m/s and turns hard, pose p95 up to 23 cm), and the rotated path is slower (a 60 s run takes 45 s on the box, against 18.5 s).

**Live, with the real VLM** (5 runs on the GPU box, `data/recordings/vlm/camera/`, every option above on). Adaptive rmse was 5.3 / 4.7 / 2.4 / 6.0 / 1.9 cm, against 4.7 / 4.2 / 1.7 / 5.7 / 1.7 for the fixed camera (`vlm/identity/`). Pose error p50 was 0.8-1.5 cm, registration worked on 1799 of 1800 frames, and there were 0 local outliers. The live scene has no twin, so it never held or searched. The first live attempt found a bug the bench couldn't: **Qwen2.5-VL localizes badly on a small image.** Sent the 320 x 192 crop, its answers had a median error of 54-74 cm, and the filter gated 29-39 of them per run, so the robot was tracking on the local detector alone. On the same scenes, offline, the full 640 x 384 world frame gave 5.7 cm, the crop 97.5 cm, and the crop upscaled 2x (nearest neighbour) 1.5 cm. The driver now sends the crop at 2x by default (`camera.remoteScale`), and live the VLM's median error became 1.5-2.3 cm with 0-1 answers gated. The bench's simulated VLM is equally good at any image size, so only a live run could show this. The general lesson: check a model's accuracy at the image size you will actually send it.

`node scripts/perception-bench.mjs --patch '{"live":{"sceneryMap":true,"localAppearance":true,"localIdentity":true,"camera":{"mode":"robot","odometry":{"scale":0.03,"walkM2PerM":0.0004,"jitterM":0.01},"register":{"radiusPx":3}}},"estimators":{"localCheck":null}}'` reproduces the registered row. The bench prints a camera table (pose error, time the ball was in view).

## A live twin: identity needs a slow sensor that knows which one

The twin in the bench is simulated, and so is the VLM's knowledge of which ball is the target: it answers about the twin 10% of the time. Live, the question is whether a real VLM can tell them apart. It can't, if they are identical. So the live twin (`split-brain.mjs --twin '<style>'`) is drawn with a mark that the local detector, a dark-blob finder, mostly can't see, and the real VLM is asked for "the black ball" as usual. First, offline, which mark does the VLM see (Qwen2.5-VL-3B, the robot camera's crop at 2x, target and twin both in view, how often its top box is the target / the twin)?

| Twin drawn | VLM: target / twin | Local side fooled (bench, no identity, >1 m off) |
|---|---|---|
| identical | 8 / 12 of 20 | 277 s |
| darker gray (body 58), or striped | 6-11 / 8-14 of 20 | |
| thin white ring at its edge (from 0.9 R) | 25 / 15 of 40 | 24.5 s |
| ring from 0.85 R | 31 / 9 of 40 | 5.5 s |
| ring from 0.72 R | 20 / 0 of 20 | 0 s (the local checks reject it) |

What the cheap detector can't see, a 3B VLM barely sees either: a mark is either visible to both or to neither. The live runs use the thin ring (5 seeds x 60 s each, `data/recordings/vlm/twin/`; adaptive rmse, cm):

| Live, thin-ring twin | Seeds 1-5 | Local readings on the twin | VLM answers on target / twin |
|---|---|---|---|
| fixed camera, scenery + appearance | 4.5 / 4.1 / 3.7 / 5.7 / 1.6 | 0-6 per run | 9-27 / 8-27 |
| fixed camera, + identity | 4.9 / **379** / 1.7 / **1047** / **184** | up to 1000 | 11-25 / 6-27 |
| moving camera, everything but identity | 5.7 / 4.8 / 3.0 / 6.1 / 2.9 | 0-8 | 10-41 / 1-18 |
| moving camera, everything on | 5.9 / 4.7 / **42.9** / 6.0 / **151** | up to 359 | 14-38 / 1-14 |

Live, the local checks were rarely fooled by the ringed twin. Identity was the problem. The VLM picked the twin on 14-88% of its answers, depending on the seed (seed 4, fixed: 27 of 38). Once its votes went to the twin, identity dragged a fast detector that had been right onto it. In the bench the opposite holds (the local side is fooled, the votes are right), and there identity is the fix. The rule: identity from late answers pays only when the slow sensor is better at *which one* than the fast detector's own rule. Two guards were tried and not kept:

- **Dominance** (no opinion unless the leader has twice the runner-up's votes) hurt in the bench (13.1 -> 33.5 s >1 m off) and didn't help live (2 of 5 seeds still failed, with either camera). Votes split after every encounter by design, so the contested cases went back to a local rule that was following the twin.
- **Vote purity** can't tell a sensor that is reliably wrong from one that is reliably right. On the moving camera's seed 3 the VLM chose the twin 30 times out of 34: purity 1.0.

The bench can now play a confused VLM (`--twin-rate 0.45`). There, nothing works, with or without identity: 277 s without it, 359 s with it. When both sensors are confused, no fusion rule can fix it. Two other things the live runs showed. Qwen2.5-VL always returns a box, so "nothing in this frame" (`absentVotes`) never fired live, and neither did the search: they need a model or a prompt that can say "not here".

## Does the slow sensor know which one? Ask it twice, mirrored

The live twin left a question: identity needs a slow sensor that knows which ball is the target, but the layer can't see that, so how can it know when to trust the votes? Vote purity can't tell reliably right from reliably wrong. A cheap test can, for one common failure. Offline, the same 40 scenes as above, each sent as it is and mirrored left-right (Qwen2.5-VL-3B, thin-ring twin, the robot camera's crop at 2x):

| Query | Answers on target / twin (of 80) | Picked the right-hand ball | Same ball in both views |
|---|---|---|---|
| "the black ball" | 48 / 32 | 60 of 80 | 18 of 40 |
| "the plain black ball" | 44 / 36 | 64 of 80 | 12 of 40 |
| "the black ball without a white ring" | 56 / 20 | 48 of 76 | 25 of 36 |
| "the all-black ball, not the one with a white rim" | 63 / 17 | 45 of 80 | 33 of 40 |

Asked for "the black ball", Qwen mostly picks **by position**: the right-hand ball, 75% of the time. That fits the live spread, the twin on 14-88% of answers depending on the seed: it would depend on which side the twin happened to be. A model that picks by appearance picks the same ball when the image is mirrored. One that picks by position picks the other one. Naming the difference in the query mostly removes the bias.

So the layer can measure it, live, at no extra cost (`live.remoteMirror: 'alternate'` and `localIdentity: { views: 2 }`). Every other frame sent to the VLM is mirrored, and its answer mirrored back and tagged with its view. Each answer and the one before it, from opposite views, are a mirror test, counted when a second track was there too. Identity has an opinion only while both of these hold:

- **The answers agree across views**: consistency (agree + 1) / (tests + 3) of at least 0.65. A sensor that is right 90% of the time scores 0.82. One that picks the right-hand ball 75% of the time scores 0.38.
- **They are decisive**: at least 70% of contested votes go to the track already leading. This catches a model whose mistakes come in streaks. Live, on the fixed camera's whole frame, Qwen was 50/50 on which ball, but 61% consistent with itself.

Otherwise identity stays out of it, and continuity decides as if identity were off. The bench can now play a position-picker (`--twin-bias 0.75`: the right-hand ball of the frame as sent, 75% of the time). Time more than 1 m off, 10 seeds, VLM profile, twin stress:

| Slow sensor | Fixed: no identity | identity | + mirror test | Moving camera: no identity | everything on | + mirror test |
|---|---|---|---|---|---|---|
| honest (twin 10% of the time) | 277.2 s | **13.1 s** | 34.3 s | 154.7 s | **10.4 s** | 26.6 s |
| by position, identical twin | 277.2 s | **197.4 s** | 323.5 s | 170.5 s | 69.8 s | **69.3 s** |
| by position, thin-ring twin | **74.9 s** | 194.7 s | 121.1 s | 61.1 s | 67.0 s | **41.6 s** |

Live, with the real VLM and the thin-ring twin (5 seeds, adaptive rmse in cm, `data/recordings/vlm/twin/`):

| Live, thin-ring twin | Seeds 1-5 |
|---|---|
| fixed camera, no identity | 4.5 / 4.1 / 3.7 / 5.7 / 1.6 |
| fixed camera, identity | 4.9 / **379** / 1.7 / **1047** / **184** |
| fixed camera, identity + mirror test | **4.4 / 4.2 / 3.5 / 5.7 / 1.5** |
| moving camera, everything on | 5.9 / 4.7 / **42.9** / 6.0 / **151** |
| moving camera, everything on + mirror test | **5.9 / 4.6 / 3.0 / 6.0 / 3.4** |
| fixed camera, descriptive query, identity | 4.5 / **511** / 1.7 / **504** / 1.5 |
| fixed camera, descriptive query, identity + mirror test | 4.6 / 4.2 / 3.5 / 5.7 / **107** |
| moving camera, descriptive query, everything on | **125** / 4.7 / 2.3 / 5.9 / 3.3 |
| moving camera, descriptive query, everything on + mirror test | 5.8 / 4.6 / 5.3 / 5.9 / 3.2 |

With the plain query, the mirror test turned five failures in ten runs into none. It did that by keeping identity out. Consistency ended at 0.30-0.65 and decisiveness at 0.28-0.61, so identity was held back on 89-96% of frames, and the fixed camera came out the same as with identity off. With this VLM and query, the mirror test makes identity safe, not useful. For identity to help, the slow sensor has to pass. Qwen didn't pass in any live setup, not even the one that looked best offline (the descriptive query on the moving camera's 2x crop: 33 of 40 scenes the same ball in both views). Live it was consistent on 58 of 97 contested tests (60%), and on seed 4 the twin never shared the crop with the target, so there was no test at all. What it costs and what it can't do:

- **A slower start.** With an honest VLM, identity now waits for three agreeing tests (four answers, about 6 s) instead of two votes (about 3.6 s). The 4 of 10 seeds that start on the twin stay there longer: 13.1 -> 34.3 s with the fixed camera. A first agreeing test is not enough. With a 1-in-2 prior instead of 1-in-3, a position-picker that agreed with itself by chance sent the estimate to the twin, and continuity kept it there (209.8 s on the ringed twin).
- **Decisive, consistent and wrong passes.** On the descriptive query's seed 5, Qwen picked the twin on 11 answers in a row (13 s), so both checks passed and identity followed it. No check without ground truth can catch that. Over the whole run Qwen was 21 / 23. At the fixed camera's 32 px/m the ring is about 2 px wide, and the descriptive query is close to chance there. On the 2x crop it got 79% right.
- **A sensor that picks by position by chance looks consistent too.** The bench's seed 5 drew the twin on 8 of 12 mirrored answers, where 3 were expected. With an identical twin and a position-picker, nothing works: no fusion rule fixes two confused sensors.
- **Mirroring must alternate over the frames actually sent.** The first live runs chose the view from the frame counter, and the client drops most due frames (`maxInFlight` 1), so nearly every frame sent had the same view. The bench couldn't show that, because its simulated VLM answers every capture.

**A bigger VLM passes, and there is still nothing to win.** Qwen2.5-VL-7B (fp16, 16.5 GB on the A10), the same 40 scenes offline:

| Query | 3B: on target / twin | 7B: on target / twin | 3B: same ball both views | 7B: same ball both views |
|---|---|---|---|---|
| "the black ball" | 48 / 32 | 56 / 19 | 18 of 40 | 26 of 35 |
| "the all-black ball, not the one with a white rim" | 63 / 17 | 66 / 9 | 33 of 40 | 31 of 36 |

The 7B picks the right-hand ball 60% of the time instead of 75%. Live it is slower: 2.8 s per answer on the fixed camera's whole frame, 1.6-1.9 s on the moving camera's crop (21 and 25-33 answers a minute, against 44 for the 3B). Thin-ring twin, 5 seeds, adaptive rmse in cm (`data/recordings/vlm/twin7b/`):

| Live, 7B | Seeds 1-5 |
|---|---|
| fixed camera, no identity | 4.4 / 4.1 / 3.8 / 5.6 / 1.5 |
| fixed camera, identity | 4.4 / **306** / **705** / 5.6 / 1.6 |
| fixed camera, identity + mirror test | 4.4 / 4.2 / 3.7 / 5.6 / 1.7 |
| moving camera, everything on | **126** / 4.7 / 3.5 / 5.9 / 3.1 |
| moving camera, everything on + mirror test | 5.7 / 4.6 / 2.6 / 5.9 / 3.4 |
| moving camera, descriptive query, everything on + mirror test | 5.8 / 4.6 / 2.7 / 6.1 / 3.6 |
| moving camera, descriptive query, no appearance check, no identity | 5.7 / 4.7 / 5.0 / 6.0 / 2.9 |
| same, identity | 5.7 / 4.6 / 5.1 / 6.1 / 3.2 |
| same, identity + mirror test | 5.8 / 4.6 / 5.1 / 6.1 / 3.4 |

On the moving camera, the 7B passed the mirror test for the first time. Identity was trusted for more than half the run on 6 of its 15 moving-camera runs (consistency up to 0.87, decisiveness up to 0.93), and nothing went wrong while it was. On the fixed camera's whole frame, where the ring is 2 px, it never passed (consistency 0.41-0.63). Without the mirror test, identity failed on 3 of 15 runs, the moving camera's seed 1 with a VLM that was right on 17 of 20 answers.

But identity had nothing to fix. With it off, the fast side was on the twin for at most 12 of 1,800 frames, even with the appearance check off: the moving camera keeps the ball in the middle of its crop and the twin rarely comes close. This live scene can show identity doing harm and the mirror test stopping it. It can't show identity helping. That needs a twin the fast side follows (the bench's identical twin, or one that crosses the target's path), and a slow sensor that can tell them apart.

## A twin that swaps places: identity helps, live

So the twin now goes to the target. With `--twin-motion swap` (src/sim/decoy.js, in both perception-bench and split-brain) it roams, heads for the target, rides on top of it for 1 s (one blob to the local detector), and leaves straight on along the target's path while the target wanders off. When they part, the twin is where a constant-velocity filter expects the target, so a detector that takes the blob nearest the estimate has to guess. `'{"mode":"swap","offsetM":0,"roamMs":[12000,16000]}'` is the version used below: 12-16 s between passes, about 3 passes a minute.

Two things had to change before the fast side was fooled at all:

- **The mark.** With the thin white ring, the fast side kept the target on almost every pass (it followed the twin for more than 1 s on 3-5 of 70 passes, whatever the geometry). The ring makes the twin's dark disc smaller, so the merged blob's centroid leans toward the target (0.28 m from it against 0.36 m from the twin as they part), and the nearest blob after the split is the target. The mark meant for the VLM was steering the fast detector. The twin is now drawn with a white **halo** just outside the ball (`{"haloGray":225}`, out to 1.25 R): the dark disc is the target's own, so only something that sees the halo can tell them apart. Then the fast side followed the twin on 30-43 of 70 passes, about the coin flip you'd expect.
- **The time between passes.** With a pass every 9 s, every mistake ends at the next pass anyway, and identity needs about two late answers after the split to switch, so identity off and on came out the same (136 vs 155 s >1 m off). With 12-16 s between passes, a detector that followed the twin stays on it.

Bench, 10 seeds, honest simulated VLM, halo twin, time more than 1 m off:

| Swap twin | No identity | Identity | + mirror test | + mirror test, no purity check |
|---|---|---|---|---|
| fixed camera, scenery + appearance | 249.7 s | **58.1 s** | 78.8 s | 69.6 s |
| moving camera, everything on | 218.2 s | **79.4 s** | 132.3 s | 105.7 s |
| fixed camera, no appearance check | 194.4 s | 136.8 s | 176.0 s | |
| moving camera, no appearance check | 206.1 s | 123.2 s | 188.8 s | |

Offline, the 7B sees the halo much better than the thin ring (the same 40 scenes as above, mirrored, the moving camera's crop at 2x): asked for "the all-black ball, not the one with a white rim" it picked the target 74 times and the twin 2, and the same ball in both views in 36 of 36 pairs (ring: 66 / 9, 31 of 36). On the fixed camera's whole frame it is much worse (58 / 11, 22 of 30), so the live runs use the moving camera.

Live, Qwen2.5-VL-7B on the box, moving camera with everything on, descriptive query, halo swap twin, 5 seeds x 60 s (`data/recordings/vlm/swap7b/`; adaptive rmse in cm, and the local readings, of 1,800, within 0.4 m of the twin):

| Live, swap twin | Seeds 1-5 | Local readings on the twin | VLM answers on target / twin |
|---|---|---|---|
| no identity | 241 / 7 / 379 / 277 / 307 | 3,750 | 108 / 14 |
| identity | **144 / 6 / 81 / 74 / 204** | **1,536** | 117 / 9 |
| identity + mirror test | 175 / 82 / 378 / 114 / 259 | 2,813 | 119 / 7 |

This is the first live scene where identity has something to fix, and it fixes much of it. With identity off, the fast side spent 42% of its readings on the twin, while the VLM was right on 108 of 122 answers. Identity cut that by 59% and lowered the error on every seed. It doesn't remove the twin altogether: each swap costs a few seconds before two late answers (about 2 s each with the 7B) outvote it.

The mirror test kept less than half of that gain (25% fewer readings on the twin, against 59%), and on seed 2 it made things worse (7 -> 82 cm). The 7B passed the test this time (the same ball in both views on 66 of 81 mirror tests, 81%), but identity was held back on 395-1,593 of 1,799 frames. Part of the reason is the purity check: in a swap, the VLM's corrections are votes for the track that is *not* leading, which is exactly what purity counts against. With purity off, the bench gets back part of the gap (132 -> 106 s on the moving camera). The rest is the skeptical start (three agreeing tests before any trust), which is paid again whenever the votes go quiet. Purity stays on by default: it is what caught the live streak of wrong answers above. The trade is now measured: the mirror test makes identity safe against a position-picking VLM (previous section) at the cost of much of its benefit against a fooled fast side when the VLM is right.

`node scripts/perception-bench.mjs --stress twin --twin-motion '{"mode":"swap","offsetM":0,"roamMs":[12000,16000]}' --twin-style '{"haloGray":225}' --seeds 1,2,3,4,5,6,7,8,9,10 --patch '{"live":{"sceneryMap":true,"localAppearance":true,"localIdentity":true},"estimators":{"localCheck":null}}'` reproduces the fixed camera's identity row.

### Making the mirror test cheaper, and checking its thresholds on fresh seeds

The mirror test's counts used to decay like the votes, by half every 30 s, so every quiet stretch sent trust back to the skeptical start. But whether a model picks by position is a property of the model and the query, not of the moment. With its own half-life (`mirrorHalfLifeMs`, now 120 s by default), the moving camera's honest swap row drops from 132.3 to 106.1 s >1 m off. The fixed camera barely moves (78.8 -> 77.4 s), and every position-picker row is unchanged, so it costs no safety. 600 s gives the same as 120 s. Turning the moving camera's hold-still off (`holdUntilIdentified`) makes every identity row worse (identity 79.4 -> 130.8 s), so the hold isn't the reason the mirror test costs more there.

The thresholds (consistency 0.65, purity 0.7, a prior of 1 agreeing to 2 disagreeing) were chosen while looking at the runs they were judged on. So: a grid of 27 settings (consistency 0.55 / 0.65 / 0.75, purity 0 / 0.7 / 0.8, prior disagreements 1 / 2 / 3), tuned on seeds 1-10 of three fixed-camera scenes (the honest swap twin, the swap twin with a position-picker, the wandering ringed twin with a position-picker), scored by the total time >1 m off. The defaults came 5th (448 s); the best was 432 s. Then the defaults, the two best and the baselines on seeds 11-30, which none of this had seen (total s >1 m off over the three scenes, 20 seeds each):

| Seeds 11-30 | No identity | Identity | Mirror test, defaults | Best two from tuning |
|---|---|---|---|---|
| fixed camera | 927 | 1,119 | 709 | 695 / 695 |
| moving camera | 814 | 892 | 692 | 682 / 683 |

Tuning bought 1-2%, well inside the seed-to-seed spread (a single seed ranges from 0 to over 50 s), so the defaults stay. Over a mix of an honest and a position-picking slow sensor, the mirror test is the best of the three on fresh seeds with either camera. Identity alone is best with the honest sensor (fixed: 124 s against 201) and worst with a position-picker on the ringed twin (581 s against 49).

Live, the longer half-life matters more. Ten seeds each now (the same setup as the live table above; `data/recordings/vlm/swap7b/`, the `cam-v2` runs use the 120 s default):

| Live, swap twin, 10 seeds | Local readings on the twin | Median adaptive rmse | VLM on target / twin |
|---|---|---|---|
| no identity | 9,211 (51% of frames) | 279 cm | 218 / 25 |
| identity | **3,289 (18%)** | **145 cm** | 244 / 18 |
| identity + mirror test, 30 s (5 seeds) | 2,813 of 9,000 (31%) | 175 cm | 119 / 7 |
| identity + mirror test, 120 s | 4,364 (24%) | 174 cm | 243 / 14 |

The mirror test now keeps 82% of identity's gain (it was 42%), and its consistency ended at 0.70-0.87 (it was 0.61-0.74). On seeds 1-5 alone, readings on the twin went from 2,813 to 2,291. Identity alone is still better with this VLM, which was right on 92% of its answers. What the gate buys is the position-picker case of the previous section.

### The blind spot, on purpose

A slow sensor that is decisive, consistent under mirroring and wrong passes every check. To show it rather than only state it, the live 7B was asked for the wrong ball, "the black ball with a white rim" (the twin), on the same swap scene (`wrong-*` in `data/recordings/vlm/swap7b/`, 5 seeds). It didn't become reliably wrong. It became unreliable: the twin on 75 of 130 answers (58%) with identity off. The mirror test noticed: consistency 0.47-0.70, identity held back on 483-1,571 of 1,799 frames, readings on the twin 2,968 against 4,082 with identity off. Asked for the ringed ball by name, this model split its answers instead of committing to the wrong one, and a split is what the mirror test is built to catch.

So the clean case is the bench's: a slow sensor that answers about the twin 90% of the time, the same in both views (`--twin-rate 0.9`, swap twin, 10 seeds, s >1 m off):

| Consistently wrong slow sensor | No identity | Identity | + mirror test |
|---|---|---|---|
| fixed camera | 249.8 s | 386.8 s | 321.6 s |
| moving camera | 197.0 s | 329.7 s | 365.2 s |

Both identity rows are worse than no identity, with the mirror test or without it. Nothing that only looks at the slow sensor's answers can catch this: it needs a third, independent opinion, or ground truth.

### The mirror test against the usual ways of checking a VLM

The field's usual checks judge one answer at a time: the answer's own token probability, agreement among several sampled answers (self-consistency), the same frame asked again mirrored (flip test-time augmentation), or a second model (a small ensemble). `scripts/vlm-gates/` runs them all offline on the same 40 scenes per kind (Qwen2.5-VL-7B and 3B, bf16, greedy; 4 samples at temperature 0.7 for the 7B), and scores each by AUROC: the chance that a right answer scores higher than a wrong one (0.5 is a coin).

| Model, query, scene | Wrong | Token prob. (free) | 4 samples (5x) | Flip (2x) | Other model | Mirror consistency |
|---|---|---|---|---|---|---|
| 7B, plain, whole frame, ring | 41% | 0.52 | 0.62 | 0.74 | 0.66 | 0.35 |
| 7B, plain, 2x crop, ring | 22% | 0.58 | 0.59 | 0.63 | 0.48 | 0.75 |
| 7B, descriptive, whole frame, ring | 16% | 0.66 | 0.76 | 0.90 | 0.67 | 0.68 |
| 7B, descriptive, 2x crop, halo | 2% | 0.97 | 1.00 | 0.49 | 0.99 | 0.97 |
| 3B, plain, 2x crop, ring | 38% | 0.77 | | 0.59 | 0.73 | 0.45 |
| 3B, descriptive, whole frame, ring | 31% | 0.57 | | 0.46 | 0.81 | 0.62 |

(All 12 cells: `python3 scripts/vlm-gates/analyze.py data/vlm-gates/*.jsonl`, which also prints the footage and wording tables below. Cells with 1-6 wrong answers give noisy AUROCs.)

- **No per-answer check is good where it's needed.** On the scenes where the VLM is often wrong, every check sits between 0.46 and 0.90, and none wins across scenes. The token probability, the only free one, is near perfect only where errors are rare. Five times the compute (samples) buys 0.59-0.76 on the hard scenes.
- **The stream-level number works.** Mirror consistency, which the live mirror test estimates for free from consecutive frames, falls as the error rate rises: Spearman -0.98 over the 12 cells (0.97 at 2% wrong, 0.35 at 41%). It answers a different question, whether to listen to the sensor at all, and that question has a good free answer where "is this answer right?" doesn't.
- **On hard scenes the two views disagree more than chance would explain.** If each view were right on its own with probability p, they'd agree p² + (1 - p)² of the time: 0.52 for the 7B's plain whole frame, observed 0.35. The 3B with the plain query picked the right-hand ball on 75% of crop-ring answers, as before. On these scenes the 7B has no fixed side (43-55% left), but its mistakes still flip with the view: 11 of its 15 wrong answers there were right when mirrored.

**"Not here."** Grounding almost never says no. With the target out of view and only the halo twin in the crop, the 7B drew a box on the twin for 39 of 40 frames (plain query) and 15 of 40 (descriptive). A yes/no question, "Is there {query} in the image?", is one forward pass, P(yes) read from the first token, 203 ms against 1,950 ms for grounding:

| P(yes) separates | Target in view vs only the twin | vs neither ball | Right at 0.5: present / twin only / empty |
|---|---|---|---|
| 7B, descriptive | **0.97** | 1.00 | 94% / 90% / 100% |
| 7B, plain | 0.90 | 1.00 | 97% / 33% / 100% |
| 3B, descriptive | 0.67 | 0.65 | 7% / 100% / 100% |
| 3B, plain | 0.79 | 0.87 | 65% / 88% / 93% |

With the 7B and a query that names the difference, the question works on these scenes, where the target always has the twin beside it (live, that turned out to matter: below). With the plain query it says yes to the twin, which is fair: the twin is a black ball. The 3B says no to almost everything when asked the descriptive question. The server now asks it when `PRESENCE=<p>` is set (`remote/detectors.py`), returns no detections when P(yes) is below p, and reports `pYes` with each answer. The layer already counts a "nothing" answer as an absent vote (`absentVotes`), and the moving camera searches when the target is lost.

**On real frames.** The repo's footage has no look-alike pair, so it can't test identity, but it can test the checks for false alarms. `scripts/vlm-gates/footage.py` runs the 7B on every 4th frame of the juggle clip (a soccer ball among bright shoes and floodlights) and the drift clip (a dark red car), scored against each clip's reference track:

| Real footage, 7B | Box on the object | Mirrored copy disagreed, of the right answers | P(yes): whole frame vs the half without the object |
|---|---|---|---|
| juggle, "a soccer ball" | 71 of 72 | 0 of 71 | AUROC 0.99 (yes on 97%, no on 16 of 16) |
| drift, "a dark red car" | 29 of 29 | 0 of 29 | AUROC 1.00 (yes on 97%, no on 23 of 23) |

"The half without the object" is the other half of the same frame, stretched back to full size. On real scenes with one clear object, the mirror test raised no false alarms, and the presence question said no on every frame without the object. That is the easy case: nothing in these clips looks like the target.

**Live, "not here" fired, and was mostly wrong.** The live swap scene with the descriptive query and `PRESENCE=0.5` (`pres-v2`, `pres-v3`: the same five seeds twice, `data/recordings/vlm/swap7b/`). For the first time, absent votes and the camera search ran live: 6-52 "nothing here" answers per run, and 2-23 s of searching. But split-brain now scores each one against the frame the VLM saw, and of 146 such answers in `pres-v3`, **120 had the target in view** (21 only the twin, 5 neither). The local readings on the twin went up, not down: 2,973 and 2,913 against 2,291 for the same seeds without the question (`cam-v2`).

The offline scenes had missed why: "present" there always meant both balls in view. A new scene kind, the target alone in the crop (`alone` in `scenes.mjs`; `presq.py` tries four wordings), shows it. Share answered yes, 7B, 40 scenes each:

| Presence question | Target alone | Target and twin | Only the twin | Neither |
|---|---|---|---|---|
| "the all-black ball, not the one with a white rim" | 68% | 98% | 10% | 0% |
| "an all-black ball without a white rim" | 38% | 55% | 0% | 0% |
| "a black ball" | 98% | 98% | 50% | 0% |
| "a black ball with a white rim around it" | 90% | 100% | 100% | 32% |

With both balls in view the model can compare them. With one, "is this the one without the rim?" is the "which one" question again with nothing to compare against, and no wording or threshold separates the target alone from the twin alone. What does work is the plain question with a low bar: "a black ball" at P(yes) 0.3 said yes on all 80 frames with the target in view and no on all 40 empty frames (and on 40% of twin-only frames). The server takes that as `PRESENCE=0.3 PRESENCE_QUERY="a black ball"`. Live (`pres-p3`), it fired 9 times in 5 runs (7 of them still with the target in view), and the twin readings were 2,717 against 2,291, inside the seed-to-seed spread (one seed alone ranges from 112 to 820).

So the presence check stays off by default. In this scene the moving camera almost always has a ball in view, so "not here" has little to do, and a wrong "not here" sends the camera searching away from a target it had. The case it is for, a target that really leaves the view, hasn't been run live yet.

## Obstacles: a safety-biased authority

The same two late sensors, asked a different question: is the path ahead clear? `scripts/obstacle-bench.mjs` (rules in `src/sim/obstacles.js`) has a robot drive along a path at up to 1.5 m/s and brake whenever it believes an obstacle is within 1.5 m. Obstacles appear 1-10 m ahead, one every 4 s on average, and don't move. 40% stay 1-4 s (a person stepping in), the rest 6-15 s (a parked cart). The robot has no planner, so it can only wait. The sensors, picked loosely from the repo's profiles:

- **fast** (local): 30 Hz, 40 ms late. Never sees 20% of obstacles, misses 10% of frames, and sees ghosts (0.3 a second, 0.1-0.6 s each).
- **remote** (VLM-like): about once a second, 1.2 s late. Never sees 2%, misses 5% of answers, and puts a one-off phantom in 3% of them.

Every rule faces the same obstacles, ghosts, misses and latencies (hashed per seed, frame and obstacle), so differences come from the rule.

The safety-biased rule: anything either sensor reports is believed until a **newer** measurement from a sensor **trusted to see that spot** rules it out. Each sensor's report is cleared on its own, by one remote "nothing there" captured after it, or by 5 fast "nothing there" frames captured after it. Fast frames clear a remote report only if the fast sensor reported the same spot (within 0.35 m) at the moment the remote did (within 200 ms): a sensor that is blind to an obstacle can't vouch for its absence. A remote answer that lands after the fast sensor watched the obstacle leave is old news, and is cleared as it arrives.

50 seeds x 60 s, totals. A false stop is the robot coming to a halt with no real obstacle within 2 m. False-stop time is the time it was told to stop with none there, waiting after an obstacle left included. The last column is against newest arrival.

| Rule | Collisions | False stops | False-stop time | Distance per run | Cost per collision avoided |
|---|---|---|---|---|---|
| truth (for reference) | 0 | 0 | 0 s | 38.5 m | |
| newest arrival (baseline) | 73 | 9 | 42 s | 45.1 m | |
| remote only | 136 | 97 | 336 s | 44.5 m | none avoided |
| either says obstacle (OR) | **27** | 77 | 387 s | 34.2 m | 1.5 false stops, 7.5 s |
| safety-biased | 30 | 73 | **156 s** | **38.0 m** | 1.5 false stops, **2.7 s** |
| safety-biased, only the remote clears | 21 | 173 | 591 s | 29.1 m | 3.2 false stops, 10.6 s |

- **Newest arrival is the fast sensor** (the fast-only rule gives the same 73 collisions), and nearly all of its collisions are obstacles the fast sensor can't see. Trusting only the remote is worse: it sees them, but 1.2-2.2 s late.
- **OR and the safety rule buy about the same number of false stops per collision avoided (1.5).** The difference is how long each one lasts. OR keeps the remote's last answer, 1-2 s old, after the fast sensor has watched the obstacle leave, so it waits 7.5 s per collision avoided. The safety rule lets the fast sensor withdraw what it saw leave: 2.7 s, and 38.0 m per run against 38.5 m for a robot that knows the truth.
- **It is 3 collisions behind OR.** Of its 30, 18 are obstacles the fast sensor can't see that appeared less than 2.5 s before the hit, before any remote answer could arrive (OR: 16). 3 are obstacles neither sensor sees, and 5 follow a single remote answer that missed the obstacle (OR: 8). The other 4 are the price of trusting the fast sensor at a spot: it reported something (a ghost, or a second obstacle) right next to one it can't see, so its "clear" counted there. OR has none of those.
- **Who may clear matters most.** Letting the fast sensor clear anything gives back almost every collision:

| Clearing rule | Collisions | False stops | False-stop time | Distance per run |
|---|---|---|---|---|
| fast clears anything (5 frames) | 68 | 48 | 87 s | 43.1 m |
| fast clears what it saw, 1 frame | 33 | 33 | 109 s | 39.7 m |
| fast clears what it saw, 3 frames | 31 | 58 | 128 s | 38.5 m |
| fast clears what it saw, 5 frames (default) | 30 | 73 | 156 s | 38.0 m |
| fast clears what it saw, 10 frames | 28 | 96 | 212 s | 36.9 m |
| default, but 2 remote clears needed | 26 | 75 | 210 s | 36.8 m |
| only the remote clears | 21 | 173 | 591 s | 29.1 m |
| only the remote clears, 2 needed | 12 | 181 | 893 s | 24.0 m |

The trade depends on how often the fast sensor is blind. With `--patch '{"sensors":{"fast":{"blindRate":0.05}}}'` newest arrival collides 18 times and the safety rule 9, at 5.6 false stops (8.3 s) per collision avoided. With `blindRate` 0 it is 1 against 0, at 41 false stops. With a fast remote (Grounding DINO-like: 10 Hz, 250 ms) OR and the safety rule both collide twice, and OR has fewer false stops (18 against 41, same time). So with a trusted sensor that answers in time, plain OR is enough. The safety rule earns its place when the trusted sensor is slow.

Limits: a 1-D path, obstacles that don't move, a robot that knows its own position exactly, and per-frame errors drawn independently (blindness is per obstacle). A collision removes the obstacle so the run can go on; a real one would be over. "Trusted to see that spot" is judged by position and time, not identity, which is where those 4 collisions come from. The sensor rates are assumptions, not measurements of real obstacle detection. `node scripts/obstacle-bench.mjs` prints both tables (about 14 s on one core). `--patch` changes any parameter, and `--seeds` / `--seconds` the run size.

## Three dimensions

Everything above happens on a floor seen from above. With `world.dims: 3` (or the playground's World switch, or `node scripts/bench.mjs <motion> --3d`) the target flies, and readings, estimates and robots get a height `z` (0 to `world.depth`, 6 m). 2D stays the default and is bit-identical to before: the same numbers from `npm run bench`, the replay A/B over the 30 recordings, and the perception bench.

What changes:

- **The target** (`src/sim/target3d.js`). wander, loop and zigzag keep their 2D path in x and y, draw for draw, and add a height that changes on its own (a drone). A new motion, `throw`, is a ball thrown, falling under gravity and bouncing on the floor, then thrown again once it has settled.
- **The cameras** (`measure3d` in `src/sim/sensors.js`) sit at the middle of the near wall, 4 m up (`world.camera3d.pos`, or `sensors.<name>.pos` for a camera of its own). Across the line of sight a reading is as good as in 2D. Along it, depth is much worse, and gets worse with distance, as it does for stereo or for depth from apparent size: `depthNoiseM` (0.8 m local, 0.25 m remote) at 8 m, times (range / 8 m)². Each reading carries its full 3x3 covariance (`m.cov`).
- **The filter** (`packages/lag-layer/src/kf.js`) is 3D when its first reading has a `z`: state [x, y, z, vx, vy, vz], each reading weighted by its own covariance. The gate keeps the same false-rejection rate (chi-square 99%: 9.21 with 2 dof becomes 11.34 with 3). Every estimator and the robot (now a drone) work in 3D. `test/sim3d.test.js` checks the noise model, that rewind is still order-independent, that a 3D filter with round noise gives the 2D filter's x and y, and the results below.

The ladder holds. Estimate rmse in cm, 5 seeds x 60 s:

| | Newest | Interpolate | Dead reckoning | Filter on arrival | Rewind | Delayed | Adaptive |
|---|---|---|---|---|---|---|---|
| 2D wander | 48.5 | 74.4 | 33.4 | 45.8 | 25.4 | 45.4 | **24.6** |
| 3D wander | 118.7 | 87.2 | 93.3 | 60.0 | 49.8 | 77.1 | **47.3** |
| 3D loop | 125.8 | 99.5 | 96.9 | 66.8 | 49.3 | 72.1 | **47.1** |
| 3D zigzag | 105.9 | 81.5 | 84.3 | 57.0 | 48.2 | 80.0 | **45.6** |
| 3D throw | 124.9 | 123.3 | 103.0 | 99.9 | 71.5 | 145.7 | **69.8** |

Rewind & replay and adaptive predict stay best everywhere, and the same order holds below them. The errors roughly double, and almost all of that is depth: with depth as good as direction, 3D wander gives rewind 33.8 cm.

**Knowing which way the camera is unsure.** Rewind on 3D wander:

| Cameras | With each reading's covariance | Round noise of the same size |
|---|---|---|
| both at the near wall | 49.8 cm | 55.7 cm |
| the local one moved to the side wall | **37.7 cm** | 59.7 cm |

From two viewpoints, one camera's bad axis is the other's good one. A filter that knows that (the covariance) gets a third better. One that treats noise as round does worse than with a single viewpoint, because it lets the side camera's depth errors in at full weight. Newest arrival gets worse too (231.7 cm), because it just takes the latest reading, depth error and all.

**A ball under gravity.** A constant-velocity predictor is wrong by g the whole time the ball is in the air. `estimators.gravity` (m/s²) lets the Kalman filters predict a fall, and `estimators.floor` ({ z, restitution, roll }) a bounce. With only the remote camera, so every prediction spans its 220 ms lag, and nearly perfect readings to isolate the prediction (rewind rmse):

| Prediction | In flight | Within 0.5 s of a bounce or throw | All |
|---|---|---|---|
| constant velocity | 51.9 cm | 109.1 cm | 88.8 cm |
| gravity | **18.9 cm** | 137.6 cm | 104.0 cm |
| gravity and the floor | **17.7 cm** | **63.4 cm** | **49.0 cm** |
| same, restitution guessed 0.8 (true 0.6) | 17.7 cm | 65.2 cm | 50.3 cm |

Gravity alone is worse overall. In the air it cuts the error by almost two thirds, but more than half the time the ball is near a bounce, and then gravity predicts it falling through the floor. Knowing where the floor is fixes that, and the guess at how bouncy it is barely matters. With both cameras and normal noise (`--patch '{"estimators":{"localCheck":null,"gravity":9.81,"floor":{"z":0.11,"restitution":0.6,"roll":0.85}}}'`), rewind goes 70.7 -> 53.6 cm and the delayed horizon 145.9 -> 97.7. What stays hard is the throw itself: nothing in the readings says when someone will pick the ball up again.

Two things found on the way:

- **The speed limit is a 2D-world fact.** The thrown ball falls at up to about 9 m/s, and the 6 m/s limit clipped every falling velocity, which made gravity look useless (64 -> 88 cm) until it was raised. `bench.mjs throw` and the playground now use 12 m/s for the throw.
- **The local cross-check (`localCheck`) needs real noise.** It compares the local reading with the GPU's at the same moment and mutes the local camera when they disagree by more than a few of their sigmas. With near-perfect sensors (1 mm) that is under a centimeter, so on the throw it muted good readings (rewind 10.8 cm without it, 73.5 with it). With the default noise it is neutral in 3D (49.8 vs 49.5 cm).

In the playground, pick World "3D: it flies". Drag the map to turn it, and double-click to reset the view. Each object has a shadow on the floor and a dotted line down to it, which is how height reads in a flat picture. Each reading is drawn with a streak two sigma long each way along its long axis, which points back at the camera: the picture of "depth is the weak axis". "Thrown ball" and "Filters know gravity and the floor" appear in 3D. `/?dims=3&motion=throw&gravity` opens straight into it.

"Local camera reads real pixels" swaps the simulated local sensor for the rendered camera of the next section, in the browser (`src/live/pixels3d.js`, about 4 ms a frame with a precomputed noise table). The camera moves to the wide mount, its view cone is drawn in the room, and a picture-in-picture shows each frame it renders: the blob it found ringed, a pixel-for-pixel loupe on it, and the distance its size gave with its sigma. Rate, Latency and Jitter still apply; noise and misses come from the picture. `/?dims=3&pixels` opens with it on.

### 3D from real pixels

The cameras above are a noise model. Now the pictures are real (rendered), and so is the GPU. A pinhole camera on the near wall (`src/live/camera3d.js`; 640 x 384, 6 m up, 120° wide, so 95% of the room is in view) renders the room in perspective. The ball is ray-traced, so its outline is what a lens sees, with its soft shadow and pixel noise (`src/live/scene3d.js`). Two detectors turn the picture into a 3D reading (`src/live/detect3d.js`): the direction from the ray through the ball's centre, the distance from its apparent size (a ball of known radius, 0.11 m, corrected for how a sphere stretches toward the edge of the picture), and a covariance that says how sure each is.

- **Local**: the same cheap dark-blob detector as in 2D, at 30 Hz. The blob's area measures the size. It ignores blobs touching the picture's edge: a ball cut off by the frame looks small, so far, and its range comes out meters too long.
- **Remote**: Grounding DINO on the GPU box, sent the same frames. Its box gives the centre and, through a fitted correction, the size (below).

**How good is a reading?** Random balls in view, error of the reading by range (`node scripts/vision3d.mjs calib` for the local detector; `remote-calib --url ...` for the GPU, correction fitted on half the frames and checked on the other half):

| Range | Local: across the line of sight | Local: along it (bias) | Grounding DINO: across | Grounding DINO: along, corrected (bias) | The 3D sim's local camera assumes |
|---|---|---|---|---|---|
| 4-6 m | 0.2 cm | 12.6 cm (+9.5) | 1.2 cm | 28.9 cm (+20) | 31 cm |
| 8-10 m | 0.4 cm | 28.1 cm (+5.9) | 1.6 cm | 72.6 cm (+29) | 101 cm |
| 10-12 m | 0.5 cm | 38.5 cm (-4.0) | 1.7 cm | 89.2 cm (+3) | 151 cm |
| 12-14 m | 0.7 cm | 54.0 cm (-16.5) | 1.8 cm | 130.8 cm (-33) | 211 cm |

The model's shape holds: direction is nearly perfect, and depth is 50 to 100 times worse and grows with range. The local blob is the better ruler. Grounding DINO's boxes are about 1.5 px too big in radius whatever the range, a fixed margin, not a proportion (raw, that reads the ball meters too near: 3.7 m at 11 m), and even corrected its range is 2-2.5x worse than the blob's. The local bias comes from the highlight, a light spot inside the blob that makes the ball look smaller and so farther. Qwen2.5-VL-7B, tried the same way on the 4 m camera, found the ball on 76% of frames at 1x and 97% at 2x (1.5 s each), with the direction to 1-3 cm, but its boxes are too noisy to range by: 0.5-1.2 m off even corrected. The detectors' claimed sigmas (`DETECT3D_DEFAULTS`, `BOX3D`) come from these runs.

**Closed loop, offline** (`vision3d.mjs loop`): the local sensor from pixels, the remote the simulated one, 3 seeds x 60 s, rmse in cm:

| | Newest | Dead reckoning | Rewind | Adaptive |
|---|---|---|---|---|
| wander, simulated local camera | 131.1 | 102.3 | 52.2 | 49.8 |
| wander, local from pixels | 44.9 | 30.3 | **25.8** | **25.5** |
| throw, simulated local camera | 141.6 | 116.0 | 71.0 | 69.5 |
| throw, local from pixels | 63.9 | 46.8 | 136.9 | 134.9 |
| throw, pixels, gravity + floor + accelNoise 10 | 63.9 | 46.8 | **45.1** | **43.4** |

**Live** (`vision3d.mjs live`): real time, the local camera from pixels, and the remote the real Grounding DINO on the A10, sent every frame it could take (one in flight; 340-490 answers a minute, 100 ms round trip). Each answer's best box becomes a 3D reading by size and lands when it really arrives. Its readings were within 1 m of the ball on 63-82% of answers, with a median 3D error of 46-76 cm: the direction is right, the range is the box's. 3 seeds x 60 s, rmse over the three (`data/vision3d/`):

| Live, Grounding DINO | Newest | Dead reckoning | Filter on arrival | Rewind | Delayed | Adaptive |
|---|---|---|---|---|---|---|
| wander | 49.7 | 30.3 | 42.2 | 26.3 | 46.9 | **26.1** |
| throw | 69.3 | **46.4** | 140.9 | 125.3 | 207.1 | 123.2 |
| throw, gravity + floor + accelNoise 10 | 70.0 | 46.6 | 71.5 | 48.2 | 101.0 | **45.9** |

The live numbers match the offline ones, so the simulated remote was a fair stand-in. Three things this shows:

- **Better readings make a better estimate on the drone**, about twice as good as with the simulated cameras (rewind 52 -> 26 cm), live as offline.
- **On the thrown ball, better readings made the filters twice as bad.** The pixel readings are precise and say so. A constant-velocity filter is badly wrong at every bounce and doesn't say so (accelNoise 4, against a ball whose velocity flips in one tick). So after each bounce, correct readings look impossible and the gate throws them away, and the filter coasts until the remote's persistence pulls it back. The simulated camera's depth noise had hidden this: its readings were vague enough to pass. Turning the gate off (offline, 4 m camera) brought the throw back to 63 cm but hurt the drone (42 -> 63), where the gate earns its keep. What works for both is a motion model that is honest about what it can't predict: gravity and the floor for what is known, more process noise for what isn't. With a better sensor, the model's own error has to be stated too.
- **With a good, fast local camera, dead reckoning is as good as anything on the thrown ball** (46 cm). It projects only 40 ms from a line fit through the last quarter second, so it never trusts a model long enough to be wrong by much. Rewind and adaptive only match it once they know the physics. The ladder of section 4 assumed a noisy fast sensor; with a precise one, the simplest predictor that respects capture times is already close.

### A second camera

One camera measures direction to half a centimeter and distance to forty. A second one on the side wall (`SIDE_CAMERA3D` in `src/live/pixels3d.js`: 6 m up, 110°, `world.camera3d2`) measures the first one's distance as its direction. `src/live/stereo3d.js` fuses the two readings by their covariances (information-weighted, so each camera counts along the axes it sees well), but only if their lines of sight pass within 30 cm of each other (`rayGap`); otherwise, or when only one camera finds the ball, one reading goes alone.

**Where to mount it** (`vision3d.mjs stereo-calib --camB '{json}'`, 3000 random balls, error of one reading at 10-12 m from camera 1; `data/vision3d/stereo/`):

| Camera 2 | Both see it | Camera 1 alone | Camera 2 alone | Fused | Rays only (size ignored) | Fused claims |
|---|---|---|---|---|---|---|
| side wall, 5 m up, 90° | 91% | 39.2 cm | 52.5 cm | 0.9 cm | 0.9 cm | 0.9 cm |
| side wall, 5 m up, 120° | 86% | 39.5 | 87.8 | 1.3 | 1.3 | 1.1 |
| **side wall, 6 m up, 110° (chosen)** | **93%** | 38.8 | 78.6 | **1.2** | 1.2 | 1.1 |
| near corner, 100° | 95% | 38.8 | 83.2 | 1.8 | 1.8 | 1.5 |

The two lines of sight pass a median 0.4 cm apart (99th percentile 2.1 cm). Fusing is thirty times better than either camera, the fused sigma is honest, and size hardly matters any more (rays alone do as well). The chosen mount trades a little sharpness for coverage.

**Closed loop** (`vision3d.mjs loop --patch '{"world":{"camera3d2":...}}'`, local from pixels, remote simulated, 3 seeds x 60 s, rmse cm):

| | Newest | Dead reckoning | Rewind | Adaptive |
|---|---|---|---|---|
| wander, one camera | 44.9 | 30.3 | 25.8 | 25.5 |
| wander, two cameras | 35.9 | **8.6** | 9.4 | 9.4 |
| throw + physics, one camera | 63.9 | 46.8 | 45.1 | 43.4 |
| throw + physics, two cameras | 52.8 | 25.7 | **20.3** | 20.4 |
| throw, no physics, two cameras | 52.8 | 25.7 | 147.6 | 147.5 |

A drone tracked to 9 cm through a 40 ms local camera and a 220 ms remote. Newest arrival stays high because every remote answer, 220 ms stale, yanks it back. The last row is the thrown ball's lesson again, louder: the sharper the readings, the more a filter that doesn't know about bounces throws away. In the playground, "And a second camera, on the side wall" appears under real pixels; `/?dims=3&pixels=2` opens with both.

### A look-alike that flies

Two balls on the same line of sight look alike in direction and differ only in the distance one camera measures worst. `src/sim/decoy3d.js` is built to exploit that: a second, identical ball roams the room, then rides 1 m in front of the target on camera 1's line of sight for 1.2 s, hiding it, and leaves straight on at the target's velocity (where a filter coasting on the target expects the target). One camera takes the blob nearest where the estimate would appear. Two cameras pair every blob in one picture with every blob in the other whose lines of sight meet, fuse each pair, and take the fused point nearest the estimate in 3D. While the decoy hides the target from camera 1, both pairings meet: camera 1's line of sight passes through both balls. Both fused points are sharp, though, so the one 1 m from the estimate is plainly not the target. With no estimate yet and two balls that both fit, the pixel camera sends nothing until the remote's first answer says which ball is the target. Nothing in the pictures can say that.

`vision3d.mjs loop <motion> --twin` (remote simulated, and always on the target; 3 seeds x 60 s, rmse cm; `data/vision3d/twin/`):

| | Readings on the look-alike | Newest | Dead reckoning | Rewind | Adaptive |
|---|---|---|---|---|---|
| wander, one camera, no look-alike | - | 44.9 | 30.3 | 25.8 | 25.5 |
| wander, one camera, look-alike | 19.1% | 94.0 | 102.2 | 67.0 | 64.8 |
| wander, two cameras, look-alike | 1.8% | 66.5 | 81.7 | **19.0** | **19.0** |
| figure eight, one camera, no look-alike | - | 52.4 | 33.2 | 27.4 | 27.6 |
| figure eight, one camera, look-alike | 19.4% | 126.2 | 128.7 | 46.2 | 45.5 |
| figure eight, two cameras, look-alike | 3.2% | 106.6 | 111.5 | **11.4** | **11.3** |
| figure eight, two cameras, no look-alike | - | 41.0 | 7.9 | 6.8 | 6.7 |

The second camera cuts readings on the decoy by a factor of 6 to 10, and the filters with the look-alike flying are better than one camera without it. Dead reckoning and newest arrival don't recover. They take each reading as it comes, with no gate, so even 2-3% wrong readings throw them by a meter. The filters' gate removes the few that get through. In the playground, "A look-alike flies too" appears under real pixels (`/?dims=3&pixels=2&twin`), drawn hollow, so you can watch camera 1's picture show one ball where there are two.

### Recording it

`/?demo` is set up for a screen recording. It opens on seed 2 at 4 s, in 3D, with both cameras on pixels and the look-alike, dark. The side panel, transport and chart are hidden, the view fills the window, and one line at the bottom says what the look-alike is doing. Its first pass starts about 2.5 s after load and is over by 9 s. With two cameras the robot stays within 8 cm the whole way. `/?demo&pixels=1` is the same run with one camera, and the robot gets dragged 1.7 m onto the look-alike at about 4.5 s. Recorded back to back, the two make the before and after. Space pauses, R restarts, and any other parameter (`seed`, `at`, `theme=light`, `twin=0`) overrides the preset. A 1280×720 window on a Retina screen records at 2560×1440. For a square post, use a 1080×1080 window. The label in the top left shows how far the robot's estimate is from the target.

`node scripts/record.mjs --url "/?demo&pixels=1" --secs 9 --out one.mp4` records it without a screen recorder: headless Chrome steps the sim exactly 1/30 s per frame (`?record`), so the video is smooth however busy the machine is. The default size is 1280×720 at 2× (2560×1440). It needs ffmpeg and the server running (`--base` if it isn't on :5190).

`/duel.html` is the same run side by side: one camera on the left, two on the right. They share a seed, so the target and the look-alike fly the same paths in both. Readings that land on the look-alike turn red, as does the robot's error once it's pulled more than 0.5 m off. The newest cloud AI answer is labeled with its age, with a line to where the ball is now. Each camera's dashed line of sight is to the ball it found in the newest frame the robot has received, so it trails the ball by the camera's latency (about 40 ms): it never shows what the robot doesn't know yet. Each side has its robot's error over the last 8 s. Time slows to 0.4× while the look-alike hides (`?slow=1` turns that off), and at the end the top line gives each side's worst error during the pass. Seed 2: one camera is pulled 2.0 m off, two cameras never more than 22 cm. To record it at 1920×1080: `node scripts/record.mjs --url /duel.html --w 1600 --h 900 --scale 1.5 --vw 1920 --secs 15 --out duel.mp4`.

`/duel.html?clean` is the version for a video watched on a phone. It drops the camera pictures, headers, streaks and small labels. The view follows the action at 2.4× zoom, the balls are drawn bigger and labeled "real ball" and "fake ball", and the robot is a bold cross that turns red and gets a "robot" label while it's more than 0.5 m off. Captions go on top in the edit. `&slowLeave=700` shortens the slow motion after the look-alike peels off.

Not in 3D yet: the playground's live GPU mode (its local camera does read pixels in 3D) and `split-brain.mjs` (with the VLM, the scenery map, identity and the moving camera), the perception bench and the obstacle bench. They work on 2D pictures of a floor. In 3D, the real GPU runs through `scripts/vision3d.mjs live` only.

Other clips: `node scripts/make-clip.mjs` renders the before/after clips of the simulated scene (`node scripts/sim-recordings.mjs` first, for the two simulated ones). `docs/prior-art.md` is a sourced brief on what these techniques are called in tracking, robotics and games. `docs/prior-art-identity.md` does the same for identity and the mirror test: the check itself is a known idea (LLM-judge position consistency, flip test-time augmentation), Qwen2.5-VL's side bias is documented, and what we found no precedent for is folding the mirror into frames already being sent and using the score to gate a slow sensor's identity votes.

## License

MIT, see [LICENSE](LICENSE). The real footage in `media/` is from Mixkit under its free licence.
