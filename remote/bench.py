"""Benchmark the candidate remote detectors on scene.py frames (run it on the GPU box).

    .venv/bin/python bench.py                # all configs, 400 frames, writes BENCH.md (about 10 min on an A10)
    .venv/bin/python bench.py --frames 20 --out /tmp/bench-smoke.md    # quick smoke run

The frames are seeded, so the same command gives the same frames and the same accuracy
numbers every time (latency moves by a few ms run to run). BENCH.md records the exact
command that made it.

For each config, every frame has the target ball at a random spot (1 m from the walls,
like the sim's target) in one of several seeded scenes. The top detection is judged the
way the robot side does it (src/live/protocol.js LIVE_DEFAULTS): take the best detection
with score >= minScore, else it's a miss.

  hit          top detection centre within 0.4 m (one ball radius) of the truth
  distractor   top detection within one radius of a square or a pale ball instead
  centre error |detected centre - truth| over hits, px and m
  sigma        per-axis 1-sigma of that error (what remoteSigmaM should be)
  latency      what the server reports as inferMs: preprocessing + model + post, synced
"""

from __future__ import annotations

import argparse
import datetime as dt
import math
import platform
import sys
import time
import warnings

import numpy as np

from detectors import GDINO, OWLV2, load
from scene import PX, SCENE, WORLD_H_M, WORLD_W_M, Scene

QUERY = "a black ball"
MIN_SCORE = 0.15          # LIVE_DEFAULTS.minScore
MARGIN_M = 1.0            # the sim keeps the target this far from the walls
R = SCENE["target"]["radiusM"]

CONFIGS = [
    # (label, model, dtype, size)
    ("gdino-tiny fp32 @800", GDINO, "fp32", 800),
    ("gdino-tiny tf32 @800", GDINO, "tf32", 800),
    ("gdino-tiny fp16 @800", GDINO, "fp16", 800),
    ("gdino-tiny fp16 @576", GDINO, "fp16", 576),
    ("gdino-tiny fp32 @384", GDINO, "fp32", 384),
    ("gdino-tiny fp16 @384", GDINO, "fp16", 384),
    ("owlv2-base fp32 @960", OWLV2, "fp32", None),
    ("owlv2-base tf32 @960", OWLV2, "tf32", None),
    ("owlv2-base fp16 @960", OWLV2, "fp16", None),
]


SEEDS = (1, 2, 3, 4, 5, 6, 7, 8)
NEAR_M = 0.5              # "near a distractor": ball edge within this of a distractor's edge


def make_frames(n: int, seeds=SEEDS):
    rng = np.random.default_rng(1234)
    scenes = {s: Scene(s) for s in seeds}
    frames = []
    for i in range(n):
        seed = seeds[i % len(seeds)]
        x = float(rng.uniform(MARGIN_M, WORLD_W_M - MARGIN_M))
        y = float(rng.uniform(MARGIN_M, WORLD_H_M - MARGIN_M))
        frames.append((scenes[seed], x, y, scenes[seed].render(x, y, rng)))
    return frames


def judge(scene: Scene, x: float, y: float, dets: list[dict], min_score: float):
    top = next((d for d in dets if d["score"] >= min_score), None)
    if top is None:
        return "miss", None, None
    mx, my = top["cx"] / PX, top["cy"] / PX
    err = math.hypot(mx - x, my - y)
    if err <= R:
        return "hit", (mx - x, my - y), top["score"]
    o, d = scene.nearest_distractor(mx, my)
    if d <= o.reach:
        return o.kind, None, top["score"]
    return "other", None, top["score"]


def pct(a, q):
    return float(np.percentile(a, q)) if len(a) else float("nan")


def run_config(label, model, dtype, size, frames, warmup=5):
    det = load(model, dtype, size=size)
    for i in range(warmup):
        det.detect(frames[i % len(frames)][3], QUERY)
    out = {"label": label, "model": model, "dtype": dtype, "size": size, "n": len(frames)}
    lat, counts, errs, hit_scores, wrong_scores = [], {}, [], [], []
    counts_any = {}
    truth_scores = []
    near_n = near_hit = 0
    for scene, x, y, img in frames:
        t0 = time.perf_counter()
        dets = det.detect(img, QUERY, threshold=0.01, top_k=20)
        lat.append((time.perf_counter() - t0) * 1e3)
        kind, e, s = judge(scene, x, y, dets, MIN_SCORE)
        counts[kind] = counts.get(kind, 0) + 1
        if kind == "hit":
            errs.append(e)
            hit_scores.append(s)
        elif s is not None:
            wrong_scores.append(s)
        o, d = scene.nearest_distractor(x, y)
        if d - o.reach - R <= NEAR_M:
            near_n += 1
            near_hit += kind == "hit"
        kind_any, _, _ = judge(scene, x, y, dets, 0.0)
        counts_any[kind_any] = counts_any.get(kind_any, 0) + 1
        # best score of any detection on the true ball (is it found at all?)
        on_ball = [d["score"] for d in dets if math.hypot(d["cx"] / PX - x, d["cy"] / PX - y) <= R]
        truth_scores.append(max(on_ball) if on_ball else 0.0)
    n = len(frames)
    e = np.array(errs).reshape(-1, 2)
    em = np.hypot(e[:, 0], e[:, 1]) if len(e) else np.array([])
    out.update({
        "hit": counts.get("hit", 0) / n,
        "miss": counts.get("miss", 0) / n,
        "square": counts.get("square", 0) / n,
        "pale": counts.get("pale", 0) / n,
        "other": counts.get("other", 0) / n,
        "hit_any": counts_any.get("hit", 0) / n,
        "near_n": near_n, "hit_near": near_hit / near_n if near_n else float("nan"),
        "distractor_any": (counts_any.get("square", 0) + counts_any.get("pale", 0)) / n,
        "err_p50_m": pct(em, 50), "err_p95_m": pct(em, 95),
        "err_rms_m": float(np.sqrt(np.mean(em ** 2))) if len(em) else float("nan"),
        "sigma_axis_m": float(np.sqrt(np.mean(e ** 2))) if len(e) else float("nan"),
        "bias_m": (float(e[:, 0].mean()), float(e[:, 1].mean())) if len(e) else (float("nan"),) * 2,
        "lat_p50": pct(lat, 50), "lat_p95": pct(lat, 95), "lat_mean": float(np.mean(lat)),
        "score_hit_p50": pct(hit_scores, 50), "score_hit_p05": pct(hit_scores, 5),
        "score_wrong_p50": pct(wrong_scores, 50),
        "truth_score_p05": pct(truth_scores, 5),
        "timing": dict(det.timing),
    })
    del det
    try:
        import torch
        torch.cuda.empty_cache()
    except Exception:
        pass
    return out


def fmt(r):
    p = lambda v: f"{100 * v:.1f}%"
    return (f"| {r['label']} | {p(r['hit'])} | {p(r['miss'])} | {p(r['square'] + r['pale'])} "
            f"({p(r['square'])} sq, {p(r['pale'])} pale) | {r['err_p50_m'] * PX:.2f} / {r['err_p50_m'] * 100:.1f} cm "
            f"| {r['err_p95_m'] * PX:.2f} / {r['err_p95_m'] * 100:.1f} cm | {r['sigma_axis_m'] * 100:.1f} cm "
            f"| {r['score_hit_p50']:.2f} / {r['score_wrong_p50']:.2f} | {p(r['hit_any'])} / {p(r['distractor_any'])} "
            f"| {p(r['hit_near'])} of {r['near_n']} | {r['lat_p50']:.0f} | {r['lat_p95']:.0f} |")


def main():
    warnings.filterwarnings("ignore")
    ap = argparse.ArgumentParser()
    ap.add_argument("--frames", type=int, default=400)   # what BENCH.md was made with
    ap.add_argument("--out", default="BENCH.md")
    ap.add_argument("--only", default="", help="substring filter on config labels")
    a = ap.parse_args()

    import torch
    import transformers

    frames = make_frames(a.frames)
    rows = []
    for label, model, dtype, size in CONFIGS:
        if a.only and a.only not in label:
            continue
        print(f"running {label} ...", file=sys.stderr, flush=True)
        try:
            rows.append(run_config(label, model, dtype, size, frames))
        except Exception as ex:  # report and keep going (e.g. an fp16 op that fails)
            rows.append({"label": label, "error": f"{type(ex).__name__}: {ex}"})
        r = rows[-1]
        print("  " + (r.get("error") or f"hit {r['hit']:.3f} p50 {r['lat_p50']:.0f} ms"), file=sys.stderr, flush=True)

    gpu = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
    lines = [
        "# Remote detector benchmark",
        "",
        f"Generated by `{' '.join(['bench.py'] + sys.argv[1:])}` on {dt.datetime.now().strftime('%Y-%m-%d %H:%M')} ({gpu}, torch {torch.__version__}, "
        f"transformers {transformers.__version__}, python {platform.python_version()}).",
        "",
        f"{a.frames} frames from `scene.py` ({len(SEEDS)} seeded scenes: 5 dark squares + 4 pale balls each, pixel noise "
        f"sd {SCENE['pixelNoiseSd']}), target ball at a uniform random spot 1 m from the walls. "
        f"Query `\"{QUERY}\"`. The top detection is the best one with score >= {MIN_SCORE} (LIVE_DEFAULTS.minScore).",
        "",
        "- **hit**: top detection within 0.4 m (one ball radius) of the truth. **miss**: nothing scored >= 0.15.",
        "- **distractor**: the top detection is on a dark square or a pale ball instead.",
        "- **centre error** over hits, px / cm (32 px per m). **sigma**: per-axis 1-sigma of that error.",
        "- **scores**: median top score on hits / on wrong picks. **any score**: hit / distractor rate if the "
        "top detection is taken with no score floor.",
        f"- **hit near a distractor**: hit rate on the frames where the ball's edge is within {NEAR_M} m of a "
        "distractor's edge (the hard cases).",
        "- **latency**: what the server reports as inferMs (preprocessing + model + postprocessing, GPU synced), "
        "one frame at a time after 5 warm-up frames.",
        "",
        "| config | hit | miss | distractor | err p50 (px / cm) | err p95 (px / cm) | sigma | scores hit / wrong "
        "| any score: hit / distr. | hit near a distractor | p50 ms | p95 ms |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        lines.append(f"| {r['label']} | error: {r['error']} |" if "error" in r else fmt(r))
    ok = [r for r in rows if "error" not in r and r["lat_p50"] < 250]
    if ok:
        # Ties (same hit rate, centre error equal to 0.1 cm) go to the faster config.
        best = max(ok, key=lambda r: (round(r["hit"], 3), -round(100 * r["err_p50_m"], 1), -r["lat_p50"]))
        lines += ["", f"Pick by accuracy first (hit rate, then centre error to 0.1 cm, ties to the faster one) among p50 < 250 ms: **{best['label']}** "
                  f"(hit {100 * best['hit']:.1f}%, err p50 {100 * best['err_p50_m']:.1f} cm, p50 {best['lat_p50']:.0f} ms)."]
    lines += ["", "Raw numbers:", "", "```"]
    for r in rows:
        lines.append(repr(r))
    lines += ["```", ""]
    text = "\n".join(lines)
    with open(a.out, "w") as f:
        f.write(text)
    print(text)


if __name__ == "__main__":
    main()
