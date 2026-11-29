# Remote detector (the slow half of the split brain)

A small HTTP server on the Lambda A10 box. The robot side (the browser playground or
node) sends it camera frames; it runs an open-vocabulary detector ("a black ball") and
answers late. The answer carries the frame's original capture time `t`, so the estimators
in Lag Lab face real network + inference latency instead of a simulated one.

The protocol is fixed in `src/live/protocol.js` (`PROTOCOL`, `FRAME`, `SCENE`):

```
GET  /health  -> { ok, model, device, dtype, query }
POST /detect?id=<int>&t=<int>[&q=<text>]   body: PNG (grayscale scene frame, or colour footage), Content-Type: image/png
     -> { id, t, model, inferMs, queueMs, waitMs, dets: [{ cx, cy, w, h, score, label }] }   best first, pixels
     -> { id, t, skipped: 'stale', dets: [], queueMs, waitMs }    waitMs > 1000 ms
```

- `id` and `t` are echoed untouched, so no clock sync is needed (the trick games use).
- One frame at a time on the GPU. Three timings come back, all measured on the server's
  own clock:

  ```
  request reaches the server ──── waitMs ────► GPU starts ── inferMs ──► answer
       read body + decode PNG │◄─ queueMs ─►│
                              (other frames ahead of this one)
  ```

  - `waitMs`: from the request reaching the server to the GPU starting on it. That is
    reading the body + decoding the PNG + `queueMs`.
  - `queueMs`: the part of `waitMs` spent waiting for frames ahead of it to finish.
  - `inferMs`: preprocessing + model + postprocessing.
- A frame is skipped as stale when its `waitMs` is over `staleMs` (1000). Its result
  would be too old to be worth the GPU time. Judged on the server's own clock, never by
  comparing `t`. (`waitMs` is new; clients that only read `queueMs` keep working.)
- Up to 10 detections with score >= 0.05 are returned. The robot side applies its own
  `minScore` (0.15).
- Errors come back as `{ error }`:
  - 400: unreadable image, or a missing / non-numeric `id` or `t`.
  - 413: body over 8 MiB. The limit is checked while the body streams in, so an
    oversized upload is cut off at 8 MiB instead of being held in memory first.
  - 415: `Content-Type` is not `image/png` (or `application/octet-stream`). This is a
    safety rule, not pickiness: any web page can make a browser send a `text/plain`
    POST to localhost without asking first. Requiring `image/png` forces the browser to
    ask first (a CORS preflight), and the preflight fails for anything but localhost
    pages, so a random site can't make the GPU run frames.
- Binds `127.0.0.1:8765` only. CORS allows `http://localhost:*` and `http://127.0.0.1:*`.

## Files

| file | what |
|---|---|
| `server.py` | FastAPI + uvicorn server (`create_app()` takes a fake model for tests) |
| `detectors.py` | Grounding DINO and OWLv2 behind one `detect(gray, query)` call (transformers only) |
| `scene.py` | numpy twin of the JS camera frame (FRAME + SCENE), for benchmarks and tests |
| `bench.py` / `BENCH.md` | model benchmark on scene frames, and its saved output |
| `rtt.py` | round trip from the robot side through the tunnel (needs numpy + Pillow only) |
| `test_server.py` | pytest with a fake model: shape, echo, CORS, 400 / 413 / 415, one-at-a-time, stale skip, /health during a slow decode |
| `setup.sh` / `run.sh` | install on the box; start / stop / status |

## Deploy

From the repo root on the Mac:

```sh
rsync -a --exclude .venv --exclude __pycache__ --exclude .pytest_cache remote/ ubuntu@<box>:~/lag-lab-remote/
ssh ubuntu@<box> 'bash ~/lag-lab-remote/setup.sh'      # idempotent
ssh ubuntu@<box> 'cd ~/lag-lab-remote && .venv/bin/python -m pytest -q'
ssh ubuntu@<box> '~/lag-lab-remote/run.sh'             # (re)start detached, waits for /health
```

`setup.sh` makes a venv at `~/lag-lab-remote/.venv` with `--system-site-packages`, so the
box's own torch 2.7 + CUDA 12.8 is reused (torch, torchvision and numpy are pinned to the
system versions as pip constraints, so they can't be replaced). Weights go to
`HF_HOME=/lambda/nfs/drive/hf` on the persistent drive, so a new box only reinstalls the
small Python packages. The system Pillow (9.0) is too old for transformers, so the venv gets
its own.

## Start, stop, status (on the box)

```sh
~/lag-lab-remote/run.sh            # start, or restart if already running
~/lag-lab-remote/run.sh stop
~/lag-lab-remote/run.sh status
tail -f ~/lag-lab-remote/server.log   # a stats line every 300 frames
```

The pid file and log are `~/lag-lab-remote/server.pid` and `server.log`. `run.sh` only
stops the pid in the pid file, and only if that process is still `server.py`.

Settings (env vars, passed through by `run.sh`):

| var | default | |
|---|---|---|
| `MODEL` | `IDEA-Research/grounding-dino-tiny` | or `google/owlv2-base-patch16-ensemble`, or `Qwen/Qwen2.5-VL-3B-Instruct` (a VLM: ~1.2 s per frame on the A10, scores are rank-based) |
| `DTYPE` | `fp16` | `fp16` (autocast), `tf32`, `fp32` |
| `SIZE` | `384` | Grounding DINO short-edge resize; 384 is the frame's own height |
| `THRESHOLD` | `0.05` | lowest score returned |
| `PRESENCE` | off | Qwen only: first ask "Is there {query} in the image? Answer yes or no." (one forward pass, ~0.2 s on the 7B) and return no detections when P(yes) is below this (the README's live runs used `0.5` with the descriptive query, then `0.3` with `PRESENCE_QUERY`). The answer then carries `pYes`. |
| `PRESENCE_QUERY` | the request's query | what the presence question asks about. A query that names a difference is a poor presence question when only one of the look-alikes is in view; `a black ball` with `PRESENCE=0.3` only says no when no ball is in view. |

`run.sh` starts with `HF_HUB_OFFLINE=1`, so a model that `setup.sh` didn't download needs
`HF_HUB_OFFLINE=0 MODEL=... ./run.sh` once.

## Tunnel (on the Mac)

```sh
ssh -f -N -o ExitOnForwardFailure=yes -L 8765:localhost:8765 ubuntu@<box>
curl -s http://localhost:8765/health
python3 remote/rtt.py              # 30 frames: round trip, inferMs, error vs truth
```

Close it by pid, not by pattern:

```sh
lsof -ti tcp:8765 -sTCP:LISTEN     # check `ps -o comm= -p <pid>` says ssh, then
kill <pid>
```

## Measured (2026-11-19, A10)

Model choice, 400 scene frames, query "a black ball" (full table in `BENCH.md`, made on
the box with `.venv/bin/python bench.py`):

| config | hit | top pick is a distractor | hit near a distractor | centre error p50 / p95 | p50 / p95 ms |
|---|---|---|---|---|---|
| **grounding-dino-tiny fp16 @384** (default) | **98.8%** | 1.2% (pale balls) | 95.7% | 0.63 px / 2.0 cm, 2.7 cm | **75 / 83** |
| grounding-dino-tiny fp16 @800 | 95.0% | 5.0% (pale balls) | 82.8% | 0.55 px / 1.7 cm, 2.2 cm | 171 / 176 |
| grounding-dino-tiny fp32 @800 | 95.0% | 5.0% | 82.8% | 1.7 cm, 2.2 cm | 240 / 243 |
| owlv2-base-ensemble fp16 @960 | 0.5% | 0% (99.5% miss: scores ~0.06) | 1.7% | n/a | 135 / 138 |
| owlv2-base-ensemble fp32 @960 | 0.5% | 0% (99.5% miss) | 1.7% | n/a | 196 / 202 |

- **Grounding DINO** finds the ball in every frame (at @384 its score on the ball is
  >= 0.50 in 95% of frames, median 0.73). Its only mistake is sometimes ranking a pale
  ball first, mostly when the black ball is close to one. Those wrong picks score about
  0.39, well above `minScore`, so raising `minScore` would not filter them. Feeding the frame at its own size (384)
  instead of the library's 800 is both 2.3x faster and makes that mistake 4x rarer.
  fp16 changes no answer versus fp32, so the default uses it.
- **OWLv2** can't tell the black ball from the pale balls and squares for this query: every
  candidate scores about 0.03 to 0.18, so nearly everything is below `minScore` 0.15, and
  with no floor its top pick is a distractor 35% of the time.
- Centre error has a small steady bias: with the default (fp16 @384) detections sit
  about 1.69 cm above and 0.83 cm left of the true centre (`bias_m` in `BENCH.md`), well
  under a pixel (3.1 cm).

Latency:

| | p50 | p95 |
|---|---|---|
| on-box `inferMs` (bench, one frame at a time) | 75 ms | 83 ms |
| Mac -> tunnel -> server -> Mac round trip, 30 frames | 185 ms | 330 ms |
| same, 100 frames | 167 ms | 225 ms |
| bare `/health` round trip over the tunnel | 72 ms | (min 42 ms) |

A scene frame is about 145 KiB as PNG (the per-pixel noise doesn't compress), so roughly
half of the ~90 ms network share is the upload.

Suggested `remoteSigmaM`: **0.02 m**. The per-axis 1-sigma of the centre error is
0.017 m (bias included). This doesn't cover the ~1% of frames where the top pick is a
pale ball meters away, so a gate on remote measurements far from the prediction still
helps.
