# syntax=docker/dockerfile:1
#
# Hardened build: Docker Hardened Images (dhi.io) python, multi-stage, non-root.
# dhi.io pulled anonymously (empty Docker config) when tested 2026-12-01, so no
# login is needed; if a pull is ever refused, `docker login dhi.io`.
#
# Targets:
#   runtime (default) — distroless Python 3.15, non-root (65532), no Docker CLI/Compose.
#   runtime-docker    — adds Docker CLI + Compose plugin for live logs & "Restart Honcho".
#
# Staying current: the base tags below float (a minor version for Python, the
# newest Docker CLI), so every rebuild picks up patched base images. Build with
# `--pull --no-cache` (the CI workflow does so weekly).
ARG PYTHON_VERSION=3.15

# ── Build stage: has pip/shell, never shipped ──────────────────────────────
FROM dhi.io/python:${PYTHON_VERSION}-dev AS build
WORKDIR /app
RUN python -m venv /app/venv
ENV PATH="/app/venv/bin:$PATH"
COPY requirements.txt .
# pip vendors part of setuptools and ships an SBOM for the whole package, so
# leaving it in the venv makes scanners report CVE-2025-47273 against code the
# image does not contain. Nothing in the app or its tests needs pip, so remove it.
RUN pip install --no-cache-dir -r requirements.txt && \
    pip uninstall -y -q pip setuptools wheel && \
    mkdir -p /state/data /state/logs

# Gate: the build fails if the tests fail.
COPY app.py ./
COPY routes ./routes
COPY static ./static
COPY schema ./schema
COPY tests ./tests
RUN python -m unittest discover -s tests

# ── Docker CLI + Compose plugin (optional, for runtime-docker target) ──────
FROM docker:cli AS dockercli

# ── Shared hardened runtime base (no shell, no package manager, non-root) ──
FROM dhi.io/python:${PYTHON_VERSION} AS runtime-base
ARG PYTHON_VERSION
ARG VCS_REF=unknown
ARG BUILD_DATE=unknown
LABEL org.opencontainers.image.title="hombre" \
      org.opencontainers.image.description="Self-hosted dashboard for Honcho" \
      org.opencontainers.image.source="https://github.com/cannei/hombre" \
      org.opencontainers.image.licenses="AGPL-3.0" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.base.name="dhi.io/python:${PYTHON_VERSION}"
WORKDIR /app
ENV PATH="/app/venv/bin:/usr/local/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOMBRE_LOG_DIR=/app/logs \
    HOMBRE_BACKUP_DIR=/app/data/backups \
    HOMBRE_DATA_DIR=/app/data

COPY --from=build /app/venv /app/venv
# Writable state lives in volumes; everything else can be read-only.
# Dirs are created in the build stage (no shell here) so named volumes inherit uid 65532.
COPY --from=build --chown=65532:65532 /state/data /app/data
COPY --from=build --chown=65532:65532 /state/logs /app/logs
COPY --chown=65532:65532 app.py requirements.txt ./
COPY --chown=65532:65532 routes ./routes
COPY --chown=65532:65532 static ./static
COPY --chown=65532:65532 schema ./schema
USER 65532:65532
EXPOSE 5000
CMD ["python", "app.py"]

# ── Optional target: adds Docker CLI + Compose for log viewer & restart ────
FROM runtime-base AS runtime-docker
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=dockercli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose

# ── Default target: hardened runtime without Docker CLI/Compose ────────────
FROM runtime-base AS runtime
