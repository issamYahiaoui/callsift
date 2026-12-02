"""Model loading and the per-clip analysis. No HTTP here: server.py is the edge.

Every model is loaded once at start-up and may individually fail to load; a
missing model degrades its one signal (null plus an *Error string), never the
clip and never the process.
"""

from __future__ import annotations

import pathlib
import time
from collections.abc import Callable
from typing import Any

from callsift_sidecar import decode, dnsmos, osd, sessions, yamnet
from callsift_sidecar.schemas import DecodeFacts, Dnsmos, Overlap, Ser, SidecarSignals, Yamnet
from callsift_sidecar.settings import Settings

SER_DISABLED = "disabled (SIDECAR_SER != 1)"


def _session(path: pathlib.Path, settings: Settings) -> Any:
    return sessions.open_session(path, threads=settings.threads, arena=settings.ort_arena)


class Models:
    """Loaded once at start-up, so a cold start pays for it and requests do not."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.errors: dict[str, str] = {}
        root = settings.models_dir
        self.dnsmos = self._try("dnsmos", lambda: _session(root / "sig_bak_ovr.onnx", settings))
        self.yamnet = self._try("yamnet", lambda: _session(root / "yamnet.onnx", settings))
        self.classes = self._try(
            "yamnet_classes", lambda: yamnet.load_class_names(root / "yamnet_class_map.csv")
        )
        # The one model allowed to be missing by design: if the torch-free export
        # ever proves unusable, overlap is reported null and everything else works.
        self.osd = self._try(
            "osd", lambda: _session(root / "pyannote-segmentation-3.0.onnx", settings)
        )
        self.ser: Any = None
        self.ser_error: str | None = None if settings.ser_enabled else SER_DISABLED

    def _try[T](self, name: str, load: Callable[[], T]) -> T | None:
        try:
            return load()
        except Exception as e:  # noqa: BLE001 — a missing model must degrade, not crash
            self.errors[name] = f"{type(e).__name__}: {e}"
            return None

    def loaded(self) -> dict[str, bool]:
        return {
            "dnsmos": self.dnsmos is not None,
            "yamnet": self.yamnet is not None and bool(self.classes),
            "overlap": self.osd is not None,
        }

    def ser_head(self) -> Any:
        """Stage 2, imported lazily: torch only exists in the WITH_SER=1 image."""
        if not self.settings.ser_enabled:
            return None
        if self.ser is None and self.ser_error is None:
            try:
                from callsift_sidecar import ser

                self.ser = ser.load(
                    self.settings.models_dir / "ser-odyssey-wavlm", self.settings.threads
                )
            except Exception as e:  # noqa: BLE001
                self.ser_error = f"{type(e).__name__}: {e}"
        return self.ser


def analyze(models: Models, raw: bytes, want_ser: bool) -> SidecarSignals:
    """Decode once, run every loaded model, report per-stage CPU. Raises DecodeError."""
    settings = models.settings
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

    decoded = decode.decode(raw, max_sec=settings.max_analyze_sec)
    pcm = decoded.pcm
    done("decode")

    out = SidecarSignals(
        decode=DecodeFacts.model_validate(decoded.facts()),
        truncated=decoded.duration_sec >= settings.max_analyze_sec,
    )

    if models.dnsmos is not None:
        out.dnsmos = Dnsmos.model_validate(dnsmos.score(models.dnsmos, pcm))
    else:
        out.dnsmos_error = models.errors.get("dnsmos", "not loaded")
    done("dnsmos")

    if models.yamnet is not None and models.classes:
        out.yamnet = Yamnet.model_validate(yamnet.analyze(models.yamnet, pcm, models.classes))
    else:
        out.yamnet_error = models.errors.get("yamnet") or models.errors.get(
            "yamnet_classes", "not loaded"
        )
    done("yamnet")

    if models.osd is not None:
        result = osd.analyze(models.osd, pcm)
        if "error" in result:
            out.overlap_error = str(result["error"])
        else:
            out.overlap = Overlap.model_validate(result)
    else:
        out.overlap_error = models.errors.get("osd", "not loaded")
    done("overlap")

    if want_ser and settings.ser_enabled:
        if decoded.duration_sec > settings.ser_max_sec:
            out.ser_error = (
                f"skipped: {decoded.duration_sec:.0f}s exceeds the "
                f"{settings.ser_max_sec:.0f}s SER gate"
            )
        else:
            head = models.ser_head()
            if head is None:
                out.ser_error = models.ser_error or "not loaded"
            else:
                from callsift_sidecar import ser

                out.ser = Ser.model_validate(ser.predict(head, pcm))
    elif want_ser:
        out.ser_error = SER_DISABLED
    done("ser")

    out.stage_cpu_ms = stage
    out.cpu_ms = int((time.process_time() - cpu0) * 1000)
    out.wall_ms = int((time.monotonic() - wall0) * 1000)
    return out
