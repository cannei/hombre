<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg">
  <img src="docs/assets/hero-dark.svg" width="100%" alt="Hombre: see what your Honcho server remembers">
</picture>

<p align="center">
  <img alt="Honcho" src="https://img.shields.io/badge/Honcho-v3.10.0%20checked-0f766e">
  <img alt="Python" src="https://img.shields.io/badge/Python-3.12%2B-3776ab?logo=python&amp;logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-hardened%2C%20non--root-2496ed?logo=docker&amp;logoColor=white">
  <a href="https://github.com/cannei/hombre/actions/workflows/image.yml"><img alt="image build" src="https://github.com/cannei/hombre/actions/workflows/image.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-AGPL--3.0-6d28d9"></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#whats-inside"><b>What's inside</b></a> ·
  <a href="#configuration"><b>Configuration</b></a> ·
  <a href="#security"><b>Security</b></a> ·
  <a href="#how-it-works"><b>How it works</b></a> ·
  <a href="#docs"><b>Docs</b></a>
</p>

A self-hosted web dashboard for a [Honcho](https://honcho.dev) memory
server. Honcho's own dashboard exists only on its hosted platform; Hombre
gives a self-hosted server one: browse what it remembers, chat with a
peer, and manage its settings.

<p align="center">
  <img src="static/app_screenshot.png" alt="A peer open next to the peer list, with its card and representation" width="900">
</p>

## What's inside

| Tab | What it does |
|---|---|
| **Overview** | Counts, newest sessions, latest dreams and background work; export, import and merge workspaces |
| **Peers** | Each peer's card, conclusions, sessions and chat, next to the list |
| **Sessions** | Messages, summaries and which peers are observed |
| **Messages** | Every message in a session, page by page |
| **Search** | Messages by workspace, peer or session |
| **Chat** | Ask about a peer in plain language, now or as of a past date |
| **Conclusions** | Browse and search what Honcho concluded; deleted ones go to a trash you can restore from |
| **Dreams** | Past runs with what they changed, and a button to schedule one |
| **Configuration** | Workspace, session and peer configuration |
| **Settings** | Honcho's models and tunables, Supabase and dashboard users |
| **Honcho Logs** | Live container logs, with a filter and download |

More in [docs/FEATURES.md](docs/FEATURES.md).

## Quick start

You need a running Honcho server. Hombre does not include one.

```sh
git clone https://github.com/cannei/hombre.git
cd hombre
cat > .env <<'EOF'
HONCHO_URL=http://host.docker.internal:8000
DASHBOARD_USER=admin
DASHBOARD_PASSWORD=change-me
EOF
docker compose up -d
```

Open <http://localhost:5000>. If port 5000 is taken, add
`HOMBRE_PORT=5050` to `.env`.

> [!WARNING]
> Without `DASHBOARD_USER` and `DASHBOARD_PASSWORD` (or
> `DASHBOARD_USERS`), anyone who can reach the port can read and delete
> everything in Honcho.

Compose builds the image from this folder. A prebuilt one is published as
`ghcr.io/cannei/hombre:latest` (amd64 and arm64). Arcane, host mounts
and networking: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Configuration

The settings most installs need. The full list is in
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#environment-variables).

| Variable | Default | What it does |
|---|---|---|
| `HONCHO_URL` | `http://localhost:8000` | Where Hombre reaches Honcho. Compose uses `http://host.docker.internal:8000` |
| `HONCHO_API_KEY` | *(empty)* | Sent to Honcho as a Bearer token, if your server needs one |
| `DASHBOARD_USER`, `DASHBOARD_PASSWORD` | *(empty)* | Login for one user |
| `DASHBOARD_USERS` | *(empty)* | Several users: `ann:pass1:admin,bo:pass2:viewer` |
| `HONCHO_ENV_PATH` | *(empty)* | Honcho's `.env`; turns on the Honcho part of Settings |
| `HONCHO_COMPOSE_DIR` | *(empty)* | Honcho's Compose folder; needed to restart it from Settings |

### Logs and restart

**Honcho Logs** and **Save & Restart** need Docker access, which the
default image leaves out. To turn them on, set
`HOMBRE_BUILD_TARGET=runtime-docker` and mount `/var/run/docker.sock`.
The socket is root on the host, so do this only behind a login.

## Security

| Role | Can |
|---|---|
| `admin` | Everything, including settings, users and import |
| `editor` | Read, create, edit and export |
| `viewer` | Read, chat and export |

- Login is HTTP Basic, or [Supabase](docs/DEPLOYMENT.md#environment-variables)
  if you set it up. A Supabase user's role comes from
  `app_metadata.role` and is `viewer` when missing.
- The container runs as a non-root user with a read-only filesystem and
  no capabilities.
- Requests are rate limited. API calls go to `logs/access.log`, settings
  changes to `logs/audit.log`.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/map-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/map-light.svg">
  <img src="docs/assets/map-dark.svg" width="100%" alt="The browser calls Hombre's API on port 5000. Hombre answers login, settings, export, trash and logs itself, passes the rest to Honcho on port 8000, and can use Supabase for users and trash">
</picture>

Hombre answers its own endpoints (settings, export, trash, sync, logs)
and passes the rest of `/api/*` to Honcho. The frontend is plain
JavaScript with no build step. Endpoints: [docs/API.md](docs/API.md).

## Development

Python 3.12 or newer.

```sh
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn app:app --port 5000 --reload
python -m unittest discover -s tests
```

To check Hombre against another Honcho version, point the contract test
at its OpenAPI file:

```sh
HONCHO_OPENAPI_URL=http://localhost:8000/openapi.json \
  python -m unittest tests.test_honcho_contract
```

## Docs

| | |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | What changed, and what to check before upgrading |
| [docs/FEATURES.md](docs/FEATURES.md) | Every tab in detail |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Docker, Arcane, all variables, troubleshooting |
| [docs/API.md](docs/API.md) | Endpoints, requests and errors |
| [docs/updating.md](docs/updating.md) | The hardened image and how to update it |

## Credits

A fork of [lovethatbrandx/hombre](https://github.com/lovethatbrandx/hombre),
with fixes from [steve-bate](https://github.com/steve-bate),
[leandrosampaio](https://github.com/leandrosampaio) and
[golewm](https://github.com/golewm).

[AGPL-3.0](LICENSE)
