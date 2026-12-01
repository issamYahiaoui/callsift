"""Every environment variable the sidecar reads, parsed and validated in one place.

The env var NAMES are the deployment contract (the Dockerfile, wrangler.jsonc and
the tests set them), so each field keeps its historical name as its alias.
A malformed value fails start-up loudly instead of silently becoming a default.
"""

from __future__ import annotations

import pathlib

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        frozen=True,
        extra="ignore",
        # Construct by field name in tests, by env var name in production.
        validate_by_name=True,
        validate_by_alias=True,
    )

    models_dir: pathlib.Path = Field(
        default=pathlib.Path("/models"), validation_alias="SIDECAR_MODELS"
    )
    port: int = Field(default=8080, ge=1, le=65535, validation_alias="PORT")
    # Matches the app's per-file upload cap (README: <=100 MB/file).
    max_body_bytes: int = Field(
        default=100 * 1024 * 1024, gt=0, validation_alias="SIDECAR_MAX_BODY"
    )
    # Analysis window. Longer clips are truncated (and say so) rather than risking the
    # container's memory ceiling; DNSMOS still samples across the WHOLE decoded span.
    max_analyze_sec: float = Field(default=900.0, gt=0, validation_alias="SIDECAR_MAX_SEC")
    # Odyssey-WavLM is ~0.3 B params; anything longer is a cost accident, not a call.
    ser_max_sec: float = Field(default=120.0, gt=0, validation_alias="SIDECAR_SER_MAX_SEC")
    ser_enabled: bool = Field(default=False, validation_alias="SIDECAR_SER")
    # Bounded threads: a Container instance is a fraction of a vCPU, and ORT's
    # default (one thread per core of the HOST) oversubscribes it badly.
    threads: int = Field(default=2, ge=1, validation_alias="SIDECAR_THREADS")
    # Off by default; see engine._session for the measurement behind that.
    ort_arena: bool = Field(default=False, validation_alias="SIDECAR_ORT_ARENA")
