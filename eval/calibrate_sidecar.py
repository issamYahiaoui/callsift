#!/usr/bin/env python3
"""Fits the acoustic sidecar's thresholds on the probe set and reports what they do.

Inputs, all committed, so this runs with the standard library alone:
  eval/probe/manifest.csv            labels true by construction or by annotation
  eval/probe/sidecar_signals.jsonl   what the sidecar measured (eval/sidecar_signals.py)
  eval/results-probe.jsonl           the engines' fused answers with the sidecar off

Outputs:
  packages/core/src/calibration.json   the `sidecar` block, rewritten in place
  eval/report-sidecar.md               the fits and accuracy with the sidecar on and off
  eval/probe/sidecar_replay.json       per-clip fields with the sidecar on, which a
                                        core test replays through the real fusion code

Every threshold is fitted on the MEASUREMENT against the labels, not on what the
engines happened to miss in one run, so a prompt change does not invalidate it.
Each fit is one cut on one signal: the midpoint between two neighbouring measured
values that gives the best balanced accuracy, ties going to the widest gap and
then to the cut that fires least. Accuracy is reported in-sample and
leave-one-out (each clip judged by thresholds fitted without it), because a cut
fitted on a few dozen clips flatters itself.

The sidecar rules are raise-only (packages/core/src/fusion.ts): with the sidecar
off a field is what the engines said, with it on a rule can only add a claim. So
"on" is computed from the stored "off" answers plus the measurements. The replay
has no ASR word count, so speech is witnessed by the sidecar's own speech fraction
(the fallback fusion uses when the ASR is unavailable).

Usage:
  python3 eval/calibrate_sidecar.py           # refit, rewrite the three outputs
  python3 eval/calibrate_sidecar.py --check   # exit 1 if any output is stale
"""

from __future__ import annotations

import argparse
import csv
import importlib.util
import json
import pathlib
import re
import sys
from collections.abc import Callable, Iterable

EVAL = pathlib.Path(__file__).resolve().parent
ROOT = EVAL.parent
MANIFEST = EVAL / "probe" / "manifest.csv"
SIGNALS = EVAL / "probe" / "sidecar_signals.jsonl"
RESULTS = EVAL / "results-probe.jsonl"
CALIBRATION = ROOT / "packages" / "core" / "src" / "calibration.json"
REPORT = EVAL / "report-sidecar.md"
REPLAY = EVAL / "probe" / "sidecar_replay.json"

# Kept as they are, with the reason the probe set cannot move them.
NOT_FITTED = {
    "speech_min_fraction": "every probe clip holds speech (lowest measured speech fraction "
    "{lowest_speech:.2f}), so nothing here tests the no-speech gate",
    "yamnet_min_score": "the probe labels noise types as environments (cafe, office, traffic, "
    "car) and the YAMNet map names sources (office chatter, road noise); the substring "
    "scorer never matches one to the other, so no clip can score this cut",
    "ovrl_severe_max": "no probe label separates slightly from severely impaired audio, "
    "only clear from not clear",
}

QUALITY_RANK = {"clear": 0, "slightly_impaired": 1, "severely_impaired": 2}
SEVERITY_RANK = {"none": 0, "low": 1, "medium": 2, "high": 3}


def _run_eval():
    """The harness's own scorer, so this report scores exactly as report-probe.md."""
    sys.path.insert(0, str(EVAL))  # run_eval imports its sibling eval_events
    spec = importlib.util.spec_from_file_location("run_eval", EVAL / "run_eval.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ------------------------------------------------------------------ fitting
class Fit:
    def __init__(self, cut: float, balanced: float, gap: float, tpr: float, fpr: float) -> None:
        self.cut, self.balanced, self.gap, self.tpr, self.fpr = cut, balanced, gap, tpr, fpr


def fit_cut(pos: list[float], neg: list[float], below: bool) -> Fit:
    """One cut on one signal. `below=True` predicts positive when value < cut,
    `below=False` when value > cut. Candidates are midpoints between neighbouring
    distinct values plus one cut past each end (fires on everything, or nothing).
    A fit no better than chance returns the cut that fires on nothing."""
    if not pos or not neg:
        raise ValueError("a cut needs positive and negative examples")
    values = sorted(set(pos) | set(neg))
    cands = [(values[0] - 0.01, 0.0), (values[-1] + 0.01, 0.0)]
    cands += [((a + b) / 2, b - a) for a, b in zip(values, values[1:], strict=False)]
    best: tuple[tuple[float, float, int], Fit] | None = None
    for cut, gap in cands:
        fired_pos = sum(1 for v in pos if (v < cut if below else v > cut))
        fired_neg = sum(1 for v in neg if (v < cut if below else v > cut))
        tpr, fpr = fired_pos / len(pos), fired_neg / len(neg)
        balanced = (tpr + 1 - fpr) / 2
        fired = fired_pos + fired_neg
        key = (round(balanced, 9), round(gap, 9), -fired)
        if best is None or key > best[0]:
            best = (key, Fit(round(cut, 4), balanced, gap, tpr, fpr))
    assert best is not None
    if best[1].balanced <= 0.5:
        # No better than chance: a rule that cannot tell the classes apart must not fire.
        cut = values[0] - 0.01 if below else values[-1] + 0.01
        return Fit(round(cut, 4), 0.5, 0.0, 0.0, 0.0)
    return best[1]


def load() -> tuple[list[dict], dict[str, dict], dict[str, dict]]:
    with open(MANIFEST, newline="") as f:
        manifest = [
            {**r, "want": json.loads(r["result_json"])}
            for r in csv.DictReader(f)
            if r["name"] in _signal_names()
        ]
    signals = {json.loads(ln)["name"]: json.loads(ln) for ln in _lines(SIGNALS)}
    results = {json.loads(ln)["name"]: json.loads(ln) for ln in _lines(RESULTS)}
    return manifest, signals, results


def _lines(path: pathlib.Path) -> Iterable[str]:
    return (ln for ln in path.read_text().splitlines() if ln.strip())


def _signal_names() -> set[str]:
    return {json.loads(ln)["name"] for ln in _lines(SIGNALS)}


def snr_of(condition: str) -> int:
    return int(condition.rsplit("snr", 1)[1])


def fit_all(rows: list[dict], signals: dict[str, dict]) -> dict[str, Fit]:
    """Every fittable threshold from the rows given (all of them, or all but one)."""

    def sig(name: str, key: str) -> float:
        return signals[name]["dnsmos"][key]

    def has_speech(name: str) -> bool:
        return signals[name]["overlap"]["speechFraction"] >= 0.05

    noisy = [r for r in rows if r["condition"].startswith("noise/") and "snr" in r["condition"]]
    clean = [r for r in rows if r["condition"] == "noise/clean_control"]
    ov_true = [r for r in rows if r["condition"] == "overlap/true"]
    ov_false = [r for r in rows if r["condition"] == "overlap/false"]
    impaired = [r for r in rows if r["condition"].startswith("quality/opus")]
    # Clear speech: the 48 kbps clips, plus the clean controls, which are the same
    # kind of speech through the same phone pass at 24 kbps, above the codec floor.
    # Four negatives alone let a held-out clear clip fall under the cut.
    clear = [r for r in rows if r["condition"] in ("quality/clear", "noise/clean_control")]

    def bak(group: list[dict]) -> list[float]:
        return [sig(r["name"], "bak") for r in group if has_speech(r["name"])]

    present = fit_cut(bak(noisy), bak(clean), below=True)
    # Severity is only read once noise is present, so its bands are fitted on the
    # mixes the presence cut hears. It has no perceptual label; the SNR bucket is
    # the axis the probe constructs: 25 dB reads as low, 15 dB as medium, 5 dB and
    # under as high.
    heard = [r for r in noisy if sig(r["name"], "bak") < present.cut]
    return {
        # Noise present: the mixes against the clean controls.
        "bak_present_max": present,
        "bak_low_min": fit_cut(
            bak([r for r in heard if snr_of(r["condition"]) <= 15]),
            bak([r for r in heard if snr_of(r["condition"]) > 15]),
            below=True,
        ),
        "bak_medium_min": fit_cut(
            bak([r for r in heard if snr_of(r["condition"]) <= 5]),
            bak([r for r in heard if 5 < snr_of(r["condition"]) <= 15]),
            below=True,
        ),
        "overlap_min_fraction": fit_cut(
            [signals[r["name"]]["overlap"]["fraction"] for r in ov_true],
            [signals[r["name"]]["overlap"]["fraction"] for r in ov_false],
            below=False,
        ),
        # Codec damage: the starved Opus clips against the same speech at 48 kbps.
        # SIG and OVRL are fitted separately; the rule needs both below their cut.
        "sig_impaired_max": fit_cut(
            [sig(r["name"], "sig") for r in impaired],
            [sig(r["name"], "sig") for r in clear],
            below=True,
        ),
        "ovrl_slight_max": fit_cut(
            [sig(r["name"], "ovrl") for r in impaired],
            [sig(r["name"], "ovrl") for r in clear],
            below=True,
        ),
    }


def thresholds(fits: dict[str, Fit], kept: dict[str, float]) -> dict[str, float]:
    t = {k: f.cut for k, f in fits.items()} | kept
    # The bands must nest: high < medium < low < present, severe < slight.
    t["bak_low_min"] = min(t["bak_low_min"], t["bak_present_max"])
    t["bak_medium_min"] = min(t["bak_medium_min"], t["bak_low_min"])
    t["ovrl_severe_max"] = min(t["ovrl_severe_max"], t["ovrl_slight_max"])
    return t


# ------------------------------------------------------------- the sidecar rules
def apply_sidecar(fields: dict, s: dict, c: dict) -> dict:
    """The raise-only sidecar rules of packages/core/src/fusion.ts (applySidecar),
    with no ASR signals: a core test replays the output through the real code."""
    out = dict(fields)
    has_speech = (
        s["overlap"] is not None and s["overlap"]["speechFraction"] >= c["speech_min_fraction"]
    )
    raised = False
    d = s["dnsmos"]
    if d is not None and has_speech:
        if d["bak"] < c["bak_present_max"] and not out["background_noise_present"]:
            out["background_noise_present"] = True
            raised = True
        if out["background_noise_present"]:
            measured = (
                "none"
                if d["bak"] >= c["bak_present_max"]
                else "low"
                if d["bak"] >= c["bak_low_min"]
                else "medium"
                if d["bak"] >= c["bak_medium_min"]
                else "high"
            )
            if SEVERITY_RANK[measured] > SEVERITY_RANK[out["background_noise_severity"]]:
                out["background_noise_severity"] = measured
        if d["sig"] < c["sig_impaired_max"]:
            worse = (
                "severely_impaired"
                if d["ovrl"] < c["ovrl_severe_max"]
                else "slightly_impaired"
                if d["ovrl"] < c["ovrl_slight_max"]
                else None
            )
            if worse and QUALITY_RANK[worse] > QUALITY_RANK[out["audio_quality"]]:
                out["audio_quality"] = worse
    o = s["overlap"]
    if o is not None and not out["speaker_overlap_present"]:
        if o["fraction"] > c["overlap_min_fraction"]:
            out["speaker_overlap_present"] = True
    if out["background_noise_present"] and (raised or not out["background_noise_type"].strip()):
        for cls in s["yamnetQuiet"] or []:
            label = YAMNET_NOISE_TYPE.get(cls["label"])
            if label and cls["score"] >= c["yamnet_min_score"]:
                out["background_noise_type"] = label
                break
    return out


# Mirrors YAMNET_NOISE_TYPE in packages/core/src/fusion.ts; the replay test fails
# if the two disagree on any probe clip.
YAMNET_NOISE_TYPE = {
    "Television": "TV",
    "Radio": "TV",
    "Music": "music",
    "Musical instrument": "music",
    "Singing": "music",
    "Static": "static",
    "White noise": "static",
    "Pink noise": "static",
    "Noise": "static",
    "Hiss": "static",
    "Hum": "static",
    "Mains hum": "static",
    "Chatter": "office chatter",
    "Hubbub, speech noise, speech babble": "office chatter",
    "Crowd": "office chatter",
    "Babbling": "office chatter",
    "Traffic noise, roadway noise": "road noise",
    "Motor vehicle (road)": "road noise",
    "Vehicle": "road noise",
    "Car": "road noise",
    "Car passing by": "road noise",
    "Truck": "road noise",
    "Engine": "road noise",
    "Typing": "typing",
    "Computer keyboard": "typing",
    "Typewriter": "typing",
    "Writing": "typing",
}

ACOUSTIC = (
    "background_noise_present",
    "background_noise_type",
    "background_noise_severity",
    "audio_quality",
    "speaker_overlap_present",
    "long_silence_present",
)


# --------------------------------------------------------------- calibration.json
def rewrite_calibration(text: str, values: dict[str, float], comment: str) -> str:
    """Replace the numbers inside the `sidecar` block only, keeping the file's layout
    (Prettier's) so the diff shows exactly which thresholds moved."""
    start = text.index('"sidecar": {')
    end = text.index("}", start)
    block = text[start:end]
    block = re.sub(r'\n\s*"_known_issue": "(?:[^"\\]|\\.)*",', "", block)
    block = re.sub(
        r'"_comment": "(?:[^"\\]|\\.)*"', f'"_comment": {json.dumps(comment)}', block, count=1
    )
    for key, value in values.items():
        block, n = re.subn(rf'("{key}": )[-0-9.eE]+', rf"\g<1>{value}", block)
        if n != 1:
            raise SystemExit(f"calibration.json: sidecar.{key} not found exactly once")
    return text[:start] + block + text[end:]


COMMENT = (
    "Fitted by eval/calibrate_sidecar.py on the probe set's measured sidecar signals "
    "(eval/probe/sidecar_signals.jsonl); eval/report-sidecar.md has each fit and its "
    "held-out accuracy. speech_min_fraction, yamnet_min_score and ovrl_severe_max are "
    "not fitted: no probe label tests them (the report says why). Refit with "
    "`python3 eval/calibrate_sidecar.py` whenever the probe set or the sidecar changes."
)


# ------------------------------------------------------------------------ report
def build(manifest: list[dict], signals: dict, results: dict, current: dict) -> tuple[dict, str]:
    rev = _run_eval()
    fits = fit_all(manifest, signals)
    kept = {k: current[k] for k in NOT_FITTED}
    cal = thresholds(fits, kept)

    def on_fields(row: dict, c: dict) -> dict:
        off = {k: results[row["name"]]["result"][k] for k in ACOUSTIC}
        return apply_sidecar(off, signals[row["name"]], c)

    # Leave-one-out: refit without the clip, then judge it.
    held_out = {}
    for i, row in enumerate(manifest):
        rest = manifest[:i] + manifest[i + 1 :]
        held_out[row["name"]] = on_fields(row, thresholds(fit_all(rest, signals), kept))

    scored = []
    for row in manifest:
        off = results[row["name"]]["result"]
        on = on_fields(row, cal)
        scored.append(
            {
                "row": row,
                "off": rev.score(off, row["want"]),
                "on": rev.score({**off, **on}, row["want"]),
                "loo": rev.score({**off, **held_out[row["name"]]}, row["want"]),
                "on_fields": on,
                "loo_fields": held_out[row["name"]],
                "off_fields": {k: off[k] for k in ACOUSTIC},
            }
        )

    lowest_speech = min(s["overlap"]["speechFraction"] for s in signals.values())
    report = render(fits, cal, scored, lowest_speech)
    replay = {
        "_comment": "Written by eval/calibrate_sidecar.py. packages/core/tests/"
        "sidecar-replay.test.ts replays every clip through the real fusion rules.",
        "calibration": cal,
        "clips": [
            {"name": s["row"]["name"], "off": s["off_fields"], "on": s["on_fields"]} for s in scored
        ],
    }
    return {"values": cal, "replay": replay}, report


def render(fits: dict, cal: dict, scored: list[dict], lowest_speech: float) -> str:
    def acc(key: str, field: str, cond: Callable[[str], bool]) -> str:
        sub = [s for s in scored if cond(s["row"]["condition"]) and field in s[key]]
        ok = sum(1 for s in sub if s[key][field] is True)
        return f"{ok}/{len(sub)}"

    groups = [
        ("noise present, noise mixes", "background_noise_present", "noise/", "snr"),
        ("noise present, clean controls", "background_noise_present", "noise/clean", ""),
        ("noise type (substring rule)", "background_noise_type", "noise/", "snr"),
        ("overlap, overlapping windows", "speaker_overlap_present", "overlap/true", ""),
        ("overlap, turn-taking only", "speaker_overlap_present", "overlap/false", ""),
        ("quality: 48 kbps is clear", "audio_quality", "quality/clear", ""),
        ("quality: 6-8 kbps is not clear", "audio_quality_not", "quality/opus", ""),
    ]

    def stays_clear(key: str) -> str:
        sub = [s for s in scored if s["row"]["condition"] == "noise/clean_control"]
        fields = "off_fields" if key == "off" else "on_fields" if key == "on" else "loo_fields"
        ok = sum(1 for s in sub if s[fields]["audio_quality"] == "clear")
        return f"{ok}/{len(sub)}"

    def cond_for(prefix: str, must: str) -> Callable[[str], bool]:
        return lambda c: c.startswith(prefix) and must in c

    L = [
        "# Acoustic sidecar calibration (generated by `eval/calibrate_sidecar.py`)",
        "",
        "The sidecar's thresholds in `packages/core/src/calibration.json` are fitted here on",
        "the probe set: clips whose labels are true by construction (noise mixed in at a",
        "measured SNR, Opus starved to 6 and 8 kbps) or by annotation (VoxConverse overlap",
        "from its RTTM files). `eval/sidecar_signals.py` ran the sidecar's own analysis",
        f"code over the {len(scored)} clips whose labels a sidecar rule can change, and its",
        "output is committed in `eval/probe/sidecar_signals.jsonl`.",
        "",
        "Each threshold is one cut on one measurement, at the midpoint between two",
        "neighbouring values with the best balanced accuracy (ties to the widest gap, then",
        "to the cut that fires least). It is fitted on the measurement against the labels,",
        "not on what one engine run missed.",
        "",
        "## Thresholds",
        "",
        "| threshold | value | balanced accuracy | detects | false alarms | gap |",
        "|---|---|---|---|---|---|",
    ]
    for key, f in fits.items():
        L.append(
            f"| `{key}` | {cal[key]} | {f.balanced:.0%} | {f.tpr:.0%} | {f.fpr:.0%} | {f.gap:.3f} |"
        )
    for key in NOT_FITTED:
        L.append(f"| `{key}` | {cal[key]} (kept) | | | | |")
    L += ["", "Kept, not fitted:", ""]
    for key, why in NOT_FITTED.items():
        L.append(f"- `{key}`: {why.format(lowest_speech=lowest_speech)}.")
    L += [
        "",
        "What each cut measures:",
        "",
        "- `bak_present_max`: DNSMOS BAK of the 32 noise mixes against the 8 clean controls.",
        "- `bak_low_min`, `bak_medium_min`: severity has no perceptual label, so the bands",
        "  sit between SNR buckets: 25 dB reads as low, 15 dB as medium, 5 dB and under as",
        "  high.",
        "- `overlap_min_fraction`: the overlap detector's share of two-speaker frames in 15",
        "  windows with annotated overlap against 15 turn-taking windows with none.",
        "- `sig_impaired_max`, `ovrl_slight_max`: DNSMOS SIG and OVRL of the 6 and 8 kbps",
        "  clips against the same speech at 48 kbps and the clean controls at 24 kbps; the",
        "  rule needs both below their cut.",
        "",
        "## Accuracy with the sidecar off and on",
        "",
        "Off is the stored probe run (`eval/results-probe.jsonl`). On applies the",
        "raise-only sidecar rules to those answers with the fitted thresholds. Held out",
        "judges each clip with thresholds fitted without it, which is the number to",
        "expect on new audio of the same kind.",
        "",
        "| field and clips | sidecar off | on, in-sample | on, held out |",
        "|---|---|---|---|",
    ]
    for label, field, prefix, must in groups:
        c = cond_for(prefix, must)
        L.append(
            f"| {label} | {acc('off', field, c)} | {acc('on', field, c)} | {acc('loo', field, c)} |"
        )
    L.append(
        f"| quality: clean controls stay clear (not labelled in the manifest) "
        f"| {stays_clear('off')} | {stays_clear('on')} | {stays_clear('loo')} |"
    )

    def raised(field: str, labelled: str) -> str:
        sub = [s for s in scored if labelled not in s["row"]["want"]]
        n = sum(1 for s in sub if s["on_fields"][field] != s["off_fields"][field])
        return f"{n} of {len(sub)}"

    vox = [s for s in scored if s["row"]["condition"].startswith("overlap/")]
    vox_noise = sum(1 for s in vox if s["on_fields"]["background_noise_present"])
    vox_engine = sum(1 for s in vox if s["off_fields"]["background_noise_present"])
    L += [
        "",
        "Side effects on clips that carry no label for the field: the noise rule changes",
        f"`background_noise_present` on {raised('background_noise_present', 'background_noise_present')}"
        " of them, and the quality rule changes",
        f"`audio_quality` on {raised('audio_quality', 'audio_quality')}. With the sidecar on,",
        f"{vox_noise} of the {len(vox)} VoxConverse windows read as noisy, against {vox_engine}",
        "from the engines alone. They are broadcast recordings, often with music beds,",
        "audiences or outdoor sound, so some of those raises are right, but nobody has",
        "labelled them: read this as the rule's appetite on audio that is not studio-clean.",
        "",
        "## Limits",
        "",
        "- DNSMOS BAK barely registers car and office noise once the 300-3400 Hz phone",
        "  band has removed its low rumble: those mixes stay undetected at every SNR.",
        "- The clean controls are 8 studio recordings. Real call audio has more room tone,",
        "  so expect more noise raises on calls than on these controls.",
        "- The overlap cut sits between two close values (one turn-taking window measures",
        "  0.035); the held-out column shows what that costs.",
        "- SIG separates codec damage from clean speech by a narrow gap (3.20 against",
        "  3.32), and a noisy room with intact speech can measure inside it (the",
        "  repository's own 5 dB overlay clip, `eval/data/noisy.ogg`, reads SIG 3.25), so",
        "  the quality rule can mark a noisy call slightly impaired.",
        "- Codec damage barely moves DNSMOS SIG on narrowband speech. The codec floor rule",
        "  (bitrate and bandwidth from the Opus headers) already catches the 6 and 8 kbps",
        "  clips; the sidecar's quality rule is a backstop for damage the headers cannot",
        "  show.",
        "",
        "Reproduce: build the probe set (`eval/probe/build_probe.py`), fetch the models",
        "(`apps/api/sidecar/fetch_models.py`), run `eval/sidecar_signals.py`, then",
        "`python3 eval/calibrate_sidecar.py`.",
        "",
    ]
    return "\n".join(L)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--check", action="store_true", help="exit 1 if an output is stale")
    args = ap.parse_args()

    manifest, signals, results = load()
    text = CALIBRATION.read_text()
    current = json.loads(text)["sidecar"]
    out, report = build(manifest, signals, results, current)
    cal_text = rewrite_calibration(text, out["values"], COMMENT)
    replay_text = json.dumps(out["replay"], indent=1, sort_keys=True) + "\n"

    outputs = {CALIBRATION: cal_text, REPORT: report, REPLAY: replay_text}
    if args.check:
        stale = [str(p.relative_to(ROOT)) for p, t in outputs.items() if p.read_text() != t]
        if stale:
            sys.exit(f"stale, run python3 eval/calibrate_sidecar.py: {stale}")
        print("sidecar calibration is up to date")
        return
    for path, t in outputs.items():
        path.write_text(t)
    print(f"wrote {', '.join(str(p.relative_to(ROOT)) for p in outputs)}")


if __name__ == "__main__":
    main()
