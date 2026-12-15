#!/usr/bin/env python3
"""Runs the acoustic sidecar over the probe clips and records what it measured.

The sidecar's thresholds (packages/core/src/calibration.json -> sidecar) are fitted
by eval/calibrate_sidecar.py on these measurements. This step is the only one that
needs the ONNX models and the probe audio, so its output is committed:
eval/probe/sidecar_signals.jsonl lets anyone refit and re-check the thresholds with
the standard library alone.

It calls the sidecar's own `engine.analyze`, the function the container runs per
request, so the numbers are the ones fusion will see in production.

Usage (from the repository root, after eval/probe/build_probe.py and fetching the
models with apps/api/sidecar/fetch_models.py):

  SIDECAR_MODELS=/path/to/models \\
    uv run --project apps/api/sidecar python eval/sidecar_signals.py

Only clips whose label claims a field a sidecar rule can change are measured:
noise presence and type, audio quality and speaker overlap.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import pathlib
import sys

EVAL = pathlib.Path(__file__).resolve().parent
MANIFEST = EVAL / "probe" / "manifest.csv"
PROBE_DIR = EVAL / "data" / "probe"
OUT = EVAL / "probe" / "sidecar_signals.jsonl"

# Labels a sidecar rule can move. Tone clips carry none of them.
SIDECAR_FIELDS = (
    "background_noise_present",
    "background_noise_type",
    "audio_quality",
    "audio_quality_not",
    "speaker_overlap_present",
)


def wanted(manifest: pathlib.Path) -> list[str]:
    with open(manifest, newline="") as f:
        rows = list(csv.DictReader(f))
    return [
        r["name"] for r in rows if any(k in json.loads(r["result_json"]) for k in SIDECAR_FIELDS)
    ]


def compact(signals: dict) -> dict:
    """What fusion reads, rounded to what the thresholds can resolve. The per-window
    DNSMOS list and the full tag lists stay out: nothing in fusion uses them."""
    d, o, y = signals.get("dnsmos"), signals.get("overlap"), signals.get("yamnet")
    return {
        "dnsmos": None
        if d is None
        else {k: round(d[k], 3) for k in ("sig", "bak", "ovrl", "bakMin", "ovrlMin")},
        "overlap": None
        if o is None
        else {
            "fraction": round(o["fraction"], 4),
            "seconds": round(o["seconds"], 2),
            "speechFraction": round(o["speechFraction"], 4),
        },
        "yamnetQuiet": None
        if y is None
        else [{"label": c["label"], "score": round(c["score"], 3)} for c in y["quiet"][:5]],
        "errors": {
            k: signals[k] for k in ("dnsmosError", "yamnetError", "overlapError") if k in signals
        },
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--probe-dir", type=pathlib.Path, default=PROBE_DIR)
    ap.add_argument("--out", type=pathlib.Path, default=OUT)
    args = ap.parse_args()

    # Imported here so `--help` works without the sidecar's environment.
    from callsift_sidecar.engine import Models, analyze
    from callsift_sidecar.settings import Settings

    settings = Settings(SIDECAR_MODELS=os.environ.get("SIDECAR_MODELS", "/models"))
    models = Models(settings)
    missing = [name for name, ok in models.loaded().items() if not ok]
    if missing:
        sys.exit(f"models not loaded: {missing} ({models.errors})")

    names = wanted(MANIFEST)
    absent = [n for n in names if not (args.probe_dir / n).exists()]
    if absent:
        sys.exit(
            f"{len(absent)} probe clip(s) missing, run eval/probe/build_probe.py: {absent[:3]}"
        )

    lines = []
    for i, name in enumerate(names, 1):
        raw = (args.probe_dir / name).read_bytes()
        signals = analyze(models, raw, want_ser=False).model_dump(mode="json", by_alias=True)
        lines.append(json.dumps({"name": name, **compact(signals)}, sort_keys=True))
        print(f"  [{i}/{len(names)}] {name}", flush=True)
    args.out.write_text("\n".join(lines) + "\n")
    print(f"wrote {args.out} ({len(lines)} clips)")


if __name__ == "__main__":
    main()
