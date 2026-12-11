<div align="center">
  <img src="static/hombre_logo.jpg" alt="Hombre" width="400">
</div>

<p align="center">
  <strong>Self-hosted web dashboard for the Honcho AI memory server.</strong>
</p>

<p align="center">
  <img src="static/app_screenshot.png" alt="Hombre Dashboard" width="800">
</p>

## Why This Exists

Honcho is open source and self-hostable, but its official dashboard is only available on the hosted platform. Self-host the server and you get an API endpoint without a UI.

Hombre gives you a local web interface for workspaces, peers, sessions, messages, chat, dreams, and configuration.

## Features

- **Overview** — workspace stats, peer/session/conclusion counts at a glance
- **Sync Indicator & Manual Sync** — sidebar shows connection status (Connected/Offline), sync progress (pending/done/total), colorblind-friendly icons, "Updated Xs ago" timestamp, and a "Sync Now" trigger for `schedule_dream`
- **Peers** — view representations and peer cards, select an observed peer, edit cards, and request a card refresh
- **Sessions** — view messages, summaries, and session peer observation settings
- **Messages** — browse messages across all sessions with pagination
- **Chat** — query a peer's representation in natural language with SSE streaming, typing indicator, and adjustable reasoning depth
- **Conclusions** — browse and semantic-search reasoning/memory with pagination and type filtering
- **Dreams** — list consolidation runs, inspect created/removed changes and card diffs, and schedule `omni` or `card_refresh` runs
- **Search** — search messages by workspace, peer, or session
- **Configuration** — edit workspace, session, and peer configuration
- **Settings** — configure LLM providers, embedding models, dialectic levels (broadcast to all 5 levels on save), Supabase, and dashboard users
- **Honcho Logs** — stream live logs from Honcho containers via SSE (requires the optional `runtime-docker` build target)

### Operational & Security Features

- **Trash for Conclusions** — deleted conclusions move to local trash and can be restored or permanently deleted
- **Soft Delete** — hide peers and messages locally (Honcho has no native peer delete endpoint)
- **Export / Import / Merge** — full-pagination JSON export, conflict-aware import, and workspace merge
- **Security** — RBAC (`admin`/`editor`/`viewer`), per-rule rate limiting, access logging, audit logging, and security headers
- **Supabase Integration (Optional)** — email/password login, magic links, JWT RBAC, and database-backed soft-deletes/audit logs
- **Non-Blocking I/O** — filesystem and Supabase calls run in `asyncio.to_thread()` or fire-and-forget tasks

## Quick Start

### Prerequisites

You need a running Honcho server. Hombre is a frontend/proxy for it and does not include Honcho itself.

- Honcho server running on `localhost:8000` (configurable via `HONCHO_URL`)
- See [honcho.dev](https://honcho.dev) for server setup instructions

### Option 1: Docker Compose (Recommended)

The included `docker-compose.yml` builds a hardened, non-root (`65532:65532`) Python 3.15 image locally (`image: hombre:local`, `pull_policy: build` — no public registry required). It works with standard `docker compose` as well as GitOps tools like Arcane Git Sync (using `.env` and `compose.override.yaml` for host overrides).

```bash
docker compose up -d
```

Dashboard runs at `http://localhost:5000` (override with `HOMBRE_PORT=5050` if port 5000 is already in use).

The default `runtime` target omits the Docker CLI and Compose binaries (eliminating `CVE-2026-78661` from `docker-compose`). If you need live container logs or Compose restarts from the UI, set `HOMBRE_BUILD_TARGET=runtime-docker` and mount `/var/run/docker.sock` (note: socket access grants effective host-root control). See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [docs/updating.md](docs/updating.md).

### Option 2: Run from Source (Development)

Requires Python 3.12+.

```bash
git clone https://github.com/cannei/hombre.git
cd hombre
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

Optional environment variables for the Settings tab:

```bash
export HONCHO_ENV_PATH=/path/to/honcho/.env
export HONCHO_COMPOSE_DIR=/path/to/honcho
```

Start with live reload:

```bash
python3 -m uvicorn app:app --host 0.0.0.0 --port 5000 --reload
```

Or without auto-reload:

```bash
python3 app.py
```

### Which Should I Pick?

| Scenario | Recommendation |
|----------|----------------|
| Production / daily driver | **Docker Compose** (`runtime` target, non-root, read-only rootfs) |
| Arcane Git Sync / GitOps | **Docker Compose** with `.env` + `compose.override.yaml` |
| Developing Hombre itself | **Run from source** (`--reload` for instant feedback) |
| Quick standalone container test | `docker build --pull -t hombre:local .` |

## Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `HONCHO_URL` | No | `http://localhost:8000` | Honcho server URL |
| `HONCHO_API_PREFIX` | No | `/v3` | Honcho API version prefix |
| `HONCHO_API_KEY` | No | *(empty)* | API key for Honcho server authentication |
| `HONCHO_ENV_PATH` | No | *(empty)* | Path to Honcho `.env` file (for Settings tab) |
| `HONCHO_COMPOSE_DIR` | No | *(empty)* | Docker Compose working directory for Honcho server |
| `HONCHO_API_CONTAINER` | No | `honcho-api-1` | Honcho API container name for log viewer |
| `HONCHO_DERIVER_CONTAINER` | No | `honcho-deriver-1` | Honcho deriver container name for log viewer |
| `HONCHO_EXTRA_DREAM_TYPES` | No | *(empty)* | Comma-separated extra dream types allowed in `DREAM_ENABLED_TYPES` |
| `DASHBOARD_USER` | No | *(empty)* | HTTP Basic Auth username (empty = no auth) |
| `DASHBOARD_PASSWORD` | No | *(empty)* | HTTP Basic Auth password (empty = no auth) |
| `DASHBOARD_ROLE` | No | `admin` | Role for single-user mode: `admin`, `editor`, or `viewer` |
| `DASHBOARD_USERS` | No | *(empty)* | Multi-user config: `user1:pass1:admin,user2:pass2:viewer` |
| `HOMBRE_ENV_PATH` | No | `.env` | Path to Hombre's own `.env` file |
| `HOMBRE_DATA_DIR` | No | `data` | Directory for soft-deletes and conclusion trash |
| `HOMBRE_BACKUP_DIR` | No | `/app/data/backups` | Directory for `.env` backups |
| `HOMBRE_LOG_DIR` | No | `logs` | Directory for access and audit logs |
| `SUPABASE_URL` | No | *(empty)* | Supabase project URL (enables Supabase integration) |
| `SUPABASE_KEY` | No | *(empty)* | Supabase anon/public key |
| `SUPABASE_SERVICE_KEY` | No | *(empty)* | Supabase service role key (for admin operations) |

> **Note:** `HONCHO_ENV_PATH` and `HONCHO_COMPOSE_DIR` are optional. The app starts without them, and the Honcho Settings sections enable once configured.

### Settings Tab

1. Settings are read from the `.env` file at `HONCHO_ENV_PATH` (provider keys and DB/cache URIs are never returned to the browser).
2. Edits are tracked client-side with dirty indicators.
3. **Save & Restart** validates values, backs up `.env` to `HOMBRE_BACKUP_DIR`, writes allowed keys, and runs `docker compose up -d --force-recreate` in `HONCHO_COMPOSE_DIR` (when `runtime-docker` and Docker socket are available).
4. **Supabase** and **Dashboard Access** settings are persisted to `HOMBRE_ENV_PATH`.

## Security

- **Basic Auth** — Set `DASHBOARD_USER`/`DASHBOARD_PASSWORD` or `DASHBOARD_USERS`. Without auth configured, Hombre runs in open-access mode with a startup warning.
- **Supabase Auth** — Set `SUPABASE_URL`, `SUPABASE_KEY`, and `SUPABASE_SERVICE_KEY` for email/password login, magic links, and JWT RBAC.
- **Role-Based Access** — `admin` (full access, including import), `editor` (create/edit/read/export), `viewer` (read, chat, and export), enforced across both Basic Auth and Supabase JWTs. Honcho v3 reads with `POST` (lists, search, chat, representation), so those count as reads, not writes.
- **Rate Limiting** — Per-rule in-memory sliding window returning HTTP `429` with `Retry-After` (`/api/settings/` 30/min, `/api/workspaces/` 120/min, `/api/workspaces/{wid}/peers/{pid}/chat` 5/min, default 60/min).
- **Logging** — API requests logged to `logs/access.log` (5 MB rotation); settings/sync events logged to `logs/audit.log` (plus Supabase when configured).
- **Hardening** — Path traversal validation, `WRITABLE_KEYS` allowlist, CSP/HSTS/nosniff/DENY headers, and non-root read-only container support.

## Architecture & API Endpoints

```
┌─────────────┐     HTTP/REST      ┌──────────────┐     HTTP      ┌───────────────┐
│   Browser   │ ────────────────── │  Hombre API  │ ───────────── │ Honcho Server │
│  (Vanilla   │    /api/* proxy    │  (FastAPI)   │   /v3/*       │   Port 8000   │
│   JS SPA)   │ ◄───────────────── │  Port 5000   │ ◄──────────── │               │
└─────────────┘                    └──────┬───────┘               └───────────────┘
                                          │
                                          ▼ (optional)
                                   Supabase (auth, storage, audit logs)
```

### Hombre-Specific Endpoints (not proxied to Honcho)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/health` | Health check (no Honcho dependency) |
| `GET` | `/api/auth/status` | Check auth configuration and current user |
| `POST` | `/api/auth/login` | Login with Supabase email/password |
| `POST` | `/api/auth/magic-link` | Send Supabase magic link |
| `POST` | `/api/auth/logout` | Logout current user |
| `POST` | `/api/sync/trigger` | Manual sync — triggers Honcho's `schedule_dream` |
| `POST` | `/api/sync/trigger-batch` | Batch-schedule dreams for all or missing-card peers |
| `GET` | `/api/sync/status/{wid}` | Queue status for a workspace |
| `GET` | `/api/settings/read` | Read Honcho `.env` settings |
| `POST` | `/api/settings/write` | Write settings to Honcho `.env` |
| `GET` | `/api/settings/supabase` | Read Supabase config |
| `POST` | `/api/settings/supabase` | Write Supabase config |
| `GET` | `/api/settings/users` | List dashboard users |
| `POST` | `/api/settings/users` | Update dashboard users |
| `POST` | `/api/settings/backup` | Create `.env` backup |
| `GET` | `/api/settings/backups` | List backups |
| `POST` | `/api/settings/restore` | Restore from backup |
| `POST` | `/api/settings/restart` | Restart Honcho containers |
| `POST` | `/api/soft-delete` | Soft-delete a resource |
| `POST` | `/api/soft-delete/check` | Check if resources are soft-deleted |
| `GET` | `/api/soft-delete/list` | List soft-deleted resources |
| `POST` | `/api/soft-delete/restore` | Restore a soft-deleted resource |
| `POST` | `/api/export/workspace/{wid}` | Export entire workspace (paginated) |
| `POST` | `/api/export/peer/{wid}/{pid}` | Export single peer |
| `POST` | `/api/export/conclusions/{wid}` | Export all conclusions |
| `POST` | `/api/export/import/workspace` | Upload JSON for import preview |
| `POST` | `/api/export/import/confirm` | Confirm import with conflict resolution |
| `POST` | `/api/workspaces/merge/preview` | Preview merge conflicts |
| `POST` | `/api/workspaces/merge` | Execute workspace merge |
| `DELETE` | `/api/workspaces/{wid}/conclusions/{cid}` | Move conclusion to trash and delete from Honcho |
| `DELETE` | `/api/workspaces/{wid}/sessions/{sid}/messages/{mid}` | Delete message from Honcho |
| `GET` | `/api/trash/conclusions` | List trashed conclusions |
| `POST` | `/api/trash/conclusions/{cid}/restore` | Restore trashed conclusion |
| `DELETE` | `/api/trash/conclusions/{cid}` | Permanently delete from trash |
| `GET` | `/api/honcho/capabilities` | Introspect Honcho `/openapi.json` capabilities |
| `GET` | `/api/honcho/containers` | List Honcho Docker containers and status |
| `GET` | `/api/honcho/logs/{container}` | Stream live Honcho container logs via SSE |
| `POST` | `/api/workspaces/{wid}/sessions/list/all` | Fetch ALL sessions (paginated) |
| `POST` | `/api/workspaces/{wid}/conclusions/list/all` | Fetch ALL conclusions (paginated) |
| `POST` | `/api/workspaces/{wid}/sessions/{sid}/messages/list/all` | Fetch ALL messages (paginated) |

All other `GET`/`POST`/`PUT`/`DELETE` requests to `/api/{path}` are proxied to Honcho's `HONCHO_API_PREFIX/{path}` (default `/v3/{path}`). Full details in [docs/API.md](docs/API.md).

## Project Structure

```
hombre/
├── app.py                      # FastAPI backend (auth, proxy, routes, pagination)
├── routes/
│   ├── __init__.py
│   ├── honcho.py               # Shared Honcho client, prefixing, pagination, path validation
│   ├── security.py             # Security middleware (RBAC, rate limiting, logging, auth router)
│   ├── settings.py             # Settings API (read/write .env, restart, sync trigger/status)
│   ├── deletes.py              # Soft-delete registry (Supabase or JSON file storage)
│   ├── export.py               # Export/Import API, workspace merge, trash endpoints
│   └── supabase.py             # Supabase client initialization (optional integration)
├── static/
│   ├── index.html              # SPA shell with sidebar nav and sync indicator
│   ├── style.css               # Dark theme CSS (colorblind-friendly sync states)
│   ├── app.js                  # Core frontend and original tabs
│   ├── features.js             # Dreams, search, configuration, session peers
│   ├── icon.svg                # App icon
│   ├── hombre_logo.jpg         # Sidebar logo
│   └── app_screenshot.png      # Screenshot for README
├── schema/
│   └── supabase.sql            # Supabase tables and RLS policies
├── tests/
│   ├── test_smoke.py           # Smoke, query forwarding, sync, and settings tests
│   ├── test_security.py        # Middleware order, RBAC, rate limiting, and auth tests
│   ├── test_routes.py          # User mgmt, soft-delete, trash, export/import tests
│   └── test_honcho_contract.py # Honcho OpenAPI contract registry & live verifier
├── docs/
│   ├── API.md                  # Complete API reference
│   ├── FEATURES.md             # Feature documentation
│   ├── DEPLOYMENT.md           # Deployment guide
│   └── updating.md             # Hardened image, CVEs, and update process
├── .github/
│   ├── dependabot.yml
│   └── workflows/image.yml
├── .dockerignore
├── requirements.txt
├── Dockerfile
└── docker-compose.yml
```

## Recent Updates

### 2026.12.11 — Dependency Updates, Chat Error Handling, Trash Restore & Viewer Role

- **Dependencies** — FastAPI 0.165.0 → 0.167.0 and Uvicorn 0.55.0 → 0.56.0. `httpx` stays at 0.28.1 (`supabase` 2.34.1 still requires `<0.29`).
- **Chat errors** — `POST /api/workspaces/{wid}/peers/{pid}/chat` now opens the Honcho stream before replying: Honcho unreachable returns `502`, a timeout `504`, a Honcho `5xx` a masked `upstream_error`, and a Honcho `4xx` passes through. Previously these were a `200` with an empty or error body. A malformed JSON body returns `400 invalid_json` instead of `502`.
- **Shared Honcho client keeps no cookies** — a cookie set by Honcho (or a proxy in front of it) is no longer replayed on later requests from other users.
- **Trash restore works on Honcho v3.7/v3.8** — restore sends `{"conclusions": [...]}` with only the writable fields; it previously failed with `422`. The response includes `new_conclusion_id`.
- **Viewer role is usable** — viewers can list, search, chat, and export (all `POST` in Honcho v3); writes, deletes, dreams, and restores stay blocked. Import now requires the `import` permission (admin only), as the role table always stated.

### 2026.12.02 — Security Hardening, Forward-Compatibility & Local Compose

- **Auth & RBAC fixes** — Corrected middleware stack ordering so security headers and access logging wrap every response (including `401`/`403`/`429`), enforced RBAC on Supabase JWTs alongside Basic Auth, and implemented `/api/auth/login`, `/api/auth/magic-link`, `/api/auth/logout`, and `/api/auth/status` Bearer resolution.
- **Rate limiting & settings** — Fixed per-rule rate-limit bucket keys and `/api/workspaces/{wid}/peers/{pid}/chat` matching, preserved passwords in `POST /api/settings/users` (writing to `HOMBRE_ENV_PATH`), and sanitized regex replacements in `write_env_file`.
- **Honcho forward-compatibility** — Added `HONCHO_API_PREFIX` (default `/v3`), `GET /api/honcho/capabilities`, full pagination in export/merge, non-N+1 import, and `tests/test_honcho_contract.py`.
- **Hardened image & Compose** — Default `runtime` target excludes `docker` and `docker-compose` (0 HIGH/CRITICAL Trivy findings); optional `runtime-docker` target available when needed. `docker-compose.yml` builds `hombre:local` directly from source (`pull_policy: build`) and supports Arcane Git Sync.

### 2026.8.21 — Community Contributions: Workspace Fix + Configurable Container Names

- **[PR #2](https://github.com/lovethatbrandx/hombre/pull/2)** — Fixed workspace creation failing with 405 Method Not Allowed. Thanks **[steve-bate](https://github.com/steve-bate)**!
- **[PR #3](https://github.com/lovethatbrandx/hombre/pull/3)** — Made Honcho log viewer container names configurable (`HONCHO_API_CONTAINER`, `HONCHO_DERIVER_CONTAINER`). Thanks **[leandrosampaio](https://github.com/leandrosampaio)**!

### 2026.8.14 — License Change: MIT → AGPL-3.0

- Switched from MIT to AGPL-3.0 to align with Honcho and ensure derivative works remain open source.

### 2026.8.8 — Live Log Viewer

- Added SSE log streaming at `/api/honcho/logs/{container}` and the **System → Honcho Logs** view.

### 2026.8.3 — Fix: Chat Streaming Route Precedence

- **[PR #1](https://github.com/lovethatbrandx/hombre/pull/1)** — Fixed route ordering so SSE chat responses stream correctly. Thanks **[golewm](https://github.com/golewm)**!

## License

[AGPL-3.0](LICENSE)
