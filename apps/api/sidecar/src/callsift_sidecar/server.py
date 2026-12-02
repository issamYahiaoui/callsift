"""The acoustic sidecar: deterministic signals the two LLM engines cannot produce.

  GET  /health    liveness + which models actually loaded
  POST /analyze   raw audio bytes in, JSON signals out (`?ser=1` adds stage 2)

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

Run: `uvicorn server:app --host 0.0.0.0 --port 8080` (the image's CMD).
"""

from __future__ import annotations

import threading
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from importlib.metadata import version
from typing import Annotated

from fastapi import FastAPI, Query, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException

from callsift_sidecar import decode, engine
from callsift_sidecar.schemas import SCHEMA_VERSION, ErrorBody, Health, HealthModels, SidecarSignals
from callsift_sidecar.settings import Settings

# SCHEMA_VERSION is re-exported for callers and tests that pin the wire version.
__all__ = ["SCHEMA_VERSION", "app", "create_app", "main"]

ERRORS: dict[int | str, dict[str, object]] = {
    400: {"model": ErrorBody, "description": "Empty or malformed body"},
    413: {"model": ErrorBody, "description": "Body over SIDECAR_MAX_BODY"},
    415: {"model": ErrorBody, "description": "Not decodable audio"},
    500: {"model": ErrorBody, "description": "Analysis failed"},
}


class BodyTooLarge(Exception):
    """The streamed body crossed the byte cap before it ended."""


def _error(status: int, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content=ErrorBody(error=message).model_dump())


async def _read_capped(request: Request, limit: int) -> bytes:
    """Read the body, giving up as soon as it crosses `limit`.

    Uvicorn de-chunks a `Transfer-Encoding: chunked` body (a Worker forwarding a
    stream may well send one), so a chunked clip without a Content-Length is
    still read — and still capped, chunk by chunk, without buffering past it.
    """
    parts: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            raise BodyTooLarge
        parts.append(chunk)
    return b"".join(parts)


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or Settings()
    loaded: list[engine.Models] = []
    # One clip at a time: cpuMs must be attributable to the request that is billed,
    # and a fraction-of-a-vCPU instance gains nothing from concurrency anyway.
    analysis_lock = threading.Lock()

    def models() -> engine.Models:
        return loaded[0]

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncGenerator[None]:
        # Loaded at start-up, before the first request is accepted: a cold start
        # pays for it, requests do not, and a missing model degrades, not crashes.
        m = engine.Models(cfg)
        loaded[:] = [m]
        print(
            f"[sidecar] models {m.loaded()} errors={m.errors} "
            f"ort={version('onnxruntime')} numpy={version('numpy')}",
            flush=True,
        )
        yield

    # No request logging here beyond uvicorn's access line (method, path, status).
    # Never the body: it is customer call audio.
    app = FastAPI(title="callsift acoustic sidecar", version="1.0.0", lifespan=lifespan)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:  # pyright: ignore[reportUnusedFunction]
        # Unknown path or wrong method: both are a plain 404, as they always were.
        if exc.status_code in (404, 405):
            return _error(404, "not found")
        return _error(exc.status_code, str(exc.detail))

    @app.get("/health", response_model=Health)
    def health() -> Health:  # pyright: ignore[reportUnusedFunction]
        m = models()
        flags = m.loaded()
        return Health(
            ok=flags["dnsmos"],
            models=HealthModels(ser=cfg.ser_enabled, **flags),
            errors=m.errors,
            max_analyze_sec=cfg.max_analyze_sec,
        )

    @app.post("/analyze", response_model=SidecarSignals, responses=ERRORS)
    async def analyze(  # pyright: ignore[reportUnusedFunction]
        request: Request, ser: Annotated[str, Query()] = "0"
    ) -> SidecarSignals | JSONResponse:
        cap = cfg.max_body_bytes
        declared = request.headers.get("content-length")
        chunked = "chunked" in request.headers.get("transfer-encoding", "").lower()
        if declared is not None and not declared.isdigit():
            return _error(400, "malformed Content-Length")
        length = int(declared or 0)
        if not chunked and length <= 0:
            return _error(400, "empty request body")
        if length > cap:
            return _error(413, f"body larger than {cap} bytes")

        try:
            raw = await _read_capped(request, cap)
        except BodyTooLarge:
            return _error(413, f"body larger than {cap} bytes")
        if not raw:
            return _error(400, "empty request body")
        want_ser = ser in ("1", "true")

        def run() -> SidecarSignals:
            with analysis_lock:
                return engine.analyze(models(), raw, want_ser)

        try:
            return await run_in_threadpool(run)
        except decode.DecodeError as e:
            # Non-audio bytes are the CALLER's problem, not an outage: 4xx, so the
            # Worker does not retry and does not classify it as a transient fault.
            return _error(415, str(e))
        except Exception as e:  # noqa: BLE001
            return _error(500, f"{type(e).__name__}: {e}")

    return app


app = create_app()


def main() -> None:
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=Settings().port)


if __name__ == "__main__":
    main()
