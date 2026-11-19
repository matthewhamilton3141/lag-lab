// Split brain contract: the robot side (browser or node) renders what its camera sees,
// runs a cheap LOCAL detector on it right away, and ships some frames to a REMOTE
// detector on a GPU box. The remote answers late; the answers are injected into the
// world with their original capture time, so every estimator sees real latency.
//
// Owned by the integrator. Agents read it, they do not change it. The Python server
// mirrors the SCENE and PROTOCOL constants in remote/scene.py and remote/server.py.

/** Camera frame: top-down, 8-bit grayscale, the whole 20 x 12 m world. */
export const FRAME = {
  width: 640,
  height: 384,
  pxPerM: 32,
  // pixel (px, py) covers world [px/32, (px+1)/32) x [py/32, (py+1)/32).
  // A detection centre (cx, cy) in pixels maps to world (cx / 32, cy / 32) meters.
};

/**
 * Scene drawn into every frame. Everything except the target and the pixel noise is
 * fixed for a given seed (use rng.streamFor(seed, 'scene') on the JS side).
 * Gray levels are 0 (black) .. 255 (white).
 */
export const SCENE = {
  floor: {
    base: 200,
    noiseAmp: 18,        // smooth value noise, +/- this many gray levels
    noiseScaleM: 1.5,    // feature size of that noise
    gridEveryM: 1,       // 1 px lines
    gridGray: 185,
  },
  target: {
    radiusM: 0.4,        // a dark ball seen from above
    bodyGray: 30,        // darkest point of the body
    rimGray: 90,         // lambert-style shading: body -> rim toward the bottom-right
    highlightGray: 235,  // specular spot, radius 0.25 R, centred at (-0.35 R, -0.35 R)
    shadow: { dxM: 0.12, dyM: 0.12, radiusScale: 1.1, darken: 40 }, // soft-edged, drawn first
  },
  distractors: {
    squares: { count: 5, sideM: 0.7, gray: 35 },          // same darkness and area as the ball: fools a threshold detector
    paleBalls: { count: 4, radiusM: 0.4, bodyGray: 150, rimGray: 185, highlightGray: 240 }, // same shape, wrong shade
    marginM: 1.0,        // keep away from the walls and from each other (>= 1.0 m edge to edge)
  },
  pixelNoiseSd: 4,       // per-frame gaussian sensor noise, gray levels
};

/**
 * HTTP protocol of the remote detector (remote/server.py). The server binds 127.0.0.1
 * only; the robot side reaches it through an SSH tunnel:
 *   ssh -N -L 8765:localhost:8765 ubuntu@<box>
 * so nothing is exposed to the internet. CORS allows http://localhost:* and
 * http://127.0.0.1:* origins so the playground can call it from the browser.
 *
 * GET  /health
 *   -> { ok: true, model: string, device: string, dtype: string, query: string }
 *
 * POST /detect?id=<int>&t=<int>[&q=<text>]     body: the frame as image/png (grayscale PNG)
 *   -> { id, t, model, inferMs, queueMs,
 *        dets: [{ cx, cy, w, h, score, label }] }   pixels in the received image, best first
 *   `id` and `t` are echoed untouched. `t` is the robot's own capture time, so no clock
 *   sync between machines is needed (same trick games use: the server echoes the
 *   client's input sequence number). The GPU runs one frame at a time; queueMs is how
 *   long the frame waited for it, inferMs is preprocessing + model + postprocessing.
 *   A frame older than PROTOCOL.staleMs by the time the GPU is free is skipped:
 *   -> { id, t, skipped: 'stale', dets: [] }
 */
export const PROTOCOL = {
  defaultUrl: 'http://localhost:8765',
  defaultQuery: 'a black ball',
  staleMs: 1000,
};

/**
 * Live config, merged into the world config under `live` (see DEFAULTS.live in
 * contracts.js). A sensor whose `source` is 'live' captures nothing inside the world;
 * the live driver feeds it via world.inject().
 */
export const LIVE_DEFAULTS = {
  url: PROTOCOL.defaultUrl,
  query: PROTOCOL.defaultQuery,
  minScore: 0.15,      // remote: take the best detection at or above this score, else it's a miss
  maxInFlight: 4,      // remote: frames allowed in flight at once; extra frames are dropped (counted)
  remoteSigmaM: 0.05,  // 1-sigma reported for remote measurements (calibrate against truth)
  localSigmaM: 0.30,   // 1-sigma reported for local measurements
  localGateM: 3.0,     // local detector only looks for blobs within this distance of its hint
  localThreshold: 80,  // local detector: pixels darker than this are "ball-ish"
};

/**
 * World additions (src/sim/world.js):
 *   world.inject({ sensor: 'fast'|'slow', tCapture, x, y, sigma })
 *     Queue a measurement taken at tCapture (world ms, <= world t). The world assigns
 *     `id`, and delivers it to every estimator on the NEXT step(), stamping tArrive with
 *     that step's t. Injected measurements appear in view().recent like simulated ones.
 *   config.sensors.<name>.source: 'sim' (default) | 'live'
 *
 * Live driver (src/live/driver.js):
 *   createLiveDriver({ world, fetchImpl = fetch, encodePng, nowMs = () => performance.now() })
 *     -> {
 *       tick(),              // call once after every world.step(); captures frames by rateHz,
 *                            // runs the local detector, posts remote frames, never blocks
 *       health(),            // Promise<{ ok, model, device, dtype, query } | { ok:false, error }>
 *       stats(),             // see LiveStats
 *       lastFrame(),         // { t, frame: {width, height, data: Uint8Array gray}, local: Det|null,
 *                            //   remote: { tCapture, dets: Det[] } | null }
 *       inFlight(),          // [{ sensor:'slow', tCapture, x, y }] truth at capture, for drawing
 *       stop(),
 *     }
 *   Det = { x, y, score?, w?, h? } in meters.
 *
 * @typedef {Object} LiveStats
 * @property {{sent:number, received:number, dropped:number, skipped:number, misses:number,
 *   errors:number, inFlight:number, rttMs:{last:number|null,p50:number|null,p95:number|null},
 *   inferMs:{last:number|null,p50:number|null}, queueMs:{p50:number|null},
 *   errM:{p50:number|null,rms:number|null}, model:string|null, lastError:string|null}} remote
 *   rttMs is wall time from send to response; errM compares detections to truth at capture.
 * @property {{frames:number, hits:number, misses:number, computeMs:{p50:number|null},
 *   errM:{p50:number|null,rms:number|null}, outliers:number}} local
 *   outliers: local hits more than 1 m from the truth (it locked onto a distractor).
 */
