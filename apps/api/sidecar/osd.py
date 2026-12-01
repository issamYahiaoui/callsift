"""Overlapped-speech detection from pyannote/segmentation-3.0.

The model is MIT-licensed but ships as a gated PyTorch checkpoint; this uses the
torch-free ONNX export published by sherpa-onnx, so the whole sidecar stays on
onnxruntime (the alternative — pulling torch into the stage-1 image — would add
~1 GB for one 6 MB model).

Contract, read from the export's own ONNX metadata rather than assumed:
  x  [N, 1, T]  10 s windows of 16 kHz mono (window_size 160000)
  y  [N, frames, 7]  POWERSET logits over 3 speakers, max 2 simultaneous:
     class 0 = silence, 1..3 = exactly one speaker, 4..6 = a speaker PAIR.
So "overlap" is simply argmax >= 4 — no threshold to calibrate, no speaker
identity needed (identities are chunk-local and irrelevant to a frame count).

Chunking deviates from sherpa's diarization script on purpose: that script slides
the window at 10 % (90 % overlap) because it needs smooth speaker embeddings.
A per-clip overlap FRACTION does not, so this walks disjoint 10 s windows —
10x less CPU for the same statistic.

Published OSD F1 for the predecessor model is 60-75 on AMI/DIHARD/VoxConverse
(arxiv.org/abs/2104.04045: "overlapped speech detection remains an unsolved
problem"), which is why the fusion rule this feeds can only nudge overlap TRUE.
"""

from __future__ import annotations

from typing import Any

import numpy as np

SAMPLE_RATE = 16000
BATCH = 4


def analyze(session: Any, pcm: np.ndarray) -> dict[str, Any]:
    meta = session.get_modelmeta().custom_metadata_map
    window = int(meta.get("window_size", 160000))
    num_speakers = int(meta.get("num_speakers", 3))
    max_classes = int(meta.get("powerset_max_classes", 2))
    if max_classes != 2 or num_speakers != 3:
        return {
            "error": f"unexpected powerset geometry ({num_speakers} speakers, max {max_classes})"
        }

    n = pcm.shape[0]
    if n < SAMPLE_RATE:
        return {"error": "clip shorter than 1 s"}

    chunks = int(np.ceil(n / window))
    padded = np.zeros(chunks * window, dtype=np.float32)
    padded[:n] = pcm
    x = padded.reshape(chunks, 1, window)

    in_name = session.get_inputs()[0].name
    out_name = session.get_outputs()[0].name
    ys = [session.run([out_name], {in_name: x[i : i + BATCH]})[0] for i in range(0, chunks, BATCH)]
    y = np.vstack(ys)  # [chunks, frames, 7]

    frames_per_chunk = y.shape[1]
    labels = np.argmax(y, axis=-1)  # [chunks, frames]

    # A frame counts only if its centre falls inside real (non-padded) audio.
    frame_sec = window / SAMPLE_RATE / frames_per_chunk
    centres = (np.arange(chunks)[:, None] * window / SAMPLE_RATE) + (
        np.arange(frames_per_chunk)[None, :] + 0.5
    ) * frame_sec
    real = centres < (n / SAMPLE_RATE)

    total = int(real.sum())
    if total == 0:
        return {"error": "no analysable frames"}
    overlap_frames = int(((labels >= 1 + num_speakers) & real).sum())
    speech_frames = int(((labels >= 1) & real).sum())

    return {
        "fraction": round(overlap_frames / total, 4),
        "seconds": round(overlap_frames * frame_sec, 2),
        "speechFraction": round(speech_frames / total, 4),
        "frames": total,
        "frameSec": round(frame_sec, 5),
        "chunks": chunks,
    }
