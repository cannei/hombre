# Changelog

Newest first. Releases are named by date.

## 2026.12.23 — Honcho v3.9.0 and v3.10.0

Checked against Honcho v3.9.0 and v3.10.0. From v3.10.0, Honcho leaves conclusions and dream runs that belong to a scope out of its lists, so those counts can drop after the upgrade. The data is still there.

- **Failed work units** — Honcho v3.9.0 counts failed work apart from completed work. The sidebar and sync status now show failures instead of "All synced" with a progress bar that never fills.
- **Chat "Ask as of"** — Ask a question from a past date (`as_of`). Shown only when the connected Honcho supports it; `GET /api/honcho/capabilities` now returns `features.chat_as_of`.
- **Merged peers** — Peers that Honcho linked into another peer show a "merged into" badge, and batch dreams skip them.
- **Contract test** — Removed the message `DELETE` entry: Honcho has no such endpoint. Deleting a message in the UI was already local only.

**Check before upgrading**

- **Supabase roles moved** — The role is now read from `app_metadata.role`; `user_metadata.role` is ignored, because users can edit that field themselves and make themselves admin. Set `app_metadata.role` for each user, or they become viewers.
- **`DASHBOARD_USERS` must be valid** — If it is set and has no valid `user:password:role` entry, Hombre refuses to start. It used to start without a login. An invalid `DASHBOARD_ROLE` now means `viewer`, not `admin`.
- **Honcho key and tenant endpoints** — `/api/keys` and `/api/tenants` need the admin role.

**Security and data-loss fixes**

- **Permission bypass** — A double-encoded path let viewers write to Honcho. Paths with `%`, `?`, `#`, `\` or empty and dot segments are rejected.
- **Backups** — Hombre's own `.env` and Honcho's shared one backup file, so Restore could overwrite Honcho's `.env` with Hombre's. They are now separate, and Restore refuses a mixed-up backup.
- **Users** — A new user needs a password, and at least one admin must remain. Removing every user used to turn the login off.
- **Supabase settings** — Saving no longer replaces keys with their masked form or drops comments from `.env`.
- **Conclusions** — A conclusion is only deleted once its content is in the trash, and leaves the trash again if Honcho refuses. A damaged trash or soft-delete file is reported, not overwritten.
- **Merge, import, export** — A failed read stops a merge or import instead of looking like "no conflicts". An incomplete export lists what is missing in `warnings`.

**Interface**

- **Peer panel** — Click a peer to see its card, conclusions, sessions and chat next to the list. The list has a search box.
- **Links** — Every tab, peer and session has its own URL, so reload, Back and bookmarks work.
- **Overview** — Shows the newest sessions, latest dreams and the state of background work, including failures. Counts are links.
- **Logs** — Start when the tab opens, can be filtered by text or to errors only, and can be downloaded.
- **Chat, Conclusions, Messages** — Open on the last peer or newest session instead of an empty page. Chat options sit beside the conversation, with example questions.
- **Readability** — Secondary text now meets WCAG AA contrast, and the connection status stays visible at the bottom of the sidebar.

**Other fixes**

- Compare Peers, "Load More" in Messages, and conclusions by peer work again. Lists are no longer cut off at 50 peers or workspaces.
- The peer card editor closes after Save or Cancel.
- Hidden peers and messages stay hidden after a reload and can be shown again.
- The sidebar shows whether Honcho itself is reachable.
- The Settings tab works without `HONCHO_ENV_PATH`, and says so when Honcho was saved but could not be restarted.
- A slow request no longer writes over the tab or form opened after it.
- Chat and logs send the Supabase sign-in token, and a Sign In button is shown.

## 2026.12.11 — Dependency Updates, Chat Error Handling, Trash Restore & Viewer Role

- **Dependencies** — FastAPI 0.165.0 → 0.167.0 and Uvicorn 0.55.0 → 0.56.0. `httpx` stays at 0.28.1 (`supabase` 2.34.1 still requires `<0.29`).
- **Chat errors** — `POST /api/workspaces/{wid}/peers/{pid}/chat` now opens the Honcho stream before replying: Honcho unreachable returns `502`, a timeout `504`, a Honcho `5xx` a masked `upstream_error`, and a Honcho `4xx` passes through. Previously these were a `200` with an empty or error body. A malformed JSON body returns `400 invalid_json` instead of `502`.
- **Shared Honcho client keeps no cookies** — a cookie set by Honcho (or a proxy in front of it) is no longer replayed on later requests from other users.
- **Trash restore works on Honcho v3.7/v3.8** — restore sends `{"conclusions": [...]}` with only the writable fields; it previously failed with `422`. The response includes `new_conclusion_id`.
- **Viewer role is usable** — viewers can list, search, chat, and export (all `POST` in Honcho v3); writes, deletes, dreams, and restores stay blocked. Import now requires the `import` permission (admin only), as the role table always stated.

## 2026.12.02 — Security Hardening, Forward-Compatibility & Local Compose

- **Auth & RBAC fixes** — Corrected middleware stack ordering so security headers and access logging wrap every response (including `401`/`403`/`429`), enforced RBAC on Supabase JWTs alongside Basic Auth, and implemented `/api/auth/login`, `/api/auth/magic-link`, `/api/auth/logout`, and `/api/auth/status` Bearer resolution.
- **Rate limiting & settings** — Fixed per-rule rate-limit bucket keys and `/api/workspaces/{wid}/peers/{pid}/chat` matching, preserved passwords in `POST /api/settings/users` (writing to `HOMBRE_ENV_PATH`), and sanitized regex replacements in `write_env_file`.
- **Honcho forward-compatibility** — Added `HONCHO_API_PREFIX` (default `/v3`), `GET /api/honcho/capabilities`, full pagination in export/merge, non-N+1 import, and `tests/test_honcho_contract.py`.
- **Hardened image & Compose** — Default `runtime` target excludes `docker` and `docker-compose` (0 HIGH/CRITICAL Trivy findings); optional `runtime-docker` target available when needed. `docker-compose.yml` builds `hombre:local` directly from source (`pull_policy: build`) and supports Arcane Git Sync.

## 2026.8.21 — Community Contributions: Workspace Fix + Configurable Container Names

- **[PR #2](https://github.com/lovethatbrandx/hombre/pull/2)** — Fixed workspace creation failing with 405 Method Not Allowed. Thanks **[steve-bate](https://github.com/steve-bate)**!
- **[PR #3](https://github.com/lovethatbrandx/hombre/pull/3)** — Made Honcho log viewer container names configurable (`HONCHO_API_CONTAINER`, `HONCHO_DERIVER_CONTAINER`). Thanks **[leandrosampaio](https://github.com/leandrosampaio)**!

## 2026.8.14 — License Change: MIT → AGPL-3.0

- Switched from MIT to AGPL-3.0 to align with Honcho and ensure derivative works remain open source.

## 2026.8.8 — Live Log Viewer

- Added SSE log streaming at `/api/honcho/logs/{container}` and the **System → Honcho Logs** view.

## 2026.8.3 — Fix: Chat Streaming Route Precedence

- **[PR #1](https://github.com/lovethatbrandx/hombre/pull/1)** — Fixed route ordering so SSE chat responses stream correctly. Thanks **[golewm](https://github.com/golewm)**!
