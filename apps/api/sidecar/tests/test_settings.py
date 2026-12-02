"""Settings: every env var the sidecar has ever read, under its historical name."""

from __future__ import annotations

import pathlib

import pytest
from callsift_sidecar.settings import Settings
from pydantic import ValidationError

ENV_VARS = (
    "SIDECAR_MODELS",
    "PORT",
    "SIDECAR_MAX_BODY",
    "SIDECAR_MAX_SEC",
    "SIDECAR_SER_MAX_SEC",
    "SIDECAR_SER",
    "SIDECAR_THREADS",
    "SIDECAR_ORT_ARENA",
)


@pytest.fixture
def clean_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    for name in ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def test_defaults_match_the_deployed_shape(clean_env: pytest.MonkeyPatch):
    s = Settings()
    assert s.models_dir == pathlib.Path("/models")
    assert s.port == 8080
    assert s.max_body_bytes == 100 * 1024 * 1024
    assert s.max_analyze_sec == 900.0
    assert s.ser_max_sec == 120.0
    assert s.ser_enabled is False
    assert s.threads == 2
    assert s.ort_arena is False


def test_every_env_var_is_read(clean_env: pytest.MonkeyPatch):
    clean_env.setenv("SIDECAR_MODELS", "/opt/m")
    clean_env.setenv("PORT", "9090")
    clean_env.setenv("SIDECAR_MAX_BODY", "2048")
    clean_env.setenv("SIDECAR_MAX_SEC", "60.5")
    clean_env.setenv("SIDECAR_SER_MAX_SEC", "30")
    clean_env.setenv("SIDECAR_SER", "1")
    clean_env.setenv("SIDECAR_THREADS", "4")
    clean_env.setenv("SIDECAR_ORT_ARENA", "1")
    s = Settings()
    assert s.models_dir == pathlib.Path("/opt/m")
    assert s.port == 9090
    assert s.max_body_bytes == 2048
    assert s.max_analyze_sec == 60.5
    assert s.ser_max_sec == 30.0
    assert s.ser_enabled is True
    assert s.threads == 4
    assert s.ort_arena is True


@pytest.mark.parametrize("flag", ["0", "false"])
def test_switches_stay_off_for_falsy_values(clean_env: pytest.MonkeyPatch, flag: str):
    clean_env.setenv("SIDECAR_SER", flag)
    clean_env.setenv("SIDECAR_ORT_ARENA", flag)
    s = Settings()
    assert s.ser_enabled is False
    assert s.ort_arena is False


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("PORT", "eighty"),
        ("PORT", "70000"),
        ("SIDECAR_MAX_BODY", "0"),
        ("SIDECAR_MAX_SEC", "-1"),
        ("SIDECAR_THREADS", "0"),
        ("SIDECAR_SER", "maybe"),
    ],
)
def test_malformed_values_fail_start_up(clean_env: pytest.MonkeyPatch, name: str, value: str):
    clean_env.setenv(name, value)
    with pytest.raises(ValidationError):
        Settings()


def test_fields_can_be_set_by_name_in_code(clean_env: pytest.MonkeyPatch):
    assert Settings(max_body_bytes=10, threads=1).max_body_bytes == 10
