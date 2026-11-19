# Lag Lab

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
