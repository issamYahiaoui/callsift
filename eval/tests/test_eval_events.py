"""gen_ai.evaluation.result events from probe results.

The event building is stdlib only and always runs. The two export tests need the
OpenTelemetry SDK (eval/requirements-otel.txt); CI installs it in a separate step.
"""

import http.server
import os
import pathlib
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

import eval_events  # noqa: E402

try:
    from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter

    HAVE_SDK = True
except ImportError:
    HAVE_SDK = False

COMMIT = "0123456789abcdef0123456789abcdef01234567"


def row(score, audio=None, text=None, commit=COMMIT):
    return {
        "commit": commit,
        "score": score,
        "score_engines": {"audio_only": audio or {}, "text_vote": text or {}},
    }


ROWS = [
    row({"emotional_tone": True, "long_silence_present": True}, {"emotional_tone": False}),
    row({"emotional_tone": False}, {"emotional_tone": True}, {"emotional_tone": True}),
    row(None),  # a failed clip is not scored
]


def by_name(events, variant):
    return {e["gen_ai.evaluation.name"]: e for e in events if e["callsift.eval.variant"] == variant}


class EventsTest(unittest.TestCase):
    def test_one_event_per_field_and_variant_with_a_total(self) -> None:
        events = eval_events.evaluation_events(ROWS)
        fused = by_name(events, "fused")
        self.assertEqual(
            set(fused), {"probe.emotional_tone", "probe.long_silence_present", "probe.all_fields"}
        )
        tone = fused["probe.emotional_tone"]
        self.assertEqual(tone["gen_ai.evaluation.score.value"], 0.5)
        self.assertEqual((tone["callsift.eval.correct"], tone["callsift.eval.labelled"]), (1, 2))
        total = fused["probe.all_fields"]
        self.assertEqual((total["callsift.eval.correct"], total["callsift.eval.labelled"]), (2, 3))

    def test_ablations_are_scored_from_the_same_rows(self) -> None:
        events = eval_events.evaluation_events(ROWS)
        audio = by_name(events, "audio_only")["probe.emotional_tone"]
        self.assertEqual(audio["gen_ai.evaluation.score.value"], 0.5)
        text = by_name(events, "text_vote")["probe.emotional_tone"]
        self.assertEqual(text["gen_ai.evaluation.score.value"], 1.0)

    def test_every_event_carries_the_commit_of_the_run(self) -> None:
        events = eval_events.evaluation_events(ROWS)
        self.assertTrue(events)
        self.assertTrue(all(e["vcs.ref.head.revision"] == COMMIT for e in events))

    def test_unrecorded_or_mixed_commits_are_left_out(self) -> None:
        for rows in (
            [row({"a": True}, commit=None)],
            [row({"a": True}), row({"a": True}, commit="b")],
        ):
            events = eval_events.evaluation_events(rows)
            self.assertTrue(all("vcs.ref.head.revision" not in e for e in events))

    def test_nothing_is_sent_without_an_endpoint(self) -> None:
        with mock.patch.dict(os.environ, {"OTEL_EXPORTER_OTLP_ENDPOINT": ""}):
            self.assertIsNone(eval_events.endpoint_from_env())
            self.assertEqual(eval_events.publish(ROWS), 0)


class _Collector(http.server.BaseHTTPRequestHandler):
    received: list[tuple[str, str, bytes]] = []

    def do_POST(self) -> None:  # noqa: N802 - the http.server hook name
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        _Collector.received.append((self.path, self.headers.get("content-type", ""), body))
        self.send_response(200)
        self.end_headers()

    def log_message(self, *args) -> None:
        pass


@unittest.skipUnless(HAVE_SDK, "needs eval/requirements-otel.txt")
class PublishTest(unittest.TestCase):
    def test_records_are_named_events_with_the_semconv_attributes(self) -> None:
        exporter = InMemoryLogRecordExporter()
        sent = eval_events.publish(ROWS, exporter=exporter)
        records = exporter.get_finished_logs()
        self.assertEqual(sent, len(records))
        self.assertEqual(sent, len(eval_events.evaluation_events(ROWS)))
        first = records[0]
        self.assertEqual(first.log_record.event_name, eval_events.EVENT_NAME)
        self.assertEqual(first.resource.attributes["service.name"], eval_events.SERVICE_NAME)
        attrs = dict(first.log_record.attributes or {})
        self.assertIn("gen_ai.evaluation.name", attrs)
        self.assertEqual(attrs["vcs.ref.head.revision"], COMMIT)

    def test_exports_over_otlp_http_to_the_logs_path(self) -> None:
        _Collector.received = []
        server = http.server.HTTPServer(("127.0.0.1", 0), _Collector)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            sent = eval_events.publish(ROWS, endpoint=f"http://127.0.0.1:{server.server_port}")
        finally:
            server.shutdown()
        self.assertGreater(sent, 0)
        self.assertTrue(_Collector.received)
        path, content_type, body = _Collector.received[0]
        self.assertEqual(path, "/v1/logs")
        self.assertEqual(content_type, "application/x-protobuf")
        self.assertIn(b"gen_ai.evaluation.result", body)
        self.assertIn(COMMIT.encode(), body)


if __name__ == "__main__":
    unittest.main()
