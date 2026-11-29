"""Open-vocabulary detectors behind one small interface (transformers only).

    det = load("IDEA-Research/grounding-dino-tiny", dtype="fp16")
    det.detect(gray_uint8_hw, "a black ball") -> [{cx, cy, w, h, score, label}, ...] best first

Boxes are pixels in the image that was passed in. Post-processing is done here from the
raw logits and boxes instead of the processors' post_process_* helpers, whose names and
arguments keep changing between transformers releases.

dtype:
  fp32  strict float32 (TF32 off)
  tf32  float32 weights, TF32 tensor-core matmuls (Ampere and newer)
  fp16  float32 weights, torch.autocast float16 compute
"""

from __future__ import annotations

import os
import time
from typing import Protocol

import numpy as np

# The box has TensorFlow installed system-wide; keep transformers from importing it
# (slow start, noisy logs, and a second CUDA runtime fighting for the GPU).
os.environ.setdefault("USE_TF", "0")
os.environ.setdefault("USE_FLAX", "0")
os.environ.setdefault("USE_TORCH", "1")
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")

GDINO = "IDEA-Research/grounding-dino-tiny"
OWLV2 = "google/owlv2-base-patch16-ensemble"
MODELS = (GDINO, OWLV2)
DTYPES = ("fp32", "tf32", "fp16")


class Detector(Protocol):
    name: str
    device: str
    dtype: str

    def detect(self, gray: np.ndarray, query: str, threshold: float = 0.05, top_k: int = 10) -> list[dict]: ...


def _to_rgb_pil(gray: np.ndarray):
    from PIL import Image

    if gray.ndim == 2:
        gray = np.repeat(gray[:, :, None], 3, axis=2)
    return Image.fromarray(np.ascontiguousarray(gray, dtype=np.uint8))


class _HFDetector:
    def __init__(self, model_id: str, dtype: str = "fp32", device: str | None = None, size: int | None = None):
        import torch
        from transformers import AutoModelForZeroShotObjectDetection, AutoProcessor

        if dtype not in DTYPES:
            raise ValueError(f"dtype must be one of {DTYPES}, got {dtype!r}")
        self.torch = torch
        self.name = model_id
        self.dtype = dtype
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        tf32 = dtype == "tf32"
        torch.backends.cuda.matmul.allow_tf32 = tf32
        torch.backends.cudnn.allow_tf32 = tf32
        try:
            self.processor = AutoProcessor.from_pretrained(model_id, use_fast=True)
        except Exception:  # older releases without a fast image processor
            self.processor = AutoProcessor.from_pretrained(model_id)
        self.model = AutoModelForZeroShotObjectDetection.from_pretrained(model_id).to(self.device).eval()
        self.size = size
        self._text_cache: dict[str, dict] = {}
        self.timing: dict[str, float] = {}

    def _autocast(self):
        torch = self.torch
        if self.dtype == "fp16" and self.device.startswith("cuda"):
            return torch.autocast("cuda", dtype=torch.float16)
        return torch.autocast("cpu", enabled=False)

    def _sync(self):
        if self.device.startswith("cuda"):
            self.torch.cuda.synchronize()

    def detect(self, gray: np.ndarray, query: str, threshold: float = 0.05, top_k: int = 10) -> list[dict]:
        torch = self.torch
        h, w = gray.shape[:2]
        t0 = time.perf_counter()
        inputs = self._inputs(_to_rgb_pil(gray), query)
        self._sync()
        t1 = time.perf_counter()
        with torch.inference_mode(), self._autocast():
            out = self.model(**inputs)
        self._sync()
        t2 = time.perf_counter()
        scores, boxes = self._scores_boxes(out, inputs, h, w)
        keep = torch.nonzero(scores >= threshold).flatten()
        order = keep[torch.argsort(scores[keep], descending=True)][:top_k]
        s = scores[order].float().cpu().numpy()
        b = boxes[order].float().cpu().numpy()
        t3 = time.perf_counter()
        self.timing = {"preMs": (t1 - t0) * 1e3, "modelMs": (t2 - t1) * 1e3, "postMs": (t3 - t2) * 1e3}
        dets = []
        for score, (cx, cy, bw, bh) in zip(s, b):
            # Clip the box to the image, then report its centre and size.
            x0, x1 = max(0.0, cx - bw / 2), min(float(w), cx + bw / 2)
            y0, y1 = max(0.0, cy - bh / 2), min(float(h), cy + bh / 2)
            if x1 <= x0 or y1 <= y0:
                continue
            dets.append({
                "cx": round((x0 + x1) / 2, 2), "cy": round((y0 + y1) / 2, 2),
                "w": round(x1 - x0, 2), "h": round(y1 - y0, 2),
                "score": round(float(score), 4), "label": query,
            })
        return dets


class GroundingDino(_HFDetector):
    """Grounding DINO: boxes are normalised (cx, cy, w, h) relative to the input image.

    Preprocessing runs on the GPU (the library's image processor has no fast variant and
    costs ~55 ms per frame on the CPU). Same recipe as GroundingDinoImageProcessor: scale
    so the short edge is `size` (default 800) and the long edge at most 1333, bilinear,
    ImageNet mean/std. A smaller `size` trades accuracy for speed.
    """

    MEAN = (0.485, 0.456, 0.406)
    STD = (0.229, 0.224, 0.225)

    def _text(self, query):
        text = query.strip().lower()
        if not text.endswith("."):
            text += "."
        if text not in self._text_cache:
            t = self.processor.tokenizer(text, return_tensors="pt")
            self._text_cache[text] = {k: v.to(self.device) for k, v in t.items()}
        return self._text_cache[text]

    def _inputs(self, img, query):
        torch = self.torch
        arr = np.array(img)  # writable copy for torch.from_numpy
        h, w = arr.shape[:2]
        short = self.size or 800
        scale = min(short / min(h, w), 1333 / max(h, w))
        nh, nw = int(round(h * scale)), int(round(w * scale))
        x = torch.from_numpy(arr).to(self.device).permute(2, 0, 1)[None].float().div_(255)
        x = torch.nn.functional.interpolate(x, size=(nh, nw), mode="bilinear", align_corners=False)
        mean = torch.tensor(self.MEAN, device=self.device).view(1, 3, 1, 1)
        std = torch.tensor(self.STD, device=self.device).view(1, 3, 1, 1)
        x = (x - mean) / std
        mask = torch.ones((1, nh, nw), dtype=torch.long, device=self.device)
        return {"pixel_values": x, "pixel_mask": mask, **self._text(query)}

    def _scores_boxes(self, out, inputs, h, w):
        torch = self.torch
        logits = out.logits[0].float().sigmoid()           # (queries, 256 text tokens)
        ids = inputs["input_ids"][0]
        # Only real phrase tokens count: drop [CLS], [SEP] and the trailing '.'.
        special = set(self.processor.tokenizer.all_special_ids) | set(
            self.processor.tokenizer.convert_tokens_to_ids(["."]))
        mask = torch.tensor([int(t) not in special for t in ids.tolist()], device=logits.device)
        n = min(len(mask), logits.shape[1])
        scores = logits[:, :n][:, mask[:n]].max(dim=1).values
        boxes = out.pred_boxes[0].float() * torch.tensor([w, h, w, h], device=logits.device, dtype=torch.float32)
        return scores, boxes


class Owlv2(_HFDetector):
    """OWLv2: the processor pads to a square at the bottom/right, so boxes are relative
    to a side of max(h, w)."""

    def _inputs(self, img, query):
        inputs = self.processor(images=img, text=[[query]], return_tensors="pt")
        return {k: v.to(self.device) for k, v in inputs.items()}

    def _scores_boxes(self, out, inputs, h, w):
        torch = self.torch
        scores = out.logits[0].float().sigmoid().max(dim=1).values   # (patches,)
        side = float(max(h, w))
        boxes = out.pred_boxes[0].float() * side
        return scores, boxes


QWENVL = "Qwen/Qwen2.5-VL-3B-Instruct"


class QwenVL:
    """A vision-language model as the late sensor: Qwen2.5-VL answers in text.

    It is asked to locate the query and writes JSON boxes, token by token, so its latency
    is several times Grounding DINO's and varies with how much it writes. It gives no
    confidence, so the first box it names scores 1.0, the next ones 0.9, 0.8, ... (the
    robot side's minScore and alts still work). Its boxes are absolute pixels in the image
    the processor resized to (sides rounded to multiples of 28), scaled back here.
    dtype: fp16 / tf32 / fp32 map to bfloat16 / float32 / float32 weights.

    It never says "not here": asked to locate something, it always writes a box. With
    PRESENCE=<p> in the environment (off by default) it is first asked "Is there <query> in
    the image? Answer yes or no." (one forward pass, no generation), and if P(yes) is below p
    the answer is no boxes at all, which the robot side counts as "not in this frame"
    (live.absentVotes, camera.search). last_p_yes holds the last P(yes) (None when off).
    PRESENCE_QUERY=<text> asks about that instead of the request's query: a query that names
    a difference ("not the one with a white rim") is a good "which one" question but a poor
    presence question when only one of the two is in view.
    """

    PROMPT = "Locate {q} in the image and output its bbox coordinates in JSON format."
    PRESENCE = "Is there {q} in the image? Answer yes or no."

    def __init__(self, model_id: str, dtype: str = "fp16", device: str | None = None, max_new_tokens: int = 96):
        import torch
        from transformers import AutoProcessor, Qwen2_5_VLForConditionalGeneration

        self.torch = torch
        self.name = model_id
        self.dtype = dtype
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        wdtype = torch.bfloat16 if dtype == "fp16" and self.device.startswith("cuda") else torch.float32
        self.processor = AutoProcessor.from_pretrained(model_id)
        self.model = Qwen2_5_VLForConditionalGeneration.from_pretrained(
            model_id, torch_dtype=wdtype, attn_implementation="sdpa").to(self.device).eval()
        self.max_new_tokens = max_new_tokens
        self.timing: dict[str, float] = {}
        p = os.environ.get("PRESENCE")
        self.presence_min = float(p) if p else None
        self.presence_query = os.environ.get("PRESENCE_QUERY") or None
        self.last_p_yes = None
        tok = self.processor.tokenizer
        first = lambda words: {tok.encode(w, add_special_tokens=False)[0] for w in words}
        self._yes, self._no = first(("Yes", "yes", " Yes", " yes")), first(("No", "no", " No", " no"))

    def _p_yes(self, img, query: str) -> float:
        torch = self.torch
        msgs = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": self.PRESENCE.format(q=query)}]}]
        text = self.processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
        inputs = self.processor(text=[text], images=[img], return_tensors="pt").to(self.device)
        with torch.inference_mode():
            p = torch.softmax(self.model(**inputs).logits[0, -1].float(), -1)
        py, pn = sum(p[i].item() for i in self._yes), sum(p[i].item() for i in self._no)
        return py / (py + pn) if py + pn > 0 else 1.0

    def detect(self, gray: np.ndarray, query: str, threshold: float = 0.05, top_k: int = 10) -> list[dict]:
        import json
        import re

        torch = self.torch
        h, w = gray.shape[:2]
        t0 = time.perf_counter()
        if self.presence_min is not None:
            self.last_p_yes = self._p_yes(_to_rgb_pil(gray), self.presence_query or query)
            if self.last_p_yes < self.presence_min:
                self.timing = {"presenceMs": (time.perf_counter() - t0) * 1e3, "tokens": 0}
                return []
        tp = time.perf_counter()
        msgs = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": self.PROMPT.format(q=query)}]}]
        text = self.processor.apply_chat_template(msgs, tokenize=False, add_generation_prompt=True)
        inputs = self.processor(text=[text], images=[_to_rgb_pil(gray)], return_tensors="pt").to(self.device)
        _, gh, gw = inputs["image_grid_thw"][0].tolist()
        rh, rw = gh * 14, gw * 14  # the size the model saw
        if self.device.startswith("cuda"):
            torch.cuda.synchronize()
        t1 = time.perf_counter()
        with torch.inference_mode():
            out = self.model.generate(**inputs, max_new_tokens=self.max_new_tokens, do_sample=False)
        if self.device.startswith("cuda"):
            torch.cuda.synchronize()
        t2 = time.perf_counter()
        new = out[0, inputs["input_ids"].shape[1]:]
        answer = self.processor.decode(new, skip_special_tokens=True)
        boxes = []
        try:
            m = re.search(r"\[.*\]", answer, re.S)
            for item in json.loads(m.group(0)) if m else []:
                b = item.get("bbox_2d") if isinstance(item, dict) else None
                if isinstance(b, list) and len(b) == 4:
                    boxes.append([float(v) for v in b])
        except (ValueError, TypeError):
            # Truncated or malformed JSON: take whatever complete 4-number boxes are there.
            for nums in re.findall(r"\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]", answer):
                boxes.append([float(v) for v in nums])
        sx, sy = w / rw, h / rh
        dets = []
        for i, (x0, y0, x1, y1) in enumerate(boxes[:top_k]):
            x0, x1 = max(0.0, min(x0, x1) * sx), min(float(w), max(x0, x1) * sx)
            y0, y1 = max(0.0, min(y0, y1) * sy), min(float(h), max(y0, y1) * sy)
            if x1 <= x0 or y1 <= y0:
                continue
            score = round(max(0.1, 1.0 - 0.1 * i), 4)
            if score < threshold:
                continue
            dets.append({"cx": round((x0 + x1) / 2, 2), "cy": round((y0 + y1) / 2, 2),
                         "w": round(x1 - x0, 2), "h": round(y1 - y0, 2), "score": score, "label": query})
        t3 = time.perf_counter()
        self.timing = {**({"presenceMs": (tp - t0) * 1e3} if self.presence_min is not None else {}),
                       "preMs": (t1 - tp) * 1e3, "modelMs": (t2 - t1) * 1e3, "postMs": (t3 - t2) * 1e3,
                       "tokens": int(new.shape[0])}
        return dets


def load(model_id: str, dtype: str = "fp32", device: str | None = None, size: int | None = None) -> Detector:
    """size: Grounding DINO short-edge resize (default 800); ignored by OWLv2 (fixed 960) and Qwen2.5-VL."""
    if model_id == GDINO or "grounding-dino" in model_id:
        return GroundingDino(model_id, dtype, device, size)
    if model_id == OWLV2 or "owlv2" in model_id:
        return Owlv2(model_id, dtype, device)
    if "qwen2.5-vl" in model_id.lower():
        return QwenVL(model_id, dtype, device)
    raise ValueError(f"unsupported MODEL {model_id!r}; use one of {MODELS + (QWENVL,)}")
