"""Sidecar tests. Every acoustic assertion here is true BY CONSTRUCTION.

Run them in the image that ships, against the models that ship:

    docker build -t callsift-sidecar:test --target test apps/api/sidecar
    docker run --rm -v "$PWD/eval/data:/fixtures" callsift-sidecar:test

or, without the models (the model-dependent tests skip), from apps/api/sidecar:

    uv sync && uv run pytest -q

Fixtures come from eval/data (built by eval/run_eval.py's ffmpeg recipes from a
clip of your own: source.ogg, noisy.ogg, silence15.ogg, silence_only.ogg) or are
generated here. Anything missing SKIPS — the suite must be runnable without them,
and without the model files.

What is asserted is only what the construction guarantees: white noise summed
onto a clip at a measured ~5 dB SNR MUST depress DNSMOS BAK relative to the same
clip without it; a clip made of dead air must not crash anything; non-audio bytes
must come back as a clean 4xx. No threshold in this file is a calibration — the
numbers the fusion rules use live in packages/core/src/calibration.json and must
be fitted on the probe set, not here.
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
from collections.abc import Iterator
from typing import Any

import pytest
from callsift_sidecar import server
from callsift_sidecar.settings import Settings
from fastapi.testclient import TestClient

FIXTURES = pathlib.Path(os.environ.get("SIDECAR_FIXTURES", "/fixtures"))
MODEL_FILES = (
    "sig_bak_ovr.onnx",
    "yamnet.onnx",
    "yamnet_class_map.csv",
    "pyannote-segmentation-3.0.onnx",
)

needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe not on PATH",
)


@pytest.fixture(scope="session")
def models_present() -> None:
    root = Settings().models_dir
    missing = [f for f in MODEL_FILES if not (root / f).exists()]
    if missing:
        pytest.skip(f"models not present in {root}: {missing}")


@pytest.fixture(scope="session")
def client() -> Iterator[TestClient]:
    """The app as configured by the environment; `with` runs the start-up model load."""
    with TestClient(server.create_app(Settings())) as c:
        yield c


@pytest.fixture(scope="session")
def model_client(models_present: None, client: TestClient) -> TestClient:
    return client


@pytest.fixture
def bare_client(tmp_path: pathlib.Path) -> Iterator[TestClient]:
    """An app pointed at an empty model dir, with a 1 KiB body cap: no model loads."""
    cfg = Settings(models_dir=tmp_path, max_body_bytes=1024)
    with TestClient(server.create_app(cfg)) as c:
        yield c


def post(client: TestClient, body: Any, path: str = "/analyze") -> tuple[int, Any]:
    r = client.post(path, content=body, headers={"Content-Type": "application/octet-stream"})
    return r.status_code, (r.json() if r.content else {})


def fixture(name: str) -> pathlib.Path:
    p = FIXTURES / name
    if not p.exists():
        pytest.skip(f"fixture {name} not mounted at {FIXTURES}")
    return p


def analyze_file(client: TestClient, name: str) -> Any:
    status, body = post(client, fixture(name).read_bytes())
    assert status == 200, body
    return body


def tone(path: pathlib.Path, source: str) -> bytes:
    """Opus bytes from an ffmpeg lavfi source such as `sine=frequency=220:duration=3`."""
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            source,
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            str(path),
        ],
        check=True,
    )
    return path.read_bytes()


# ---------------- the HTTP contract ----------------


def test_health_reports_every_model(model_client: TestClient):
    r = model_client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["models"]["dnsmos"] is True
    assert body["models"]["yamnet"] is True
    assert body["models"]["overlap"] is True, body.get("errors")


@needs_ffmpeg
def test_non_audio_is_a_clean_4xx(client: TestClient):
    status, body = post(client, b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\nnot audio at all\n" * 64)
    assert status == 415, body
    assert "not decodable audio" in body["error"]


@needs_ffmpeg
def test_text_bytes_are_a_clean_4xx(client: TestClient):
    status, body = post(client, b"name,result_json\nsample_a.ogg,{}\n" * 128)
    assert status == 415, body


def test_empty_body_is_400(client: TestClient):
    status, body = post(client, b"")
    assert status == 400, body
    assert body == {"error": "empty request body"}


def test_unknown_route_is_404(client: TestClient):
    status, _ = post(client, b"x", path="/nope")
    assert status == 404


# ---------------- the HTTP contract, no models needed ----------------


@pytest.mark.parametrize(
    ("method", "path"), [("GET", "/nope"), ("GET", "/analyze"), ("POST", "/health")]
)
def test_unknown_route_or_method_is_a_json_404(bare_client: TestClient, method: str, path: str):
    r = bare_client.request(method, path)
    assert r.status_code == 404
    assert r.json() == {"error": "not found"}


def test_declared_body_over_the_cap_is_413(bare_client: TestClient):
    status, body = post(bare_client, b"\0" * 1025)
    assert status == 413, body
    assert body == {"error": "body larger than 1024 bytes"}


def test_chunked_body_over_the_cap_is_413(bare_client: TestClient):
    def chunks() -> Iterator[bytes]:
        for _ in range(4):
            yield b"\0" * 512

    status, body = post(bare_client, chunks())
    assert status == 413, body


@needs_ffmpeg
def test_chunked_body_under_the_cap_is_read(bare_client: TestClient):
    def chunks() -> Iterator[bytes]:
        yield b"not "
        yield b"audio"

    status, body = post(bare_client, chunks())
    assert status == 415, body


def test_health_without_models_degrades_instead_of_failing(bare_client: TestClient):
    r = bare_client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert body["schema"] == server.SCHEMA_VERSION
    assert body["models"] == {"dnsmos": False, "yamnet": False, "overlap": False, "ser": False}
    assert set(body["errors"]) == {"dnsmos", "yamnet", "yamnet_classes", "osd"}
    assert body["maxAnalyzeSec"] == 900


@needs_ffmpeg
def test_analyze_without_models_returns_null_blocks_and_reasons(tmp_path: pathlib.Path):
    """The wire shape packages/core/src/sidecar.ts validates: nullable blocks are
    present as null, optional *Error strings appear only when there is an error."""
    cfg = Settings(models_dir=tmp_path)
    with TestClient(server.create_app(cfg)) as c:
        status, body = post(c, tone(tmp_path / "t.ogg", "sine=frequency=220:duration=2"))
    assert status == 200, body
    for block in ("dnsmos", "yamnet", "overlap", "ser"):
        assert block in body and body[block] is None
    assert {"dnsmosError", "yamnetError", "overlapError"} <= set(body)
    assert "serError" not in body
    assert body["schema"] == server.SCHEMA_VERSION
    assert body["truncated"] is False
    assert set(body["decode"]) == {
        "durationSec",
        "sampleRate",
        "samples",
        "sourceSampleRate",
        "sourceChannels",
        "sourceCodec",
        "sourceFormat",
    }
    assert set(body["stageCpuMs"]) == {"decode", "dnsmos", "yamnet", "overlap", "ser"}


@needs_ffmpeg
def test_ser_requested_while_disabled_says_so(tmp_path: pathlib.Path):
    with TestClient(server.create_app(Settings(models_dir=tmp_path))) as c:
        r = c.post("/analyze?ser=1", content=tone(tmp_path / "t.ogg", "sine=duration=2"))
    assert r.status_code == 200, r.text
    assert r.json()["ser"] is None
    assert r.json()["serError"] == "disabled (SIDECAR_SER != 1)"


# ---------------- constructed acoustic truth ----------------


def test_noise_overlay_depresses_bak_far_below_the_clean_source(model_client: TestClient):
    """eval/data/noisy.ogg is source.ogg + white noise summed at a measured ~5 dB SNR.

    The whole reason the sidecar exists: the audio LLM can report such a clip as
    clean. BAK is a background-intrusiveness score, so it MUST fall.
    """
    clean = analyze_file(model_client, "source.ogg")["dnsmos"]
    noisy = analyze_file(model_client, "noisy.ogg")["dnsmos"]
    assert noisy["bak"] < clean["bak"] - 0.5, (clean, noisy)
    assert noisy["bak"] < 3.0


def test_noise_overlay_is_named_by_yamnet_in_the_quiet_frames(model_client: TestClient):
    """The quiet-frame reading exists to name the noise; on a white-noise overlay
    it must surface a noise class instead of Speech."""
    quiet = analyze_file(model_client, "noisy.ogg")["yamnet"]["quiet"]
    labels = {c["label"] for c in quiet}
    assert labels & {
        "White noise",
        "Pink noise",
        "Noise",
        "Static",
        "Hiss",
        "Environmental noise",
    }, quiet


def test_fifteen_seconds_of_inserted_dead_air_changes_nothing_structural(
    model_client: TestClient,
):
    source = analyze_file(model_client, "source.ogg")
    body = analyze_file(model_client, "silence15.ogg")
    assert body["decode"]["durationSec"] >= source["decode"]["durationSec"] + 14
    assert body["dnsmos"]["windowsScored"] >= 1
    assert body["overlap"] is not None
    assert 0.0 <= body["overlap"]["fraction"] <= 1.0


def test_a_silence_only_clip_does_not_crash_and_hears_no_speakers(model_client: TestClient):
    body = analyze_file(model_client, "silence_only.ogg")
    assert body["overlap"]["fraction"] == 0.0
    assert body["overlap"]["speechFraction"] < 0.05


@needs_ffmpeg
def test_a_clip_shorter_than_one_dnsmos_window_still_scores(
    model_client: TestClient, tmp_path: pathlib.Path
):
    """DNSMOS's input width is a fixed 9.01 s; the reference implementation repeats
    short audio rather than zero-padding it, and so does dnsmos.py."""
    status, body = post(model_client, tone(tmp_path / "short.ogg", "sine=frequency=220:duration=3"))
    assert status == 200, body
    # The repeat is an artefact of the MODEL's fixed input width; the reported
    # duration must still be the real one (3 s doubled to 12 s yields 3 hops).
    assert body["decode"]["durationSec"] < 4
    assert body["dnsmos"]["windowsScored"] >= 1
    assert 1.0 <= body["dnsmos"]["bak"] <= 5.0


@needs_ffmpeg
def test_every_response_reports_measured_cpu(model_client: TestClient, tmp_path: pathlib.Path):
    status, body = post(model_client, tone(tmp_path / "tone.ogg", "sine=frequency=440:duration=12"))
    assert status == 200
    assert body["cpuMs"] > 0 and body["wallMs"] > 0
    assert body["schema"] == server.SCHEMA_VERSION
    # Cost is billed per vCPU-second, so cpuMs is the number the Worker prices.
    assert body["cpuMs"] < 120_000


@needs_ffmpeg
def test_dnsmos_never_scores_more_than_eight_windows(
    model_client: TestClient, tmp_path: pathlib.Path
):
    """The CPU bound that keeps $/audio-min flat on long calls."""
    long = tone(tmp_path / "long.ogg", "sine=frequency=330:duration=120")
    status, body = post(model_client, long)  # 120 s -> ~112 hops available
    assert status == 200, body
    assert body["dnsmos"]["windowsScored"] <= 8
    assert body["dnsmos"]["windowsAvailable"] > 8
    assert len(body["dnsmos"]["windows"]) == body["dnsmos"]["windowsScored"]
