"""Protocol tests for server.py with a fake model (no GPU, no weights).

Covers: response shape, id/t echo, CORS, Content-Type (415), body size limit (413),
one frame at a time, the stale rule (judged on waitMs), and /health staying responsive.

    .venv/bin/python -m pytest -q test_server.py
"""

from __future__ import annotations

import asyncio
import io
import threading
import time

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

import server
from scene import Scene, png_bytes


class FakeDetector:
    name = "fake/detector"
    device = "cpu"
    dtype = "fp32"

    def __init__(self, delay: float = 0.0):
        self.delay = delay
        self.active = 0
        self.max_active = 0
        self.calls = []
        self._mx = threading.Lock()

    def detect(self, gray, query, threshold=0.05, top_k=10):
        with self._mx:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            if self.delay:
                time.sleep(self.delay)
            self.calls.append((gray.shape, gray.dtype, query))
            h, w = gray.shape[:2]
            return [
                {"cx": w / 2, "cy": h / 2, "w": 26.0, "h": 26.0, "score": 0.9, "label": query},
                {"cx": 10.0, "cy": 10.0, "w": 20.0, "h": 20.0, "score": 0.2, "label": query},
            ]
        finally:
            with self._mx:
                self.active -= 1


@pytest.fixture(scope="module")
def frame_png():
    return png_bytes(Scene(1).render(7.3, 4.1, np.random.default_rng(0)))


def client(det=None, **kw):
    return TestClient(server.create_app(det or FakeDetector(), **kw))


def post(c, png, **params):
    return c.post("/detect", params=params, content=png, headers={"content-type": "image/png"})


def test_constants_mirror_protocol_js():
    assert server.HOST == "127.0.0.1" and server.PORT == 8765
    assert server.PROTOCOL == {"defaultUrl": "http://localhost:8765", "defaultQuery": "a black ball", "staleMs": 1000}


def test_health_shape():
    with client() as c:
        r = c.get("/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "model": "fake/detector", "device": "cpu", "dtype": "fp32", "query": "a black ball"}


def test_detect_shape_and_echo(frame_png):
    det = FakeDetector()
    with client(det) as c:
        r = post(c, frame_png, id=42, t=123456)
    assert r.status_code == 200
    j = r.json()
    assert set(j) == {"id", "t", "model", "inferMs", "queueMs", "waitMs", "dets"}
    assert j["id"] == 42 and j["t"] == 123456
    assert isinstance(j["id"], int) and isinstance(j["t"], int)
    assert j["model"] == "fake/detector"
    assert j["inferMs"] >= 0 and j["queueMs"] >= 0
    assert j["waitMs"] >= j["queueMs"]              # queueMs is one part of waitMs
    assert [d["score"] for d in j["dets"]] == sorted((d["score"] for d in j["dets"]), reverse=True)
    for d in j["dets"]:
        assert set(d) == {"cx", "cy", "w", "h", "score", "label"}
    assert j["dets"][0]["cx"] == 320 and j["dets"][0]["cy"] == 192   # pixels of the received image
    shape, dtype, query = det.calls[0]
    assert shape == (384, 640) and dtype == np.uint8 and query == "a black ball"


def test_query_param_and_float_t(frame_png):
    det = FakeDetector()
    with client(det) as c:
        r = post(c, frame_png, id=1, t="1500.5", q="a red cube")
    j = r.json()
    assert r.status_code == 200 and j["t"] == 1500.5 and j["dets"][0]["label"] == "a red cube"
    assert det.calls[0][2] == "a red cube"


def test_rgb_png_keeps_its_colour():
    """Real footage arrives in colour and reaches the detector in colour (h, w, 3)."""
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (64, 48), (10, 200, 30)).save(buf, format="PNG")
    det = FakeDetector()
    with client(det) as c:
        r = post(c, buf.getvalue(), id=1, t=2)
    assert r.status_code == 200 and det.calls[0][0] == (48, 64, 3)


@pytest.mark.parametrize("body", [b"", b"not a png at all", b"\x89PNG\r\n\x1a\n" + b"\0" * 40])
def test_bad_body_is_400(body):
    det = FakeDetector()
    with client(det) as c:
        r = post(c, body, id=1, t=2)
    assert r.status_code == 400 and "error" in r.json()
    assert det.calls == []


@pytest.mark.parametrize("params", [{"t": 2}, {"id": 1}, {"id": "x", "t": 2}, {"id": 1, "t": "nan"}])
def test_bad_params_are_400(frame_png, params):
    with client() as c:
        r = post(c, frame_png, **params)
    assert r.status_code == 400


def test_cors_preflight_and_simple():
    with client() as c:
        for origin in ("http://localhost:5190", "http://127.0.0.1:5194", "http://localhost"):
            r = c.options("/detect?id=1&t=2", headers={
                "Origin": origin, "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type"})
            assert r.status_code == 200, origin
            assert r.headers["access-control-allow-origin"] == origin
            r = c.get("/health", headers={"Origin": origin})
            assert r.headers["access-control-allow-origin"] == origin
        for origin in ("http://evil.example", "https://localhost:5190", "http://localhost.evil.example"):
            r = c.options("/detect", headers={"Origin": origin, "Access-Control-Request-Method": "POST"})
            assert "access-control-allow-origin" not in r.headers, origin
            r = c.get("/health", headers={"Origin": origin})
            assert "access-control-allow-origin" not in r.headers, origin


async def _burst(app, png, n):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        reqs = [c.post("/detect", params={"id": i, "t": 1000 + i}, content=png,
                       headers={"content-type": "image/png"}) for i in range(n)]
        return [r.json() for r in await asyncio.gather(*reqs)]


def test_one_frame_at_a_time(frame_png):
    det = FakeDetector(delay=0.05)
    out = asyncio.run(_burst(server.create_app(det, stale_ms=10_000), frame_png, 4))
    assert det.max_active == 1
    assert sorted(j["id"] for j in out) == [0, 1, 2, 3]
    assert all(j["t"] == 1000 + j["id"] and "skipped" not in j for j in out)
    queue = sorted(j["queueMs"] for j in out)
    assert queue[0] < 25 and queue[-1] >= 3 * 50 * 0.8   # the last one waited for three frames


def test_stale_frames_are_skipped(frame_png):
    # Each inference takes 150 ms and frames go stale after 100 ms: the first frame runs,
    # the ones queued behind it are too old by the time the GPU frees up.
    det = FakeDetector(delay=0.15)
    out = asyncio.run(_burst(server.create_app(det, stale_ms=100), frame_png, 3))
    ran = [j for j in out if "skipped" not in j]
    skipped = [j for j in out if "skipped" in j]
    assert len(ran) == 1 and len(skipped) == 2 and len(det.calls) == 1
    for j in skipped:
        assert j["skipped"] == "stale" and j["dets"] == [] and j["t"] == 1000 + j["id"]
        assert j["queueMs"] >= 100 and j["waitMs"] >= j["queueMs"]


def test_stale_ignores_client_clock(frame_png):
    # t is the robot's own clock (could be 0 or years off); it must never make a frame stale.
    with client(stale_ms=100) as c:
        r = post(c, frame_png, id=7, t=0)
        r2 = post(c, frame_png, id=8, t=10**15)
    assert "skipped" not in r.json() and "skipped" not in r2.json()


# ---- Content-Type ---------------------------------------------------------------------
# A browser page on any site may send a cross-origin text/plain POST without a preflight.
# Refusing every type but image/png / octet-stream means such a request never reaches
# the GPU; a real image/png POST from a browser must pass the CORS preflight first.

@pytest.mark.parametrize("ctype", ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded",
                                   "multipart/form-data; boundary=x", "image/jpeg", None])
def test_wrong_content_type_is_415(frame_png, ctype):
    det = FakeDetector()
    headers = {"content-type": ctype} if ctype else {}
    with client(det) as c:
        r = c.post("/detect", params={"id": 1, "t": 2}, content=frame_png, headers=headers)
    assert r.status_code == 415 and "error" in r.json()
    assert det.calls == []                          # the GPU never saw it


@pytest.mark.parametrize("ctype", ["image/png", "IMAGE/PNG", "image/png; charset=binary", "application/octet-stream"])
def test_accepted_content_types(frame_png, ctype):
    with client() as c:
        r = c.post("/detect", params={"id": 1, "t": 2}, content=frame_png, headers={"content-type": ctype})
    assert r.status_code == 200


# ---- body size limit, enforced while the body streams in ------------------------------

def test_declared_oversize_body_is_413_before_reading():
    with client() as c:
        r = c.post("/detect", params={"id": 1, "t": 2}, content=b"x" * (server.MAX_BODY_BYTES + 1),
                   headers={"content-type": "image/png"})
    assert r.status_code == 413 and "error" in r.json()


async def _call_raw(app, chunks, headers, *, delay_s=0.0):
    """Drive the ASGI app by hand: the body arrives in `chunks` (with no Content-Length,
    like a chunked upload), optionally after `delay_s`. Returns (status, json, chunks read)."""
    import json

    reads = 0
    it = iter(chunks)

    async def receive():
        nonlocal reads
        if delay_s and reads == 0:
            await asyncio.sleep(delay_s)
        chunk = next(it, None)
        reads += 1
        if chunk is None:
            return {"type": "http.request", "body": b"", "more_body": False}
        return {"type": "http.request", "body": chunk, "more_body": True}

    sent = {"status": None, "body": b""}

    async def send(msg):
        if msg["type"] == "http.response.start":
            sent["status"] = msg["status"]
        elif msg["type"] == "http.response.body":
            sent["body"] += msg.get("body", b"")

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
             "scheme": "http", "path": "/detect", "raw_path": b"/detect", "root_path": "",
             "query_string": b"id=1&t=2", "server": ("test", 80), "client": ("test", 1),
             "headers": [(k.encode(), v.encode()) for k, v in headers.items()]}
    await app(scope, receive, send)
    return sent["status"], json.loads(sent["body"]), reads


def test_streamed_oversize_body_is_cut_off():
    # An endless 1 MiB-per-chunk upload with no Content-Length: the server must stop
    # after a little over 8 MiB instead of buffering all of it first.
    det = FakeDetector()
    app = server.create_app(det)
    endless = (b"\0" * (1 << 20) for _ in range(10_000))
    status, j, reads = asyncio.run(_call_raw(app, endless, {"content-type": "image/png"}))
    assert status == 413 and "error" in j
    assert reads <= server.MAX_BODY_BYTES // (1 << 20) + 2
    assert det.calls == []


def test_streamed_body_under_limit_works(frame_png):
    pieces = [frame_png[i:i + 16384] for i in range(0, len(frame_png), 16384)]
    status, j, _ = asyncio.run(_call_raw(server.create_app(FakeDetector()), pieces, {"content-type": "image/png"}))
    assert status == 200 and j["id"] == 1 and j["dets"]


# ---- the stale rule uses waitMs -------------------------------------------------------

def test_stale_is_judged_on_wait_not_queue(frame_png):
    # The GPU is idle (queueMs ~ 0), but the body took 150 ms to arrive and frames go
    # stale after 100 ms. The frame is already too old when the GPU could start: skipped.
    det = FakeDetector()
    status, j, _ = asyncio.run(_call_raw(server.create_app(det, stale_ms=100), [frame_png],
                                         {"content-type": "image/png"}, delay_s=0.15))
    assert status == 200 and j["skipped"] == "stale" and det.calls == []
    assert j["queueMs"] < 50 and j["waitMs"] >= 100


# ---- /health answers while a frame is being decoded -----------------------------------

def test_health_stays_responsive_during_slow_decode(frame_png, monkeypatch):
    # Make decoding slow and blocking (like a huge PNG), then ask /health while it runs.
    # If the decode ran on the event loop, /health could only answer after it finished.
    real = server.decode_png
    started, finished = threading.Event(), threading.Event()

    def slow_decode(body):
        started.set()
        time.sleep(0.4)
        finished.set()
        return real(body)

    monkeypatch.setattr(server, "decode_png", slow_decode)
    app = server.create_app(FakeDetector())

    async def go():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            frame = asyncio.create_task(c.post("/detect", params={"id": 1, "t": 2}, content=frame_png,
                                               headers={"content-type": "image/png"}))
            while not started.is_set():     # wait until the frame is inside the decode
                await asyncio.sleep(0.005)
            h = await c.get("/health")
            answered_mid_decode = not finished.is_set()
            return h, answered_mid_decode, await frame

    h, answered_mid_decode, r = asyncio.run(go())
    assert h.status_code == 200 and r.status_code == 200
    assert answered_mid_decode, "/health had to wait for the PNG decode to finish"


def test_decode_keeps_colour_and_leaves_gray_alone():
    """Scene frames are grayscale and stay (h, w); colour footage stays (h, w, 3) RGB."""
    from PIL import Image

    def png(im):
        buf = io.BytesIO()
        im.save(buf, format="PNG")
        return buf.getvalue()

    gray = server.decode_png(png(Image.new("L", (64, 36), 200)))
    assert gray.shape == (36, 64) and gray.dtype == np.uint8
    rgb = server.decode_png(png(Image.new("RGB", (64, 36), (200, 10, 20))))
    assert rgb.shape == (36, 64, 3) and rgb.dtype == np.uint8
    assert tuple(rgb[0, 0]) == (200, 10, 20)
    pal = server.decode_png(png(Image.new("RGB", (64, 36), (200, 10, 20)).convert("P")))
    assert pal.shape == (36, 64, 3)
