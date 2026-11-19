"""Numpy twin of the camera frame described by FRAME and SCENE in src/live/protocol.js.

Top-down, 8-bit grayscale, 640 x 384 px for the whole 20 x 12 m world (32 px per m).
The pixels are not meant to match the JS renderer one for one (the JS side seeds its
scene with its own rng); the sizes, gray levels, shading, shadow, distractors and
noise follow the same spec, so a detector sees the same kind of picture.

Used by bench.py (model choice and accuracy), test_server.py and the warm-up frame.

    python scene.py --out frame.png --x 10 --y 6 --seed 1
"""

from __future__ import annotations

import argparse
import io
import math
from dataclasses import dataclass

import numpy as np

# ---- mirrors src/live/protocol.js ----------------------------------------------------
FRAME = {"width": 640, "height": 384, "pxPerM": 32}
WORLD_W_M = FRAME["width"] / FRAME["pxPerM"]   # 20
WORLD_H_M = FRAME["height"] / FRAME["pxPerM"]  # 12

SCENE = {
    "floor": {"base": 200, "noiseAmp": 18, "noiseScaleM": 1.5, "gridEveryM": 1, "gridGray": 185},
    "target": {
        "radiusM": 0.4, "bodyGray": 30, "rimGray": 90, "highlightGray": 235,
        "shadow": {"dxM": 0.12, "dyM": 0.12, "radiusScale": 1.1, "darken": 40},
    },
    "distractors": {
        "squares": {"count": 5, "sideM": 0.7, "gray": 35},
        "paleBalls": {"count": 4, "radiusM": 0.4, "bodyGray": 150, "rimGray": 185, "highlightGray": 240},
        "marginM": 1.0,
    },
    "pixelNoiseSd": 4,
}
# --------------------------------------------------------------------------------------

PX = FRAME["pxPerM"]
H, W = FRAME["height"], FRAME["width"]


@dataclass
class Distractor:
    kind: str          # 'square' | 'pale'
    x: float           # centre, meters
    y: float
    size: float        # square side or ball radius, meters

    @property
    def reach(self) -> float:
        """Radius of a circle that contains the object, meters."""
        return self.size * math.sqrt(0.5) if self.kind == "square" else self.size


# Pixel centres in world meters: pixel (px, py) covers [px/32, (px+1)/32), centre at +0.5.
_YS, _XS = np.mgrid[0:H, 0:W].astype(np.float32)
_XS_M = (_XS + 0.5) / PX
_YS_M = (_YS + 0.5) / PX


def _coverage(dist_px: np.ndarray, radius_px: float) -> np.ndarray:
    """Anti-aliased disc coverage from a signed distance (1 px ramp at the edge)."""
    return np.clip(radius_px - dist_px + 0.5, 0.0, 1.0)


def _value_noise(rng: np.random.Generator) -> np.ndarray:
    """Smooth value noise in [-1, 1] with lattice spacing noiseScaleM (smoothstep blend)."""
    cell = SCENE["floor"]["noiseScaleM"]
    nx = int(math.ceil(WORLD_W_M / cell)) + 2
    ny = int(math.ceil(WORLD_H_M / cell)) + 2
    lattice = rng.uniform(-1.0, 1.0, size=(ny, nx)).astype(np.float32)
    gx = _XS_M / cell
    gy = _YS_M / cell
    ix = np.floor(gx).astype(np.int32)
    iy = np.floor(gy).astype(np.int32)
    fx = gx - ix
    fy = gy - iy
    sx = fx * fx * (3 - 2 * fx)
    sy = fy * fy * (3 - 2 * fy)
    a = lattice[iy, ix]
    b = lattice[iy, ix + 1]
    c = lattice[iy + 1, ix]
    d = lattice[iy + 1, ix + 1]
    top = a + (b - a) * sx
    bot = c + (d - c) * sx
    return top + (bot - top) * sy


def _floor(rng: np.random.Generator) -> np.ndarray:
    f = SCENE["floor"]
    img = f["base"] + f["noiseAmp"] * _value_noise(rng)
    step = int(round(f["gridEveryM"] * PX))
    img[:, ::step] = f["gridGray"]   # 1 px lines on every meter (x = 0, 1, ... m)
    img[::step, :] = f["gridGray"]
    return img.astype(np.float32)


def _shaded_ball(img, x_m, y_m, r_m, body, rim, highlight):
    """Dark-to-rim lambert-style shading toward the bottom-right, plus a specular spot."""
    cx, cy, r = x_m * PX, y_m * PX, r_m * PX
    x0, x1 = max(0, int(cx - r - 2)), min(W, int(cx + r + 3))
    y0, y1 = max(0, int(cy - r - 2)), min(H, int(cy + r + 3))
    if x0 >= x1 or y0 >= y1:
        return
    dx = _XS[y0:y1, x0:x1] + 0.5 - cx
    dy = _YS[y0:y1, x0:x1] + 0.5 - cy
    d = np.hypot(dx, dy)
    cov = _coverage(d, r)
    # 0 at the top-left / centre, 1 at the bottom-right rim.
    along = (dx + dy) / (math.sqrt(2) * r)
    t = np.clip(0.5 * np.minimum(d / r, 1.0) + 0.5 * along, 0.0, 1.0)
    shade = body + (rim - body) * t
    # Specular spot: radius 0.25 R at (-0.35 R, -0.35 R), soft 1 px edge.
    hx, hy, hr = cx - 0.35 * r, cy - 0.35 * r, 0.25 * r
    hd = np.hypot(_XS[y0:y1, x0:x1] + 0.5 - hx, _YS[y0:y1, x0:x1] + 0.5 - hy)
    hcov = _coverage(hd, hr)
    shade = shade + (highlight - shade) * hcov
    patch = img[y0:y1, x0:x1]
    patch[:] = patch + (shade - patch) * cov


def _shadow(img, x_m, y_m):
    s = SCENE["target"]["shadow"]
    r = SCENE["target"]["radiusM"] * s["radiusScale"] * PX
    cx, cy = (x_m + s["dxM"]) * PX, (y_m + s["dyM"]) * PX
    x0, x1 = max(0, int(cx - r - 2)), min(W, int(cx + r + 3))
    y0, y1 = max(0, int(cy - r - 2)), min(H, int(cy + r + 3))
    if x0 >= x1 or y0 >= y1:
        return
    d = np.hypot(_XS[y0:y1, x0:x1] + 0.5 - cx, _YS[y0:y1, x0:x1] + 0.5 - cy)
    # Soft edge: full strength inside 0.6 r, linear falloff to 0 at r.
    alpha = np.clip((r - d) / (0.4 * r), 0.0, 1.0)
    img[y0:y1, x0:x1] -= s["darken"] * alpha


def _square(img, x_m, y_m, side_m, gray):
    half = side_m * PX / 2
    cx, cy = x_m * PX, y_m * PX
    x0, x1 = max(0, int(cx - half - 2)), min(W, int(cx + half + 3))
    y0, y1 = max(0, int(cy - half - 2)), min(H, int(cy + half + 3))
    dx = np.abs(_XS[y0:y1, x0:x1] + 0.5 - cx)
    dy = np.abs(_YS[y0:y1, x0:x1] + 0.5 - cy)
    cov = np.clip(half - dx + 0.5, 0, 1) * np.clip(half - dy + 0.5, 0, 1)
    patch = img[y0:y1, x0:x1]
    patch[:] = patch + (gray - patch) * cov


class Scene:
    """Fixed floor + distractors for a seed; render() draws the target and pixel noise."""

    def __init__(self, seed: int = 1):
        self.seed = seed
        rng = np.random.default_rng([seed, 0x5CE4E])
        self.floor = _floor(rng)
        self.distractors = self._place(rng)
        self.background = self.floor.copy()
        for o in self.distractors:
            if o.kind == "square":
                _square(self.background, o.x, o.y, o.size, SCENE["distractors"]["squares"]["gray"])
            else:
                p = SCENE["distractors"]["paleBalls"]
                _shaded_ball(self.background, o.x, o.y, o.size, p["bodyGray"], p["rimGray"], p["highlightGray"])

    @staticmethod
    def _place(rng: np.random.Generator) -> list[Distractor]:
        d = SCENE["distractors"]
        margin = d["marginM"]
        want = [("square", d["squares"]["sideM"])] * d["squares"]["count"] + \
               [("pale", d["paleBalls"]["radiusM"])] * d["paleBalls"]["count"]
        placed: list[Distractor] = []
        for kind, size in want:
            for _ in range(10_000):
                o = Distractor(kind, 0.0, 0.0, size)
                r = o.reach
                o.x = float(rng.uniform(margin + r, WORLD_W_M - margin - r))
                o.y = float(rng.uniform(margin + r, WORLD_H_M - margin - r))
                if all(math.hypot(o.x - p.x, o.y - p.y) - o.reach - p.reach >= margin for p in placed):
                    placed.append(o)
                    break
            else:  # pragma: no cover - the world is big enough for 9 objects
                raise RuntimeError("could not place distractors")
        return placed

    def render(self, x_m: float, y_m: float, noise_rng: np.random.Generator | None = None) -> np.ndarray:
        """Frame with the target ball centred at (x_m, y_m) meters. Returns uint8 (384, 640)."""
        t = SCENE["target"]
        img = self.background.copy()
        _shadow(img, x_m, y_m)
        _shaded_ball(img, x_m, y_m, t["radiusM"], t["bodyGray"], t["rimGray"], t["highlightGray"])
        rng = noise_rng if noise_rng is not None else np.random.default_rng()
        img += rng.normal(0.0, SCENE["pixelNoiseSd"], size=img.shape).astype(np.float32)
        return np.clip(np.rint(img), 0, 255).astype(np.uint8)

    def nearest_distractor(self, x_m: float, y_m: float) -> tuple[Distractor, float]:
        best = min(self.distractors, key=lambda o: math.hypot(o.x - x_m, o.y - y_m))
        return best, math.hypot(best.x - x_m, best.y - y_m)


def png_bytes(gray: np.ndarray) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.fromarray(np.ascontiguousarray(gray, dtype=np.uint8)).save(buf, format="PNG")
    return buf.getvalue()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", default="frame.png")
    ap.add_argument("--x", type=float, default=WORLD_W_M / 2)
    ap.add_argument("--y", type=float, default=WORLD_H_M / 2)
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()
    scene = Scene(a.seed)
    with open(a.out, "wb") as f:
        f.write(png_bytes(scene.render(a.x, a.y, np.random.default_rng(a.seed))))
    print(f"wrote {a.out}: target at ({a.x:.2f}, {a.y:.2f}) m, seed {a.seed}")
    for o in scene.distractors:
        print(f"  {o.kind:6s} ({o.x:5.2f}, {o.y:5.2f}) m")


if __name__ == "__main__":
    main()
