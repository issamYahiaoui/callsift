"""Bytes -> 16 kHz mono float32 PCM, via ffmpeg. The only decoder in the sidecar.

Everything downstream (DNSMOS, YAMNet, pyannote OSD, the stage-2 SER head) is
trained at 16 kHz mono, so one decode serves all of them and the models never
disagree about what they heard.

The bytes arrive over a private Durable-Object -> Container connection inside the
Cloudflare account that already holds the R2 object: nothing here reaches the
public internet, and the audio never leaves the account. That is the entire point
of running these models in a container instead of calling a hosted MOS/SER API.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from dataclasses import dataclass
from typing import Any

import numpy as np

SAMPLE_RATE = 16000


class DecodeError(ValueError):
    """The bytes are not decodable audio — a 4xx, never a 5xx."""


@dataclass
class Decoded:
    pcm: np.ndarray  # float32, mono, SAMPLE_RATE, nominally in [-1, 1]
    duration_sec: float
    source_sample_rate: int
    source_channels: int
    source_codec: str
    source_format: str

    def facts(self) -> dict[str, Any]:
        return {
            "durationSec": round(self.duration_sec, 3),
            "sampleRate": SAMPLE_RATE,
            "sourceSampleRate": self.source_sample_rate,
            "sourceChannels": self.source_channels,
            "sourceCodec": self.source_codec,
            "sourceFormat": self.source_format,
            "samples": int(self.pcm.shape[0]),
        }


def _probe(path: str) -> dict[str, Any]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        capture_output=True,
        timeout=60,
    )
    if out.returncode != 0:
        raise DecodeError("not decodable audio: ffprobe could not read the container")
    try:
        return json.loads(out.stdout or b"{}")
    except json.JSONDecodeError as err:
        raise DecodeError("not decodable audio: ffprobe returned no usable metadata") from err


def decode(raw: bytes, max_sec: float | None = None) -> Decoded:
    """Decode `raw` to mono 16 kHz float32. Raises DecodeError for non-audio bytes.

    `max_sec` truncates the decode (not the probe) so a pathologically long clip
    cannot blow the container's memory; the caller reports the truncation.
    """
    if not raw:
        raise DecodeError("empty request body")

    with tempfile.NamedTemporaryFile(suffix=".bin") as tmp:
        tmp.write(raw)
        tmp.flush()

        info = _probe(tmp.name)
        streams = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
        if not streams:
            raise DecodeError("not decodable audio: no audio stream in the file")
        first = streams[0]

        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", tmp.name]
        if max_sec is not None:
            cmd += ["-t", f"{max_sec:.3f}"]
        cmd += ["-map", "0:a:0", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "-"]
        out = subprocess.run(cmd, capture_output=True, timeout=600)
        if out.returncode != 0:
            detail = (out.stderr or b"").decode("utf-8", "replace").strip().splitlines()
            raise DecodeError(
                f"not decodable audio: ffmpeg failed ({detail[-1] if detail else 'unknown error'})"
            )

    pcm = np.frombuffer(out.stdout, dtype="<f4").astype(np.float32, copy=True)
    if pcm.size == 0:
        raise DecodeError("not decodable audio: the stream decoded to zero samples")
    # NaN/Inf out of a damaged stream would poison every model downstream.
    np.nan_to_num(pcm, copy=False, nan=0.0, posinf=0.0, neginf=0.0)

    fmt = info.get("format", {})
    return Decoded(
        pcm=pcm,
        duration_sec=pcm.size / SAMPLE_RATE,
        source_sample_rate=int(first.get("sample_rate") or 0),
        source_channels=int(first.get("channels") or 0),
        source_codec=str(first.get("codec_name") or ""),
        source_format=str(fmt.get("format_name") or ""),
    )
