"""Which wording of the presence question works? P(yes) per scene kind for a few phrasings.

    python presq.py <scenes dir> <out.jsonl> --model Qwen/Qwen2.5-VL-7B-Instruct

Live, "Is there the all-black ball, not the one with a white rim in the image?" said no on
most frames where the target was in view by itself: offline "present" had always had the
twin in view too. Kinds: alone (target only), crop-halo (both), absent (twin only), empty.
"""
import argparse
import json

from PIL import Image

import vlm

QUESTIONS = {
    "descr": "Is there the all-black ball, not the one with a white rim in the image? Answer yes or no.",
    "norim": "Is there an all-black ball without a white rim in the image? Answer yes or no.",
    "plain": "Is there a black ball in the image? Answer yes or no.",
    "rimq": "Is there a black ball with a white rim around it in the image? Answer yes or no.",
}

ap = argparse.ArgumentParser()
ap.add_argument("scenes")
ap.add_argument("out")
ap.add_argument("--model", default="Qwen/Qwen2.5-VL-7B-Instruct")
ap.add_argument("--kinds", default="alone,crop-halo,absent,empty")
a = ap.parse_args()
vlm.load(a.model)
kinds = set(a.kinds.split(","))
f = open(a.out, "a")
for sc in json.load(open(f"{a.scenes}/index.json")):
    if sc["kind"] not in kinds:
        continue
    img = Image.open(f"{a.scenes}/{sc['file']}").convert("RGB")
    for name, text in QUESTIONS.items():
        vlm.PRESENCE = text.replace("{", "{{").replace("}", "}}")
        f.write(json.dumps({"model": a.model, "file": sc["file"], "kind": sc["kind"], "question": name,
                            "pYes": vlm.presence(img, "")}) + "\n")
    f.flush()
print("done")
