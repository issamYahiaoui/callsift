"""The sidecar's wire format, as Pydantic models.

These mirror `SidecarSignalsSchema` in packages/core/src/sidecar.ts field for
field: the Worker validates every response against that Zod schema, so a rename
here is a breaking change there. Python attributes are snake_case; the JSON is
camelCase via the alias generator.

Two kinds of "absent" matter to Zod and must not be confused:
  - a block that is `.nullable()` (dnsmos, yamnet, overlap, ser) is ALWAYS
    present and may be `null`;
  - a field that is `.optional()` (the *Error strings, yamnet.note, ser.raw,
    stageCpuMs) is OMITTED when unset — Zod rejects `null` for those.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

SCHEMA_VERSION = 1


def _is_none(value: Any) -> bool:
    return value is None


def _omitted_when_none() -> Any:
    """An `.optional()` field on the Zod side: left out of the JSON when None."""
    return Field(default=None, exclude_if=_is_none)


class Wire(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        validate_by_name=True,
        validate_by_alias=True,
        serialize_by_alias=True,
        extra="forbid",
    )


class ErrorBody(Wire):
    error: str


class DecodeFacts(Wire):
    duration_sec: float
    sample_rate: int
    samples: int
    source_sample_rate: int
    source_channels: int
    source_codec: str
    source_format: str


class DnsmosWindow(Wire):
    t_sec: float
    sig: float
    bak: float
    ovrl: float


class Dnsmos(Wire):
    """ITU-T P.835 dimensions: speech quality, background intrusiveness, overall."""

    sig: float
    bak: float
    ovrl: float
    bak_min: float
    ovrl_min: float
    windows_scored: int
    windows_available: int
    windows: list[DnsmosWindow]


class ClassScore(Wire):
    label: str
    score: float


class Yamnet(Wire):
    frames: int
    quiet_frames: int
    top: list[ClassScore]
    quiet: list[ClassScore]
    note: str | None = _omitted_when_none()


class Overlap(Wire):
    fraction: float
    seconds: float
    speech_fraction: float
    frames: int
    frame_sec: float
    chunks: int


class Ser(Wire):
    """Stage 2, report-only: dimensional affect. NEVER a fusion input."""

    arousal: float | None
    valence: float | None
    dominance: float | None
    raw: dict[str, float] | None = _omitted_when_none()
    cpu_ms: int


class SidecarSignals(Wire):
    # `schema` would shadow a (deprecated) BaseModel attribute, hence the rename.
    schema_version: int = Field(default=SCHEMA_VERSION, alias="schema")
    decode: DecodeFacts
    truncated: bool
    dnsmos: Dnsmos | None = None
    yamnet: Yamnet | None = None
    overlap: Overlap | None = None
    ser: Ser | None = None
    cpu_ms: int = 0
    wall_ms: int = 0
    stage_cpu_ms: dict[str, int] | None = _omitted_when_none()
    dnsmos_error: str | None = _omitted_when_none()
    yamnet_error: str | None = _omitted_when_none()
    overlap_error: str | None = _omitted_when_none()
    ser_error: str | None = _omitted_when_none()


class HealthModels(Wire):
    dnsmos: bool
    yamnet: bool
    overlap: bool
    ser: bool


class Health(Wire):
    ok: bool
    schema_version: int = Field(default=SCHEMA_VERSION, alias="schema")
    models: HealthModels
    errors: dict[str, str]
    max_analyze_sec: float
