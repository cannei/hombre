import os
import time
import asyncio
import logging
from contextlib import asynccontextmanager
from http.cookiejar import CookieJar, DefaultCookiePolicy
from pathlib import Path
from typing import Literal

import httpx
from fastapi import FastAPI, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

from routes.honcho import (
    VALID_ID,
    get_api_prefix,
    honcho_paginate_post,
    validate_proxy_path,
)
from routes.settings import router as settings_router
from routes.settings import sync_router
from routes.deletes import router as deletes_router
from routes.export import router as export_router
from routes.export import workspace_router
from routes.export import trash_router
from routes.security import (
    RateLimitMiddleware,
    RequestLoggingMiddleware,
    RoleBasedAuthMiddleware,
    EnhancedSecurityHeadersMiddleware,
    SupabaseAuthMiddleware,
    auth_router,
)
from routes.supabase import is_configured as supabase_configured

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("hombre")

HONCHO_URL = os.environ.get("HONCHO_URL", "http://localhost:8000")
HONCHO_API_KEY = os.environ.get("HONCHO_API_KEY", "")
ALLOWED_REQUEST_HEADERS = {"content-type", "accept", "accept-encoding", "user-agent"}
ALLOWED_RESPONSE_HEADERS = {"content-type", "location"}

static_dir = Path(__file__).parent / "static"
_client: httpx.AsyncClient | None = None
_capabilities_cache: tuple[float, dict] | None = None
_CAPABILITIES_TTL = 300.0


def build_honcho_client(headers: dict | None = None, transport: httpx.AsyncBaseTransport | None = None) -> httpx.AsyncClient:
    """The one shared client for all Honcho calls.

    It is shared by every dashboard user, so it must not keep cookies: a cookie
    Honcho (or anything in front of it) sets for one request would otherwise be
    sent back on every later request, whoever made it.
    """
    return httpx.AsyncClient(
        base_url=HONCHO_URL,
        timeout=httpx.Timeout(30.0, connect=5.0),
        headers=headers or {},
        cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=[])),
        transport=transport,
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _client
    from routes.security import _parse_users
    users = _parse_users()
    if not users:
        log.warning("No auth configured — open access mode")
    else:
        log.info("Auth enabled: %d user(s) configured", len(users))

    if supabase_configured():
        log.info("Supabase integration enabled — using Supabase for storage and auth")
    else:
        log.info("Supabase not configured — using file-based storage")

    default_headers = {}
    if HONCHO_API_KEY:
        default_headers["Authorization"] = f"Bearer {HONCHO_API_KEY}"
    _client = build_honcho_client(default_headers)
    yield
    await _client.aclose()
    _client = None


app = FastAPI(
    title="Hombre",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)

# Security middleware stack — Starlette wraps add_middleware() LIFO (last added = outermost).
# Runtime request flow: headers -> logging -> rate limiting -> supabase auth -> role-based auth
app.add_middleware(RoleBasedAuthMiddleware)
app.add_middleware(SupabaseAuthMiddleware)
app.add_middleware(RateLimitMiddleware)
app.add_middleware(RequestLoggingMiddleware)
app.add_middleware(EnhancedSecurityHeadersMiddleware)


@app.get("/api/health")
async def health():
    """Lightweight health check — must NOT depend on Honcho.

    The Docker health check hits this endpoint with a short timeout (5 s).
    Calling Honcho here would make the container appear unhealthy any time
    the upstream is slow, even though Hombre itself is fine.
    """
    if _client is None:
        return JSONResponse(
            {"status": "error", "reason": "client_not_ready"},
            status_code=503,
        )
    return {"status": "ok"}


app.include_router(auth_router)
app.include_router(settings_router)
app.include_router(sync_router)
app.include_router(deletes_router)
app.include_router(export_router)
app.include_router(trash_router)


@app.get("/api/auth/status")
async def auth_status(request: Request):
    """Check if auth is configured and return current user.

    This is a Hombre-local endpoint (not proxied to Honcho).
    Must be accessible without authentication so the frontend can
    determine auth configuration during initialization.
    """
    from routes.security import _users_cache, supabase_role
    from routes.supabase import get_admin_client, get_client

    supa = supabase_configured()
    configured = supa or bool(_users_cache)
    user = getattr(request.state, "user", None) or None

    if user is None and supa:
        auth = request.headers.get("authorization", "")
        if auth.startswith("Bearer "):
            token = auth[7:]
            client = get_admin_client() or get_client()
            if client:
                try:
                    res = await asyncio.to_thread(client.auth.get_user, token)
                    if res and getattr(res, "user", None):
                        user = {
                            "id": getattr(res.user, "id", ""),
                            "email": getattr(res.user, "email", ""),
                            "role": supabase_role(res.user),
                        }
                except Exception as e:
                    log.debug("Auth status Bearer lookup ignored: %s", e)

    return {"configured": configured, "supabase_configured": supa, "user": user}


@app.get("/api/honcho/capabilities")
async def honcho_capabilities():
    """Introspect Honcho's /openapi.json (cached, non-fatal if unavailable)."""
    global _capabilities_cache
    now = time.time()
    if _capabilities_cache is not None and (now - _capabilities_cache[0]) < _CAPABILITIES_TTL:
        return _capabilities_cache[1]

    api_prefix = get_api_prefix()
    result: dict = {"available": False, "api_prefix": api_prefix, "version": None, "paths": [], "features": {}}
    if _client is not None:
        try:
            resp = await _client.get("/openapi.json", timeout=5.0)
            if resp.status_code == 200:
                spec = resp.json()
                info = spec.get("info", {}) if isinstance(spec, dict) else {}
                paths = sorted((spec.get("paths") or {}).keys()) if isinstance(spec, dict) else []
                schemas = (spec.get("components") or {}).get("schemas") or {} if isinstance(spec, dict) else {}
                chat_props = (schemas.get("DialecticOptions") or {}).get("properties") or {}
                result = {
                    "available": True,
                    "api_prefix": api_prefix,
                    "version": info.get("version"),
                    "paths": paths,
                    # Request fields older Honcho versions silently ignore.
                    "features": {"chat_as_of": "as_of" in chat_props},
                }
        except Exception as e:
            log.debug("Honcho capabilities check failed: %s", e)

    # Remember only an answer: after a Honcho restart the next page load asks again.
    if result["available"]:
        _capabilities_cache = (now, result)
    return result


@app.post("/api/workspaces/{wid}/peers/{pid}/chat")
async def chat_stream(wid: str, pid: str, request: Request):
    if not VALID_ID.match(wid) or not VALID_ID.match(pid):
        return JSONResponse({"error": "invalid_id"}, status_code=400)

    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "invalid_json"}, status_code=400)

    # Open the upstream stream before replying, so a failed connection or an
    # upstream error becomes a real error status instead of an empty 200.
    req = _client.build_request(
        "POST",
        f"{get_api_prefix()}/workspaces/{wid}/peers/{pid}/chat",
        json=body,
        timeout=httpx.Timeout(None, connect=5.0, read=120.0),
    )
    try:
        resp = await _client.send(req, stream=True)
    except httpx.ConnectError:
        return JSONResponse({"error": "upstream_unreachable"}, status_code=502)
    except httpx.TimeoutException:
        return JSONResponse({"error": "upstream_timeout"}, status_code=504)
    except Exception as e:
        log.error("Chat stream error: %s", e)
        return JSONResponse({"error": "proxy_error"}, status_code=502)

    if resp.status_code >= 400:
        content = await resp.aread()
        await resp.aclose()
        if resp.status_code >= 500:
            log.warning("Upstream error %d on chat %s/%s", resp.status_code, wid, pid)
            return JSONResponse({"error": "upstream_error"}, status_code=resp.status_code)
        return Response(
            content=content,
            status_code=resp.status_code,
            media_type=resp.headers.get("content-type", "application/json"),
        )

    async def event_gen():
        try:
            async for chunk in resp.aiter_bytes():
                yield chunk
        except httpx.HTTPError as e:
            # Headers are already sent; all we can do is end the stream.
            log.warning("Chat stream interrupted for %s/%s: %s", wid, pid, e)
        finally:
            await resp.aclose()

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        # Also close upstream if the client leaves before the first chunk,
        # when event_gen never starts and its finally never runs.
        background=BackgroundTask(resp.aclose),
    )


class ListAllRequest(BaseModel):
    filters: dict | None = None


_LIST_ALL_MAX_PAGES = 50  # of 100 items


async def _list_all(kind: str, path: str, req: ListAllRequest | None) -> dict:
    """Every item of a Honcho list (up to 5000), with the caller's filters."""
    filters = (req.filters if req else None) or {}
    items = await honcho_paginate_post(
        path, {"filters": filters}, max_pages=_LIST_ALL_MAX_PAGES, fallback_keys=(kind,)
    )
    return {kind: items, "count": len(items), "truncated": len(items) >= _LIST_ALL_MAX_PAGES * 100}


@app.post("/api/workspaces/list/all")
async def list_all_workspaces(req: ListAllRequest | None = None):
    return await _list_all("workspaces", "/workspaces/list", req)


@app.post("/api/workspaces/{wid}/{kind}/list/all")
async def list_all_in_workspace(wid: str, kind: Literal["peers", "sessions", "conclusions"], req: ListAllRequest | None = None):
    if not VALID_ID.match(wid):
        return JSONResponse({"error": "invalid_id"}, status_code=400)
    return await _list_all(kind, f"/workspaces/{wid}/{kind}/list", req)


@app.post("/api/workspaces/{wid}/sessions/{sid}/messages/list/all")
async def list_all_messages(wid: str, sid: str, req: ListAllRequest | None = None):
    if not VALID_ID.match(wid) or not VALID_ID.match(sid):
        return JSONResponse({"error": "invalid_id"}, status_code=400)
    return await _list_all("messages", f"/workspaces/{wid}/sessions/{sid}/messages/list", req)


# ---------------------------------------------------------------------------
# Honcho container log streaming & status endpoints
# ---------------------------------------------------------------------------

_HONCHO_CONTAINERS = {
    "deriver": os.environ.get("HONCHO_DERIVER_CONTAINER", "honcho-deriver-1"),
    "api": os.environ.get("HONCHO_API_CONTAINER", "honcho-api-1"),
}


@app.get("/api/honcho/containers")
async def honcho_containers():
    """Return available Honcho Docker containers with their status."""
    result = []
    for short, full in _HONCHO_CONTAINERS.items():
        try:
            proc = await asyncio.create_subprocess_exec(
                "docker", "inspect", "--format", "{{.State.Status}}", full,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            stdout, _ = await proc.communicate()
            status = stdout.decode().strip() if proc.returncode == 0 else "unknown"
        except Exception:
            status = "unreachable"
        result.append({"name": short, "full_name": full, "status": status})
    return {"containers": result}


@app.get("/api/honcho/logs/{container}")
async def honcho_logs(container: str, tail: int = Query(default=200, ge=1, le=5000)):
    """Stream live Docker container logs via SSE.

    Only ``deriver`` and ``api`` are accepted — anything else is rejected
    before it can ever touch a subprocess call.
    """
    if container not in _HONCHO_CONTAINERS:
        return JSONResponse(
            {"error": "invalid_container", "allowed": list(_HONCHO_CONTAINERS)},
            status_code=400,
        )

    full_name = _HONCHO_CONTAINERS[container]

    async def event_stream():
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                "docker", "logs", "--follow", "--tail", str(tail),
                "--timestamps", full_name,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                # A line longer than the limit (64 KiB by default) ends the stream.
                limit=4 * 1024 * 1024,
            )

            while True:
                try:
                    line = await asyncio.wait_for(proc.stdout.readline(), timeout=30.0)
                except asyncio.TimeoutError:
                    # No output for 30 s — send SSE keepalive comment
                    yield ": keepalive\n\n"
                    continue

                if not line:
                    # Process exited or stream ended
                    break

                text = line.decode(errors="replace").rstrip("\r\n")
                yield f"data: {text}\n\n"

        except asyncio.CancelledError:
            pass
        except Exception as e:
            log.error("Honcho log stream error (%s): %s", container, e)
            yield f"data: [error] {e}\n\n"
        finally:
            if proc and proc.returncode is None:
                try:
                    proc.terminate()
                    await asyncio.wait_for(proc.wait(), timeout=5.0)
                except (ProcessLookupError, asyncio.TimeoutError):
                    proc.kill()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


app.include_router(workspace_router)


# The one proxy to Honcho. Keep it last: it matches every /api path.
@app.api_route("/api/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def proxy(path: str, request: Request):
    decoded_path = validate_proxy_path(path)
    if decoded_path is None:
        return JSONResponse({"error": "invalid_path"}, status_code=400)

    try:
        body = await request.body()
        headers = {k: v for k, v in request.headers.items() if k.lower() in ALLOWED_REQUEST_HEADERS}
        prefix = get_api_prefix()

        req = _client.build_request(
            method=request.method,
            url=f"{prefix}/{decoded_path}",
            # Forward the query string (?target=, ?page=, ?size=, ...). Without
            # it Honcho silently ignores them: card writes with ?target= land on
            # the observer's own card and list paging is ignored.
            params=list(request.query_params.multi_items()),
            headers=headers,
            content=body or None,
        )
        resp = await _client.send(req)
        status = resp.status_code
        resp_headers = {
            k: v for k, v in resp.headers.items()
            if k.lower() in ALLOWED_RESPONSE_HEADERS
        }

        if status >= 500:
            log.warning("Upstream error %d on %s %s", status, request.method, decoded_path)
            return JSONResponse({"error": "upstream_error"}, status_code=status)

        # The body is already read and decompressed, so its length is recomputed.
        return Response(content=resp.content, status_code=status, headers=resp_headers)
    except httpx.TimeoutException:
        return JSONResponse({"error": "upstream_timeout"}, status_code=504)
    except httpx.ConnectError:
        return JSONResponse({"error": "upstream_unreachable"}, status_code=502)
    except Exception as e:
        log.error("Proxy error: %s", e)
        return JSONResponse({"error": "proxy_error"}, status_code=502)


@app.get("/")
async def index():
    # CRITICAL FIX: Path.read_text() is synchronous I/O that blocks the
    # event loop. Move to a thread pool.
    html = await asyncio.to_thread((static_dir / "index.html").read_text)
    return HTMLResponse(html)


app.mount("/static", StaticFiles(directory=str(static_dir)), name="static")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=5000)
