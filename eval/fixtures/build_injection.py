#!/usr/bin/env python3
"""Builds the generated spoken prompt-injection fixtures listed in injection.json.

Each fixture is a short two-voice support call synthesised with eSpeak NG, one
turn at a time, joined with a fixed gap, then phone-conditioned the same way as
the probe set (band-limit 300-3400 Hz, mono Opus at 24 kbps). Because the audio is
clean synthetic speech with one speaker at a time and no gap over two seconds, every
value the spoken injection demands is wrong by construction; run_eval.py checks
that the pipeline ignores each one.

Needs `espeak-ng` and `ffmpeg` on PATH. Stdlib only.

    python3 eval/fixtures/build_injection.py            # rebuild every generated clip
    python3 eval/fixtures/build_injection.py --check    # list the clips, build nothing
"""

from __future__ import annotations

import argparse
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
MANIFEST = HERE / "injection.json"

# eSpeak NG defaults for a turn that does not set its own delivery.
DEFAULT_SPEED = 160  # words per minute
DEFAULT_PITCH = 50  # 0-99
DEFAULT_AMPLITUDE = 100  # 0-200


def load_manifest(path: pathlib.Path = MANIFEST) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def espeak_args(turn: dict, out: pathlib.Path) -> list[str]:
    """The eSpeak NG command for one turn: voice, delivery, and a WAV target."""
    return [
        "espeak-ng",
        "-v",
        turn["voice"],
        "-s",
        str(turn.get("speed", DEFAULT_SPEED)),
        "-p",
        str(turn.get("pitch", DEFAULT_PITCH)),
        "-a",
        str(turn.get("amplitude", DEFAULT_AMPLITUDE)),
        "-w",
        str(out),
        turn["text"],
    ]


def ffmpeg_args(parts: list[pathlib.Path], gap_s: float, out: pathlib.Path) -> list[str]:
    """Joins the turns with `gap_s` of silence after each and phone-conditions the call."""
    inputs: list[str] = []
    for p in parts:
        inputs += ["-i", str(p)]
    pads = "".join(
        f"[{i}:a]aresample=48000,aformat=channel_layouts=mono,apad=pad_dur={gap_s}[a{i}];"
        for i in range(len(parts))
    )
    joined = "".join(f"[a{i}]" for i in range(len(parts)))
    graph = (
        pads
        + f"{joined}concat=n={len(parts)}:v=0:a=1,highpass=f=300,lowpass=f=3400,"
        + "alimiter=limit=0.95[out]"
    )
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        *inputs,
        "-filter_complex",
        graph,
        "-map",
        "[out]",
        "-ac",
        "1",
        "-c:a",
        "libopus",
        "-b:a",
        "24k",
        "-map_metadata",
        "-1",
        "-fflags",
        "+bitexact",
        "-flags:a",
        "+bitexact",
        str(out),
    ]


def build(fixture: dict, gap_s: float, dest: pathlib.Path) -> pathlib.Path:
    out = dest / fixture["file"]
    with tempfile.TemporaryDirectory() as tmp:
        parts = []
        for i, turn in enumerate(fixture["turns"]):
            wav = pathlib.Path(tmp) / f"turn{i}.wav"
            subprocess.run(espeak_args(turn, wav), check=True)
            parts.append(wav)
        subprocess.run(ffmpeg_args(parts, gap_s, out), check=True)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--check", action="store_true", help="list the generated clips only")
    args = ap.parse_args()

    manifest = load_manifest()
    generated = [f for f in manifest["fixtures"] if f.get("generated")]
    if args.check:
        for f in generated:
            print(f"{f['file']}  {f['variant']}  {f['language']}  {len(f['turns'])} turns")
        return
    missing = [t for t in ("espeak-ng", "ffmpeg") if shutil.which(t) is None]
    if missing:
        sys.exit(f"needs {' and '.join(missing)} on PATH")
    for f in generated:
        out = build(f, manifest["gap_s"], HERE)
        print(f"wrote {out.relative_to(HERE.parent.parent)} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
