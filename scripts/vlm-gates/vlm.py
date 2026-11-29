"""Shared Qwen2.5-VL helpers for the gate scripts: grounding with token log-probs, and a
yes/no presence question. load(model_id) first; run with the detector server stopped."""
import re

import numpy as np
import torch
from transformers import AutoProcessor, Qwen2_5_VLForConditionalGeneration

PROMPT = "Locate {q} in the image and output its bbox coordinates in JSON format."
PRESENCE = "Is there {q} in the image? Answer yes or no."
QUERIES = ["the black ball", "the all-black ball, not the one with a white rim"]

proc = model = tok = None
YES = NO = set()


def load(model_id):
    global proc, model, tok, YES, NO
    proc = AutoProcessor.from_pretrained(model_id)
    model = Qwen2_5_VLForConditionalGeneration.from_pretrained(model_id, torch_dtype=torch.bfloat16, attn_implementation="sdpa").to("cuda").eval()
    tok = proc.tokenizer
    YES = {i for w in ("Yes", "yes", " Yes", " yes") for i in tok.encode(w, add_special_tokens=False)[:1]}
    NO = {i for w in ("No", "no", " No", " no") for i in tok.encode(w, add_special_tokens=False)[:1]}


def inputs_for(img, text):
    msgs = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": text}]}]
    t = proc.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
    return proc(text=[t], images=[img], return_tensors="pt").to("cuda")


def ground(img, q, sample=False):
    """First box (in the image's pixels) and its token log-probs."""
    inp = inputs_for(img, PROMPT.format(q=q))
    _, gh, gw = inp["image_grid_thw"][0].tolist()
    rh, rw = gh * 14, gw * 14
    kw = dict(do_sample=True, temperature=0.7, top_p=0.9) if sample else dict(do_sample=False)
    with torch.inference_mode():
        out = model.generate(**inp, max_new_tokens=96, output_scores=True, return_dict_in_generate=True, **kw)
    seq = out.sequences[0, inp["input_ids"].shape[1]:]
    lps = [torch.log_softmax(s[0].float(), -1)[t].item() for s, t in zip(out.scores, seq)]
    text = tok.decode(seq, skip_special_tokens=True)
    m = re.search(r"\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]", text)
    if not m:
        return None, None, None, len(seq)
    x0, y0, x1, y1 = (float(v) for v in m.groups())
    w, h = img.size
    cx, cy = (x0 + x1) / 2 * w / rw, (y0 + y1) / 2 * h / rh
    # Log-probs of the tokens that spell the first box (from "[" through "]").
    pieces, pos, span = [], 0, []
    for i, t in enumerate(seq.tolist()):
        p = tok.decode([t], skip_special_tokens=True)
        if pos <= m.start() < pos + len(p) or (span and pos < m.end()):
            span.append(lps[i])
        pos += len(p)
    span = span or lps
    return (cx, cy), float(np.mean(span)), float(np.min(span)), len(seq)


def presence(img, q):
    inp = inputs_for(img, PRESENCE.format(q=q))
    with torch.inference_mode():
        logits = model(**inp).logits[0, -1].float()
    p = torch.softmax(logits, -1)
    py, pn = sum(p[i].item() for i in YES), sum(p[i].item() for i in NO)
    return py / (py + pn) if py + pn > 0 else None


