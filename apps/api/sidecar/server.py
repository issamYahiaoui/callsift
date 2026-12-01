"""The acoustic sidecar: deterministic signals the two LLM engines cannot produce.

  GET  /health    liveness + which models actually loaded
  POST /analyze   raw audio bytes in, JSON signals out

What it measures, and why each one exists (docs/research-2026-09-10.md):
  DNSMOS P.835  BAK collapses 4.15 -> 1.52 on the 5 dB noise overlay the audio
                LLM calls "clean" — a measured miss (docs/design.md).
  YAMNet        names the noise (TV / music / static / chatter / road / typing)
                from the quiet between-turn frames.
  pyannote OSD  the one overlap signal in the stack that can hear two voices at
                once; the ASR interruption heuristic only sees adjacent turns.
  (stage 2)     Odyssey-WavLM arousal/valence — REPORT ONLY, never a rule.

Deployment shape: one Cloudflare Container per Durable Object, port 8080, asleep
after 60 s idle. The audio arrives from the Worker over the private DO-container
connection and is never written to disk beyond the ffmpeg temp file, never
logged, and never sent anywhere: it stays inside the same Cloudflare account that
already holds the R2 object. Keeping the audio in-account is the whole reason
these models run here instead of at a hosted MOS/SER vendor.

This process is NEVER a correctness dependency. Every failure path returns a
clean status code, the Worker turns any non-200 into null signals plus a fusion
note, and the clip still completes on Whisper + Gemini.
"""

from __future__ import annotations

import json
import os
import pathlib
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import decode
import dnsmos
import numpy as np
import onnxruntime as ort
import osd
import yamnet

MODELS = pathlib.Path(os.environ.get("SIDECAR_MODELS", "/models"))
PORT = int(os.environ.get("PORT", "8080"))
# Matches the app's per-file upload cap (README: <=100 MB/file).
MAX_BODY_BYTES = int(os.environ.get("SIDECAR_MAX_BODY", str(100 * 1024 * 1024)))
# Analysis window. Longer clips are truncated (and say so) rather than risking the
# container's memory ceiling; DNSMOS still samples across the WHOLE decoded span.
MAX_ANALYZE_SEC = float(os.environ.get("SIDECAR_MAX_SEC", "900"))
# Odyssey-WavLM is ~0.3 B params; anything longer is a cost accident, not a call.
SER_MAX_SEC = float(os.environ.get("SIDECAR_SER_MAX_SEC", "120"))
SER_ENABLED = os.environ.get("SIDECAR_SER", "0") == "1"
THREADS = int(os.environ.get("SIDECAR_THREADS", "2"))
SCHEMA_VERSION = 1


def _session(path: pathlib.Path) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    # Bounded threads: a Container instance is a fraction of a vCPU, and ORT's
    # default (one thread per core of the HOST) oversubscribes it badly.
    opts.intra_op_num_threads = THREADS
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # Measured, and the difference between two instance types: ORT's CPU arena
    # grows to the largest activation it has ever seen and never returns it, so a
    # batch of 8 DNSMOS windows left the process at 994 MB RSS — over the 1 GiB of
    # a `basic` instance. With the arena off the same work peaks at 89 MB, for
    # about 10 % more CPU. Memory is billed on the instance's PROVISIONED size, so
    # trading a little CPU for a 4x smaller instance is the cheaper side.
    opts.enable_cpu_mem_arena = os.environ.get("SIDECAR_ORT_ARENA", "0") == "1"
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])


class Models:
    """Loaded once at start-up, so a cold start pays for it and requests do not."""

    def __init__(self) -> None:
        self.errors: dict[str, str] = {}
        self.dnsmos = self._try("dnsmos", lambda: _session(MODELS / "sig_bak_ovr.onnx"))
        self.yamnet = self._try("yamnet", lambda: _session(MODELS / "yamnet.onnx"))
        self.classes = self._try(
            "yamnet_classes", lambda: yamnet.load_class_names(MODELS / "yamnet_class_map.csv")
        )
        # The one model allowed to be missing by design: if the torch-free export
        # ever proves unusable, overlap is reported null and everything else works.
        self.osd = self._try("osd", lambda: _session(MODELS / "pyannote-segmentation-3.0.onnx"))
        self.ser = None
        self.ser_error = None if SER_ENABLED else "disabled (SIDECAR_SER != 1)"

    def _try(self, name: str, load):
        try:
            return load()
        except Exception as e:  # noqa: BLE001 — a missing model must degrade, not crash
            self.errors[name] = f"{type(e).__name__}: {e}"
            return None

    def ser_head(self):
        """Stage 2, imported lazily: torch only exists in the WITH_SER=1 image."""
        if not SER_ENABLED:
            return None
        if self.ser is None and self.ser_error is None:
            try:
                import ser  # local module

                self.ser = ser.load(MODELS / "ser-odyssey-wavlm")
            except Exception as e:  # noqa: BLE001
                self.ser_error = f"{type(e).__name__}: {e}"
        return self.ser


models = Models()
# One clip at a time: cpuMs must be attributable to the request that is billed,
# and a fraction-of-a-vCPU instance gains nothing from concurrency anyway.
analysis_lock = threading.Lock()


def analyze(raw: bytes, want_ser: bool) -> dict:
    wall0, cpu0 = time.monotonic(), time.process_time()
    # Per-stage CPU, because the bill is per vCPU-second and "which model costs
    # what" is the only way to decide what to drop if the budget tightens.
    stage: dict[str, int] = {}
    mark = cpu0

    def done(name: str) -> None:
        nonlocal mark
        now = time.process_time()
        stage[name] = int((now - mark) * 1000)
        mark = now

    decoded = decode.decode(raw, max_sec=MAX_ANALYZE_SEC)
    pcm = decoded.pcm
    done("decode")

    out: dict = {
        "schema": SCHEMA_VERSION,
        "decode": decoded.facts(),
        "truncated": decoded.duration_sec >= MAX_ANALYZE_SEC,
        "dnsmos": None,
        "yamnet": None,
        "overlap": None,
        "ser": None,
    }

    if models.dnsmos is not None:
        out["dnsmos"] = dnsmos.score(models.dnsmos, pcm)
    else:
        out["dnsmosError"] = models.errors.get("dnsmos", "not loaded")
    done("dnsmos")

    if models.yamnet is not None and models.classes:
        out["yamnet"] = yamnet.analyze(models.yamnet, pcm, models.classes)
    else:
        out["yamnetError"] = models.errors.get("yamnet") or models.errors.get(
            "yamnet_classes", "not loaded"
        )
    done("yamnet")

    if models.osd is not None:
        result = osd.analyze(models.osd, pcm)
        if "error" in result:
            out["overlapError"] = result["error"]
        else:
            out["overlap"] = result
    else:
        out["overlapError"] = models.errors.get("osd", "not loaded")
    done("overlap")

    if want_ser and SER_ENABLED:
        if decoded.duration_sec > SER_MAX_SEC:
            out["serError"] = (
                f"skipped: {decoded.duration_sec:.0f}s exceeds the {SER_MAX_SEC:.0f}s SER gate"
            )
        else:
            head = models.ser_head()
            if head is None:
                out["serError"] = models.ser_error or "not loaded"
            else:
                import ser  # local module

                out["ser"] = ser.predict(head, pcm)
    elif want_ser:
        out["serError"] = "disabled (SIDECAR_SER != 1)"
    done("ser")

    out["stageCpuMs"] = stage
    out["cpuMs"] = int((time.process_time() - cpu0) * 1000)
    out["wallMs"] = int((time.monotonic() - wall0) * 1000)
    return out


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "callsift-sidecar/1.0"

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        # Method + status only. Never the body: it is customer call audio.
        print(f"[sidecar] {self.command} {urlparse(self.path).path} {fmt % args}", flush=True)

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if urlparse(self.path).path != "/health":
            self._send(404, {"error": "not found"})
            return
        self._send(
            200,
            {
                "ok": models.dnsmos is not None,
                "schema": SCHEMA_VERSION,
                "models": {
                    "dnsmos": models.dnsmos is not None,
                    "yamnet": models.yamnet is not None and bool(models.classes),
                    "overlap": models.osd is not None,
                    "ser": SER_ENABLED,
                },
                "errors": models.errors,
                "maxAnalyzeSec": MAX_ANALYZE_SEC,
            },
        )

    def _read_chunked(self) -> bytes:
        """http.server does not decode chunked bodies, and a Worker forwarding a
        stream may well send one — so decode it rather than answering 400 to a
        perfectly good clip."""
        parts: list[bytes] = []
        total = 0
        while True:
            line = self.rfile.readline(64).strip().split(b";")[0]
            try:
                size = int(line, 16)
            except ValueError as err:
                raise ValueError("malformed chunked body") from err
            if size == 0:
                while self.rfile.readline(1024).strip():  # trailers
                    pass
                return b"".join(parts)
            total += size
            if total > MAX_BODY_BYTES:
                raise ValueError(f"body larger than {MAX_BODY_BYTES} bytes")
            parts.append(self.rfile.read(size))
            self.rfile.read(2)  # CRLF

    def do_POST(self) -> None:  # noqa: N802
        url = urlparse(self.path)
        if url.path != "/analyze":
            self._send(404, {"error": "not found"})
            return

        chunked = "chunked" in (self.headers.get("Transfer-Encoding") or "").lower()
        length = int(self.headers.get("Content-Length") or 0)
        if not chunked and length <= 0:
            self._send(400, {"error": "empty request body"})
            return
        if length > MAX_BODY_BYTES:
            self._send(413, {"error": f"body larger than {MAX_BODY_BYTES} bytes"})
            return

        try:
            raw = self._read_chunked() if chunked else self.rfile.read(length)
        except ValueError as e:
            self._send(400, {"error": str(e)})
            return
        if not raw:
            self._send(400, {"error": "empty request body"})
            return
        want_ser = parse_qs(url.query).get("ser", ["0"])[0] in ("1", "true")

        try:
            with analysis_lock:
                self._send(200, analyze(raw, want_ser))
        except decode.DecodeError as e:
            # Non-audio bytes are the CALLER's problem, not an outage: 4xx, so the
            # Worker does not retry and does not classify it as a transient fault.
            self._send(415, {"error": str(e)})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": f"{type(e).__name__}: {e}"})


def main() -> None:
    loaded = {
        k: v is not None
        for k, v in (("dnsmos", models.dnsmos), ("yamnet", models.yamnet), ("overlap", models.osd))
    }
    print(
        f"[sidecar] models {loaded} errors={models.errors} ort={ort.__version__} numpy={np.__version__}",
        flush=True,
    )
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
