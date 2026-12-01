#!/usr/bin/env python3
"""Report-only: does the sidecar's arousal track the LABELLED emotional intensity?

This is the experiment that would have to succeed before any arousal number is
allowed near a fusion rule. It decides nothing by itself and changes no
threshold; it prints a table and a rank correlation, and the probe set gets to
answer the question the research sweep left open (docs/research-2026-09-10.md,
Q4 and recommendation #4):

  dimensional evidence from the Odyssey-WavLM model is the only SER signal with
  telephone-validated support (valence CCC 0.689 on Switchboard-Affect), while
  CATEGORICAL emotion from any SER model is worthless on phone audio (anger F1
  0.000-0.257 across every model measured). So: arousal vs labelled intensity,
  valence vs labelled tone. Nothing else.

Usage — needs a sidecar built with SER and a probe manifest:

    docker build -t callsift-sidecar:ser --build-arg WITH_SER=1 apps/api/sidecar
    docker run -d -p 8080:8080 -e SIDECAR_SER=1 callsift-sidecar:ser
    python3 eval/ser_vs_intensity.py --manifest eval/probe/manifest.csv \
        --audio-dir eval/probe --sidecar http://127.0.0.1:8080

The manifest is the project's own `name,result_json` format (README: the same
CSV the dashboard accepts), where result_json carries the LABELS for that clip.
Rows whose label has no emotional_intensity are skipped, not guessed at.
"""

from __future__ import annotations

import argparse
import csv
import json
import pathlib
import statistics
import sys
import urllib.error
import urllib.request

INTENSITY_RANK = {"low": 0, "medium": 1, "high": 2}
TONE_VALENCE_ORDER = ["distressed", "upset", "frustrated", "neutral", "satisfied"]


def analyze(sidecar: str, path: pathlib.Path, timeout: int) -> dict:
    req = urllib.request.Request(f"{sidecar}/analyze?ser=1", data=path.read_bytes(), method="POST")
    req.add_header("Content-Type", "application/octet-stream")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def spearman(xs: list[float], ys: list[float]) -> float | None:
    """Rank correlation, ties averaged. Hand-rolled: the eval harness is stdlib-only."""
    if len(xs) < 3:
        return None

    def ranks(vs: list[float]) -> list[float]:
        order = sorted(range(len(vs)), key=lambda i: vs[i])
        out = [0.0] * len(vs)
        i = 0
        while i < len(order):
            j = i
            while j + 1 < len(order) and vs[order[j + 1]] == vs[order[i]]:
                j += 1
            shared = (i + j) / 2 + 1
            for k in range(i, j + 1):
                out[order[k]] = shared
            i = j + 1
        return out

    rx, ry = ranks(xs), ranks(ys)
    mx, my = statistics.fmean(rx), statistics.fmean(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    den = (sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry)) ** 0.5
    return None if den == 0 else num / den


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--manifest", required=True, help="CSV with columns name,result_json (the labels)"
    )
    ap.add_argument(
        "--audio-dir", required=True, help="folder holding the audio files named in the manifest"
    )
    ap.add_argument(
        "--sidecar", default="http://127.0.0.1:8080", help="a sidecar built with WITH_SER=1"
    )
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--out", default="eval/report-ser.md")
    args = ap.parse_args()

    audio_dir = pathlib.Path(args.audio_dir)
    rows: list[dict] = []
    skipped: list[str] = []

    with open(args.manifest, newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            name = (row.get("name") or "").strip()
            path = audio_dir / name
            if not name or not path.exists():
                skipped.append(f"{name or '(blank)'}: file not found")
                continue
            try:
                label = json.loads(row.get("result_json") or "{}")
            except json.JSONDecodeError:
                skipped.append(f"{name}: unreadable result_json")
                continue
            intensity = str(label.get("emotional_intensity") or "").lower()
            if intensity not in INTENSITY_RANK:
                skipped.append(f"{name}: no labelled emotional_intensity")
                continue

            try:
                out = analyze(args.sidecar, path, args.timeout)
            except urllib.error.HTTPError as e:
                skipped.append(f"{name}: sidecar {e.code} {e.read()[:120]!r}")
                continue
            except Exception as e:  # noqa: BLE001
                skipped.append(f"{name}: {type(e).__name__} {e}")
                continue

            ser = out.get("ser")
            if not ser:
                skipped.append(f"{name}: no SER block ({out.get('serError', 'unknown reason')})")
                continue

            rows.append(
                {
                    "name": name,
                    "intensity": intensity,
                    "tone": str(label.get("emotional_tone") or "").lower(),
                    "arousal": ser["arousal"],
                    "valence": ser["valence"],
                    "dominance": ser["dominance"],
                    "durationSec": out.get("decode", {}).get("durationSec"),
                    "serCpuMs": ser.get("cpuMs"),
                }
            )
            print(
                f"  {name}: intensity={intensity} arousal={ser['arousal']:.3f} valence={ser['valence']:.3f}",
                flush=True,
            )

    if not rows:
        print(
            "No usable rows. Nothing to conclude — that is the finding, not a failure.",
            file=sys.stderr,
        )
        for s in skipped:
            print(f"  skipped {s}", file=sys.stderr)
        sys.exit(1)

    lines = ["# Arousal vs labelled intensity (report only)", ""]
    lines.append(f"{len(rows)} clips scored, {len(skipped)} skipped.")
    lines.append("")
    lines.append("| labelled intensity | n | mean arousal | median | min | max |")
    lines.append("|---|---|---|---|---|---|")
    for level in ("low", "medium", "high"):
        vals = [r["arousal"] for r in rows if r["intensity"] == level]
        if not vals:
            lines.append(f"| {level} | 0 | — | — | — | — |")
            continue
        lines.append(
            f"| {level} | {len(vals)} | {statistics.fmean(vals):.3f} | "
            f"{statistics.median(vals):.3f} | {min(vals):.3f} | {max(vals):.3f} |"
        )

    rho = spearman(
        [r["arousal"] for r in rows], [float(INTENSITY_RANK[r["intensity"]]) for r in rows]
    )
    lines += [
        "",
        f"Spearman(arousal, intensity) = {rho:.3f}"
        if rho is not None
        else "Spearman(arousal, intensity): not computed — fewer than 3 scored clips.",
        "",
    ]

    toned = [r for r in rows if r["tone"] in TONE_VALENCE_ORDER]
    if toned:
        lines.append("| labelled tone | n | mean valence | mean arousal | mean dominance |")
        lines.append("|---|---|---|---|---|")
        for tone in TONE_VALENCE_ORDER:
            vals = [r for r in toned if r["tone"] == tone]
            if not vals:
                continue
            lines.append(
                f"| {tone} | {len(vals)} | {statistics.fmean([v['valence'] for v in vals]):.3f} | "
                f"{statistics.fmean([v['arousal'] for v in vals]):.3f} | "
                f"{statistics.fmean([v['dominance'] for v in vals]):.3f} |"
            )
        rho_v = spearman(
            [r["valence"] for r in toned],
            [float(TONE_VALENCE_ORDER.index(r["tone"])) for r in toned],
        )
        lines += [
            "",
            f"Spearman(valence, tone order) = {rho_v:.3f}"
            if rho_v is not None
            else "Spearman(valence, tone order): not computed — fewer than 3 scored clips.",
        ]

    cpu = [r["serCpuMs"] for r in rows if r["serCpuMs"]]
    if cpu:
        lines += [
            "",
            f"SER CPU: median {statistics.median(cpu):.0f} ms, max {max(cpu):.0f} ms per clip "
            f"(x $0.000020/vCPU-s = ${statistics.median(cpu) / 1000 * 0.000020:.6f} median)",
        ]

    lines += [
        "",
        "## How to read this",
        "",
        "A monotone climb in mean arousal from low to high, with a Spearman rho that",
        "holds up on a few hundred clips, is the MINIMUM evidence for letting arousal",
        "nudge `emotional_intensity`. It is not sufficient: the nudge would also have to",
        "beat the fused intensity the two engines already produce on the same clips.",
        "Anything weaker and the honest answer is that arousal stays in diagnostics,",
        "which is where it is today.",
        "",
        f"Skipped ({len(skipped)}):",
        *[f"- {s}" for s in skipped[:40]],
    ]

    out_path = pathlib.Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))
    print(f"\nwrote {out_path}")


if __name__ == "__main__":
    main()
