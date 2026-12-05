"""Lag Lab remote detector: the slow, accurate half of the split brain.

Implements PROTOCOL from src/live/protocol.js:

  GET  /health  -> { ok, model, device, dtype, query }
  POST /detect?id=<int>&t=<int>[&q=<text>]   body: PNG (grayscale scene frame, or colour footage)
       Content-Type: image/png (or application/octet-stream), else 415
       -> { id, t, model, inferMs, queueMs, waitMs, dets: [{cx, cy, w, h, score, label}] }   best first
       -> { id, t, skipped: 'stale', dets: [], queueMs, waitMs }   if waitMs passed staleMs

Timings, all on the server's own clock (see remote/README.md):
  waitMs   from the request reaching the handler to the GPU starting on it
           (= reading the body + decoding the PNG + queueMs). Staleness is judged on this.
  queueMs  the part of waitMs spent waiting for the GPU lock (other frames ahead of it).
  inferMs  preprocessing + model + postprocessing.

Binds 127.0.0.1:8765 only; reach it through an SSH tunnel. The GPU runs one frame at a
time (an asyncio lock). Both the PNG decode and the inference run in worker threads, so
the event loop is never blocked and /health stays responsive while frames are busy.

Environment:
  MODEL      HF model id (default IDEA-Research/grounding-dino-tiny; see BENCH.md)
  DTYPE      fp16 | tf32 | fp32       (default fp16)
  SIZE       Grounding DINO short-edge resize in px (default 384 = the frame's own size;
             800 is the library default, 2.3x slower and worse here, see BENCH.md)
  THRESHOLD  lowest score returned (default 0.05; the robot side applies minScore itself)
  HF_HOME    where weights are cached (run.sh sets /lambda/nfs/drive/hf)

    .venv/bin/python server.py      # or ./run.sh to start it detached
"""

from __future__ import annotations

import asyncio
import io
import logging
import math
import os
import time
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

# ---- mirrors PROTOCOL in src/live/protocol.js ----------------------------------------
PROTOCOL = {"defaultUrl": "http://localhost:8765", "defaultQuery": "a black ball", "staleMs": 1000}
# --------------------------------------------------------------------------------------
HOST = "127.0.0.1"
PORT = 8765
CORS_ORIGIN_REGEX = r"^http://(localhost|127\.0\.0\.1)(:\d+)?$"

DEFAULT_MODEL = "IDEA-Research/grounding-dino-tiny"
DEFAULT_DTYPE = "fp16"
DEFAULT_SIZE = 384
MAX_BODY_BYTES = 8 * 1024 * 1024   # a scene frame is ~145 KiB; anything near this is not a frame
# Only these body types are accepted on /detect. A browser can send a cross-origin POST
# with text/plain (or a form type) WITHOUT asking first, and that "simple request" would
# still reach us and use the GPU even though CORS hides the answer from the page.
# image/png is not one of those types, so a browser must send a CORS preflight first,
# and the preflight fails for any origin that isn't localhost.
ACCEPTED_TYPES = ("image/png", "application/octet-stream")
MAX_PIXELS = 4096 * 4096
TOP_K = 10

log = logging.getLogger("lag-lab-remote")


class BadRequest(Exception):
    """Turned into an HTTP error answer { error } by the handler in create_app."""
    status = 400


class TooLarge(BadRequest):
    status = 413   # Payload Too Large


class WrongType(BadRequest):
    status = 415   # Unsupported Media Type


def check_content_type(raw: str | None):
    """'image/png; charset=x' -> ok. Anything not in ACCEPTED_TYPES -> 415."""
    mime = (raw or "").split(";", 1)[0].strip().lower()
    if mime not in ACCEPTED_TYPES:
        raise WrongType(f"Content-Type must be image/png or application/octet-stream, got {raw!r}")


async def read_body(request: Request, limit: int = MAX_BODY_BYTES) -> bytes:
    """Read the body chunk by chunk and stop as soon as it passes `limit` bytes.

    (request.body() would first buffer the whole thing in memory, however big it is.)
    """
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise TooLarge(f"body larger than {limit} bytes")   # don't even start reading
    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise TooLarge(f"body larger than {limit} bytes")
        chunks.append(chunk)
    return b"".join(chunks)


def _number(name: str, raw: str | None):
    """Query numbers are echoed back as JSON numbers (int when they are integers)."""
    if raw is None or raw == "":
        raise BadRequest(f"missing query parameter '{name}'")
    try:
        return int(raw)
    except ValueError:
        pass
    try:
        v = float(raw)
    except ValueError:
        raise BadRequest(f"query parameter '{name}' must be a number, got {raw!r}") from None
    if not math.isfinite(v):
        raise BadRequest(f"query parameter '{name}' must be finite")
    return v


def decode_png(body: bytes) -> np.ndarray:
    """Body -> uint8 image. Any PIL-readable image is accepted.

    A grayscale image (the simulated scene) comes out as (h, w), exactly as before. A
    colour image (real footage, scripts/footage.mjs) keeps its colour: (h, w, 3) RGB,
    so a query like "a red car" can mean something.
    """
    from PIL import Image

    if not body:
        raise BadRequest("empty body: send the frame as image/png")
    try:
        with Image.open(io.BytesIO(body)) as im:
            if im.width * im.height > MAX_PIXELS:
                raise BadRequest(f"image too large: {im.width}x{im.height}")
            colour = im.mode not in ("1", "L", "LA", "I", "I;16", "F")
            gray = np.asarray(im.convert("RGB" if colour else "L"))
    except BadRequest:
        raise
    except Exception as ex:
        raise BadRequest(f"body is not a readable image ({type(ex).__name__})") from None
    return gray


def _warmup_frame() -> np.ndarray:
    try:
        from scene import Scene

        return Scene(1).render(10.0, 6.0, np.random.default_rng(0))
    except Exception:  # pragma: no cover - scene.py ships next to server.py
        return np.full((384, 640), 200, dtype=np.uint8)


def create_app(detector=None, *, stale_ms: float = PROTOCOL["staleMs"], threshold: float | None = None,
               default_query: str = PROTOCOL["defaultQuery"], warmup: int = 3) -> FastAPI:
    """detector=None loads MODEL/DTYPE/SIZE at startup (and warms it up); tests pass a fake."""
    state = {"detector": detector, "frames": 0, "skipped": 0, "infer": [], "queue": [], "wait": []}
    lock = asyncio.Lock()
    if threshold is None:
        threshold = float(os.environ.get("THRESHOLD", "0.05"))

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if state["detector"] is None:
            from detectors import load

            model = os.environ.get("MODEL", DEFAULT_MODEL)
            dtype = os.environ.get("DTYPE", DEFAULT_DTYPE)
            size = int(os.environ.get("SIZE", DEFAULT_SIZE))
            log.info("loading %s (%s, size %s)", model, dtype, size)
            t0 = time.perf_counter()
            state["detector"] = await asyncio.to_thread(load, model, dtype, None, size)
            frame = _warmup_frame()
            for _ in range(warmup):
                await asyncio.to_thread(state["detector"].detect, frame, default_query, threshold, TOP_K)
            d = state["detector"]
            log.info("ready: %s on %s (%s) in %.1f s, warm-up inferMs %.0f", d.name, d.device, d.dtype,
                     time.perf_counter() - t0, sum(getattr(d, "timing", {}).values()))
        yield

    app = FastAPI(title="Lag Lab remote detector", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=CORS_ORIGIN_REGEX,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
        max_age=600,
    )

    @app.exception_handler(BadRequest)
    async def _bad_request(request: Request, ex: BadRequest):
        return JSONResponse({"error": str(ex)}, status_code=ex.status)

    @app.exception_handler(RequestValidationError)
    async def _invalid(request: Request, ex: RequestValidationError):
        return JSONResponse({"error": "bad request", "detail": ex.errors()}, status_code=400)

    @app.get("/health")
    async def health():
        d = state["detector"]
        if d is None:  # only possible before startup finishes
            return JSONResponse({"ok": False, "error": "model not loaded"}, status_code=503)
        return {"ok": True, "model": d.name, "device": d.device, "dtype": d.dtype, "query": default_query}

    @app.post("/detect")
    async def detect(request: Request):
        # The clock for this frame starts here, when the server first sees the request.
        received = time.perf_counter()
        check_content_type(request.headers.get("content-type"))
        qp = request.query_params
        fid = _number("id", qp.get("id"))
        ft = _number("t", qp.get("t"))
        query = (qp.get("q") or "").strip() or default_query
        body = await read_body(request)
        # Decoding a PNG is plain CPU work; in a thread it can't stall other requests.
        gray = await asyncio.to_thread(decode_png, body)
        d = state["detector"]

        waited_from = time.perf_counter()
        async with lock:
            now = time.perf_counter()
            queue_ms = (now - waited_from) * 1e3   # waiting for the frames ahead of us
            wait_ms = (now - received) * 1e3       # everything before the GPU starts
            # Age by the server's own clock: time since this request arrived. The client's
            # `t` is on the robot's clock and is only echoed, never compared.
            if wait_ms > stale_ms:
                state["skipped"] += 1
                return {"id": fid, "t": ft, "skipped": "stale", "dets": [],
                        "queueMs": round(queue_ms, 1), "waitMs": round(wait_ms, 1)}
            t0 = time.perf_counter()
            try:
                dets = await asyncio.to_thread(d.detect, gray, query, threshold, TOP_K)
            except Exception as ex:
                log.exception("inference failed")
                return JSONResponse({"id": fid, "t": ft, "error": f"inference failed: {type(ex).__name__}: {ex}"},
                                    status_code=500)
            infer_ms = (time.perf_counter() - t0) * 1e3

        _record(state, infer_ms, queue_ms, wait_ms)
        p_yes = getattr(d, "last_p_yes", None)
        return {"id": fid, "t": ft, "model": d.name, "inferMs": round(infer_ms, 1),
                "queueMs": round(queue_ms, 1), "waitMs": round(wait_ms, 1), "dets": _plain(dets),
                **({"pYes": round(float(p_yes), 4)} if p_yes is not None else {})}

    app.state.lag_lab = state
    return app


def _plain(dets):
    """Detections with numpy scalars turned into plain Python numbers (newer FastAPI
    versions refuse to serialise numpy.float32)."""
    return [{k: (v.item() if isinstance(v, np.generic) else v) for k, v in det.items()} for det in dets]


def _record(state, infer_ms, queue_ms, wait_ms, every=300):
    """Keep recent timings and log a summary line every `every` frames."""
    state["frames"] += 1
    state["infer"].append(infer_ms)
    state["queue"].append(queue_ms)
    state["wait"].append(wait_ms)
    if state["frames"] % every == 0:
        inf, q, w = (np.array(state[k][-every:]) for k in ("infer", "queue", "wait"))
        log.info("frames %d (skipped %d) | inferMs p50 %.0f p95 %.0f | queueMs p50 %.0f p95 %.0f"
                 " | waitMs p50 %.0f p95 %.0f",
                 state["frames"], state["skipped"], np.percentile(inf, 50), np.percentile(inf, 95),
                 np.percentile(q, 50), np.percentile(q, 95), np.percentile(w, 50), np.percentile(w, 95))
        for k in ("infer", "queue", "wait"):
            del state[k][:-every]


def main():
    import uvicorn

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    uvicorn.run(create_app(), host=HOST, port=PORT, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
