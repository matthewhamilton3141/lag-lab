#!/usr/bin/env bash
# Idempotent setup for the Lag Lab remote detector on the GPU box.
#   bash ~/lag-lab-remote/setup.sh
# venv at ~/lag-lab-remote/.venv (reuses the system torch), model weights under
# HF_HOME=/lambda/nfs/drive/hf so they survive the box being recreated.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
VENV="$HOME/lag-lab-remote/.venv"
export HF_HOME="${HF_HOME:-/lambda/nfs/drive/hf}"
mkdir -p "$HF_HOME"

if [ ! -x "$VENV/bin/python" ]; then
  echo "creating venv at $VENV (with system site packages)"
  python3 -m venv --system-site-packages "$VENV"
fi

# Pin whatever torch/torchvision the system has, so pip can't swap them out.
CONSTRAINTS="$(mktemp)"
trap 'rm -f "$CONSTRAINTS"' EXIT
"$VENV/bin/python" - > "$CONSTRAINTS" <<'PY'
import importlib
for name in ("torch", "torchvision", "numpy"):
    try:
        m = importlib.import_module(name)
        print(f"{name}=={m.__version__.split('+')[0]}")
    except ImportError:
        pass
PY
echo "constraints: $(tr '\n' ' ' < "$CONSTRAINTS")"

"$VENV/bin/python" -m pip install --quiet --upgrade pip
"$VENV/bin/python" -m pip install --quiet -r "$HERE/requirements.txt" -c "$CONSTRAINTS"

# Download (or verify) the weights for both models into HF_HOME.
"$VENV/bin/python" - <<'PY'
from huggingface_hub import snapshot_download
for repo in ("IDEA-Research/grounding-dino-tiny", "google/owlv2-base-patch16-ensemble"):
    path = snapshot_download(repo)
    print("weights:", repo, "->", path)
PY

"$VENV/bin/python" -c "import torch, transformers, fastapi, uvicorn; print('torch', torch.__version__, 'cuda', torch.cuda.is_available(), '| transformers', transformers.__version__, '| fastapi', fastapi.__version__, '| uvicorn', uvicorn.__version__)"
echo "setup ok"
