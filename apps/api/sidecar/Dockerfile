# syntax=docker/dockerfile:1
#
# The acoustic sidecar image, built by `wrangler deploy` from the `containers`
# entry in wrangler.jsonc and run as a Cloudflare Container next to the Worker.
# Audio reaches it over the private Durable-Object connection and never leaves
# the Cloudflare account.
#
# Stage 1 (default target) is deliberately torch-free — onnxruntime + numpy +
# FastAPI and the four pinned model files only, installed by uv from uv.lock.
# Stage 2's SER head is opt-in:
#
#   docker build -t callsift-sidecar .                       # stage 1
#   docker build -t callsift-sidecar:ser --build-arg WITH_SER=1 .
#   docker build -t callsift-sidecar:test --target test .    # pytest suite
#
# Models are fetched and SHA-256-verified at BUILD time (fetch_models.py): a
# cold start is 1-3 s, and a runtime download would repeat on every one of them.

ARG WITH_SER=0

# ---------- base: interpreter, ffmpeg, locked runtime deps ----------
FROM python:3.12-slim AS base
# UV_PYTHON_DOWNLOADS=never: use the image's interpreter, never fetch another.
# UV_COMPILE_BYTECODE: pay for .pyc at build time, not on every cold start.
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy \
    VIRTUAL_ENV=/app/.venv PATH="/app/.venv/bin:$PATH"
WORKDIR /app

# ffmpeg is the only decoder; ca-certificates is needed by the build-time fetch.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# uv itself is pinned and comes from PyPI, the same registry as every dependency.
RUN pip install --no-cache-dir "uv==0.13.10"
COPY pyproject.toml uv.lock .python-version ./
# Dependencies first, in their own layer; the package itself is installed below
# once its sources are copied. --locked: fail if uv.lock is out of date.
RUN uv sync --locked --no-dev --no-cache --no-install-project

# ---------- models: pinned weights, verified, no runtime downloads ----------
FROM base AS models
ARG WITH_SER
COPY requirements-ser.txt fetch_models.py ./
RUN if [ "$WITH_SER" = "1" ]; then uv pip install --no-cache "huggingface_hub==0.36.0"; fi
RUN SIDECAR_MODELS=/models python fetch_models.py $( [ "$WITH_SER" = "1" ] && echo --ser )

# ---------- test: the same runtime plus the dev group (never shipped) ----------
FROM base AS test
COPY src ./src
RUN uv sync --locked --no-cache
COPY --from=models /models /models
COPY tests ./tests
ENV SIDECAR_MODELS=/models
# Fixtures are bind-mounted at /fixtures; tests skip cleanly when they are absent.
#   docker run --rm -v "$(pwd)/fixtures:/fixtures" callsift-sidecar:test
CMD ["pytest", "-q", "tests"]

# ---------- runtime (default target) ----------
FROM base AS runtime
ARG WITH_SER
# HF_HUB_OFFLINE: the stage-2 weights are baked in at build time, and a runtime
# download would both cost a cold start and silently change a deployed classifier.
ENV SIDECAR_MODELS=/models PORT=8080 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
COPY requirements-ser.txt ./
# unsafe-best-match gives the extra (CPU torch) index pip's semantics: a package
# comes from whichever index has the best match, not from the first that lists it.
RUN if [ "$WITH_SER" = "1" ]; then \
      uv pip install --no-cache --index-strategy unsafe-best-match -r requirements-ser.txt; \
    fi
COPY --from=models /models /models
# The package goes into the venv as a regular (non-editable) install; --inexact
# keeps the stage-2 packages installed above.
COPY src ./src
RUN uv sync --locked --no-dev --no-cache --no-editable --inexact && rm -rf src

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys;sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=4).status==200 else 1)"
# One worker: the app serialises analysis anyway (one clip at a time, see server.py).
CMD ["sh", "-c", "exec uvicorn callsift_sidecar.server:app --host 0.0.0.0 --port \"$PORT\""]
