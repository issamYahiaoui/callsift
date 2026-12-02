"""The wire format against the Zod schema in packages/core/src/sidecar.ts."""

from __future__ import annotations

from typing import Any

from callsift_sidecar.schemas import DecodeFacts, Ser, SidecarSignals, Yamnet

DECODE: dict[str, Any] = {
    "durationSec": 3.0,
    "sampleRate": 16000,
    "samples": 48000,
    "sourceSampleRate": 48000,
    "sourceChannels": 1,
    "sourceCodec": "opus",
    "sourceFormat": "ogg",
}


def test_nullable_blocks_are_present_as_null_and_optional_fields_are_omitted():
    body = SidecarSignals(decode=DecodeFacts.model_validate(DECODE), truncated=False).model_dump(
        mode="json"
    )
    assert body == {
        "schema": 1,
        "decode": DECODE,
        "truncated": False,
        "dnsmos": None,
        "yamnet": None,
        "overlap": None,
        "ser": None,
        "cpuMs": 0,
        "wallMs": 0,
    }


def test_set_optional_fields_serialize_camel_case():
    out = SidecarSignals(decode=DecodeFacts.model_validate(DECODE), truncated=True)
    out.dnsmos_error = "not loaded"
    out.stage_cpu_ms = {"decode": 3}
    body = out.model_dump(mode="json")
    assert body["dnsmosError"] == "not loaded"
    assert body["stageCpuMs"] == {"decode": 3}
    assert "serError" not in body


def test_nested_optionals_follow_the_same_rule():
    yam = Yamnet.model_validate({"frames": 0, "quietFrames": 0, "top": [], "quiet": []})
    assert "note" not in yam.model_dump()
    ser = Ser.model_validate({"arousal": None, "valence": 0.5, "dominance": 0.4, "cpuMs": 7})
    assert ser.model_dump() == {"arousal": None, "valence": 0.5, "dominance": 0.4, "cpuMs": 7}
