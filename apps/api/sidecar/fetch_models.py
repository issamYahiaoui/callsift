#!/usr/bin/env python3
"""Build-time model fetch. Runs ONCE, in `docker build` — never at request time.

Two reasons this is a build step and not a lazy download:
  1. a Cloudflare Container cold-starts in 1-3 s; a 23 MB download on the first
     request would dominate that budget and would repeat on every cold start;
  2. the image must be a fixed artifact — every byte is pinned by SHA-256 here,
     so a silently re-uploaded weight file fails the build instead of changing
     the scores of a deployed classifier.

Licenses (all permissive, all verified 2026-09-11):
  DNSMOS P.835 sig_bak_ovr.onnx  CC BY 4.0   microsoft/DNS-Challenge
  YAMNet (tf2onnx export)        Apache-2.0  google/yamnet via andrelgomes mirror
  yamnet_class_map.csv           Apache-2.0  tensorflow/models
  pyannote/segmentation-3.0      MIT         torch-free ONNX export by sherpa-onnx
  SER-Odyssey WavLM (stage 2)    MIT         3loi/SER-Odyssey-Baseline-WavLM-Multi-Attributes
"""

from __future__ import annotations

import argparse
import hashlib
import os
import pathlib
import shutil
import sys
import tarfile
import tempfile
import urllib.request

MODELS_DIR = pathlib.Path(os.environ.get("SIDECAR_MODELS", "/models"))

# name -> (url, sha256, kind)
ASSETS = {
    # DNSMOS P.835 multi-head: raw 16 kHz waveform [N, 144160] -> [N, 3] (sig, bak, ovr raw).
    "sig_bak_ovr.onnx": (
        "https://huggingface.co/Vyvo-Research/dnsmos/resolve/main/sig_bak_ovr.onnx",
        "269fbebdb513aa23cddfbb593542ecc540284a91849ac50516870e1ac78f6edd",
        "file",
    ),
    # YAMNet: waveform [-1] -> output_0 [frames, 521] AudioSet scores.
    "yamnet.onnx": (
        "https://huggingface.co/andrelgomes/yamnet-onnx/resolve/main/yamnet.onnx",
        "1510041dce24a2e9e84ec546807ac408ae496da6d1ed41bc3ccba649623f8e19",
        "file",
    ),
    "yamnet_class_map.csv": (
        "https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv",
        "cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2",
        "file",
    ),
    # pyannote segmentation-3.0, exported to ONNX by sherpa-onnx so it runs under
    # onnxruntime with no torch in the image. x [N,1,T] -> y [N,frames,7] powerset.
    "sherpa-onnx-pyannote-segmentation-3-0.tar.bz2": (
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/"
        "sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
        "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
        "pyannote-tar",
    ),
}

# Stage 2 (--build-arg WITH_SER=1). Downloaded at build time so inference never
# reaches the network either. The REVISION is pinned, not "main": this repo is
# loaded with trust_remote_code=True, so its pipeline_utils.py executes inside
# the container — pinning fixes exactly which code that is.
SER_REPO = "3loi/SER-Odyssey-Baseline-WavLM-Multi-Attributes"
SER_REVISION = "00d0e12ba9bf957f5aeea36e8663c8c61cb50ac9"  # 2024-06-12, MIT
# safetensors only: pytorch_model.bin is the same 1.26 GB of weights in a format
# transformers will not prefer, and a pickle we would rather not ship.
SER_ALLOW = [
    "config.json",
    "preprocessor_config.json",
    "pipeline_utils.py",
    "model.safetensors",
    "README.md",
]


def sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: pathlib.Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "callsift-sidecar-build/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r, dest.open("wb") as out:
        shutil.copyfileobj(r, out)


def fetch_stage1() -> None:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for name, (url, want, kind) in ASSETS.items():
            staged = pathlib.Path(tmp) / name
            print(f"[models] fetching {name}", flush=True)
            download(url, staged)
            got = sha256(staged)
            if got != want:
                raise SystemExit(
                    f"[models] SHA-256 mismatch for {name}\n  expected {want}\n  got      {got}\n"
                    "The upstream artifact changed. Verify it, then update fetch_models.py."
                )
            if kind == "file":
                shutil.move(str(staged), MODELS_DIR / name)
            elif kind == "pyannote-tar":
                with tarfile.open(staged, "r:bz2") as tar:
                    member = "sherpa-onnx-pyannote-segmentation-3-0/model.onnx"
                    src = tar.extractfile(member)
                    if src is None:
                        raise SystemExit(f"[models] {member} missing from the sherpa-onnx tarball")
                    (MODELS_DIR / "pyannote-segmentation-3.0.onnx").write_bytes(src.read())
                    lic = tar.extractfile("sherpa-onnx-pyannote-segmentation-3-0/LICENSE")
                    if lic is not None:
                        (MODELS_DIR / "pyannote-segmentation-3.0.LICENSE").write_bytes(lic.read())
    print(
        f"[models] stage 1 ready in {MODELS_DIR}: {sorted(p.name for p in MODELS_DIR.iterdir())}",
        flush=True,
    )


def fetch_ser() -> None:
    """Stage 2. Imported lazily: huggingface_hub only exists in the SER build."""
    from huggingface_hub import snapshot_download  # type: ignore

    target = MODELS_DIR / "ser-odyssey-wavlm"
    print(f"[models] fetching {SER_REPO}@{SER_REVISION[:8]} (MIT) -> {target}", flush=True)
    snapshot_download(
        repo_id=SER_REPO,
        revision=SER_REVISION,
        local_dir=str(target),
        allow_patterns=SER_ALLOW,
    )
    print("[models] stage 2 ready", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--ser", action="store_true", help="also fetch the stage-2 SER weights")
    ap.add_argument("--stage1", action="store_true", default=True)
    args = ap.parse_args()
    if args.stage1:
        fetch_stage1()
    if args.ser:
        fetch_ser()
    sys.exit(0)
