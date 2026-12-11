"""
Security middleware for Hombre: rate limiting, request logging, role-based auth.

Roles:
  admin   – full access (create, delete, settings, export, import)
  editor  – create/edit peers, sessions, chat; no delete/settings
  viewer  – read-only (view, export)

Configuration via environment variables:
  DASHBOARD_USER / DASHBOARD_PASSWORD          – single-user (backward compat)
  DASHBOARD_USERS=user1:pass1:admin,user2:pass2:viewer  – multi-user
  HOMBRE_LOG_DIR                               – log directory (default: logs)
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import os
import re
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

from routes.supabase import get_admin_client, get_client, is_configured as supabase_configured

log = logging.getLogger("hombre")

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

HONCHO_URL = os.environ.get("HONCHO_URL", "http://localhost:8000")
LOG_DIR = Path(os.environ.get("HOMBRE_LOG_DIR", "logs"))

ROLE_PERMISSIONS: dict[str, set[str]] = {
    "admin":  {"read", "write", "delete", "settings", "export", "import"},
    "editor": {"read", "write", "export"},
    "viewer": {"read", "export"},
}

# Endpoint → required permission
# POST/PUT/DELETE on /api/settings/*    → settings
# DELETE on /api/workspaces/*           → delete
# POST on /api/workspaces/* (create)    → write
# POST /api/peers/*, /api/sessions/*    → write
# Everything else (GET)                 → read

# Rate limits: (requests_per_minute, path_prefix)
RATE_LIMITS: list[tuple[int, str]] = [
    (30,  "/api/settings/"),
    (120, "/api/workspaces/"),
    (30,  "/api/peers/"),
    (30,  "/api/sessions/"),
    (30,  "/api/messages/"),
    (5,   "/api/chat"),         # chat endpoint (expensive)
]
_CHAT_PATH_RE = re.compile(r"^/api/workspaces/[^/]+/peers/[^/]+/chat$")
DEFAULT_RATE_LIMIT = 60  # requests/minute for unlisted endpoints

RATE_LIMIT_WINDOW = 60  # seconds

_PUBLIC_PATHS = {
    "/api/health",
    "/api/auth/status",
    "/api/auth/login",
    "/api/auth/magic-link",
    "/api/auth/logout",
    "/",
}


def _is_public_path(path: str) -> bool:
    return path.startswith("/static") or path in _PUBLIC_PATHS


_SETTINGS_METHODS = {"POST", "PUT", "DELETE"}
_DELETE_PATTERNS = [
    re.compile(r"^/api/workspaces/[^/]+$"),
    re.compile(r"^/api/workspaces/[^/]+/sessions/[^/]+$"),
]


# Honcho v3 reads with POST (lists, search, chat, representation), so a POST is
# not by itself a write. These POSTs change nothing and need only "read".
_W = r"/api/workspaces/[^/]+"
_READ_POST_PATTERNS = [
    re.compile(p) for p in (
        r"^/api/workspaces/list$",
        rf"^{_W}/(peers|sessions|conclusions|dreams|scopes)/list(/all)?$",
        rf"^{_W}/sessions/[^/]+/messages/list(/all)?$",
        rf"^{_W}/scopes/[^/]+/sessions/list$",
        rf"^{_W}/conclusions/query$",
        rf"^{_W}/search$",
        rf"^{_W}/(peers|sessions)/[^/]+/search$",
        rf"^{_W}/peers/[^/]+/(representation|sessions)$",
        # Chat queries memory; it does not change it.
        rf"^{_W}/chat$",
        rf"^{_W}/peers/[^/]+/chat$",
        r"^/api/workspaces/merge/preview$",
        r"^/api/soft-delete/check$",
    )
]
_EXPORT_POST = re.compile(r"^/api/export/(workspace|peer|conclusions)/")
_IMPORT_POST = re.compile(r"^/api/export/import/")


def infer_permission(request: Request) -> str:
    """Infer the required RBAC permission for a request."""
    path = request.url.path
    method = request.method

    if path.startswith("/api/settings/") and method in _SETTINGS_METHODS:
        return "settings"

    if method == "POST":
        if _IMPORT_POST.match(path):
            return "import"
        if _EXPORT_POST.match(path):
            return "export"
        if any(p.match(path) for p in _READ_POST_PATTERNS):
            return "read"

    if method == "DELETE":
        for pat in _DELETE_PATTERNS:
            if pat.match(path):
                return "delete"
        return "delete"

    if method in {"POST", "PUT"}:
        return "write"

    return "read"


# ---------------------------------------------------------------------------
# Rate Limiter
# ---------------------------------------------------------------------------

class RateLimiter:
    """Simple in-memory sliding-window rate limiter."""

    def __init__(self) -> None:
        self._requests: dict[str, list[float]] = defaultdict(list)

    def _client_key(self, request: Request) -> str:
        """Build a per-client rate-limit key from IP + hashed auth header."""
        ip = request.client.host if request.client else "unknown"
        auth = request.headers.get("authorization", "")
        auth_hash = hashlib.sha256(auth.encode("utf-8")).hexdigest()[:16] if auth else "anon"
        return f"{ip}:{auth_hash}"

    def is_allowed(self, key: str, limit: int, window: int = RATE_LIMIT_WINDOW) -> bool:
        now = time.time()
        # Evict expired entries for this key
        self._requests[key] = [t for t in self._requests[key] if now - t < window]
        # Prune stale keys periodically to bound memory
        if len(self._requests) > 1000:
            stale = [
                k for k, ts in self._requests.items()
                if k != key and not any(now - t < window for t in ts)
            ]
            for k in stale:
                del self._requests[k]
        if len(self._requests[key]) >= limit:
            return False
        self._requests[key].append(now)
        return True

    def get_limit(self, path: str) -> tuple[int, str]:
        """Return (limit, prefix) for the matching rule."""
        if _CHAT_PATH_RE.match(path) or path.startswith("/api/chat"):
            return 5, "/api/chat"
        for limit, prefix in RATE_LIMITS:
            if path.startswith(prefix):
                return limit, prefix
        return DEFAULT_RATE_LIMIT, ""

    def retry_after(self, key: str) -> int:
        """Seconds until the oldest request in the window expires."""
        if not self._requests[key]:
            return 0
        oldest = self._requests[key][0]
        return max(1, int(RATE_LIMIT_WINDOW - (time.time() - oldest)))


# ---------------------------------------------------------------------------
# Access Logger
# ---------------------------------------------------------------------------

class AccessLogger:
    """Rotating access log writer."""

    def __init__(self, log_dir: Path = LOG_DIR) -> None:
        self._log_dir = log_dir
        self._log_dir.mkdir(parents=True, exist_ok=True)
        self._log_file = self._log_dir / "access.log"
        self._rotate()

    def _rotate(self) -> None:
        """Rotate log if > 5 MB."""
        try:
            if self._log_file.exists() and self._log_file.stat().st_size > 5 * 1024 * 1024:
                ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
                self._log_file.rename(self._log_dir / f"access-{ts}.log")
                # Prune old rotated logs (keep last 5)
                rotated = sorted(self._log_dir.glob("access-*.log"))
                for old in rotated[:-5]:
                    old.unlink(missing_ok=True)
        except OSError:
            pass

    def log(
        self,
        method: str,
        path: str,
        status: int,
        duration_ms: float,
        client_ip: str = "",
        user: str = "",
        detail: str = "",
    ) -> None:
        now = datetime.now(timezone.utc).isoformat()
        parts = [
            now,
            method,
            str(status),
            f"{duration_ms:.1f}ms",
            path,
        ]
        if client_ip:
            parts.append(f"ip={client_ip}")
        if user:
            parts.append(f"user={user}")
        if detail:
            parts.append(detail)
        line = " ".join(parts) + "\n"
        try:
            self._rotate()
            with open(self._log_file, "a") as f:
                f.write(line)
        except OSError as e:
            log.warning("Failed to write access log: %s", e)


# ---------------------------------------------------------------------------
# User store (parsed from env)
# ---------------------------------------------------------------------------

_users_cache: dict[str, dict[str, str]] = {}


def _parse_users() -> dict[str, dict[str, str]]:
    """
    Build users dict from environment and populate the module-level
    ``_users_cache`` so that other modules (e.g. settings routes) can
    read / mutate the same dict.

    Supports two modes:
      1. Single user:  DASHBOARD_USER + DASHBOARD_PASSWORD + DASHBOARD_ROLE
      2. Multi user:   DASHBOARD_USERS=user1:pass1:admin,user2:pass2:viewer
    """
    users: dict[str, dict[str, str]] = {}

    multi = os.environ.get("DASHBOARD_USERS", "")
    if multi:
        for entry in multi.split(","):
            entry = entry.strip()
            if not entry:
                continue
            parts = entry.split(":")
            if len(parts) == 3:
                uname, pwd, role = parts
                if role in ROLE_PERMISSIONS:
                    users[uname] = {"password": pwd, "role": role}
            elif len(parts) == 2:
                uname, pwd = parts
                users[uname] = {"password": pwd, "role": "admin"}
    else:
        user = os.environ.get("DASHBOARD_USER", "")
        pwd = os.environ.get("DASHBOARD_PASSWORD", "")
        role = os.environ.get("DASHBOARD_ROLE", "admin")
        if user and pwd:
            if role not in ROLE_PERMISSIONS:
                role = "admin"
            users[user] = {"password": pwd, "role": role}

    # Update the module-level cache in-place so that every holder of a
    # reference to ``_users_cache`` (including RoleBasedAuthMiddleware)
    # sees the new data.
    _users_cache.clear()
    _users_cache.update(users)
    return _users_cache


# ---------------------------------------------------------------------------
# Middleware: Rate Limiting
# ---------------------------------------------------------------------------

class RateLimitMiddleware(BaseHTTPMiddleware):
    def __init__(self, app) -> None:
        super().__init__(app)
        self.limiter = RateLimiter()

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        # Skip health, static, and auth status
        if request.url.path.startswith("/static") or request.url.path in {"/api/health", "/api/auth/status"}:
            return await call_next(request)

        limit, prefix = self.limiter.get_limit(request.url.path)
        key = f"{self.limiter._client_key(request)}:{prefix}"

        if not self.limiter.is_allowed(key, limit):
            retry = self.limiter.retry_after(key)
            log.warning(
                "Rate limit exceeded: %s %s (limit=%d/min)",
                request.method, request.url.path, limit,
            )
            return JSONResponse(
                {"error": "rate_limit_exceeded", "retry_after": retry},
                status_code=429,
                headers={"Retry-After": str(retry)},
            )
        return await call_next(request)


# ---------------------------------------------------------------------------
# Middleware: Request Logging
# ---------------------------------------------------------------------------

class RequestLoggingMiddleware(BaseHTTPMiddleware):
    def __init__(self, app) -> None:
        super().__init__(app)
        self.logger = AccessLogger()

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        start = time.time()
        response = await call_next(request)
        duration_ms = (time.time() - start) * 1000

        client_ip = request.client.host if request.client else "unknown"
        user = getattr(request.state, "user", "") or ""

        # Don't log static assets
        if not request.url.path.startswith("/static"):
            # CRITICAL FIX: AccessLogger.log() does sync filesystem I/O (stat,
            # rename, glob, unlink, open, write). In BaseHTTPMiddleware this
            # blocks the event loop for ALL concurrent requests. Move to a
            # thread pool.
            await asyncio.to_thread(
                self.logger.log,
                method=request.method,
                path=request.url.path,
                status=response.status_code,
                duration_ms=duration_ms,
                client_ip=client_ip,
                user=user,
            )

        return response


# ---------------------------------------------------------------------------
# Middleware: Role-Based Authentication
# ---------------------------------------------------------------------------

class RoleBasedAuthMiddleware(BaseHTTPMiddleware):
    """
    Enhanced Basic Auth with role support.

    Backward-compatible: if DASHBOARD_USER/DASHBOARD_PASSWORD are set, that
    user gets admin role. If DASHBOARD_USERS is set, multi-user mode.

    Sets request.state.user, request.state.role, request.state.permissions.
    """

    # Paths that require the 'settings' permission (POST/PUT/DELETE)
    _SETTINGS_METHODS = {"POST", "PUT", "DELETE"}
    # Patterns for destructive operations requiring 'delete' permission
    _DELETE_PATTERNS = [
        re.compile(r"^/api/workspaces/[^/]+$"),             # DELETE workspace
        re.compile(r"^/api/workspaces/[^/]+/sessions/[^/]+$"),  # DELETE session
    ]

    def __init__(self, app) -> None:
        super().__init__(app)
        self.users = _parse_users()
        self._401 = JSONResponse(
            {"error": "unauthorized"},
            status_code=401,
            headers={"WWW-Authenticate": 'Basic realm="Hombre"'},
        )
        if not self.users:
            log.warning(
                "No DASHBOARD_USER/DASHBOARD_PASSWORD or DASHBOARD_USERS set — "
                "authentication disabled (open access)"
            )

    def _check_basic_auth(self, auth_header: str) -> tuple[str, str] | None:
        """Return (username, role) or None."""
        if not auth_header.startswith("Basic "):
            return None
        try:
            decoded = base64.b64decode(auth_header[6:]).decode("utf-8")
            user, _, password = decoded.partition(":")
        except Exception:
            return None

        for uname, info in self.users.items():
            if hmac.compare_digest(user, uname) and hmac.compare_digest(password, info["password"]):
                return uname, info["role"]
        return None

    def _infer_permission(self, request: Request) -> str:
        """Infer the required permission for this request."""
        return infer_permission(request)

    def _has_permission(self, permissions: set[str], required: str) -> bool:
        return required in permissions

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        # Skip health, static, auth routes, and index
        if _is_public_path(request.url.path):
            return await call_next(request)

        # Already authenticated & authorized by SupabaseAuthMiddleware
        if getattr(request.state, "auth_method", None) == "supabase":
            return await call_next(request)

        # No Basic Auth users configured
        if not self.users:
            if supabase_configured():
                return self._401
            request.state.user = ""
            request.state.role = ""
            request.state.permissions = ROLE_PERMISSIONS["viewer"]
            return await call_next(request)

        auth = request.headers.get("authorization", "")
        result = self._check_basic_auth(auth)
        if result is None:
            return self._401

        username, role = result
        permissions = ROLE_PERMISSIONS.get(role, ROLE_PERMISSIONS["viewer"])

        # Set state for downstream use
        request.state.user = username
        request.state.role = role
        request.state.permissions = permissions

        # Check role-based permission
        required = self._infer_permission(request)
        if not self._has_permission(permissions, required):
            log.warning(
                "Access denied: user=%s role=%s required=%s path=%s",
                username, role, required, request.url.path,
            )
            return JSONResponse(
                {"error": "forbidden", "required_permission": required},
                status_code=403,
            )

        return await call_next(request)


# ---------------------------------------------------------------------------
# Middleware: Enhanced Security Headers
# ---------------------------------------------------------------------------

class EnhancedSecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Adds HSTS, XSS protection, improved CSP."""

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        response = await call_next(request)

        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
        response.headers["X-XSS-Protection"] = "1; mode=block"

        # HSTS (only on HTTPS or when behind proxy)
        proto = request.headers.get("x-forwarded-proto", request.url.scheme)
        if proto == "https":
            response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

        # CSP - allow inline styles for modals, Google Fonts for stylesheet + font assets
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self'; "
            "style-src 'self' 'unsafe-inline' fonts.googleapis.com; "
            "font-src 'self' fonts.googleapis.com fonts.gstatic.com; "
            "img-src 'self' data:; "
            "connect-src 'self'; "
            "frame-ancestors 'none'"
        )

        return response


# ---------------------------------------------------------------------------
# Middleware: Supabase JWT Authentication
# ---------------------------------------------------------------------------

class SupabaseAuthMiddleware(BaseHTTPMiddleware):
    """
    Authenticate requests using Supabase JWT tokens.

    If Supabase is not configured, this middleware is a no-op and passes
    requests through to the next middleware (Basic Auth, etc.).

    Sets request.state.user, request.state.role, request.state.permissions
    on successful auth.
    """

    # Map Supabase roles to Hombre permission sets
    _ROLE_MAP = {
        "admin":  ROLE_PERMISSIONS["admin"],
        "editor": ROLE_PERMISSIONS["editor"],
        "viewer": ROLE_PERMISSIONS["viewer"],
    }

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        # Skip if Supabase not configured
        if not supabase_configured():
            return await call_next(request)

        # Skip health, static, auth routes, and index
        if _is_public_path(request.url.path):
            return await call_next(request)

        # Get Authorization header
        auth = request.headers.get("authorization", "")

        # Check for Bearer token (Supabase JWT)
        if auth.startswith("Bearer "):
            token = auth[7:]
            try:
                client = get_admin_client() or get_client()
                if not client:
                    log.warning("Supabase client not available for auth")
                    return JSONResponse({"error": "unauthorized"}, status_code=401)

                # CRITICAL FIX: supabase-py's auth.get_user() is a synchronous
                # HTTP call that blocks the entire asyncio event loop. Wrap it
                # in a thread so other requests (including health checks) can
                # still be served.
                user = await asyncio.to_thread(client.auth.get_user, token)
                if user and user.user:
                    role = self._get_role(user.user)
                    permissions = self._ROLE_MAP.get(role, ROLE_PERMISSIONS["viewer"])
                    request.state.user = user.user.email or user.user.id or "supabase_user"
                    request.state.role = role
                    request.state.permissions = permissions
                    request.state.auth_method = "supabase"

                    required = infer_permission(request)
                    if required not in permissions:
                        log.warning(
                            "Access denied (Supabase): user=%s role=%s required=%s path=%s",
                            request.state.user, role, required, request.url.path,
                        )
                        return JSONResponse(
                            {"error": "forbidden", "required_permission": required},
                            status_code=403,
                        )

                    log.debug("Supabase auth: user=%s role=%s", request.state.user, role)
                    return await call_next(request)
                else:
                    log.warning("Supabase auth: no user returned")
                    return JSONResponse({"error": "unauthorized"}, status_code=401)
            except Exception as e:
                log.warning("Supabase auth failed: %s", e)
                return JSONResponse({"error": "unauthorized"}, status_code=401)

        # Fall through to other auth methods (Basic Auth, etc.)
        return await call_next(request)

    def _get_role(self, user) -> str:
        """Determine user role from Supabase user metadata."""
        # Check user metadata for role, default to 'viewer'
        metadata = getattr(user, "user_metadata", {}) or {}
        role = metadata.get("role", "viewer")
        if role not in self._ROLE_MAP:
            role = "viewer"
        return role


# ---------------------------------------------------------------------------
# Supabase Auth Router
# ---------------------------------------------------------------------------

auth_router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginRequest(BaseModel):
    email: str
    password: str


class MagicLinkRequest(BaseModel):
    email: str


@auth_router.post("/login")
async def auth_login(req: LoginRequest):
    """Authenticate a user with Supabase email and password."""
    if not supabase_configured():
        raise HTTPException(status_code=503, detail="supabase_not_configured")
    client = get_client()
    if not client:
        raise HTTPException(status_code=503, detail="supabase_client_unavailable")

    try:
        resp = await asyncio.to_thread(
            client.auth.sign_in_with_password,
            {"email": req.email.strip(), "password": req.password},
        )
    except Exception as e:
        log.warning("Supabase login failed for %s: %s", req.email, e)
        raise HTTPException(status_code=401, detail="invalid_credentials")

    session = getattr(resp, "session", None)
    user = getattr(resp, "user", None)
    token = getattr(session, "access_token", None) if session else None
    if not token or not user:
        raise HTTPException(status_code=401, detail="invalid_credentials")

    metadata = getattr(user, "user_metadata", {}) or {}
    role = metadata.get("role", "viewer")
    if role not in ROLE_PERMISSIONS:
        role = "viewer"

    return {
        "token": token,
        "user": {
            "id": getattr(user, "id", ""),
            "email": getattr(user, "email", req.email),
            "role": role,
        },
    }


@auth_router.post("/magic-link")
async def auth_magic_link(req: MagicLinkRequest):
    """Send a Supabase magic link / OTP email."""
    if not supabase_configured():
        raise HTTPException(status_code=503, detail="supabase_not_configured")
    client = get_client()
    if not client:
        raise HTTPException(status_code=503, detail="supabase_client_unavailable")

    try:
        await asyncio.to_thread(
            client.auth.sign_in_with_otp,
            {"email": req.email.strip()},
        )
    except Exception as e:
        log.warning("Supabase magic-link failed for %s: %s", req.email, e)
        raise HTTPException(status_code=400, detail="magic_link_failed")

    return {"status": "ok"}


@auth_router.post("/logout")
async def auth_logout():
    """Sign out of the Supabase client session (stateless JWTs are cleared client-side)."""
    if supabase_configured():
        client = get_client()
        if client:
            try:
                await asyncio.to_thread(client.auth.sign_out)
            except Exception as e:
                log.debug("Supabase sign_out ignored: %s", e)
    return {"status": "ok"}
