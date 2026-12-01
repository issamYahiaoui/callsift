"""Stage 2: dimensional affect (arousal / dominance / valence), REPORT-ONLY.

Odyssey-2024 baseline, WavLM multi-attribute head, MIT licensed:
https://huggingface.co/3loi/SER-Odyssey-Baseline-WavLM-Multi-Attributes
Published CCC on the Odyssey test-3 / development sets: valence .577/.652,
dominance .577/.688, arousal .405/.579.

WHY THIS IS NOT ALLOWED TO DECIDE ANYTHING
The research sweep is unambiguous (docs/research-2026-09-10.md, Q4): on
telephone speech, categorical anger F1 is 0.000-0.257 for EVERY model measured
on Switchboard-Affect, and no public evidence puts any SER model above an
audio-LLM on 5-class valence for phone audio. What this model is good for is
DIMENSIONAL evidence — and even that is only a candidate until the probe set
says otherwise. So nothing here reaches fusion: the numbers are persisted in
diagnostics and tabulated against labelled intensity by eval/ser_vs_intensity.py,
which is the experiment that would have to earn it a rule.

Cost and size are the other reason this is opt-in: it is a 0.3 B-parameter
transformer, it needs torch + transformers (multiplying the image size), and the
model repo is loaded with trust_remote_code, i.e. it executes `pipeline_utils.py`
from the repo. That code is pinned to one audited revision in fetch_models.py,
downloaded at build time, and never re-fetched at runtime.
"""

from __future__ import annotations

import pathlib
import time
from typing import Any

import numpy as np

SAMPLE_RATE = 16000


def load(model_dir: pathlib.Path, threads: int) -> Any:
    """Import torch lazily — it only exists in a WITH_SER=1 image."""
    import torch  # pyright: ignore[reportMissingImports]
    from transformers import (  # pyright: ignore[reportMissingImports]
        AutoModelForAudioClassification,
    )

    torch.set_num_threads(threads)
    # local_files_only: the weights are baked into the image; a runtime download
    # would be both a cold-start cost and a change to a deployed classifier.
    model = AutoModelForAudioClassification.from_pretrained(
        str(model_dir),
        trust_remote_code=True,
        local_files_only=True,
    )
    model.eval()
    return model


def predict(model: Any, pcm: np.ndarray) -> dict[str, Any]:
    """arousal / dominance / valence for one clip, each clamped to [0, 1]."""
    import torch  # pyright: ignore[reportMissingImports]

    cpu0 = time.process_time()
    mean = float(model.config.mean)
    std = float(model.config.std)
    norm = (pcm.astype(np.float32) - mean) / (std + 1e-6)

    wavs = torch.from_numpy(norm).unsqueeze(0)
    mask = torch.ones(1, norm.shape[0])
    with torch.no_grad():
        pred = model(wavs, mask)

    # The repo's custom head returns a bare tensor [1, 3]; a stock transformers
    # head would return an object with `.logits`. Accept either rather than
    # betting on one shape.
    tensor = getattr(pred, "logits", pred)
    if isinstance(tensor, (tuple, list)):
        tensor = tensor[0]
    values = [float(v) for v in tensor.reshape(-1)]

    # id2label is authoritative about the ORDER (it is arousal/dominance/valence,
    # not the alphabetical order the field names suggest).
    labels = {int(k): str(v).lower() for k, v in model.config.id2label.items()}
    if len(values) != len(labels):
        raise ValueError(f"SER head returned {len(values)} values for {len(labels)} labels")
    named = {labels.get(i, str(i)): float(v) for i, v in enumerate(values)}

    return {
        "arousal": clamp(named.get("arousal")),
        "dominance": clamp(named.get("dominance")),
        "valence": clamp(named.get("valence")),
        # The card says "approximately 0...1"; keep what the model actually said
        # so a systematic offset is visible instead of silently clipped away.
        "raw": {k: round(v, 4) for k, v in named.items()},
        "cpuMs": int((time.process_time() - cpu0) * 1000),
    }


def clamp(v: float | None) -> float | None:
    return None if v is None else round(max(0.0, min(1.0, v)), 4)
