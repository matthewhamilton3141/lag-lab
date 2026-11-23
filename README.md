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
| Rewind & replay | server reconciliation + lag compensation |
| Delayed horizon | delay-based netcode (PX4 drones, see below) |
| Adaptive predict | none (see below) |

## Run

```sh
npm start          # http://localhost:5190  (reading at /reading.html)
npm test           # headless sim tests
npm run bench      # RMSE table + latency sweep in the terminal
```

There are no dependencies. Node 20 or newer is enough.

## Layout

```
src/contracts.js        shared config, estimator list, WorldView shape (the contract)
src/sim/                deterministic sim: rng, target, sensors, robot, world, bench
src/sim/estimators/     the seven strategies + a shared constant-velocity Kalman filter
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

Other clips: `node scripts/make-clip.mjs` renders the before/after clips of the simulated scene (`node scripts/sim-recordings.mjs` first, for the two simulated ones). `docs/prior-art.md` is a sourced brief on what these techniques are called in tracking, robotics and games.
