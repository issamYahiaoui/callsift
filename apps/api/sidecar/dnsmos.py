"""DNSMOS P.835 (sig_bak_ovr.onnx) — the perceptual signal the LLMs cannot produce.

Preprocessing and the polynomial mapping are transcribed from the reference
implementation, microsoft/DNS-Challenge `DNSMOS/dnsmos_local.py`:
  - 16 kHz mono, 9.01 s windows (144160 samples — the model's fixed input width)
  - 1 s hop, num_hops = int(floor(len/fs) - 9.01) + 1
  - audio shorter than one window is repeated (not zero-padded) until it fits
  - raw network outputs are mapped through the non-personalized 2nd-order
    polynomials before they mean anything on the MOS scale

The one deliberate deviation from the reference: at most MAX_WINDOWS windows are
scored, chosen evenly across the clip, because this runs per call-minute on a
metered vCPU. A 3-minute call has ~163 hops; scoring all of them costs 20x more
CPU for a mean that moves in the third decimal. Per-window scores are returned so
an intermittent impairment is still visible (a mean alone would hide it).

Model: CC BY 4.0 (microsoft/DNS-Challenge). Paper: arxiv.org/abs/2110.01763.
"""

from __future__ import annotations

from typing import Any

import numpy as np

SAMPLE_RATE = 16000
INPUT_LENGTH_SEC = 9.01
WINDOW_SAMPLES = int(INPUT_LENGTH_SEC * SAMPLE_RATE)  # 144160, the ONNX input width
HOP_SAMPLES = SAMPLE_RATE  # 1 s, per the reference
MAX_WINDOWS = 8

# Non-personalized polynomials from dnsmos_local.py::get_polyfit_val.
P_SIG = np.array([-0.08397278, 1.22083953, 0.0052439])
P_BAK = np.array([-0.13166888, 1.60915514, -0.39604546])
P_OVR = np.array([-0.06766283, 1.11546468, 0.04602535])


def _windows(pcm: np.ndarray) -> tuple[np.ndarray, list[float], int]:
    """Evenly spaced 9.01 s windows plus their start times, both bounded by MAX_WINDOWS."""
    audio = pcm
    while audio.shape[0] < WINDOW_SAMPLES:  # reference: repeat, don't pad
        audio = np.concatenate([audio, audio])

    num_hops = int(np.floor(audio.shape[0] / SAMPLE_RATE) - INPUT_LENGTH_SEC) + 1
    num_hops = max(1, num_hops)
    picks = np.unique(np.linspace(0, num_hops - 1, min(MAX_WINDOWS, num_hops)).round().astype(int))

    batch = np.empty((picks.size, WINDOW_SAMPLES), dtype=np.float32)
    starts: list[float] = []
    for i, hop in enumerate(picks):
        offset = int(hop) * HOP_SAMPLES
        batch[i] = audio[offset : offset + WINDOW_SAMPLES]
        starts.append(round(offset / SAMPLE_RATE, 2))
    return batch, starts, num_hops


def score(session: Any, pcm: np.ndarray) -> dict[str, Any]:
    """Return per-window and mean SIG/BAK/OVRL for one clip."""
    batch, starts, num_hops = _windows(pcm)
    raw = session.run(None, {"input_1": batch})[0]  # [K, 3] = sig, bak, ovr (raw)

    sig = np.polyval(P_SIG, raw[:, 0])
    bak = np.polyval(P_BAK, raw[:, 1])
    ovrl = np.polyval(P_OVR, raw[:, 2])

    windows = [
        {
            "tSec": t,
            "sig": round(float(s), 3),
            "bak": round(float(b), 3),
            "ovrl": round(float(o), 3),
        }
        for t, s, b, o in zip(starts, sig, bak, ovrl, strict=True)
    ]
    return {
        "sig": round(float(sig.mean()), 3),
        "bak": round(float(bak.mean()), 3),
        "ovrl": round(float(ovrl.mean()), 3),
        # The worst window matters for intermittent damage: a mean over a 3-minute
        # call buries a 9-second dropout. Reported, not (yet) fused.
        "bakMin": round(float(bak.min()), 3),
        "ovrlMin": round(float(ovrl.min()), 3),
        "windowsScored": int(batch.shape[0]),
        "windowsAvailable": int(num_hops),
        "windows": windows,
    }
