"""Probe-evaluation scores as OpenTelemetry `gen_ai.evaluation.result` events.

Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set, the same switch the Worker uses. With
it, `run_eval.py --probe` (and `--rerender`, which spends nothing) sends one event per
field and per variant (fused, audio engine alone, text vote alone) to the collector,
each carrying the commit the run was measured at, so Grafana shows accuracy per
commit beside latency and cost. `make obs-eval` does this for the committed results.

Building the events is plain Python; only `publish` needs the OpenTelemetry SDK
(eval/requirements-otel.txt), imported when an endpoint is set.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

EVENT_NAME = "gen_ai.evaluation.result"
SERVICE_NAME = "callsift-eval"
SCOPE_NAME = "callsift.eval"
ALL_FIELDS = "all_fields"
VARIANTS = ("fused", "audio_only", "text_vote")

Row = Mapping[str, Any]
Event = dict[str, str | int | float]


def endpoint_from_env() -> str | None:
    """The OTLP/HTTP base URL, or None when telemetry is off."""
    value = os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
    return value.rstrip("/") or None


def _scores(row: Row, variant: str) -> Mapping[str, Any]:
    if variant == "fused":
        return row.get("score") or {}
    return (row.get("score_engines") or {}).get(variant) or {}


def field_tallies(rows: Iterable[Row], variant: str) -> dict[str, tuple[int, int]]:
    """(correct, labelled) per field for one variant, over the rows that were scored."""
    tallies: dict[str, tuple[int, int]] = {}
    for row in rows:
        if row.get("score") is None:
            continue
        for field, verdict in _scores(row, variant).items():
            correct, labelled = tallies.get(field, (0, 0))
            tallies[field] = (correct + (verdict is True), labelled + 1)
    return dict(sorted(tallies.items()))


def run_commit(rows: Iterable[Row]) -> str | None:
    """The commit every row was measured at, or None when unrecorded or mixed."""
    commits = {row.get("commit") for row in rows}
    if len(commits) != 1:
        return None
    (commit,) = commits
    return commit or None


def _event(name: str, variant: str, correct: int, labelled: int, commit: str | None) -> Event:
    event: Event = {
        "gen_ai.evaluation.name": name,
        "gen_ai.evaluation.score.value": correct / labelled,
        "callsift.eval.variant": variant,
        "callsift.eval.correct": correct,
        "callsift.eval.labelled": labelled,
    }
    if commit:
        event["vcs.ref.head.revision"] = commit
    return event


def evaluation_events(rows: Sequence[Row]) -> list[Event]:
    """One event per labelled field and variant, plus an all-fields total per variant."""
    commit = run_commit(rows)
    events: list[Event] = []
    for variant in VARIANTS:
        tallies = field_tallies(rows, variant)
        for field, (correct, labelled) in tallies.items():
            events.append(_event(f"probe.{field}", variant, correct, labelled, commit))
        correct = sum(c for c, _ in tallies.values())
        labelled = sum(n for _, n in tallies.values())
        if labelled:
            events.append(_event(f"probe.{ALL_FIELDS}", variant, correct, labelled, commit))
    return events


def publish(rows: Sequence[Row], endpoint: str | None = None, exporter: Any = None) -> int:
    """Send the events over OTLP/HTTP; returns how many were sent (0 when off).

    `exporter` replaces the OTLP exporter in tests."""
    endpoint = endpoint or endpoint_from_env()
    if not endpoint and exporter is None:
        return 0
    try:
        from opentelemetry.logs import SeverityNumber
        from opentelemetry.sdk.logs import LoggerProvider
        from opentelemetry.sdk.logs.export import SimpleLogRecordProcessor
        from opentelemetry.sdk.resources import Resource
    except ImportError as e:  # the harness itself is stdlib only
        raise SystemExit(
            "OTEL_EXPORTER_OTLP_ENDPOINT is set but the OpenTelemetry SDK is not installed; "
            "run `make obs-eval` or install eval/requirements-otel.txt"
        ) from e
    if exporter is None:
        from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter

        exporter = OTLPLogExporter(endpoint=f"{endpoint}/v1/logs")

    provider = LoggerProvider(resource=Resource.create({"service.name": SERVICE_NAME}))
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    logger = provider.get_logger(SCOPE_NAME)
    events = evaluation_events(rows)
    for attributes in events:
        logger.emit(
            event_name=EVENT_NAME,
            severity_number=SeverityNumber.INFO,
            attributes=attributes,
        )
    provider.shutdown()
    return len(events)
