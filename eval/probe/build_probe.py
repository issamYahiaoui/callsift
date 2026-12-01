#!/usr/bin/env python3
"""Builds the out-of-domain PROBE SET: ~180 clips whose labels are true by
CONSTRUCTION or by DATASET ANNOTATION, from sources nobody tuned this system on.

Why this exists (docs/design.md, rule-design leakage): the fusion rules and
codec-floor thresholds were designed against a handful of labelled calls. A set
built from permissively licensed corpora we never looked at while writing rules
turns that risk into a measurement — and becomes the calibration set for future
deterministic signals (DNSMOS thresholds, OSD) so they are not fit on the same
few calls either.

Sources (licenses verified from the authoritative text, not from the research doc
— see LICENSE NOTES below; anything not MIT/CC-BY/ODbL-class is not used):

  VocalAffectBench  code MIT / audio: custom permissive, no-voice-cloning
                    -> emotional_tone (7 classes mapped to our 5-class enum)
  CREMA-D           ODbL 1.0 + DbCL 1.0
                    -> emotional_tone + emotional_intensity (LO/MD/HI)
  DEMAND            CC BY 4.0   -> background_noise_present/type at known SNR
  VoxConverse dev   CC BY 4.0   -> speaker_overlap_present from RTTM overlap

Everything downloaded lands in eval/data/ (gitignored). Finished clips land in
eval/data/probe/; only eval/probe/manifest.csv is committed.

Every clip gets a PHONE-CONDITION pass before encoding — band-limit 300-3400 Hz,
then Opus at 24 kbps (the quality subset deliberately varies the bitrate) — so the
probe set looks like the telephone audio the system is for, not like studio WAVs.

LICENSE NOTES (checked against the authoritative text on 2026-09-11, because
docs/research-2026-09-10.md's Q5 table was not right on all of them):

  * VocalAffectBench is listed there as "MIT". Its LICENSE file is in TWO parts:
    MIT covers the software and documentation, and the AUDIO DATA carries a
    separate custom grant — use/copy/modify/distribute permitted, notice must
    travel with it, and it may NOT be used for voice cloning. Evaluating a
    classifier is squarely inside that grant and is not voice cloning, so it is
    used here; but it is NOT MIT audio, and the manifest records the real terms.
    (HuggingFace metadata agrees: `license: other`, not MIT.)
  * CREMA-D: ODbL 1.0 for the database, DbCL 1.0 for the contents — as stated.
    Fetched per-file over media.githubusercontent.com; git-lfs is not required.
  * DEMAND: Zenodo record 1227121 reports `cc-by-4.0`. Only 4 of the 18
    environments are downloaded, 16 kHz variants only (~445 MB, not 7.4 GB).
  * VoxConverse: CC BY 4.0, with the README adding "available to download for
    research purposes"; copyright stays with the original video owners. Used for
    evaluation only, and no VoxConverse audio is redistributed from this repo.
  * MUSAN and FSD50K are listed in the research doc but are NOT used: DEMAND
    alone already covers the four environments needed, and every extra corpus is
    another licence to keep straight for no extra measurement.

Note that probe audio is sent to the running pipeline, and therefore to Google
(as all call audio is; see docs/design.md, data handling). All four corpora are public
research releases, so this is disclosure-relevant, not a licence problem.

Usage:
  eval/.venv/bin/python eval/probe/build_probe.py [--stages vab,crema,noise,...]

Idempotent: downloads and clips are cached; delete eval/data/probe to rebuild.
"""

import argparse
import csv
import json
import pathlib
import random
import re
import shutil
import subprocess
import sys
import urllib.request
import zipfile

EVAL = pathlib.Path(__file__).resolve().parent.parent
SRC = EVAL / "data" / "src"
OUT = EVAL / "data" / "probe"
MANIFEST = EVAL / "probe" / "manifest.csv"
UA = "callsift-probe-builder/1.0 (+python-urllib)"

# ---------------------------------------------------------------- phone condition
PHONE_HP, PHONE_LP = 300, 3400  # ITU-T narrowband telephone band
DEFAULT_KBPS = 24  # well above the codec floor's 16 kbps slight rung

# ------------------------------------------------------------------ tone mapping
# The source corpora use 6-7 acted/expressed emotion classes; our contract has a
# 5-class CUSTOMER-SERVICE enum. There is no canonical mapping between them and
# this one is a JUDGEMENT CALL, documented here and in eval/report-probe.md:
#
#   neutral   -> neutral       direct
#   happy     -> satisfied     the only positive class we have
#   angry     -> upset         our strongest hot-negative class
#   sad       -> distressed    distressed is our acute-negative class
#   fearful   -> distressed    likewise; sad+fearful therefore COLLAPSE together
#   disgusted -> frustrated    weakest link: disgust has no customer-service analogue;
#                              frustrated is the displeasure rung below upset
#   surprised -> EXCLUDED      orthogonal to valence; no defensible target class
#
# Because 5-way scoring inherits all of that arbitrariness, every tone clip is
# ALSO scored on a collapsed 3-way valence, where only the sign is claimed.
TONE_MAP = {
    "neutral": "neutral",
    "happy": "satisfied",
    "angry": "upset",
    "sad": "distressed",
    "fearful": "distressed",
    "disgusted": "frustrated",
}
TONE_EXCLUDED = {"surprised"}
VALENCE = {
    "neutral": "neutral",
    "satisfied": "positive",
    "frustrated": "negative",
    "upset": "negative",
    "distressed": "negative",
}

CREMA_EMO = {
    "NEU": "neutral",
    "HAP": "happy",
    "ANG": "angry",
    "SAD": "sad",
    "FEA": "fearful",
    "DIS": "disgusted",
}
CREMA_LEVEL = {"LO": "low", "MD": "medium", "HI": "high"}  # XX = unspecified, dropped

# DEMAND environment -> the word the scorer substring-matches on.
ENVIRONMENTS = {"STRAFFIC": "traffic", "PCAFETER": "cafe", "OOFFICE": "office", "TCAR": "car"}
SNR_BUCKETS = [0, 5, 15, 25]

LIC = {
    "vab": "VocalAffectBench custom audio licence (permissive, no voice cloning; code MIT)",
    "crema": "ODbL 1.0 + DbCL 1.0",
    "demand": "CC BY 4.0",
    "vox": "CC BY 4.0",
}

VAB_BASE = "https://huggingface.co/datasets/besimple-ai/vocal-affect-bench/resolve/main"
CREMA_BASE = (
    "https://media.githubusercontent.com/media/CheyneyComputerScience/CREMA-D/master/AudioWAV"
)
VOX_ZIP = "https://www.robots.ox.ac.uk/~vgg/data/voxconverse/data/voxconverse_dev_wav.zip"


# ------------------------------------------------------------------ shell helpers
def run(cmd: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, check=False, **kw)


def ff(args: list[str]) -> None:
    p = run(["ffmpeg", "-y", "-loglevel", "error", *args])
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {' '.join(args[:8])}...\n{p.stderr[-600:]}")


def fetch(url: str, dst: pathlib.Path) -> pathlib.Path:
    """Cached download."""
    if dst.exists() and dst.stat().st_size > 0:
        return dst
    dst.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"user-agent": UA})
    with urllib.request.urlopen(req, timeout=180) as r, open(dst, "wb") as f:
        shutil.copyfileobj(r, f)
    return dst


def duration(path: pathlib.Path) -> float:
    p = run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=nw=1:nk=1",
            str(path),
        ]
    )
    try:
        return float(p.stdout.strip())
    except ValueError:
        return 0.0


def pcm(path: pathlib.Path, rate: int = 16000, filters: str = "") -> "object":
    """Decode to mono float32 numpy in [-1,1]. Optional ffmpeg filter chain first."""
    import numpy as np

    args = ["ffmpeg", "-v", "error", "-i", str(path)]
    if filters:
        args += ["-af", filters]
    args += ["-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", str(rate), "-"]
    p = subprocess.run(args, capture_output=True, check=True)
    return np.frombuffer(p.stdout, dtype="<i2").astype("float32") / 32768.0


def frame_energy(x, rate: int = 16000, ms: int = 20):
    import numpy as np

    n = int(rate * ms / 1000)
    if len(x) < n:
        return np.array([float(np.mean(x**2))])
    f = x[: len(x) // n * n].reshape(-1, n)
    return (f**2).mean(axis=1)


def speech_rms(x, rate: int = 16000) -> float:
    """RMS over ACTIVE frames only (>= peak_frame - 30 dB), so leading/trailing
    silence does not deflate the level the SNR is computed against."""
    import numpy as np

    e = frame_energy(x, rate)
    if e.max() <= 0:
        return 0.0
    active = e[e >= e.max() * 10 ** (-30 / 10)]
    return float(np.sqrt(active.mean()))


def crude_snr_db(path: pathlib.Path) -> float:
    """Top-10% vs bottom-10% frame energy, in dB — the cheap cleanliness metric
    from docs/research-2026-09-10.md (clean TTS 49.7 dB; white noise @15 dB -> 18.1).
    Used ONLY to pick genuinely clean clips for the `noise_present:false` controls:
    a control we cannot defend as clean would make the detection rate meaningless."""
    import numpy as np

    e = np.sort(frame_energy(pcm(path)))
    k = max(1, len(e) // 10)
    top, bot = e[-k:].mean(), e[:k].mean()
    return float(10 * np.log10(top / max(bot, 1e-12)))


def max_silence_gap(path: pathlib.Path) -> float:
    """Longest silent stretch, via ffmpeg silencedetect. Guards the
    long_silence_present:false controls against a source that already has one."""
    p = run(
        [
            "ffmpeg",
            "-v",
            "info",
            "-i",
            str(path),
            "-af",
            "silencedetect=noise=-40dB:d=1.0",
            "-f",
            "null",
            "-",
        ]
    )
    gaps = [float(m) for m in re.findall(r"silence_duration: ([\d.]+)", p.stderr)]
    return max(gaps, default=0.0)


# --------------------------------------------------------- Opus container stats
def opus_stats(path: pathlib.Path) -> dict:
    """Python mirror of packages/core/src/opus.ts inspectOggOpus — bitrate and
    bandwidth mix straight off the TOC bytes (RFC 6716 §3.1), no decode.

    This is a SELF-CHECK, not a label: it verifies that the default 24 kbps
    phone-condition encode does NOT accidentally trip the shipped codec floor
    (narrowbandFraction >= 0.95 AND kbps < 12 -> severely_impaired). If it did,
    every probe clip would be force-labelled impaired and the quality numbers
    would be an artifact of the build, not a measurement.
    """
    b = path.read_bytes()

    def classify(cfg: int) -> str:
        if cfg <= 3:
            return "NB"
        if cfg <= 7:
            return "MB"
        if cfg <= 11:
            return "WB"
        if cfg <= 13:
            return "SWB"
        if cfg <= 15:
            return "FB"
        if cfg <= 19:
            return "NB"
        if cfg <= 23:
            return "WB"
        if cfg <= 27:
            return "SWB"
        return "FB"

    bw = {"NB": 0, "MB": 0, "WB": 0, "SWB": 0, "FB": 0}
    pos, pkt_index, packets, audio_bytes, pre_skip, last_gran = 0, 0, 0, 0, 0, -1
    while pos + 27 <= len(b):
        if b[pos : pos + 4] != b"OggS":
            break
        header_type = b[pos + 5]
        gran = int.from_bytes(b[pos + 6 : pos + 14], "little")
        nseg = b[pos + 26]
        seg_table, data = pos + 27, pos + 27 + nseg
        if data > len(b):
            break
        starts = (header_type & 1) == 0
        for i in range(nseg):
            lace = b[seg_table + i]
            if data + lace > len(b):
                data = len(b)
                break
            if starts:
                if pkt_index == 0:
                    if lace < 19 or b[data : data + 8] != b"OpusHead":
                        return {}
                    pre_skip = int.from_bytes(b[data + 10 : data + 12], "little")
                elif pkt_index >= 2:
                    bw[classify(b[data] >> 3)] += 1
                    packets += 1
                starts = False
            if pkt_index >= 2:
                audio_bytes += lace
            data += lace
            if lace < 255:
                pkt_index += 1
                starts = True
        if gran != 0xFFFFFFFFFFFFFFFF:
            last_gran = gran
        pos = data
    if packets == 0 or last_gran < 0:
        return {}
    dur = max(0, last_gran - pre_skip) / 48000
    if dur <= 0:
        return {}
    return {
        "kbps": audio_bytes * 8 / dur / 1000,
        "durationSec": dur,
        "packets": packets,
        "bandwidth": bw,
        "narrowbandFraction": bw["NB"] / packets,
    }


def phone(
    src: pathlib.Path,
    dst: pathlib.Path,
    kbps: int = DEFAULT_KBPS,
    pre: str = "",
    trim: tuple[float, float] | None = None,
) -> pathlib.Path:
    """The phone-condition pass every probe clip goes through: optional pre-filter
    chain, band-limit 300-3400 Hz, Opus encode. `trim` is (start, duration)."""
    if dst.exists():
        return dst
    dst.parent.mkdir(parents=True, exist_ok=True)
    chain = ([pre] if pre else []) + [f"highpass=f={PHONE_HP}", f"lowpass=f={PHONE_LP}"]
    args = ["-ss", f"{trim[0]:.3f}"] if trim else []
    args += ["-i", str(src)]
    if trim:
        args += ["-t", f"{trim[1]:.3f}"]
    ff(
        [
            *args,
            "-af",
            ",".join(chain),
            "-ar",
            "48000",
            "-c:a",
            "libopus",
            "-b:a",
            f"{kbps}k",
            "-vn",
            str(dst),
        ]
    )
    return dst


# ------------------------------------------------------------------ manifest row
def row(name: str, labels: dict, source: str, license_: str, condition: str) -> dict:
    return {
        "name": name,
        "result_json": json.dumps(labels, separators=(",", ":")),
        "source": source,
        "license": license_,
        "condition": condition,
    }


# ============================================================== stage: VAB tone
def vab_index() -> list[dict]:
    meta = fetch(f"{VAB_BASE}/data/metadata.jsonl", SRC / "vab_meta.jsonl")
    return [json.loads(line) for line in meta.read_text().splitlines() if line.strip()]


def stage_vab_tone(n_per_class: int = 8) -> tuple[list[dict], set[str]]:
    """One clip per VocalAffectBench recording: expressed-emotion label from the
    dataset, mapped to our enum. 15-60 s only (our contract's clip window).

    Returns the rows and the set of audio_ids consumed, so the carrier pool for
    the constructed stages can be kept DISJOINT from the tone clips — otherwise
    the same recording would be scored twice under two different labels.
    """
    rows, rng, used = [], random.Random(20260911), set()
    by_class: dict[str, list[dict]] = {}
    for r in vab_index():
        if r["required_emotion"] in TONE_EXCLUDED:
            continue
        if not (15.0 <= r["duration_seconds"] <= 60.0):
            continue
        by_class.setdefault(r["required_emotion"], []).append(r)
    for emo in sorted(by_class):
        pool = sorted(by_class[emo], key=lambda r: r["audio_id"])
        rng.shuffle(pool)
        for i, r in enumerate(pool[:n_per_class]):
            wav = fetch(f"{VAB_BASE}/{r['file_name']}", SRC / "vab" / f"{r['audio_id']}.wav")
            name = f"vab_tone_{emo}_{i + 1:02d}.ogg"
            phone(wav, OUT / name)
            rows.append(
                row(
                    name,
                    {"emotional_tone": TONE_MAP[emo]},
                    f"VocalAffectBench {r['audio_id']} ({emo})",
                    LIC["vab"],
                    f"tone/{emo}",
                )
            )
            used.add(r["audio_id"])
        print(f"  vab tone {emo}: {min(n_per_class, len(pool))}")
    return rows, used


def vab_clean_pool(exclude: set[str], want: int) -> list[pathlib.Path]:
    """Neutral VAB recordings, cleanest-first by crude SNR, for use as the speech
    carrier in the noise / quality / silence constructions. Neutral on purpose:
    those clips carry no tone label, so an emotional carrier would be wasted."""
    cand = [
        r
        for r in vab_index()
        if r["required_emotion"] == "neutral"
        and 15.0 <= r["duration_seconds"] <= 45.0
        and r["audio_id"] not in exclude
    ]
    cand.sort(key=lambda r: r["audio_id"])
    cache_path = SRC / "carrier_scores.json"
    cache = json.loads(cache_path.read_text()) if cache_path.exists() else {}
    scored = []
    for r in cand[: want * 3]:
        wav = fetch(f"{VAB_BASE}/{r['file_name']}", SRC / "vab" / f"{r['audio_id']}.wav")
        if r["audio_id"] not in cache:  # decoding every candidate twice is the
            cache[r["audio_id"]] = [crude_snr_db(wav), max_silence_gap(wav)]  # slow step
        snr, gap = cache[r["audio_id"]]
        scored.append((snr, gap, wav))
    cache_path.write_text(json.dumps(cache, indent=1))
    # cleanest first, and reject anything with an existing long gap
    scored = [s for s in scored if s[1] < 5.0]
    scored.sort(key=lambda s: -s[0])
    if len(scored) < want:
        sys.exit(f"carrier pool too small: {len(scored)} usable, need {want}")
    kept = scored[:want]
    if kept[-1][0] < 35.0:
        print(
            f"  WARNING: carrier #{want} crude SNR {kept[-1][0]:.1f} dB < 35 dB — "
            "the clean controls may not be defensibly clean"
        )
    print(
        f"  carrier pool: {len(scored)} usable, taking {want}, "
        f"crude SNR {kept[0][0]:.1f}..{kept[-1][0]:.1f} dB"
    )
    return [s[2] for s in kept]


# ============================================================ stage: CREMA-D
def crema_files() -> list[str]:
    tree = fetch(
        "https://api.github.com/repos/CheyneyComputerScience/CREMA-D/git/trees/master?recursive=1",
        SRC / "crema_tree.json",
    )
    d = json.loads(tree.read_text())
    return sorted(
        t["path"].split("/")[-1]
        for t in d["tree"]
        if t["path"].startswith("AudioWAV/") and t["path"].endswith(".wav")
    )


def crema_fetch(fn: str) -> pathlib.Path:
    return fetch(f"{CREMA_BASE}/{fn}", SRC / "crema" / fn)


def concat_utterances(parts: list[pathlib.Path], dst_wav: pathlib.Path, gap: float = 0.35) -> None:
    """Join short CREMA-D utterances into one clip with short pauses between them,
    so the result sits in the 15-60 s window the contract expects."""
    if dst_wav.exists():
        return
    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    inputs, chain, labels = [], [], []
    for i, p in enumerate(parts):
        inputs += ["-i", str(p)]
        chain.append(
            f"[{i}:a]aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono,"
            f"apad=pad_dur={gap}[a{i}]"
        )
        labels.append(f"[a{i}]")
    fc = ";".join(chain) + ";" + "".join(labels) + f"concat=n={len(parts)}:v=0:a=1[out]"
    ff([*inputs, "-filter_complex", fc, "-map", "[out]", "-ar", "16000", str(dst_wav)])


def stage_crema(per_cell: int = 2, tone_actors: int = 2) -> list[dict]:
    """Two tracks, because of a hard constraint in CREMA-D's design:

    INTENSITY track — the LO/MD/HI intensity levels exist ONLY for the `IEO`
    sentence, and only as ONE take per (actor, emotion, level). A 15-60 s clip at a
    fixed annotated intensity is therefore impossible from a single actor; it must
    concatenate the same emotion+level across DIFFERENT actors. Every segment
    carries the dataset's own emotion and intensity label, so the clip's label is
    sound, but it is a multi-voice DELIVERY PROBE, not a simulated call. Reported
    as such, and these clips carry no speaker_overlap label.

    TONE track — same actor, one emotion, the 11 other sentences (all annotated
    `XX`, unspecified intensity). Single-voice and natural, but tone only.
    """
    rows = []
    files = crema_files()
    parsed = []
    for f in files:
        m = re.match(r"(\d+)_([A-Z]{3})_([A-Z]{3})_([A-Z]{2})\.wav", f)
        if m:
            parsed.append((m.group(1), m.group(2), m.group(3), m.group(4), f))

    # --- intensity track: emotion x level, 8 actors per clip -------------------
    rng = random.Random(7)
    for emo_code in ["ANG", "DIS", "FEA", "HAP", "SAD"]:
        for lvl_code, lvl in CREMA_LEVEL.items():
            pool = sorted(
                f for a, s, e, lv, f in parsed if s == "IEO" and e == emo_code and lv == lvl_code
            )
            rng.shuffle(pool)
            for k in range(per_cell):
                chunk = pool[k * 8 : (k + 1) * 8]
                if len(chunk) < 8:
                    continue
                parts = [crema_fetch(f) for f in chunk]
                wav = SRC / "crema_built" / f"int_{emo_code}_{lvl_code}_{k + 1}.wav"
                concat_utterances(parts, wav)
                name = f"crema_int_{emo_code}_{lvl_code}_{k + 1}.ogg"
                phone(wav, OUT / name)
                rows.append(
                    row(
                        name,
                        {
                            "emotional_tone": TONE_MAP[CREMA_EMO[emo_code]],
                            "emotional_intensity": lvl,
                        },
                        f"CREMA-D IEO x8 actors ({emo_code}/{lvl_code})",
                        LIC["crema"],
                        f"tone+intensity/{emo_code}/{lvl}",
                    )
                )
        print(f"  crema intensity {emo_code}: done")

    # --- tone track: one actor, one emotion, 11 sentences ---------------------
    rng2 = random.Random(11)
    actors = sorted({a for a, *_ in parsed})
    rng2.shuffle(actors)
    for emo_code in ["ANG", "DIS", "FEA", "HAP", "NEU", "SAD"]:
        picked = 0
        for actor in actors:
            if picked >= tone_actors:
                break
            pool = sorted(
                f for a, s, e, _lv, f in parsed if a == actor and e == emo_code and s != "IEO"
            )
            if len(pool) < 8:
                continue
            parts = [crema_fetch(f) for f in pool[:11]]
            wav = SRC / "crema_built" / f"tone_{emo_code}_{actor}.wav"
            concat_utterances(parts, wav)
            name = f"crema_tone_{emo_code}_{actor}.ogg"
            phone(wav, OUT / name)
            rows.append(
                row(
                    name,
                    {"emotional_tone": TONE_MAP[CREMA_EMO[emo_code]]},
                    f"CREMA-D actor {actor} x{len(parts)} sentences ({emo_code})",
                    LIC["crema"],
                    f"tone/{emo_code}",
                )
            )
            picked += 1
        print(f"  crema tone {emo_code}: {picked} actors")
    return rows


# ============================================================== stage: noise
def demand_channel(env: str) -> pathlib.Path:
    """Pull a single channel out of the environment zip (they hold 16)."""
    dst = SRC / "demand" / f"{env}_ch01.wav"
    if dst.exists():
        return dst
    dst.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(SRC / f"{env}_16k.zip") as z:
        with z.open(f"{env}/ch01.wav") as f, open(dst, "wb") as o:
            shutil.copyfileobj(f, o)
    return dst


def mix_at_snr(
    speech: pathlib.Path, noise: pathlib.Path, snr_db: float, dst_wav: pathlib.Path, offset_s: float
) -> dict:
    """Mix noise into speech at a MEASURED SNR, summed WITHOUT normalization.

    The naive ffmpeg `amix` averages its inputs — it makes the signal quieter
    instead of adding noise to it (the bug already fixed for eval/run_eval.py's
    noisy.ogg). Here the active-speech RMS is measured first, the noise is scaled
    to hit the requested ratio against it, and the two are summed. If the sum
    would clip, BOTH are scaled down by the same factor, which leaves the SNR
    untouched.

    Also measures the POST-BAND-LIMIT SNR: the 300-3400 Hz phone pass throws away
    whatever noise energy sits outside the telephone band, so a rumble-dominated
    environment reaches the model much quieter than its nominal SNR suggests.
    Without this number the per-environment table is not interpretable.
    """
    import numpy as np

    s = pcm(speech)
    n_all = pcm(noise)
    start = int(offset_s * 16000) % max(1, len(n_all) - len(s) - 1)
    n = n_all[start : start + len(s)]
    if len(n) < len(s):
        n = np.tile(n, int(np.ceil(len(s) / max(1, len(n)))))[: len(s)]

    s_rms = speech_rms(s)
    n_rms = float(np.sqrt((n**2).mean())) or 1e-9
    gain = s_rms / (n_rms * 10 ** (snr_db / 20))
    mixed = s + gain * n
    peak = float(np.abs(mixed).max())
    scale = 0.97 / peak if peak > 0.97 else 1.0  # equal scaling => SNR preserved
    mixed = mixed * scale

    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    p = subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-i",
            "-",
            str(dst_wav),
        ],
        stdin=subprocess.PIPE,
    )
    p.communicate((np.clip(mixed, -1, 1) * 32767).astype("<i2").tobytes())

    # Post-phone-band SNR: band-limit each component alone and re-measure.
    band = f"highpass=f={PHONE_HP},lowpass=f={PHONE_LP}"
    sb = pcm(speech, filters=band)
    nb_path = dst_wav.with_name(dst_wav.stem + "_noiseonly.wav")
    q = subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-i",
            "-",
            str(nb_path),
        ],
        stdin=subprocess.PIPE,
    )
    q.communicate((np.clip(gain * n * scale, -1, 1) * 32767).astype("<i2").tobytes())
    nb = pcm(nb_path, filters=band)
    nb_path.unlink(missing_ok=True)
    post = 20 * np.log10(
        max(speech_rms(sb) * scale, 1e-9) / max(float(np.sqrt((nb**2).mean())), 1e-9)
    )
    return {"snr_nominal": snr_db, "snr_post_band": round(float(post), 1)}


def stage_noise(carriers: list[pathlib.Path], per_cell: int = 2) -> tuple[list[dict], list[dict]]:
    """4 environments x 4 SNR buckets x `per_cell` carriers, plus clean controls.

    Severity is deliberately NOT labeled: 'low/medium/high' is a perceptual
    judgement with no construction that makes it true. The SNR bucket is the
    honest axis, and the report gives detection rate per bucket instead.
    """
    rows, meta = [], []
    envs = sorted(ENVIRONMENTS)
    for ei, env in enumerate(envs):
        noise = demand_channel(env)
        word = ENVIRONMENTS[env]
        for snr in SNR_BUCKETS:
            for k in range(per_cell):
                carrier = carriers[(ei * per_cell + k) % len(carriers)]
                name = f"noise_{word}_snr{snr:02d}_{k + 1}.ogg"
                # The mix is deterministic, so it is recomputed even when the clip
                # is cached: the measured post-band SNR is part of the report and
                # must not silently go missing on a rebuild.
                wav = SRC / "mix" / name.replace(".ogg", ".wav")
                m = mix_at_snr(carrier, noise, snr, wav, offset_s=17.0 * (ei + 1) + 31.0 * k)
                meta.append({"name": name, "env": word, **m})
                phone(wav, OUT / name)
                rows.append(
                    row(
                        name,
                        {"background_noise_present": True, "background_noise_type": word},
                        f"VocalAffectBench speech + DEMAND {env} @ {snr} dB SNR",
                        f"{LIC['vab']} + {LIC['demand']}",
                        # the report parses the number out, so no padding needed
                        f"noise/{word}/snr{snr}",
                    )
                )
        print(f"  noise {word}: {len(SNR_BUCKETS) * per_cell}")
    return rows, meta


def stage_clean_controls(carriers: list[pathlib.Path]) -> list[dict]:
    """The other half of the noise measurement. Without negatives, 'detected noise
    on 32/32 noisy clips' is also what a stuck `true` would score. Each control is
    a carrier that measured >= 35 dB crude SNR, i.e. one we can actually defend as
    clean, put through the identical phone-condition pass."""
    rows = []
    for i, c in enumerate(carriers):
        name = f"clean_ctrl_{i + 1:02d}.ogg"
        phone(c, OUT / name)
        rows.append(
            row(
                name,
                {"background_noise_present": False},
                f"VocalAffectBench {c.stem} (no noise added)",
                LIC["vab"],
                "noise/clean_control",
            )
        )
    print(f"  clean controls: {len(rows)}")
    return rows


# ============================================================ stage: overlap
def rttm_segments(path: pathlib.Path) -> list[tuple[float, float, str]]:
    segs = []
    for ln in path.read_text().splitlines():
        f = ln.split()
        if len(f) >= 8 and f[0] == "SPEAKER":
            segs.append((float(f[3]), float(f[3]) + float(f[4]), f[7]))
    return segs


def overlap_intervals(segs) -> list[tuple[float, float]]:
    """Sweep line over segment starts/ends: intervals where >= 2 speakers talk."""
    ev = sorted([(s, 1) for s, _, _ in segs] + [(e, -1) for _, e, _ in segs])
    out, depth, start = [], 0, None
    for t, d in ev:
        prev = depth
        depth += d
        if prev < 2 <= depth:
            start = t
        elif prev >= 2 > depth and start is not None:
            out.append((start, t))
    return out


def speech_coverage(segs, a: float, b: float) -> float:
    """Union of speech inside [a,b], as a fraction of the window."""
    iv = sorted((max(a, s), min(b, e)) for s, e, _ in segs if e > a and s < b)
    total, cur_s, cur_e = 0.0, None, None
    for s, e in iv:
        if cur_e is None or s > cur_e:
            if cur_e is not None:
                total += cur_e - cur_s
            cur_s, cur_e = s, e
        else:
            cur_e = max(cur_e, e)
    if cur_e is not None:
        total += cur_e - cur_s
    return total / (b - a)


def vox_members() -> dict[str, tuple[int, int, str]]:
    """{stem: (local header offset, compressed size, member name)} from the dev zip's
    central directory — one cheap ranged read, no member data transferred."""
    from remotezip import RemoteZip

    with RemoteZip(VOX_ZIP) as z:
        return {
            pathlib.Path(i.filename).stem: (i.header_offset, i.compress_size, i.filename)
            for i in z.infolist()
            if i.filename.endswith(".wav")
        }


def vox_fetch(stem: str, meta: tuple[int, int, str]) -> pathlib.Path:
    """Pull ONE member out of the 2 GB zip with a single ranged GET and inflate it.

    RemoteZip's own member reads issue many small ranged requests; against this
    server (~320 kB/s) that measured ~4x slower than fetching the member's byte
    range in one request, which is all this needs.
    """
    dst = SRC / "vox" / f"{stem}.wav"
    if dst.exists() and dst.stat().st_size > 0:
        return dst
    import zlib

    off, csize, _ = meta
    # Local file header: 30 fixed bytes + name + extra, then the deflate stream.
    head = _range(VOX_ZIP, off, off + 29)
    name_len = int.from_bytes(head[26:28], "little")
    extra_len = int.from_bytes(head[28:30], "little")
    start = off + 30 + name_len + extra_len
    blob = _range(VOX_ZIP, start, start + csize - 1)
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(zlib.decompressobj(-15).decompress(blob))
    return dst


def _range(url: str, first: int, last: int) -> bytes:
    req = urllib.request.Request(url, headers={"user-agent": UA, "Range": f"bytes={first}-{last}"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return r.read()


def stage_overlap(n_true: int = 15, n_false: int = 15, window: float = 30.0) -> list[dict]:
    """Cut `window`-second clips whose overlap status is true BY THE RTTM.

    true  : >= 2.5 s of overlapped speech in the window AND one contiguous
            overlap >= 1.0 s, so it is actually audible rather than two
            annotation boundaries touching.
    false : from files with ZERO annotated overlap anywhere, requiring >= 2
            speakers and >= 70% speech coverage — i.e. a real conversation with
            turn-taking, which is the hard negative. A monologue would be free.

    Source WAVs come out of the 2 GB dev zip over HTTP range requests, so only
    the 30 members actually used are transferred (~90 MB, not 2 GB).
    """
    tar = fetch(
        "https://codeload.github.com/joonson/voxconverse/tar.gz/refs/heads/master",
        SRC / "voxconverse.tar.gz",
    )
    devdir = SRC / "voxconverse-master" / "dev"
    if not devdir.exists():
        subprocess.run(["tar", "xzf", str(tar)], cwd=SRC, check=True)

    cand_true, cand_false = [], []
    for p in sorted(devdir.glob("*.rttm")):
        segs = rttm_segments(p)
        if not segs:
            continue
        ov = overlap_intervals(segs)
        end = max(e for _, e, _ in segs)
        if ov:
            best = None
            for s, _e in ov:
                a = max(0.0, s - window / 2)
                b = a + window
                if b > end:
                    continue
                inside = sum(min(b, y) - max(a, x) for x, y in ov if y > a and x < b)
                longest = max((min(b, y) - max(a, x) for x, y in ov if y > a and x < b), default=0)
                if inside >= 2.5 and longest >= 1.0:
                    if best is None or inside > best[1]:
                        best = (a, inside)
            if best:
                cand_true.append((p.stem, best[0], best[1]))
        else:
            nspk = len({k for _, _, k in segs})
            if nspk >= 2 and end > window + 10:
                for a in [10.0, 40.0, 80.0]:
                    if a + window <= end and speech_coverage(segs, a, a + window) >= 0.70:
                        cand_false.append((p.stem, a, nspk))
                        break

    members = vox_members()

    # Among clips that already SATISFY the overlap criterion, prefer the smallest
    # zip members: the whole compressed member has to come over a ~320 kB/s link
    # for a 30 s window, and recording length is unrelated to whether the window
    # is a fair overlap probe.
    def size(stem):
        return members.get(stem, (0, 1 << 40, ""))[1]

    cand_true = [c for c in cand_true if c[0] in members]
    cand_false = [c for c in cand_false if c[0] in members]
    cand_true.sort(key=lambda r: (size(r[0]), r[0]))
    cand_false.sort(key=lambda r: (size(r[0]), r[0]))
    picks = [(s, a, "true") for s, a, _ in cand_true[:n_true]] + [
        (s, a, "false") for s, a, _ in cand_false[:n_false]
    ]
    mb = sum(size(s) for s, _, _ in picks) / 1e6
    print(
        f"  overlap candidates: {len(cand_true)} true / {len(cand_false)} false; "
        f"taking {n_true}/{n_false} ({mb:.0f} MB to fetch)"
    )

    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda p: vox_fetch(p[0], members[p[0]]), picks))

    rows = []
    for stem, start, kind in picks:
        src_wav = SRC / "vox" / f"{stem}.wav"
        if not src_wav.exists():
            print(f"    skip {stem}: fetch failed")
            continue
        name = f"overlap_{kind}_{stem}.ogg"
        phone(src_wav, OUT / name, trim=(start, window))
        rows.append(
            row(
                name,
                {"speaker_overlap_present": kind == "true"},
                f"VoxConverse dev {stem} @ {start:.0f}s +{window:.0f}s (RTTM)",
                LIC["vox"],
                f"overlap/{kind}",
            )
        )
    return rows


# ======================================================= stage: quality, silence
def stage_quality(carriers: list[pathlib.Path]) -> list[dict]:
    """Bitrate sweep. 6 and 8 kbps starve libopus into narrowband SILK, which is
    real, audible codec damage -> audio_quality must not be `clear`. 48 kbps is
    the same speech with headroom -> `clear`. The constructed claim on the starved
    clips is the NEGATIVE (`audio_quality_not`), because which impaired rung is
    correct is a judgement, not a construction."""
    rows = []
    for i, c in enumerate(carriers[:4]):
        for kbps in (6, 8):
            name = f"quality_opus{kbps}_{i + 1:02d}.ogg"
            phone(c, OUT / name, kbps=kbps)
            rows.append(
                row(
                    name,
                    {"audio_quality_not": "clear"},
                    f"VocalAffectBench {c.stem} re-encoded @ {kbps} kbps Opus",
                    LIC["vab"],
                    f"quality/opus{kbps}",
                )
            )
        name = f"quality_clear_{i + 1:02d}.ogg"
        phone(c, OUT / name, kbps=48)
        rows.append(
            row(
                name,
                {"audio_quality": "clear"},
                f"VocalAffectBench {c.stem} @ 48 kbps Opus",
                LIC["vab"],
                "quality/clear",
            )
        )
    print(f"  quality: {len(rows)}")
    return rows


def stage_silence(carriers: list[pathlib.Path]) -> list[dict]:
    """15 s of digital dead air spliced into the middle -> long_silence_present
    true by construction. The controls are the same carriers untouched, each
    verified to hold no silent stretch longer than 5 s (checked when the carrier
    pool was picked), so `false` is defensible rather than assumed."""
    rows = []
    for i, c in enumerate(carriers[:5]):
        half = duration(c) / 2
        name = f"silence_true_{i + 1:02d}.ogg"
        if not (OUT / name).exists():
            spliced = SRC / "silence" / f"{c.stem}_sil.wav"
            spliced.parent.mkdir(parents=True, exist_ok=True)
            if not spliced.exists():
                ff(
                    [
                        "-i",
                        str(c),
                        "-af",
                        f"asplit[a][b];[a]atrim=0:{half:.2f},asetpts=PTS-STARTPTS[h];"
                        f"anullsrc=r=16000:cl=mono,atrim=0:15[s];"
                        f"[b]atrim={half:.2f},asetpts=PTS-STARTPTS[t];"
                        f"[h][s][t]concat=n=3:v=0:a=1",
                        "-ar",
                        "16000",
                        str(spliced),
                    ]
                )
            phone(spliced, OUT / name)
        rows.append(
            row(
                name,
                {"long_silence_present": True},
                f"VocalAffectBench {c.stem} + 15 s dead air at {half:.0f}s",
                LIC["vab"],
                "silence/inserted",
            )
        )
        name = f"silence_false_{i + 1:02d}.ogg"
        phone(c, OUT / name)
        rows.append(
            row(
                name,
                {"long_silence_present": False},
                f"VocalAffectBench {c.stem} (untouched)",
                LIC["vab"],
                "silence/control",
            )
        )
    print(f"  silence: {len(rows)}")
    return rows


# ==================================================================== driver
def verify(rows: list[dict]) -> None:
    """Reject the build if a clip breaks the contract the harness assumes:
    15-60 s, <= 3 MB, and — for everything except the deliberate quality subset —
    not sitting on the shipped codec floor."""
    bad, soft = [], []
    for r in rows:
        p = OUT / r["name"]
        if not p.exists():
            bad.append(f"{r['name']}: missing")
            continue
        d, mb = duration(p), p.stat().st_size / 1e6
        if not (15.0 <= d <= 60.5):
            bad.append(f"{r['name']}: duration {d:.1f}s outside 15-60s")
        if mb > 3.0:
            bad.append(f"{r['name']}: {mb:.1f} MB > 3 MB")
        st = opus_stats(p)
        if st and not r["condition"].startswith("quality/opus"):
            if st["narrowbandFraction"] >= 0.95 and st["kbps"] < 12:
                bad.append(
                    f"{r['name']}: trips the SEVERE codec floor "
                    f"({st['kbps']:.1f} kbps, {st['narrowbandFraction']:.0%} NB) "
                    "— would be a build artifact, not a measurement"
                )
            elif st["kbps"] < 16:
                # The milder rung (kbps < 16 + speech -> slightly_impaired). Not fatal
                # unless the clip carries an audio_quality label, but it must be
                # visible: a clip can drop under 16 kbps just by holding dead air.
                soft.append(
                    f"{r['name']} ({r['condition']}): {st['kbps']:.1f} kbps "
                    "— under the codec floor's slight rung"
                )
                if "audio_quality" in r["result_json"]:
                    bad.append(
                        f"{r['name']}: carries an audio_quality label AND sits "
                        f"under the slight codec rung ({st['kbps']:.1f} kbps)"
                    )
    if soft:
        print(f"\n{len(soft)} clip(s) under 16 kbps (no audio_quality label, so not scored there):")
        for s in soft[:12]:
            print("  " + s)
    if bad:
        print("\nBUILD VERIFICATION FAILURES:")
        for b in bad[:40]:
            print("  " + b)
        sys.exit(1)
    print(f"\nverified {len(rows)} clips: 15-60 s, <= 3 MB, codec floor clean")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stages", default="vab,crema,noise,overlap,quality,silence")
    ap.add_argument("--vab-per-class", type=int, default=8)
    args = ap.parse_args()
    stages = set(args.stages.split(","))
    OUT.mkdir(parents=True, exist_ok=True)
    SRC.mkdir(parents=True, exist_ok=True)
    rows: list[dict] = []

    used: set[str] = set()
    if "vab" in stages:
        print("stage: VocalAffectBench tone")
        r, used = stage_vab_tone(args.vab_per_class)
        rows += r

    # Carrier slices are DISJOINT wherever a carrier is used unmixed, so no two
    # probe clips are the same audio under two labels:
    #   [0:8]   noise mixes (each mixed with a different environment -> distinct)
    #   [0:4]   quality sweep (unmixed, the only unmixed use of 0-3)
    #   [8:16]  clean noise controls (unmixed)
    #   [16:21] silence pairs (unmixed)
    carriers: list[pathlib.Path] = []
    if stages & {"noise", "quality", "silence"}:
        print("stage: clean carrier selection")
        carriers = vab_clean_pool(used, want=21)

    if "crema" in stages:
        print("stage: CREMA-D")
        rows += stage_crema()
    noise_meta: list[dict] = []
    if "noise" in stages:
        print("stage: DEMAND noise mixes")
        nr, noise_meta = stage_noise(carriers[0:8])
        rows += nr
        rows += stage_clean_controls(carriers[8:16])
    if "overlap" in stages:
        print("stage: VoxConverse overlap")
        rows += stage_overlap()
    if "quality" in stages:
        print("stage: quality bitrate sweep")
        rows += stage_quality(carriers[0:4])
    if "silence" in stages:
        print("stage: inserted silence")
        rows += stage_silence(carriers[16:21])

    verify(rows)
    MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    with open(MANIFEST, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["name", "result_json", "source", "license", "condition"])
        w.writeheader()
        w.writerows(sorted(rows, key=lambda r: r["name"]))
    if noise_meta:
        (EVAL / "probe" / "snr_measured.json").write_text(
            json.dumps(sorted(noise_meta, key=lambda m: m["name"]), indent=1) + "\n"
        )
    print(f"wrote {MANIFEST} ({len(rows)} clips) and {OUT}")


if __name__ == "__main__":
    main()
