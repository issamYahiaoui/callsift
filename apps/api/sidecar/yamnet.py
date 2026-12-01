"""YAMNet (AudioSet, 521 classes) — what the background noise actually IS.

Two readings per clip, because they answer different questions:

  `top`   — mean class scores over every frame. Dominated by "Speech" on a phone
            call, which is correct but useless for `background_noise_type`.
  `quiet` — mean class scores over the lowest-energy QUIET_FRACTION of frames:
            the between-turn moments where nobody is talking and whatever is in
            the room (a TV, a fan, road noise, typing) is the only thing left.
            This is the reading the noise-type fusion rule consumes.

Contract of the ONNX export (verified against the model card and the graph):
  input  `waveform` f32 [-1]        raw mono 16 kHz
  output `output_0` f32 [frames, 521]   per-frame class scores
YAMNet's frontend is internal: 0.96 s patches on a 0.48 s hop.

Model + class map: Apache-2.0 (google/yamnet, tensorflow/models).
"""

from __future__ import annotations

import csv
import pathlib
from typing import Any

import numpy as np

SAMPLE_RATE = 16000
PATCH_SEC = 0.96
HOP_SEC = 0.48
PATCH_SAMPLES = int(PATCH_SEC * SAMPLE_RATE)
HOP_SAMPLES = int(HOP_SEC * SAMPLE_RATE)
# Bounded so a long call cannot allocate a MobileNet activation the size of the
# container. 30 s per inference keeps peak memory in the tens of MB.
CHUNK_SAMPLES = 30 * SAMPLE_RATE
QUIET_FRACTION = 0.20
TOP_K = 5


def load_class_names(path: pathlib.Path) -> list[str]:
    with path.open(newline="", encoding="utf-8") as f:
        return [row["display_name"] for row in csv.DictReader(f)]


def _frame_rms(pcm: np.ndarray, frames: int) -> np.ndarray:
    """RMS on YAMNet's own patch grid, so energy and scores index the same frames."""
    out = np.zeros(frames, dtype=np.float64)
    for i in range(frames):
        seg = pcm[i * HOP_SAMPLES : i * HOP_SAMPLES + PATCH_SAMPLES]
        out[i] = float(np.sqrt(np.mean(seg.astype(np.float64) ** 2))) if seg.size else 0.0
    return out


def analyze(session: Any, pcm: np.ndarray, class_names: list[str]) -> dict[str, Any]:
    if pcm.shape[0] < PATCH_SAMPLES:
        return {
            "frames": 0,
            "quietFrames": 0,
            "top": [],
            "quiet": [],
            "note": "clip shorter than one YAMNet patch",
        }

    scores: list[np.ndarray] = []
    energies: list[np.ndarray] = []
    for start in range(0, pcm.shape[0], CHUNK_SAMPLES):
        chunk = pcm[start : start + CHUNK_SAMPLES]
        if chunk.shape[0] < PATCH_SAMPLES:
            break  # tail shorter than one patch: nothing to score
        s = session.run(["output_0"], {"waveform": np.ascontiguousarray(chunk, dtype=np.float32)})[
            0
        ]
        scores.append(s)
        energies.append(_frame_rms(chunk, s.shape[0]))

    if not scores:
        return {"frames": 0, "quietFrames": 0, "top": [], "quiet": [], "note": "no scorable frames"}

    s = np.vstack(scores)  # [frames, 521]
    rms = np.concatenate(energies)  # [frames]

    quiet_n = max(1, int(round(s.shape[0] * QUIET_FRACTION)))
    quiet_idx = np.argsort(rms, kind="stable")[:quiet_n]

    return {
        "frames": int(s.shape[0]),
        "quietFrames": int(quiet_n),
        "top": _top(s.mean(axis=0), class_names),
        "quiet": _top(s[quiet_idx].mean(axis=0), class_names),
    }


def _top(mean_scores: np.ndarray, class_names: list[str]) -> list[dict[str, Any]]:
    idx = np.argsort(mean_scores)[::-1][:TOP_K]
    return [
        {
            "label": class_names[i] if i < len(class_names) else str(i),
            "score": round(float(mean_scores[i]), 4),
        }
        for i in idx
    ]
