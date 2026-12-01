"""The one place an ONNX Runtime session is built.

Kept apart from engine.py because onnxruntime ships no type information (its API
is a compiled extension), so this file is type-checked in pyright's standard mode
and hands the strict modules an explicit `Any`.
"""

from __future__ import annotations

import pathlib
from typing import Any

import onnxruntime as ort


def open_session(path: pathlib.Path, threads: int, arena: bool) -> Any:
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    # Bounded threads: a Container instance is a fraction of a vCPU, and ORT's
    # default (one thread per core of the HOST) oversubscribes it badly.
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # Measured, and the difference between two instance types: ORT's CPU arena
    # grows to the largest activation it has ever seen and never returns it, so a
    # batch of 8 DNSMOS windows left the process at 994 MB RSS — over the 1 GiB of
    # a `basic` instance. With the arena off the same work peaks at 89 MB, for
    # about 10 % more CPU. Memory is billed on the instance's PROVISIONED size, so
    # trading a little CPU for a 4x smaller instance is the cheaper side.
    opts.enable_cpu_mem_arena = arena
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])
