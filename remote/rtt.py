"""Round trip from the robot side (e.g. the Mac, through the SSH tunnel) to the server.

    python3 remote/rtt.py                     # 30 frames to http://localhost:8765
    python3 remote/rtt.py --n 100 --url http://localhost:8765

Needs numpy + Pillow (for scene.py) and nothing else. Frames are sent one after another,
like a robot that waits for each answer, so queueMs should stay near 0 (waitMs is
queueMs plus reading the body and decoding the PNG on the server). Prints round trip
(send -> response), the server's inferMs, and the centre error against the truth.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.request

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scene import PX, WORLD_H_M, WORLD_W_M, Scene, png_bytes  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:8765")
    ap.add_argument("--n", type=int, default=30)
    ap.add_argument("--seed", type=int, default=3)
    a = ap.parse_args()

    with urllib.request.urlopen(a.url + "/health", timeout=10) as r:
        print("health:", r.read().decode())

    rng = np.random.default_rng(a.seed)
    scene = Scene(a.seed)
    rtt, infer, queue, wait, err, misses, sizes = [], [], [], [], [], 0, []
    for i in range(a.n):
        x, y = rng.uniform(1, WORLD_W_M - 1), rng.uniform(1, WORLD_H_M - 1)
        body = png_bytes(scene.render(x, y, rng))
        sizes.append(len(body))
        t_capture = int(time.monotonic() * 1000)
        req = urllib.request.Request(f"{a.url}/detect?id={i}&t={t_capture}", data=body,
                                     headers={"content-type": "image/png"}, method="POST")
        t0 = time.perf_counter()
        with urllib.request.urlopen(req, timeout=10) as r:
            j = json.loads(r.read())
        rtt.append((time.perf_counter() - t0) * 1e3)
        assert j["id"] == i and j["t"] == t_capture, j
        if j.get("skipped"):
            misses += 1
            continue
        infer.append(j["inferMs"])
        queue.append(j["queueMs"])
        if "waitMs" in j:            # older servers don't send it
            wait.append(j["waitMs"])
        top = next((d for d in j["dets"] if d["score"] >= 0.15), None)
        if top is None:
            misses += 1
        else:
            err.append(math.hypot(top["cx"] / PX - x, top["cy"] / PX - y))
        if i == 0:
            print("first response:", json.dumps(j)[:400])

    p = lambda v, q: float(np.percentile(v, q)) if v else float("nan")
    print(f"frames {a.n}, png {np.mean(sizes) / 1024:.0f} KiB avg")
    print(f"round trip ms  p50 {p(rtt, 50):.0f}  p95 {p(rtt, 95):.0f}  min {min(rtt):.0f}  max {max(rtt):.0f}")
    print(f"inferMs        p50 {p(infer, 50):.0f}  p95 {p(infer, 95):.0f}   queueMs p50 {p(queue, 50):.1f}   waitMs p50 {p(wait, 50):.1f}")
    print(f"network+http   p50 {p(rtt, 50) - p(infer, 50):.0f} ms (round trip minus inferMs)")
    print(f"top det (score>=0.15) error  p50 {p(err, 50) * 100:.1f} cm  p95 {p(err, 95) * 100:.1f} cm  "
          f"far (>0.4 m) {sum(e > 0.4 for e in err)}  misses {misses}")


if __name__ == "__main__":
    main()
