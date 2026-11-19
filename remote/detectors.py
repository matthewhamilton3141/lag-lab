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


def load(model_id: str, dtype: str = "fp32", device: str | None = None, size: int | None = None) -> Detector:
    """size: Grounding DINO short-edge resize (default 800); ignored by OWLv2 (fixed 960)."""
    if model_id == GDINO or "grounding-dino" in model_id:
        return GroundingDino(model_id, dtype, device, size)
    if model_id == OWLV2 or "owlv2" in model_id:
        return Owlv2(model_id, dtype, device)
    raise ValueError(f"unsupported MODEL {model_id!r}; use one of {MODELS}")
