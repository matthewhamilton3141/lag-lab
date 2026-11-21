# Lag Lab

[![Split screen on real footage: without the technique the robot's estimate trails the RC car and jumps to a parked one; with it the estimate stays on the car](media/real-drift.gif)](media/real-drift.mp4)

*Real footage, real GPU detector answering about 240 ms late, half speed. Left: the newest answer, used as if it were now. Right: rewind & replay. The yellow brackets are where the robot believes the car is. [Full-quality video](media/real-drift.mp4). Footage: Mixkit (free licence).*

Game netcode ideas applied to a robot. A robot chases a moving target using two late, noisy cameras:

- a **local model**: fast (about 40 ms) but noisy
- a **remote model**: slow (about 220 ms with jitter) but accurate

Five strategies run side by side on the exact same measurement stream. Each one drives its own robot:

| Strategy | Game twin |
|---|---|
| Newest arrival | none (the naive baseline) |
| Interpolate | entity interpolation |
| Dead reckoning | dead reckoning |
| Filter on arrival | none (a common bug) |
| Rewind & replay | server reconciliation + lag compensation |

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
src/sim/estimators/     the five strategies + a shared constant-velocity Kalman filter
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
- Prediction only helps when motion is smooth over the delay. On `drift` (an RC car in smooth arcs) rewind & replay has a median error of 6 cm against 41 cm for "newest answer". On `juggle` (a ball kicked every half second) it is worse: 35 cm against 17 cm.

Other clips: `node scripts/make-clip.mjs` renders the before/after clips of the simulated scene (`node scripts/sim-recordings.mjs` first, for the two simulated ones). `docs/prior-art.md` is a sourced brief on what these techniques are called in tracking, robotics and games.
