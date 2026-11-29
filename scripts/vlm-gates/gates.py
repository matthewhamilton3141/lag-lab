"""Offline comparison of ways to tell when a VLM's "which one" answer is wrong.

    python gates.py <scenes dir> <out.jsonl> --model Qwen/Qwen2.5-VL-7B-Instruct [--samples 4]

For every scene from scenes.mjs and every query, asks the model (greedy) where the target is,
and records which ball its first box is on (T target, D twin, N neither / no box), plus:
  logprob  mean and min log-probability of the tokens of its first box (free: one pass)
  flip     the same frame mirrored left-right, answer mirrored back: which ball (2x cost)
  samples  --samples answers sampled at temperature 0.7: which ball each (1+K x cost)
  presence "Is there <query> in the image? Answer yes or no.": P(yes) from the first token
           (one short extra pass; the "not here" answer grounding never gives)
The other model's greedy answer (3B vs 7B) comes from running this again with --model.
Run with the detector server stopped: the 7B (bf16) takes most of an A10.
"""
import argparse
import json
import re
import sys
import time

import numpy as np
from PIL import Image

from vlm import QUERIES, ground, presence, load

ap = argparse.ArgumentParser()
ap.add_argument("scenes")
ap.add_argument("out")
ap.add_argument("--model", default="Qwen/Qwen2.5-VL-7B-Instruct")
ap.add_argument("--samples", type=int, default=4)
ap.add_argument("--kinds", default="crop-ring,crop-halo,full-ring,absent,empty")
ap.add_argument("--limit", type=int, default=0)
a = ap.parse_args()
load(a.model)


def which(c, sc):
    if c is None:
        return "N"
    r = 1.5 * sc["radiusPx"]
    dt = np.hypot(c[0] - sc["target"]["x"], c[1] - sc["target"]["y"]) if sc["target"] else 1e9
    dd = np.hypot(c[0] - sc["twin"]["x"], c[1] - sc["twin"]["y"]) if sc["twin"] else 1e9
    if min(dt, dd) > r:
        return "N"
    return "T" if dt <= dd else "D"


index = json.load(open(f"{a.scenes}/index.json"))
kinds = set(a.kinds.split(","))
scenes = [s for s in index if s["kind"] in kinds]
if a.limit:
    scenes = [s for s in scenes if s["k"] < a.limit]
f = open(a.out, "a")
t0 = time.time()
for n, sc in enumerate(scenes):
    img = Image.open(f"{a.scenes}/{sc['file']}").convert("RGB")
    mir = img.transpose(Image.FLIP_LEFT_RIGHT)
    for q in QUERIES:
        row = {"model": a.model, "file": sc["file"], "kind": sc["kind"], "k": sc["k"], "query": q}
        ts = time.time()
        c, lpm, lpmin, ntok = ground(img, q)
        row.update(pick=which(c, sc), lpMean=lpm, lpMin=lpmin, tokens=ntok, groundMs=round((time.time() - ts) * 1e3))
        if c is not None:
            row["leftmost"] = None if not (sc["target"] and sc["twin"]) else (
                (row["pick"] == "T") == (sc["target"]["x"] < sc["twin"]["x"]) if row["pick"] in "TD" else None)
        pair = sc["target"] is not None and sc["twin"] is not None
        if pair:  # flip and samples only mean something with both balls in view
            cm, _, _, _ = ground(mir, q)
            row["flip"] = which(None if cm is None else (sc["width"] - cm[0], cm[1]), sc)
            row["samples"] = [which(ground(img, q, sample=True)[0], sc) for _ in range(a.samples)]
        else:
            row["flip"], row["samples"] = None, []
        ts = time.time()
        row["pYes"] = presence(img, q)
        row["presenceMs"] = round((time.time() - ts) * 1e3)
        f.write(json.dumps(row) + "\n")
        f.flush()
    if n % 10 == 0:
        print(f"{n + 1}/{len(scenes)} scenes, {time.time() - t0:.0f} s", file=sys.stderr, flush=True)
print("done", file=sys.stderr)
