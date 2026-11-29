"""The mirror test and the "not here" question on REAL footage (data/footage/<name>).

    python footage.py <repo>/data/footage <out.jsonl> --model Qwen/Qwen2.5-VL-7B-Instruct [--every 4]

There is one object of interest per clip (juggle: a soccer ball with bright shoes and
floodlights around it; drift: a dark red car), so these frames test the checks themselves,
not identity: how often the mirrored copy of a real frame disagrees when the model is right
(a false alarm for the mirror test), and whether "Is there <query> in the image?" can say no.
For each sampled frame (view/*.jpg, scored against ref.json's reference track):
  ground   the model's box: on the object (within one object width of the reference) or not
  flip     the same frame mirrored, answer mirrored back: on the object or not
  pYes     presence on the whole frame (the object in view whenever ref saw it)
  pYesHalf presence on the half of the frame (left or right) that does NOT contain the
           object, resized back to full size: a real frame without the object
"""
import argparse
import json
import sys
import time

import numpy as np
from PIL import Image

from vlm import ground, presence, load

ap = argparse.ArgumentParser()
ap.add_argument("footage")
ap.add_argument("out")
ap.add_argument("--model", default="Qwen/Qwen2.5-VL-7B-Instruct")
ap.add_argument("--every", type=int, default=4)
ap.add_argument("--clips", default="juggle,drift")
a = ap.parse_args()
load(a.model)

f = open(a.out, "a")
for name in a.clips.split(","):
    d = f"{a.footage}/{name}"
    ref = json.load(open(f"{d}/ref.json"))
    q = ref["query"]
    minScore = json.load(open(f"{d}/footage.json")).get("ref", {}).get("minScore", 0)  # drift: every frame seen
    t0 = time.time()
    for i in range(0, ref["frames"], a.every):
        img = Image.open(f"{d}/view/{i:05d}.jpg").convert("RGB")
        W, H = img.size
        s = W / ref["detW"]
        cx, cy, bw, bh, sc = ref["track"][i]
        seen = sc >= minScore
        obj = (cx * s, cy * s) if seen else None
        rad = max(bw, bh) * s  # one object width
        on = lambda c: None if obj is None else bool(c is not None and np.hypot(c[0] - obj[0], c[1] - obj[1]) <= rad)
        c, lpm, _, _ = ground(img, q)
        cm, _, _, _ = ground(img.transpose(Image.FLIP_LEFT_RIGHT), q)
        cmu = None if cm is None else (W - cm[0], cm[1])
        same = None if c is None or cmu is None else bool(np.hypot(c[0] - cmu[0], c[1] - cmu[1]) <= rad)
        row = {"model": a.model, "clip": name, "frame": i, "seen": seen, "onObject": on(c), "flipOnObject": on(cmu),
               "flipSame": same, "lpMean": lpm, "pYes": presence(img, q)}
        if seen:
            half = img.crop((W // 2, 0, W, H)) if obj[0] < W / 2 else img.crop((0, 0, W // 2, H))
            far = obj[0] < W / 2 and obj[0] < W / 2 - rad or obj[0] >= W / 2 and obj[0] > W / 2 + rad
            if far:
                row["pYesHalf"] = presence(half.resize((W, H)), q)
        f.write(json.dumps(row) + "\n")
        f.flush()
    print(f"{name}: {time.time() - t0:.0f} s", file=sys.stderr, flush=True)
print("done", file=sys.stderr)
