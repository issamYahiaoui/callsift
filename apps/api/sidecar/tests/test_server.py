"""Sidecar tests. Every acoustic assertion here is true BY CONSTRUCTION.

Run them in the image that ships, against the models that ship:

    docker build -t callsift-sidecar:test --target test apps/api/sidecar
    docker run --rm -v "$PWD/eval/data:/fixtures" callsift-sidecar:test

Fixtures come from eval/data (built by eval/run_eval.py's ffmpeg recipes from a
clip of your own: source.ogg, noisy.ogg, silence15.ogg, silence_only.ogg) or are
generated here. Anything missing SKIPS — the suite must be runnable without them.

What is asserted is only what the construction guarantees: white noise summed
onto a clip at a measured ~5 dB SNR MUST depress DNSMOS BAK relative to the same
clip without it; a clip made of dead air must not crash anything; non-audio bytes
must come back as a clean 4xx. No threshold in this file is a calibration — the
numbers the fusion rules use live in packages/core/src/calibration.json and must
be fitted on the probe set, not here.
"""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest
import server

FIXTURES = pathlib.Path(os.environ.get("SIDECAR_FIXTURES", "/fixtures"))


@pytest.fixture(scope="session")
def base_url():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()


def post(base_url: str, body: bytes, path: str = "/analyze"):
    req = urllib.request.Request(base_url + path, data=body, method="POST")
    req.add_header("Content-Type", "application/octet-stream")
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def fixture(name: str) -> pathlib.Path:
    p = FIXTURES / name
    if not p.exists():
        pytest.skip(f"fixture {name} not mounted at {FIXTURES}")
    return p


def analyze_file(base_url: str, name: str) -> dict:
    status, body = post(base_url, fixture(name).read_bytes())
    assert status == 200, body
    return body


# ---------------- the HTTP contract ----------------


def test_health_reports_every_model(base_url):
    with urllib.request.urlopen(base_url + "/health", timeout=30) as r:
        assert r.status == 200
        body = json.loads(r.read())
    assert body["ok"] is True
    assert body["models"]["dnsmos"] is True
    assert body["models"]["yamnet"] is True
    assert body["models"]["overlap"] is True, body.get("errors")


def test_non_audio_is_a_clean_4xx(base_url):
    status, body = post(base_url, b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\nnot audio at all\n" * 64)
    assert status == 415, body
    assert "not decodable audio" in body["error"]


def test_text_bytes_are_a_clean_4xx(base_url):
    status, body = post(base_url, b"name,result_json\nsample_a.ogg,{}\n" * 128)
    assert status == 415, body


def test_empty_body_is_400(base_url):
    status, body = post(base_url, b"")
    assert status == 400, body


def test_unknown_route_is_404(base_url):
    status, _ = post(base_url, b"x", path="/nope")
    assert status == 404


# ---------------- constructed acoustic truth ----------------


def test_noise_overlay_depresses_bak_far_below_the_clean_source(base_url):
    """eval/data/noisy.ogg is source.ogg + white noise summed at a measured ~5 dB SNR.

    The whole reason the sidecar exists: the audio LLM can report such a clip as
    clean. BAK is a background-intrusiveness score, so it MUST fall.
    """
    clean = analyze_file(base_url, "source.ogg")["dnsmos"]
    noisy = analyze_file(base_url, "noisy.ogg")["dnsmos"]
    assert noisy["bak"] < clean["bak"] - 0.5, (clean, noisy)
    assert noisy["bak"] < 3.0


def test_noise_overlay_is_named_by_yamnet_in_the_quiet_frames(base_url):
    """The quiet-frame reading exists to name the noise; on a white-noise overlay
    it must surface a noise class instead of Speech."""
    quiet = analyze_file(base_url, "noisy.ogg")["yamnet"]["quiet"]
    labels = {c["label"] for c in quiet}
    assert labels & {
        "White noise",
        "Pink noise",
        "Noise",
        "Static",
        "Hiss",
        "Environmental noise",
    }, quiet


def test_fifteen_seconds_of_inserted_dead_air_changes_nothing_structural(base_url):
    source = analyze_file(base_url, "source.ogg")
    body = analyze_file(base_url, "silence15.ogg")
    assert body["decode"]["durationSec"] >= source["decode"]["durationSec"] + 14
    assert body["dnsmos"]["windowsScored"] >= 1
    assert body["overlap"] is not None
    assert 0.0 <= body["overlap"]["fraction"] <= 1.0


def test_a_silence_only_clip_does_not_crash_and_hears_no_speakers(base_url):
    body = analyze_file(base_url, "silence_only.ogg")
    assert body["overlap"]["fraction"] == 0.0
    assert body["overlap"]["speechFraction"] < 0.05


def test_a_clip_shorter_than_one_dnsmos_window_still_scores(base_url, tmp_path):
    """DNSMOS's input width is a fixed 9.01 s; the reference implementation repeats
    short audio rather than zero-padding it, and so does dnsmos.py."""
    short = tmp_path / "short.ogg"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=220:duration=3",
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            str(short),
        ],
        check=True,
    )
    status, body = post(base_url, short.read_bytes())
    assert status == 200, body
    # The repeat is an artefact of the MODEL's fixed input width; the reported
    # duration must still be the real one (3 s doubled to 12 s yields 3 hops).
    assert body["decode"]["durationSec"] < 4
    assert body["dnsmos"]["windowsScored"] >= 1
    assert 1.0 <= body["dnsmos"]["bak"] <= 5.0


def test_every_response_reports_measured_cpu(base_url, tmp_path):
    tone = tmp_path / "tone.ogg"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=12",
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            str(tone),
        ],
        check=True,
    )
    status, body = post(base_url, tone.read_bytes())
    assert status == 200
    assert body["cpuMs"] > 0 and body["wallMs"] > 0
    assert body["schema"] == server.SCHEMA_VERSION
    # Cost is billed per vCPU-second, so cpuMs is the number the Worker prices.
    assert body["cpuMs"] < 120_000


def test_dnsmos_never_scores_more_than_eight_windows(base_url, tmp_path):
    """The CPU bound that keeps $/audio-min flat on long calls."""
    long = tmp_path / "long.ogg"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=330:duration=120",
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            str(long),
        ],
        check=True,
    )
    status, body = post(base_url, long.read_bytes())  # 120 s -> ~112 hops available
    assert status == 200, body
    assert body["dnsmos"]["windowsScored"] <= 8
    assert body["dnsmos"]["windowsAvailable"] > 8
    assert len(body["dnsmos"]["windows"]) == body["dnsmos"]["windowsScored"]
