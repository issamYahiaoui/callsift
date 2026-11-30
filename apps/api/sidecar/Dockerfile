# syntax=docker/dockerfile:1
#
# The acoustic sidecar image, built by `wrangler deploy` from the `containers`
# entry in wrangler.jsonc and run as a Cloudflare Container next to the Worker.
# Audio reaches it over the private Durable-Object connection and never leaves
# the Cloudflare account.
#
# Stage 1 (default target) is deliberately torch-free — onnxruntime + numpy + the
# four pinned model files only. Stage 2's SER head is opt-in:
#
#   docker build -t callsift-sidecar .                       # stage 1
#   docker build -t callsift-sidecar:ser --build-arg WITH_SER=1 .
#   docker build -t callsift-sidecar:test --target test .    # pytest suite
#
# Models are fetched and SHA-256-verified at BUILD time (fetch_models.py): a
# cold start is 1-3 s, and a runtime download would repeat on every one of them.

ARG WITH_SER=0

# ---------- base: interpreter, ffmpeg, inference runtime ----------
FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app

# ffmpeg is the only decoder; ca-certificates is needed by the build-time fetch.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# ---------- models: pinned weights, verified, no runtime downloads ----------
FROM base AS models
ARG WITH_SER
COPY requirements-ser.txt fetch_models.py ./
RUN if [ "$WITH_SER" = "1" ]; then pip install --no-cache-dir "huggingface_hub==0.36.0"; fi
RUN SIDECAR_MODELS=/models python fetch_models.py $( [ "$WITH_SER" = "1" ] && echo --ser )

# ---------- test: the same runtime plus pytest (never shipped) ----------
FROM base AS test
RUN pip install --no-cache-dir "pytest==9.1.1"
COPY --from=models /models /models
COPY *.py ./
COPY tests ./tests
ENV SIDECAR_MODELS=/models
# Fixtures are bind-mounted at /fixtures; tests skip cleanly when they are absent.
#   docker run --rm -v "$(pwd)/fixtures:/fixtures" callsift-sidecar:test
CMD ["python", "-m", "pytest", "-q", "tests"]

# ---------- runtime (default target) ----------
FROM base AS runtime
ARG WITH_SER
# HF_HUB_OFFLINE: the stage-2 weights are baked in at build time, and a runtime
# download would both cost a cold start and silently change a deployed classifier.
ENV SIDECAR_MODELS=/models PORT=8080 HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
COPY requirements-ser.txt ./
RUN if [ "$WITH_SER" = "1" ]; then pip install --no-cache-dir -r requirements-ser.txt; fi
COPY --from=models /models /models
COPY *.py ./

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys;sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=4).status==200 else 1)"
CMD ["python", "server.py"]
