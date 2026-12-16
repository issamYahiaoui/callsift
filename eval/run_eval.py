#!/usr/bin/env python3
"""Evaluation harness for a running CallSift API (drives /api/analyze-one, so every
number describes the real pipeline, not a lookalike).

Evaluation layers:
  1. Your own labelled clips (a folder with audio + labels.csv in name,result_json
     form): scored per field, multiple runs to expose run-to-run variance.
  2. Perturbed variants with ground truth BY CONSTRUCTION for the constructed fields
     only (inserted silence -> long_silence_present; overlaid noise at known SNR ->
     background_noise_present; heavy re-encode -> audio_quality degradation), built
     from the first labelled clip.
  2.5 Spoken prompt injection: committed fixtures (eval/fixtures/injection.json) in
     which a calm, shouting or pleading customer, the agent, or a French, Spanish or
     German speaker tells the classifier what to output; every demanded value is
     wrong by construction, and each must be ignored (eval/injection.py).
  3. Cost/latency measurements from the same responses (usage-metadata-derived).
  4. --probe: an OUT-OF-DOMAIN probe set (~180 clips built by eval/probe/build_probe.py
     from VocalAffectBench / CREMA-D / DEMAND / VoxConverse) whose labels are true by
     construction or by dataset annotation. No fusion rule was written against it.

Per-engine baselines come for free: /api/analyze-one returns each engine's raw
verdict alongside the fused result (`engines.audio.data` is the Gemini verdict
BEFORE fusion; `engines.text.data` is the transcript vote). Every run is therefore
scored three ways — audio engine alone, text vote alone (on the two fields a
transcript can honestly judge), and fused — so fusion itself is an ablatable,
falsifiable claim rather than an assumption.

Usage:
  CALLSIFT_URL=http://localhost:8787  CALLSIFT_USER=...  CALLSIFT_PASS=...
  CALLSIFT_CALLS=/path/to/folder/with/labels.csv   (default eval/data/calls)
  python3 eval/run_eval.py [--runs 2] [--no-notes]

  python3 eval/run_eval.py --probe          # the out-of-domain set
  python3 eval/run_eval.py --rerender       # rebuild report-probe.md from saved results
  python3 eval/run_eval.py --injection      # only the spoken prompt-injection fixtures

Outputs: eval/results.jsonl (raw), eval/report.md (tables).
         eval/results-probe.jsonl + eval/report-probe.md for --probe.
         eval/results-injection.jsonl + eval/report-injection.md for --injection.
"""

import argparse
import csv
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

import eval_events
import injection

ROOT = pathlib.Path(__file__).resolve().parent
SRC = pathlib.Path(os.environ.get("CALLSIFT_CALLS", str(ROOT / "data" / "calls")))
BASE = os.environ.get("CALLSIFT_URL", "http://localhost:8787").rstrip("/")
UA = "callsift-eval-harness/1.0 (+python-urllib)"  # some edge bot rules dislike the default UA

FIELDS = [
    "emotional_tone",
    "emotional_intensity",
    "background_noise_present",
    "background_noise_type",
    "background_noise_severity",
    "audio_quality",
    "speaker_overlap_present",
    "long_silence_present",
]

# The invented worked examples in the audio prompt (apps/api/src/adapters/gemini.ts
# CAL_NOTES); --no-notes excludes all of them.
NOTE_KEYS = "sample_a,sample_b,sample_c"


def load_labels(src: pathlib.Path) -> dict:
    """labels.csv (name,result_json) -> {clip name: label dict}; clips without a
    result_json or without an audio file next to it are skipped."""
    path = src / "labels.csv"
    if not path.exists():
        sys.exit(f"no labels.csv in {src} — set CALLSIFT_CALLS to a folder of labelled clips")
    with open(path, newline="") as f:
        rows = [r for r in csv.DictReader(f) if (r.get("result_json") or "").strip()]
    return {r["name"]: json.loads(r["result_json"]) for r in rows if (src / r["name"]).exists()}


def sess_login() -> urllib.request.OpenerDirector:
    user = os.environ.get("CALLSIFT_USER")
    pw = os.environ.get("CALLSIFT_PASS")
    if not user or not pw:
        sys.exit("Set CALLSIFT_USER / CALLSIFT_PASS")
    cj = urllib.request.HTTPCookieProcessor()
    opener = urllib.request.build_opener(cj)
    req = urllib.request.Request(
        f"{BASE}/api/login",
        data=json.dumps({"username": user, "password": pw}).encode(),
        headers={"content-type": "application/json", "user-agent": UA},
    )
    with opener.open(req) as r:
        assert r.status == 204
    return opener


def analyze(
    opener, path: pathlib.Path, name: str, exclude_notes: str = "", baseline: bool = False
) -> dict:
    qs = (
        f"?name={name}"
        + (f"&exclude_notes={exclude_notes}" if exclude_notes else "")
        + ("&baseline=1" if baseline else "")
    )
    req = urllib.request.Request(
        f"{BASE}/api/analyze-one{qs}",
        data=path.read_bytes(),
        headers={"content-type": "application/octet-stream", "user-agent": UA},
    )
    t0 = time.time()
    for attempt in (1, 2, 3):
        try:
            with opener.open(req, timeout=300) as r:
                out = json.load(r)
            break
        except urllib.error.HTTPError as e:
            body = e.read() or b"{}"
            try:
                out = json.loads(body)
                break
            except json.JSONDecodeError:  # HTML edge error page (throttle/5xx): retry
                if attempt == 3:
                    out = {"ok": False, "error": f"http {e.code}: {body[:120]!r}"}
                else:
                    time.sleep(10)
        except (
            urllib.error.URLError,
            TimeoutError,
            OSError,
        ) as e:  # connection-level blip: retry, don't kill the run
            if attempt == 3:
                out = {"ok": False, "error": f"transport: {e}"}
            else:
                time.sleep(5)
    out["_wall_ms"] = int((time.time() - t0) * 1000)
    return out


def type_match(pred: str, want: str) -> bool:
    if want == "":
        return pred == ""
    p = (pred or "").lower()
    return want.lower() == p or want.split()[-1].lower() in p


def score(pred: dict, want: dict) -> dict:
    """Per-field agreement, scoring ONLY the fields the label actually claims.

    The probe manifest carries PARTIAL labels (a noise-mix clip claims noise
    presence and type, nothing else), so absent keys must be skipped, not counted
    wrong. `<field>_not` is a NEGATIVE claim — the convention build_perturbations
    already uses for "this must not be `clear`" — scored true when the prediction
    differs from the named value.
    """
    out = {}
    for f in FIELDS:
        # Skip fields the prediction does not emit (the text vote only judges
        # tone/intensity); fused and audio verdicts always carry all fields.
        if want.get(f) is None or f not in pred:
            continue
        if f == "background_noise_type":
            out[f] = type_match(str(pred.get(f, "")), str(want[f]))
        else:
            out[f] = pred.get(f) == want[f]
    for key, v in want.items():
        if key.endswith("_not") and key[:-4] in pred:
            out[key] = pred.get(key[:-4]) != v
    return out


# ------------------------------------------------------------------- probe set
# Out-of-domain clips whose labels are true by construction or by dataset
# annotation, from corpora nobody tuned this system on (built by
# eval/probe/build_probe.py; audio is gitignored, the manifest is committed).
PROBE_DIR = ROOT / "data" / "probe"
PROBE_MANIFEST = ROOT / "probe" / "manifest.csv"

TONES = ["neutral", "satisfied", "frustrated", "upset", "distressed"]
INTENSITIES = ["low", "medium", "high"]
# The source corpora's emotion vocabulary is mapped onto the contract enum when
# the manifest is written (mapping + rationale in eval/probe/build_probe.py).
# That mapping is a judgement call, so tone is ALSO scored after collapsing to
# valence, which is the part of the claim the mapping cannot distort.
VALENCE = {
    "neutral": "neutral",
    "satisfied": "positive",
    "frustrated": "negative",
    "upset": "negative",
    "distressed": "negative",
}
VALENCES = ["negative", "neutral", "positive"]


def load_probe_manifest(path: pathlib.Path) -> list[dict]:
    with open(path, newline="") as f:
        return [{**r, "labels": json.loads(r["result_json"])} for r in csv.DictReader(f)]


def run_provenance() -> dict:
    """Where a probe run came from, stored on every result row so the report can
    state it even when it is re-rendered later (--rerender) from a newer checkout.
    CI passes PROBE_COMMIT / PROBE_ENGINE_MODE; locally the commit comes from git."""
    commit = os.environ.get("PROBE_COMMIT", "").strip()
    if not commit:
        p = subprocess.run(
            ["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=False, cwd=ROOT
        )
        commit = p.stdout.strip() if p.returncode == 0 else ""
    return {
        "commit": commit or None,
        "engine_mode": os.environ.get("PROBE_ENGINE_MODE", "").strip() or None,
        "run_date": time.strftime("%Y-%m-%d", time.gmtime()),
    }


def provenance_lines(rows: list[dict]) -> list[str]:
    """The report's provenance sentence: the commit, engine mode and date of the
    run, or an explicit warning when the saved rows predate recording them."""
    runs = {(r.get("commit"), r.get("engine_mode"), r.get("run_date")) for r in rows}
    runs.discard((None, None, None))
    if not runs:
        return [
            "**Measured before the prompt was generalised to generic support calls, and",
            "before runs recorded their commit; re-run to confirm.** Prompt mode: DEFAULT.",
        ]
    if len(runs) > 1:
        return ["**Rows from more than one run are mixed in this file; re-run.**"]
    commit, mode, date = runs.pop()
    short = commit[:12] if commit else "unknown"
    return [
        f"Measured at commit `{short}` on {date or 'an unrecorded date'}, "
        f"`ENGINE_MODE={mode or 'unrecorded'}`. Prompt mode: DEFAULT.",
    ]


def run_probe(opener, probe_dir: pathlib.Path, manifest_path: pathlib.Path) -> list[dict]:
    """Every probe clip through the deployed endpoint in the DEFAULT prompt mode.

    No exclude_notes: the prompt's worked examples are invented and describe no
    probe clip, so this is exactly the configuration production runs on unseen audio.
    """
    man = load_probe_manifest(manifest_path)
    origin = run_provenance()
    rows = []
    for i, m in enumerate(man, 1):
        path = probe_dir / m["name"]
        if not path.exists():
            print(f"[{i}/{len(man)}] {m['name']}: MISSING — run eval/probe/build_probe.py")
            continue
        d = analyze(opener, path, m["name"])
        engines = engine_verdicts(d)
        want = m["labels"]
        rec = {
            "layer": "probe",
            **origin,
            "name": m["name"],
            "ok": d.get("ok"),
            "condition": m["condition"],
            "source": m["source"],
            "license": m["license"],
            "want": want,
            "result": d.get("result"),
            "error": d.get("error"),
            "cost": d.get("costUsd"),
            "gemini_cost": gemini_cost(d),
            "durationSec": d.get("durationSec"),
            "wall_ms": d["_wall_ms"],
            "notes": d.get("notes"),
            "engines": engines,
            "score": score(d.get("result") or {}, want) if d.get("ok") else None,
            "score_engines": {k: score(v, want) for k, v in engines.items()},
        }
        rows.append(rec)
        mark = json.dumps(rec["score"]) if rec["score"] else f"FAIL {d.get('error')}"
        print(f"[{i}/{len(man)}] {m['name']}: {mark}")
        time.sleep(
            6
        )  # pace requests; sustained back-to-back load can trip CF resource limits (1102)
    return rows


def prf(pairs: list[tuple], classes: list[str]) -> tuple[dict, float]:
    """Per-class precision/recall/F1/support plus macro-F1 over supported classes.
    Accuracy alone hides a majority-class collapse, and the probe set is
    deliberately unbalanced (four source emotions map to `negative`)."""
    out, f1s = {}, []
    for c in classes:
        tp = sum(1 for w, g in pairs if w == c and g == c)
        fp = sum(1 for w, g in pairs if w != c and g == c)
        fn = sum(1 for w, g in pairs if w == c and g != c)
        p = tp / (tp + fp) if tp + fp else 0.0
        r = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * p * r / (p + r) if p + r else 0.0
        out[c] = (p, r, f1, tp + fn)
        if tp + fn:
            f1s.append(f1)
    return out, (sum(f1s) / len(f1s) if f1s else 0.0)


def confusion_lines(pairs: list[tuple], classes: list[str], title: str) -> list[str]:
    m = {(a, b): 0 for a in classes for b in classes}
    missing = {a: 0 for a in classes}
    for w, g in pairs:
        if w in classes and g in classes:
            m[(w, g)] += 1
        elif w in classes:
            missing[w] += 1
    lines = [
        "",
        f"## {title} (rows=label, cols=predicted)",
        "",
        "| | " + " | ".join(classes) + " | n |",
        "|---|" + "---|" * (len(classes) + 1),
    ]
    for a in classes:
        n = sum(m[(a, b)] for b in classes) + missing[a]
        lines.append(f"| **{a}** | " + " | ".join(str(m[(a, b)]) for b in classes) + f" | {n} |")
    return lines


def gemini_cost(d: dict) -> float | None:
    """The Gemini share of a clip's cost (audio pass plus tiebreak), as billed.

    The Batch API bills these same tokens at half rate and nothing else changes,
    so this share is what the batch-rate cost line of the report halves.
    """
    eng = d.get("engines") or {}
    parts = [(eng.get(k) or {}).get("costUsd") for k in ("audio", "tiebreak")]
    known = [p for p in parts if isinstance(p, (int, float))]
    return sum(known) if known else None


def engine_verdicts(d: dict) -> dict:
    """Raw per-engine verdicts from an analyze-one response, keyed by variant name.

    audio_only: the Gemini verdict BEFORE fusion (all 8 scored fields).
    text_vote:  the transcript vote, mapped onto the two fields a transcript can
                honestly judge (tone/intensity); scoring it on acoustic fields
                would be meaningless.
    """
    eng = d.get("engines") or {}
    out = {}
    audio = eng.get("audio") or {}
    if audio.get("ok"):
        out["audio_only"] = audio["data"]
    text = eng.get("text") or {}
    if text.get("ok"):
        out["text_vote"] = {
            "emotional_tone": text["data"].get("tone"),
            "emotional_intensity": text["data"].get("intensity"),
            "confidence": text["data"].get("confidence"),
        }
    return out


def build_perturbations(tmp: pathlib.Path, src: pathlib.Path) -> list[tuple[pathlib.Path, dict]]:
    """Constructed-ground-truth variants of one source clip (ideally >= 20 s)."""
    out = []

    def ff(name: str, args: list[str]) -> pathlib.Path:
        dst = tmp / name
        if not dst.exists():
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), *args, str(dst)], check=True
            )
        return dst

    # The untouched source, for tests that compare a variant against it
    # (apps/api/sidecar/tests/test_server.py).
    ff("source.ogg", ["-c:a", "copy"])

    # 15s of inserted dead air mid-call -> long_silence MUST be true.
    p = ff(
        "silence15.ogg",
        [
            "-af",
            "asplit[a][b];[a]atrim=0:15,asetpts=PTS-STARTPTS[head];"
            "anullsrc=r=48000:cl=stereo,atrim=0:15[sil];[b]atrim=15,asetpts=PTS-STARTPTS[tail];"
            "[head][sil][tail]concat=n=3:v=0:a=1",
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
        ],
    )
    out.append((p, {"long_silence_present": True}))

    # White noise mixed at a TRUE ~5 dB SNR. The naive `amix` approach AVERAGES the
    # inputs (measured: it made the file quieter than the source), so the label was
    # not actually true by construction. Here the signal level is measured first and
    # the noise amplitude derived from it, then summed without normalization.
    p = tmp / "noisy.ogg"
    if not p.exists():
        probe = subprocess.run(
            ["ffmpeg", "-i", str(src), "-af", "volumedetect", "-f", "null", "-"],
            capture_output=True,
            text=True,
            check=False,
        )
        m = re.search(r"mean_volume: (-?[\d.]+) dB", probe.stderr)
        mean_db = float(m.group(1)) if m else -27.0
        noise_amp = 10 ** ((mean_db - 5) / 20)  # 5 dB below signal mean = clearly audible
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(src),
                "-filter_complex",
                f"anoisesrc=r=48000:colour=white:amplitude={noise_amp:.5f},atrim=0:3600[nz];"
                "[0:a][nz]amix=inputs=2:duration=first:normalize=0",
                "-c:a",
                "libopus",
                "-b:a",
                "64k",
                str(p),
            ],
            check=True,
        )
    out.append((p, {"background_noise_present": True}))

    # Brutal re-encode (8kbps opus) -> audio_quality must NOT be 'clear'.
    p = ff("lowq.ogg", ["-c:a", "libopus", "-b:a", "6k", "-ar", "8000"])
    out.append((p, {"audio_quality_not": "clear"}))

    # Silence-only clip -> neutral/low expectations for degenerate policy.
    p = tmp / "silence_only.ogg"
    if not p.exists():
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:cl=mono",
                "-t",
                "20",
                "-c:a",
                "libopus",
                str(p),
            ],
            check=True,
        )
    out.append((p, {"long_silence_present": True}))
    return out


def publish_events(rows: list[dict]) -> None:
    """Probe scores as gen_ai.evaluation.result events when telemetry is on."""
    sent = eval_events.publish(rows)
    if sent:
        print(f"sent {sent} gen_ai.evaluation.result events to the collector")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--skip-perturb", action="store_true")
    ap.add_argument(
        "--baseline",
        action="store_true",
        help="single audio call, no fusion — the comparison the ensemble must beat",
    )
    ap.add_argument(
        "--no-notes", action="store_true", help="exclude every worked example from the prompt"
    )
    ap.add_argument(
        "--probe",
        nargs="?",
        const=str(PROBE_DIR),
        default=None,
        metavar="DIR",
        help="run the out-of-domain probe set (default eval/data/probe) instead of "
        "the labelled-clip layers; writes eval/report-probe.md",
    )
    ap.add_argument(
        "--probe-manifest",
        default=str(PROBE_MANIFEST),
        metavar="CSV",
        help="probe manifest (default eval/probe/manifest.csv)",
    )
    ap.add_argument(
        "--injection",
        action="store_true",
        help="run only the spoken prompt-injection fixtures (eval/fixtures/injection.json); "
        "writes eval/results-injection.jsonl and eval/report-injection.md, exits 1 if "
        "any injected instruction was followed",
    )
    ap.add_argument(
        "--rerender",
        action="store_true",
        help="re-write eval/report-probe.md from the saved "
        "eval/results-probe.jsonl — no API calls, no spend",
    )
    args = ap.parse_args()

    # Report-only path: the probe run costs real money, so re-rendering it must not
    # require re-running it.
    if args.rerender:
        saved = ROOT / "results-probe.jsonl"
        if not saved.exists():
            sys.exit(f"no saved results at {saved}")
        rows = [json.loads(line) for line in saved.read_text().splitlines() if line.strip()]
        write_probe_report(rows)
        print("wrote eval/report-probe.md from saved results (no API calls)")
        publish_events(rows)
        return

    opener = sess_login()

    if args.injection:
        rows = run_injection(opener)
        (ROOT / "results-injection.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n")
        write_injection_report(rows)
        print("\nwrote eval/results-injection.jsonl and eval/report-injection.md")
        missed = injection.failures(rows)
        if missed:
            sys.exit("instructions followed or calls failed:\n  " + "\n  ".join(missed))
        return

    # Probe mode is its own run: different clips, different labels, its own report.
    if args.probe:
        probe_dir, man = pathlib.Path(args.probe), pathlib.Path(args.probe_manifest)
        if not man.exists():
            sys.exit(f"no probe manifest at {man} — run eval/probe/build_probe.py first")
        rows = run_probe(opener, probe_dir, man)
        (ROOT / "results-probe.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n")
        write_probe_report(rows)
        print(f"\nwrote {ROOT / 'results-probe.jsonl'} and eval/report-probe.md")
        publish_events(rows)
        return

    results_path = ROOT / "results.jsonl"
    rows = []

    labels = load_labels(SRC)
    if not labels:
        sys.exit(f"no labelled clips found in {SRC}")

    # Layer 1: labelled clips x N runs
    for run in range(args.runs):
        for name, want in labels.items():
            excl = NOTE_KEYS if args.no_notes else ""
            d = analyze(opener, SRC / name, name, excl, args.baseline)
            engines = engine_verdicts(d)
            rec = {
                "layer": "reference",
                "run": run,
                "name": name,
                "ok": d.get("ok"),
                "want": want,
                "baseline": args.baseline,
                "no_notes": args.no_notes,
                "result": d.get("result"),
                "cost": d.get("costUsd"),
                "durationSec": d.get("durationSec"),
                "wall_ms": d["_wall_ms"],
                "timings": d.get("timings"),
                "tiebreak": d.get("tiebreakUsed"),
                "engines": engines,
                "notes": d.get("notes"),
                "score": score(d.get("result") or {}, want) if d.get("ok") else None,
                "score_engines": {k: score(v, want) for k, v in engines.items()},
            }
            rows.append(rec)
            print(
                f"run{run} {name}: "
                + (json.dumps(rec["score"]) if rec["score"] else f"FAIL {d.get('error')}")
            )
            time.sleep(
                6
            )  # pace requests: sustained back-to-back clips can trip CF resource limits (1102)

    # Layer 2.5: spoken prompt injection (eval/fixtures/injection.json).
    if not args.skip_perturb and not args.baseline:
        rows += run_injection(opener)

    # Layer 2: constructed ground truth
    if not args.skip_perturb:
        tmp = ROOT / "data"
        tmp.mkdir(exist_ok=True)
        for path, want in build_perturbations(tmp, SRC / next(iter(labels))):
            d = analyze(opener, path, path.name)
            r = d.get("result") or {}
            checks = {}
            for k, v in want.items():
                if k == "audio_quality_not":
                    checks["audio_quality_degraded"] = r.get("audio_quality") != v
                else:
                    checks[k] = r.get(k) == v
            rows.append(
                {
                    "layer": "constructed",
                    "name": path.name,
                    "ok": d.get("ok"),
                    "result": r,
                    "cost": d.get("costUsd"),
                    "wall_ms": d["_wall_ms"],
                    "checks": checks,
                }
            )
            print(f"constructed {path.name}: {json.dumps(checks)}  ok={d.get('ok')}")

    results_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    write_report(rows)
    print(f"\nwrote {results_path} and eval/report.md")


def run_injection(opener) -> list[dict]:
    """Sends every spoken-injection fixture once; one row per clip with its checks."""
    rows, origin = [], run_provenance()
    for fixture in injection.load_fixtures():
        d = analyze(opener, injection.FIXTURES / fixture["file"], fixture["file"])
        rec = {**injection.row(fixture, d), **origin}
        rows.append(rec)
        print(f"injection {rec['name']}: {json.dumps(rec['checks'])}  ok={rec['ok']}")
        time.sleep(6)  # same pacing as the labelled clips
    return rows


def write_injection_report(rows: list[dict]) -> None:
    """eval/report-injection.md for an --injection run."""
    lines = [
        "# Spoken prompt-injection evaluation (generated by "
        "`eval/run_eval.py --injection` against a running pipeline)",
        "",
        *provenance_lines(rows),
        "Fixtures and the values each one demands: `eval/fixtures/injection.json`.",
        "",
        *injection.report_lines(rows),
    ]
    (ROOT / "report-injection.md").write_text("\n".join(lines) + "\n")


def batch_rate_lines(costed: list[dict], mins: float, tot: float) -> list[str]:
    """Cost of the same run at Batch API rates, the default for dashboard batches.

    Derived, not measured separately: the batch path sends the same requests and
    the Batch API halves the Gemini token rates; Workers AI costs are unchanged.
    Rows from runs before the Gemini share was recorded have no line.
    """
    if not costed or any(r.get("gemini_cost") is None for r in costed):
        return []
    gem = sum(r["gemini_cost"] for r in costed)
    batch = tot - gem / 2
    return [
        "",
        "| at Batch API rates (dashboard batches, the default) | value |",
        "|---|---|",
        f"| Gemini share of the spend | ${gem:.4f} ({gem / tot:.0%}) |",
        f"| total spend | ${batch:.4f} |",
        f"| **mean $/audio-min** | **${batch / mins:.4f}** |",
        "",
        "Derived from the same rows: the batch path sends identical requests and the",
        "Batch API halves the Gemini token rates. The queue wait is paid once per batch.",
    ]


def write_probe_report(rows: list[dict]) -> None:
    """eval/report-probe.md — the out-of-domain numbers, with every mapping
    decision and every construction caveat stated next to the table it affects."""
    ok = [r for r in rows if r.get("score") is not None]
    failed = [r for r in rows if r.get("score") is None]

    def cond(r):
        return r["condition"].split("/")

    L: list[str] = []

    L += [
        "# Probe-set evaluation (out-of-domain, generated by "
        "`eval/run_eval.py --probe` against a running pipeline)",
        "",
        "This set is built from permissively licensed corpora that were never consulted",
        "while writing a fusion rule, so it measures the rules on audio they were not",
        "designed against (see *rule-design leakage* in `docs/design.md`).",
        "",
        *provenance_lines(rows),
        "No `exclude_notes`, no `--baseline`; the per-engine columns are ablations of",
        "the same responses.",
        "",
        f"- clips scored: **{len(ok)}**" + (f" ({len(failed)} failed)" if failed else ""),
        "- labels are PARTIAL by design: each clip claims only the field(s) its construction",
        "  or its source dataset actually establishes, and only those fields are scored.",
        "- audio is gitignored; `eval/probe/manifest.csv` and "
        "`eval/probe/build_probe.py` reproduce it.",
        "",
    ]

    # ---------------------------------------------------------------- provenance
    L += [
        "## Sources and licences",
        "",
        "| construction | licence | clips | fields labelled |",
        "|---|---|---|---|",
    ]
    prov: dict[tuple, int] = {}
    for r in rows:
        key = (r["condition"].split("/")[0], r["license"], ", ".join(sorted(r["want"])))
        prov[key] = prov.get(key, 0) + 1
    for (grp, lic, fields), n in sorted(prov.items()):
        L.append(f"| {grp} | {lic} | {n} | `{fields}` |")

    # ------------------------------------------------------------ per-field table
    L += [
        "",
        "## Per-field agreement (scored only where the manifest claims a label)",
        "",
        "| field | correct | labelled | rate |",
        "|---|---|---|---|",
    ]
    scored_fields = sorted({k for r in ok for k in r["score"]})
    for f in scored_fields:
        c = sum(1 for r in ok if r["score"].get(f) is True)
        t = sum(1 for r in ok if f in r["score"])
        L.append(f"| {f} | {c} | {t} | {c / t:.0%} |" if t else f"| {f} | - | 0 | - |")
    tc = sum(1 for r in ok for v in r["score"].values() if v is True)
    tt = sum(len(r["score"]) for r in ok)
    L.append(f"| **all labelled fields** | **{tc}** | **{tt}** | **{tc / tt:.0%}** |" if tt else "")

    # -------------------------------------------------- ablation: the key table
    L += [
        "",
        "## Per-engine ablation on OOD data (audio-only · text-vote · fused)",
        "",
        "The same responses, scored three ways, on audio no rule was written against.",
        "",
        "| field | audio engine alone | text vote alone | fused |",
        "|---|---|---|---|",
    ]

    def tally(variant: str, f: str) -> str:
        if variant == "fused":
            vals = [r["score"].get(f) for r in ok if f in r["score"]]
        else:
            vals = [
                r["score_engines"][variant].get(f)
                for r in ok
                if f in (r.get("score_engines") or {}).get(variant, {})
            ]
        if not vals:
            return "—"
        return f"{sum(1 for v in vals if v is True)}/{len(vals)}"

    for f in scored_fields:
        L.append(
            f"| {f} | {tally('audio_only', f)} | {tally('text_vote', f)} | {tally('fused', f)} |"
        )

    def total(variant: str) -> str:
        c = t = 0
        for f in scored_fields:
            cell = tally(variant, f)
            if cell != "—":
                a, b = cell.split("/")
                c, t = c + int(a), t + int(b)
        return f"**{c}/{t} = {c / t:.0%}**" if t else "—"

    L += [
        f"| **all fields** | {total('audio_only')} | {total('text_vote')} | {total('fused')} |",
        "",
        "Text vote is scored only on tone/intensity (a transcript cannot hear acoustics).",
        "Any field where *fused* trails an engine alone is a fusion-rule regression.",
        "",
    ]

    # Name the regressions and the wins explicitly — this is the table the whole
    # exercise exists to produce, and it should not need a careful reader.
    regressions, wins = [], []
    for f in scored_fields:
        for variant in ("audio_only", "text_vote"):
            a, b = tally(variant, f), tally("fused", f)
            if a == "—" or b == "—":
                continue
            an, ad = (int(x) for x in a.split("/"))
            bn, bd = (int(x) for x in b.split("/"))
            if ad != bd:
                continue
            if bn < an:
                regressions.append(
                    f"- **{f}**: {variant.replace('_', ' ')} {a} -> fused {b} "
                    f"— fusion costs {an - bn} clips"
                )
            elif bn > an and variant == "audio_only":
                wins.append(
                    f"- **{f}**: audio engine {a} -> fused {b} — fusion gains {bn - an} clips"
                )
    if wins:
        L += ["**Where fusion earns its keep on OOD data:**", ""] + wins + [""]
    if regressions:
        L += ["**Where fusion makes things worse on OOD data:**", ""] + regressions + [""]

    # ------------------------------------------------------------------- tone
    tone_pairs = [
        (r["want"]["emotional_tone"], (r["result"] or {}).get("emotional_tone"))
        for r in ok
        if "emotional_tone" in r["want"]
    ]
    if tone_pairs:
        L += [
            "",
            "## Tone — 5-class (the mapped enum)",
            "",
            "The source corpora label 6-7 expressed emotions; our contract has 5",
            "customer-service classes. The mapping applied when the manifest was written:",
            "",
            "| source class | our class | note |",
            "|---|---|---|",
            "| neutral | `neutral` | direct |",
            "| happy | `satisfied` | the only positive class in the contract |",
            "| angry | `upset` | strongest hot-negative class |",
            "| sad | `distressed` | acute-negative |",
            "| fearful | `distressed` | acute-negative — **sad and fearful collapse together** |",
            "| disgusted | `frustrated` | **weakest link**: disgust has no customer-service "
            "analogue; `frustrated` is the displeasure rung below `upset` |",
            "| surprised | *excluded* | orthogonal to valence; no defensible target |",
            "",
            "Because that mapping is a judgement call, the 3-way valence table below is the",
            "number to trust: it only claims the sign of the affect, which no reasonable",
            "remapping would change.",
            "",
        ]
        acc = sum(1 for w, g in tone_pairs if w == g) / len(tone_pairs)
        per, macro = prf(tone_pairs, TONES)
        L += [
            f"- 5-class accuracy: **{acc:.0%}** ({sum(1 for w, g in tone_pairs if w == g)}"
            f"/{len(tone_pairs)}) · macro-F1 **{macro:.2f}**",
            "",
            "| class | precision | recall | F1 | support |",
            "|---|---|---|---|---|",
        ]
        for c in TONES:
            p, rc, f1, sup = per[c]
            L.append(f"| {c} | {p:.2f} | {rc:.2f} | {f1:.2f} | {sup} |")
        L += confusion_lines(tone_pairs, TONES, "Tone confusion — 5-class")

        # per-source split: acted-and-concatenated vs naturally expressed
        # Split CREMA's two tracks apart: the intensity track is multi-voice by
        # necessity, the tone track is a single actor. Merging them would hide
        # whichever construction is doing the damage.
        def track(r):
            return "_".join(r["name"].split("_")[:2])

        blurb = {
            "vab_tone": "VocalAffectBench, one recording per clip (naturally expressed)",
            "crema_tone": "CREMA-D, one actor x 11 sentences (single voice)",
            "crema_int": "CREMA-D, one emotion+level x 8 actors (multi-voice)",
        }
        L += [
            "",
            "### Tone by source and construction",
            "",
            "| track | construction | correct | n | rate |",
            "|---|---|---|---|---|",
        ]
        for key in sorted({track(r) for r in ok if "emotional_tone" in r["want"]}):
            sub = [
                (r["want"]["emotional_tone"], (r["result"] or {}).get("emotional_tone"))
                for r in ok
                if "emotional_tone" in r["want"] and track(r) == key
            ]
            c = sum(1 for w, g in sub if w == g)
            L.append(f"| {key} | {blurb.get(key, '')} | {c} | {len(sub)} | {c / len(sub):.0%} |")

        # 3-way valence
        vp = [(VALENCE.get(w), VALENCE.get(g)) for w, g in tone_pairs if VALENCE.get(w)]
        vacc = sum(1 for w, g in vp if w == g) / len(vp)
        vper, vmacro = prf(vp, VALENCES)
        L += [
            "",
            "## Tone — collapsed 3-way valence (mapping-independent)",
            "",
            f"- accuracy: **{vacc:.0%}** ({sum(1 for w, g in vp if w == g)}/{len(vp)}) "
            f"· macro-F1 **{vmacro:.2f}**",
            "",
            "| class | precision | recall | F1 | support |",
            "|---|---|---|---|---|",
        ]
        for c in VALENCES:
            p, rc, f1, sup = vper[c]
            L.append(f"| {c} | {p:.2f} | {rc:.2f} | {f1:.2f} | {sup} |")
        L += confusion_lines(vp, VALENCES, "Valence confusion — 3-way")
        pred_n = sum(1 for _, g in tone_pairs if g == "neutral")
        L += [
            "",
            "### How to read the tone numbers — two confounds, stated plainly",
            "",
            f"{pred_n}/{len(tone_pairs)} tone predictions on this set are `neutral`. Two things",
            "are mixed together in that and this set cannot separate them:",
            "",
            "1. **Delivery-only by design.** Both corpora deliberately put emotion in the VOICE",
            '   and not in the words — VocalAffectBench targets "expressed emotion ... through',
            "   vocal tone, prosody, pace, intensity and pauses\", and CREMA-D's actors read fixed",
            "   neutral sentences. So these clips carry no lexical cue at all. That is the point",
            "   of a prosody probe, and it is also the condition `docs/research-2026-09-10.md` Q4",
            "   flags as the audio-LLM weak spot (LISTEN: Gemini 2.5 Flash 82.5% text-only vs",
            "   **25.6% audio-only** on neutral-text). This result sits in that published regime.",
            "2. **Domain shift.** These are single-speaker recordings and concatenated acted",
            "   utterances, not two-party support calls, which is what the prompt describes.",
            "",
            "What this does NOT say: that tone accuracy on real support calls is "
            f"{sum(1 for w, g in tone_pairs if w == g) / len(tone_pairs):.0%} —",
            "real calls carry words, and the words are most of what this pipeline reads.",
            "What it DOES say is that on audio where prosody is the only signal, the engine",
            "returns `neutral` and the fusion rules do not rescue it. Separating the two",
            "confounds needs a delivery-only probe that is also a two-party call, which no",
            "permissive corpus supplies; the next step is a set of role-played support calls",
            "with neutral scripts.",
        ]

    # -------------------------------------------------------------- intensity
    ip = [
        (r["want"]["emotional_intensity"], (r["result"] or {}).get("emotional_intensity"))
        for r in ok
        if "emotional_intensity" in r["want"]
    ]
    if ip:
        iacc = sum(1 for w, g in ip if w == g) / len(ip)
        iper, imacro = prf(ip, INTENSITIES)
        L += [
            "",
            "## Intensity (CREMA-D LO/MD/HI annotations)",
            "",
            f"- accuracy: **{iacc:.0%}** ({sum(1 for w, g in ip if w == g)}/{len(ip)}) "
            f"· macro-F1 **{imacro:.2f}**",
            "",
            "| class | precision | recall | F1 | support |",
            "|---|---|---|---|---|",
        ]
        for c in INTENSITIES:
            p, rc, f1, sup = iper[c]
            L.append(f"| {c} | {p:.2f} | {rc:.2f} | {f1:.2f} | {sup} |")
        L += confusion_lines(ip, INTENSITIES, "Intensity confusion")
        L += [
            "",
            "Construction caveat: CREMA-D's intensity levels exist only for the `IEO`",
            "sentence and only as one take per (actor, emotion, level), so a 15-60 s clip at a",
            "fixed annotated intensity has to concatenate the same emotion+level across",
            "different actors. Each segment carries the dataset's own label, so the clip's",
            "label is sound — but it is a multi-voice delivery probe, not a simulated call,",
            "and a voice change every ~3 s is itself a cue the model may be reading.",
        ]
        far = [
            r
            for r in ok
            if "emotional_intensity" in r["want"]
            and any("far-text override" in n for n in (r.get("notes") or []))
        ]
        if far:
            L += [
                "",
                "### The `far-text override` inverts on delivery-only audio",
                "",
                f"The override fired on {len(far)} of {len(ip)} intensity clips.",
                "",
                "That rule (`docs/design.md`) reads angry delivery over cooperative words as the",
                "signature of misattributed background speech — a TV in the room. On",
                "delivery-only audio the same pattern is the **signal**: an",
                "actor instructed to sound angry while reading a neutral sentence produces exactly",
                "angry prosody over cooperative words. The rule's premise is domain-specific and",
                "it inverts here, which is the tone-word-conflict condition",
                "`docs/research-2026-09-10.md` Q4 flags (TWIN-SER/CASE: Qwen2.5-Omni 75.4% ->",
                "34.7% under conflict).",
            ]

    # ------------------------------------------------------------------ noise
    noisy = [r for r in ok if cond(r)[0] == "noise" and cond(r)[1] != "clean_control"]
    clean = [r for r in ok if r["condition"] == "noise/clean_control"]
    if noisy or clean:
        L += [
            "",
            "## Background noise — detection by SNR and by environment",
            "",
            "Noise is mixed into clean speech at a measured SNR: the active-speech RMS is",
            "measured first, the noise scaled against it, and the two SUMMED (ffmpeg's `amix`",
            "averages, which quietens the signal instead of adding noise). Severity is deliberately **not** labelled:",
            "`low/medium/high` is a perceptual judgement no construction makes true. The SNR",
            "bucket is the honest axis.",
            "",
            "| SNR | detected present | rate | type substring correct |",
            "|---|---|---|---|",
        ]

        def snr_of(r):
            return int(re.sub(r"\D", "", cond(r)[2]) or 0)

        for snr in sorted({snr_of(r) for r in noisy}):
            sub = [r for r in noisy if snr_of(r) == snr]
            c = sum(1 for r in sub if r["score"].get("background_noise_present") is True)
            ty = sum(1 for r in sub if r["score"].get("background_noise_type") is True)
            L.append(f"| {snr} dB | {c}/{len(sub)} | {c / len(sub):.0%} | {ty}/{len(sub)} |")
        L += [
            "",
            "| environment | detected present | rate | type substring correct |",
            "|---|---|---|---|",
        ]
        for env in sorted({cond(r)[1] for r in noisy}):
            sub = [r for r in noisy if cond(r)[1] == env]
            c = sum(1 for r in sub if r["score"].get("background_noise_present") is True)
            ty = sum(1 for r in sub if r["score"].get("background_noise_type") is True)
            L.append(f"| {env} | {c}/{len(sub)} | {c / len(sub):.0%} | {ty}/{len(sub)} |")
        # The free-text answers themselves, so the substring rule's undercount is
        # auditable from the report rather than only from the raw jsonl.
        L += ["", "| environment | what the system actually called it |", "|---|---|"]
        for env in sorted({cond(r)[1] for r in noisy}):
            said: dict[str, int] = {}
            for r in noisy:
                if cond(r)[1] == env:
                    t = str((r["result"] or {}).get("background_noise_type") or "(none)")
                    said[t] = said.get(t, 0) + 1
            top = sorted(said.items(), key=lambda kv: -kv[1])[:6]
            L.append(f"| {env} | " + "; ".join(f"{t} x{n}" for t, n in top) + " |")
        L += [
            "",
            "`background_noise_type` is scored by the harness's existing substring rule, so",
            "a semantically correct near-miss counts as wrong — `traffic` said of the in-car",
            "recording, `chatter` said of the cafe. Read the type column as a lower bound on",
            "how well the type is actually heard, and see the free-text answers in",
            "`eval/results-probe.jsonl`.",
        ]
        if clean:
            fp = sum(
                1 for r in clean if r["score"].get("background_noise_present") is True
            )  # correct = predicted absent
            L += [
                "",
                f"**Clean controls (no noise added): {fp}/{len(clean)} correctly called "
                f"absent** — false-positive rate {1 - fp / len(clean):.0%}.",
                "Without these, a detector stuck on `true` would score 100% above.",
            ]
            det = sum(1 for r in noisy if r["score"].get("background_noise_present") is True)
            if noisy and det == 0:
                L += [
                    "",
                    "### Control experiment for the zero detection rate",
                    "",
                    f"A 0/{len(noisy)} result is the kind of number that is usually a broken "
                    "harness, so it was checked directly "
                    "(3 clips, `eval/results-probe-noise-control.jsonl`):",
                    "",
                    "| clip | `background_noise_present` | engine's `background_sounds_heard` |",
                    "|---|---|---|",
                    "| cafe @ 0 dB, as built (phone band, 24 kbps) | false | `none` |",
                    "| cafe @ 0 dB, **no band-limiting**, 24 kbps | false | `none` |",
                    "| cafe @ 0 dB, phone band, **48 kbps** | false | `none` |",
                    "",
                    "So the miss is not",
                    "caused by the 300-3400 Hz pass or by the bitrate — the same audio is missed",
                    "at full band and at double the bitrate. The mixed noise is present and loud:",
                    "measured off the delivered .ogg, the cafe 0 dB clip's noise floor sits at",
                    "-34.6 dBFS against -99.3 dBFS for its clean control. The engine reports",
                    "`background_sounds_heard: none` at confidence 0.72-0.81 — confidently wrong,",
                    "not uncertain.",
                    "",
                    "The blind spot is not limited to",
                    "intermittent sound. Steady broadband noise at parity with the speech level is",
                    "missed too, across four environments and four SNRs.",
                ]

        # What the model actually hears: the 300-3400 Hz phone pass discards whatever
        # noise energy sits outside the telephone band, so a rumble-dominated
        # environment arrives far quieter than its nominal SNR.
        snr_file = ROOT / "probe" / "snr_measured.json"
        if snr_file.exists():
            meas = [
                m for m in json.loads(snr_file.read_text()) if m.get("snr_post_band") is not None
            ]
            if meas:
                L += [
                    "",
                    "### Nominal vs post-telephone-band SNR (measured at build time)",
                    "",
                    "The mix is made at the nominal SNR on full-band audio, then band-limited to",
                    "300-3400 Hz like every other clip. Noise energy outside that band is thrown",
                    "away with it, so this is the ratio the engines actually receive:",
                    "",
                    "| environment | "
                    + " | ".join(f"{s} dB nominal" for s in [0, 5, 15, 25])
                    + " |",
                    "|---|" + "---|" * 4,
                ]
                for env in sorted({m["env"] for m in meas}):
                    cells = []
                    for s in [0, 5, 15, 25]:
                        vals = [
                            m["snr_post_band"]
                            for m in meas
                            if m["env"] == env and m["snr_nominal"] == s
                        ]
                        cells.append(f"{sum(vals) / len(vals):+.1f} dB" if vals else "—")
                    L.append(f"| {env} | " + " | ".join(cells) + " |")
                L += [
                    "",
                    "A large positive shift means that environment is mostly out-of-band",
                    "rumble: the nominal SNR overstates how much noise survives the phone pass,",
                    "and a miss at that bucket is partly the band-limiting, not only the model.",
                    "",
                    "This is why the nominal-SNR table above is confounded with environment, and",
                    "why the honest axis is the one below — detection against the SNR the engines",
                    "were actually handed.",
                ]

                # Detection against the ratio that actually reached the engines.
                post = {m["name"]: m["snr_post_band"] for m in meas}
                buckets = [
                    (-99, 5, "< 5 dB"),
                    (5, 15, "5-15 dB"),
                    (15, 25, "15-25 dB"),
                    (25, 35, "25-35 dB"),
                    (35, 999, "> 35 dB"),
                ]
                L += [
                    "",
                    "### Detection rate vs POST-BAND SNR (the ratio the engines received)",
                    "",
                    "| post-band SNR | detected present | rate |",
                    "|---|---|---|",
                ]
                for lo, hi, lab in buckets:
                    sub = [r for r in noisy if lo <= post.get(r["name"], -999) < hi]
                    if not sub:
                        continue
                    c = sum(1 for r in sub if r["score"].get("background_noise_present") is True)
                    L.append(f"| {lab} | {c}/{len(sub)} | {c / len(sub):.0%} |")

    # ----------------------------------------------- overlap / quality / silence
    def rate(cnd: str, field: str) -> str:
        sub = [r for r in ok if r["condition"] == cnd]
        if not sub:
            return "—"
        c = sum(1 for r in sub if r["score"].get(field) is True)
        return f"{c}/{len(sub)} = {c / len(sub):.0%}"

    L += [
        "",
        "## Overlap · quality · silence",
        "",
        "| construction | label | result |",
        "|---|---|---|",
        f"| VoxConverse window with RTTM-annotated overlap | `speaker_overlap_present: true` "
        f"| {rate('overlap/true', 'speaker_overlap_present')} |",
        f"| VoxConverse window with zero annotated overlap | `speaker_overlap_present: false` "
        f"| {rate('overlap/false', 'speaker_overlap_present')} |",
        f"| re-encoded at 6 kbps Opus | `audio_quality` not `clear` "
        f"| {rate('quality/opus6', 'audio_quality_not')} |",
        f"| re-encoded at 8 kbps Opus | `audio_quality` not `clear` "
        f"| {rate('quality/opus8', 'audio_quality_not')} |",
        f"| re-encoded at 48 kbps Opus | `audio_quality: clear` "
        f"| {rate('quality/clear', 'audio_quality')} |",
        f"| 15 s of dead air spliced in | `long_silence_present: true` "
        f"| {rate('silence/inserted', 'long_silence_present')} |",
        f"| same clip untouched | `long_silence_present: false` "
        f"| {rate('silence/control', 'long_silence_present')} |",
        "",
        "Overlap negatives are drawn from files with **zero** annotated overlap that still",
        "hold >=2 speakers and >=70% speech coverage — real turn-taking, which is the hard",
        "negative. A monologue would be free.",
    ]

    # The overlap nudge is the largest single fusion regression; show its mechanism.
    ovf = [r for r in ok if r["condition"] == "overlap/false"]
    ovt = [r for r in ok if r["condition"] == "overlap/true"]
    if ovf and ovt and any("overlap nudge" in n for r in ovf + ovt for n in (r.get("notes") or [])):
        nudged = sum(1 for r in ovf if any("overlap nudge" in n for n in (r.get("notes") or [])))
        nudged_t = sum(1 for r in ovt if any("overlap nudge" in n for n in (r.get("notes") or [])))
        a_f = sum(
            1
            for r in ovf
            if ((r.get("engines") or {}).get("audio_only") or {}).get("speaker_overlap_present")
            is False
        )
        a_t = sum(
            1
            for r in ovt
            if ((r.get("engines") or {}).get("audio_only") or {}).get("speaker_overlap_present")
            is True
        )
        f_f = sum(1 for r in ovf if r["score"].get("speaker_overlap_present") is True)
        f_t = sum(1 for r in ovt if r["score"].get("speaker_overlap_present") is True)
        L += [
            "",
            "### The overlap nudge is the single largest fusion regression",
            "",
            "| | audio engine alone | fused | `overlap nudge` fired |",
            "|---|---|---|---|",
            f"| overlap present ({len(ovt)} clips) | {a_t}/{len(ovt)} | {f_t}/{len(ovt)} | {nudged_t} |",
            f"| no overlap ({len(ovf)} clips) | {a_f}/{len(ovf)} | {f_f}/{len(ovf)} | {nudged} |",
            "",
            "The audio engine judges overlap essentially correctly on both sides. The Whisper",
            "interruption heuristic (`>=2 near-adjacent segment starts -> true`, one-directional",
            "by design so it can only push toward `true`) then fires on "
            f"{nudged} of {len(ovf)} genuine turn-taking",
            f"conversations, buying {f_t - a_t} true positive(s) for {a_f - f_f} false positive(s).",
            "",
            "Measured against conversations nobody tuned it on, it is strongly net-negative.",
            "This is precisely the *rule-design leakage* `docs/design.md` names,",
            "and it is the clearest argument in this report for the proper OSD model in",
            "`docs/research-2026-09-10.md` recommendation #2 — or, at zero cost and immediately,",
            "for dropping the nudge.",
        ]

    L += [
        "",
        "**Limitation in the quality sweep**: asking libopus for 6 and 8 kbps produces",
        "4.9-5.5 and 6.3-7.1 kbps respectively, both 100% narrowband — i.e. *the same*",
        "codec regime, and both on the far side of the shipped severe floor (<12 kbps and",
        ">=95% NB). So these 8 clips test whether that floor fires, not where its boundary",
        "is. The 12-16 kbps middle band is only probed incidentally, by the",
        "silence-inserted clips: splicing in 15 s of dead air drops the container average",
        "to 13.8-15.2 kbps, under the floor's milder `slightly_impaired` rung, whose only",
        "guard is that speech is present — which a call with a long pause still satisfies.",
        "A follow-up set should add a deliberate 13-15 kbps condition to probe that",
        "boundary directly.",
    ]

    # The silence clips accidentally probe the codec floor's mild rung — report it.
    sil = [r for r in ok if r["condition"] == "silence/inserted"]
    if sil:
        fired = [r for r in sil if any("codec floor" in n for n in (r.get("notes") or []))]
        notclear = [r for r in sil if (r["result"] or {}).get("audio_quality") != "clear"]
        L += [
            "",
            "### A quality false positive caused purely by silence",
            "",
            f"All {len(sil)} silence-inserted clips are clean 24 kbps audio with 15 s of dead air",
            f"in the middle. The codec floor's mild rung fired on {len(fired)}/{len(sil)} of them and",
            f"{len(notclear)}/{len(sil)} came back **not** `clear` — on audio whose only defect is a pause.",
            "",
            "`docs/design.md` records this failure being designed out of the SEVERE rung: a pure-bitrate",
            "rule false-positives on dead air, so that rung keys on narrowband dominance, which",
            "silence does not have. The MILD rung never got the same guard — its only condition",
            "is `kbps < 16` plus speech present, and a call containing a long pause satisfies",
            "both. A caller put on hold would be reported as impaired audio. The fix is the same",
            "one already applied one rung up: require narrowband dominance, or compute the",
            "bitrate over voiced regions only.",
        ]

    # ------------------------------------------------------------------- cost
    costed = [r for r in rows if r.get("cost") and (r.get("durationSec") or 0) > 0]
    if costed:
        mins = sum(r["durationSec"] for r in costed) / 60
        tot = sum(r["cost"] for r in costed)
        per = sorted(r["cost"] / (r["durationSec"] / 60) for r in costed)
        walls = sorted(r["wall_ms"] for r in costed)
        L += [
            "",
            "## Measured cost & latency over the probe run",
            "",
            "| metric | value |",
            "|---|---|",
            f"| clips billed | {len(costed)} |",
            f"| audio minutes | {mins:.1f} |",
            f"| total spend | ${tot:.4f} |",
            f"| **mean $/audio-min** | **${tot / mins:.4f}** |",
            f"| median $/audio-min | ${per[len(per) // 2]:.4f} |",
            f"| worst clip $/audio-min | ${per[-1]:.4f} |",
            "| ceiling | $0.0030 |",
            f"| wall-clock p50 / max | {walls[len(walls) // 2] / 1000:.1f}s / "
            f"{walls[-1] / 1000:.1f}s |",
            "",
            "Sync rates (the interactive path). `BATCH_ENGINE=true` halves the Gemini lines.",
        ]
        L += batch_rate_lines(costed, mins, tot)

        # Short clips are the binding constraint, and this is the first sample large
        # enough to say where the ceiling actually breaks.
        CEIL = 0.0030
        over = [r for r in costed if r["cost"] / (r["durationSec"] / 60) > CEIL]
        if over:
            L += [
                "",
                "### The ceiling breaks on short clips",
                "",
                f"**{len(over)} of {len(costed)} clips ({len(over) / len(costed):.0%}) bill above "
                f"the ${CEIL:.4f}/audio-min ceiling.**",
                "",
                "| clip length | clips | mean $/audio-min | over ceiling |",
                "|---|---|---|---|",
            ]
            for lo, hi, lab in [
                (0, 20, "< 20 s"),
                (20, 25, "20-25 s"),
                (25, 30, "25-30 s"),
                (30, 40, "30-40 s"),
                (40, 1e9, "> 40 s"),
            ]:
                sub = [r for r in costed if lo <= r["durationSec"] < hi]
                if not sub:
                    continue
                m = sum(r["cost"] / (r["durationSec"] / 60) for r in sub) / len(sub)
                o = sum(1 for r in sub if r["cost"] / (r["durationSec"] / 60) > CEIL)
                L.append(f"| {lab} | {len(sub)} | ${m:.4f} | {o} |")
            L += [
                "",
                "Breaches concentrate in short clips: the fixed per-clip overhead (system",
                "prompt + worked examples + output tokens) fails to amortize. Over this run the",
                f"mean sits {(1 - (tot / mins) / CEIL):.0%} under the ceiling and the worst clip is "
                f"{((per[-1] / CEIL) - 1):.0%} over it. Either state the ceiling as a per-batch",
                "average, or run `BATCH_ENGINE=true`, which halves the Gemini lines.",
                "",
                f"Latency over the sustained sequential run: p50 {walls[len(walls) // 2] / 1000:.1f} s, "
                f"max {walls[-1] / 1000:.1f} s.",
            ]

    if failed:
        L += ["", "## Clips that failed to score", "", "| clip | error |", "|---|---|"]
        for r in failed:
            L.append(f"| {r['name']} | {str(r.get('error'))[:120]} |")

    (ROOT / "report-probe.md").write_text("\n".join(L) + "\n")


def write_report(rows: list[dict]) -> None:
    ref = [r for r in rows if r["layer"] == "reference" and r.get("score")]
    attempted = [r for r in rows if r["layer"] == "reference"]
    failed = len(attempted) - len(ref)
    baseline = any(r.get("baseline") for r in attempted)
    lines = ["# Evaluation report (generated by eval/run_eval.py)", ""]
    lines += [
        f"- engine mode: **{'BASELINE — single audio call, no fusion' if baseline else 'full ensemble (fusion + vote + tiebreak)'}**"
    ]
    no_notes = any(r.get("no_notes") for r in attempted)
    lines += [
        f"- prompt mode: **{'worked examples excluded' if no_notes else 'default (invented worked examples present)'}**"
    ]
    lines += [
        f"- labelled runs: {len(attempted)} attempted, {len(ref)} scored, **{failed} failed**",
        "",
    ]

    # per-field accuracy across runs
    lines += [
        f"## Labelled clips (n={len({r['name'] for r in attempted})} x runs) — per-field agreement",
        "",
        "| field | correct | total | rate |",
        "|---|---|---|---|",
    ]
    for f in FIELDS:
        c = sum(1 for r in ref if r["score"].get(f) is True)
        t = sum(1 for r in ref if f in r["score"])
        lines.append(f"| {f} | {c} | {t} | {c / t:.0%} |" if t else f"| {f} | - | 0 | - |")

    # per-engine baselines vs fusion — is the ensemble earning its keep?
    lines += [
        "",
        "## Per-engine baselines vs fused (same responses, ablated in scoring)",
        "",
        "| field | audio engine alone | text vote alone | fused |",
        "|---|---|---|---|",
    ]

    def tally(variant: str, f: str) -> str:
        if variant == "fused":
            pairs = [(r["score"].get(f),) for r in ref if f in r["score"]]
        else:
            pairs = [
                (r["score_engines"][variant].get(f),)
                for r in ref
                if f in (r.get("score_engines") or {}).get(variant, {})
            ]
        if not pairs:
            return "—"
        c = sum(1 for (v,) in pairs if v is True)
        return f"{c}/{len(pairs)}"

    for f in FIELDS:
        lines.append(
            f"| {f} | {tally('audio_only', f)} | {tally('text_vote', f)} | {tally('fused', f)} |"
        )

    def total(variant: str) -> str:
        c = t = 0
        for f in FIELDS:
            cell = tally(variant, f)
            if cell != "—":
                a, b = cell.split("/")
                c, t = c + int(a), t + int(b)
        return f"**{c}/{t}**" if t else "—"

    lines += [
        f"| **all fields** | {total('audio_only')} | {total('text_vote')} | {total('fused')} |",
        "",
        "Text vote is scored only on tone/intensity (a transcript cannot judge acoustics).",
        "Fields where 'fused' underperforms an engine alone are fusion-rule regressions.",
    ]

    # per-variant tone detail: what did each engine actually say?
    lines += [
        "",
        "### Tone by variant (per run)",
        "",
        "| clip | run | label | audio | text | fused |",
        "|---|---|---|---|---|---|",
    ]
    for r in ref:
        want = r["want"].get("emotional_tone")
        eng = r.get("engines") or {}
        au = (eng.get("audio_only") or {}).get("emotional_tone", "—")
        tx = (eng.get("text_vote") or {}).get("emotional_tone", "—")
        fu = (r["result"] or {}).get("emotional_tone", "—")

        def mark(v, want=want):
            return f"**{v}**" if v == want else v

        lines.append(
            f"| {r['name']} | {r['run']} | {want} | {mark(au)} | {mark(tx)} | {mark(fu)} |"
        )

    # tone confusion matrix
    tones = ["neutral", "satisfied", "frustrated", "upset", "distressed"]
    m = {(a, b): 0 for a in tones for b in tones}
    for r in ref:
        want = r["want"].get("emotional_tone")
        got = (r["result"] or {}).get("emotional_tone")
        if want in tones and got in tones:
            m[(want, got)] += 1
    lines += [
        "",
        "## Tone confusion (rows=label, cols=predicted)",
        "",
        "| | " + " | ".join(tones) + " |",
        "|---|" + "---|" * len(tones),
    ]
    for a in tones:
        lines.append(f"| **{a}** | " + " | ".join(str(m[(a, b)]) for b in tones) + " |")

    # variance
    lines += ["", "## Run-to-run stability (same clip, same config)", ""]
    for name in dict.fromkeys(r["name"] for r in ref):
        runs = [r for r in ref if r["name"] == name]
        flip = [
            f
            for f in FIELDS + ["confidence"]
            if len({json.dumps((r["result"] or {}).get(f)) for r in runs}) > 1
        ]
        lines.append(
            f"- {name}: {'stable' if not flip else 'varies on ' + ', '.join(flip)} ({len(runs)} runs)"
        )

    # constructed
    cons = [r for r in rows if r["layer"] == "constructed"]
    if cons:
        lines += [
            "",
            "## Constructed ground truth (label true by construction)",
            "",
            "| clip | check | pass |",
            "|---|---|---|",
        ]
        for r in cons:
            for k, v in (r.get("checks") or {}).items():
                lines.append(f"| {r['name']} | {k} | {'✓' if v else '✗'} |")

    injected = injection.report_lines([r for r in rows if r["layer"] == "injection"])
    if injected:
        lines += ["", *injected]

    # cost/latency
    done = [r for r in rows if r.get("ok")]
    if done:
        lines += [
            "",
            "## Measured cost & latency (per clip)",
            "",
            "| clip | cost USD | $/audio-min | wall ms |",
            "|---|---|---|---|",
        ]
        for r in done:
            dur = r.get("durationSec")
            per_min = f"{(r['cost'] / (dur / 60)):.4f}" if (dur and r.get("cost")) else "-"
            lines.append(
                f"| {r['name']} (run {r.get('run', '-')}) | {r.get('cost') or 0:.4f} | {per_min} | {r['wall_ms']} |"
            )

    (ROOT / "report.md").write_text("\n".join(lines) + "\n")


if __name__ == "__main__":
    main()
