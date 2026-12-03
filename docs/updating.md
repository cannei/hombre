# Updating Hombre

## Current status

The hardened image and update workflow in this working tree use Python 3.15 (`dhi.io/python:3.15`) as a non-root (`65532:65532`) distroless container that runs with a read-only root filesystem when writable `/app/data` and `/app/logs` paths are provided. Honcho v3.7.0 was exercised locally, and `tests/test_honcho_contract.py` provides an automated OpenAPI contract check for forward-compatibility with future Honcho releases (set `HONCHO_OPENAPI_URL` or `HONCHO_OPENAPI_FILE`).

The default `runtime` target excludes the Docker CLI and Compose binaries, eliminating the fixable HIGH finding (`CVE-2026-78661` in `golang.org/x/net` v0.60.0 bundled in `docker-compose`) from the default hardened image. If you need the live container log viewer or "Save & Restart", build the optional `runtime-docker` target (`docker build --target runtime-docker .`) and note that it pulls `docker:cli` with that upstream Compose dependency until Docker ships a patched release.

A previous scan also flagged CVE-2025-47273 for setuptools 70.3.0 from pip's bundled SBOM. The vulnerable `PackageIndex` code was not found in pip's vendored files. The build removes pip from the runtime virtual environment after installing dependencies, and subsequent scans no longer report that finding.

## Build and verify

```sh
docker build --pull --no-cache -t hombre:local .
# Or via Docker Compose:
docker compose build --pull --no-cache
docker run --rm --entrypoint python hombre:local --version
# Optional target with Docker CLI + Compose plugin:
# HOMBRE_BUILD_TARGET=runtime-docker docker compose build --pull
```

The Dockerfile runs the backend smoke suite during build. Additional local checks:

```sh
python -m unittest discover -s tests -v
node --check static/app.js
node --check static/features.js
```

The test suite uses a mocked Honcho API. It is not a substitute for testing authentication, browser interactions, real Honcho, socket permissions or the target architecture. `GET /api/health` checks Hombre liveness, not Honcho connectivity.

## What updates automatically—and what does not

`dhi.io/python:3.15` and `docker:cli` are mutable tags: a fresh build with `--pull` can pick up patched bases and a newer CLI. This means the same source can yield different images on different days. Record the resulting digest, scan it and test the exact image before deployment; retain the previous image and back up persistent data for rollback.

Python dependencies in `requirements.txt` are pinned. Rebuilding does **not** update those pins. Dependabot is configured to propose updates, but its configuration and the draft GitHub Actions workflow have not been exercised on GitHub. `httpx` currently stays at 0.28.1 because Supabase 2.34.1 requires `<0.29`; revisit the constraint when Supabase supports a newer release.

The `.github/workflows/image.yml` workflow builds, tests, smoke-tests, and Trivy-scans the image on its configured events, and publishes multi-arch `ghcr.io/cannei/hombre:latest` on `main`, weekly schedule, and manual `workflow_dispatch` runs once all checks pass. GHCR packages default to private until changed in GitHub package settings. A Git sync or image watcher is not a substitute for rebuilding when a base image changes.

## Deployment safety

Before changing a deployment, back up `/app/data` and the current image reference, choose and test a rollback procedure, and verify the image architecture. The Docker socket grants effective host-root access; mount it only if restart/log functionality is needed and its risk is accepted. Settings changes require a writable Honcho configuration mount and an appropriate Docker socket group. Keep provider keys in the deployment's keyring: the settings fields are write-only and may not be wired to that keyring.
