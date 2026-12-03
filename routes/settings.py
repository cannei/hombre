import os
import re
import json
import asyncio
import shutil
import logging
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, field_validator

from routes.honcho import VALID_ID, honcho_paginate_post, honcho_request as _honcho_request
from routes.supabase import get_admin_client, is_admin_configured, reset_clients
from routes.security import _users_cache, ROLE_PERMISSIONS

log = logging.getLogger("hombre")

router = APIRouter(prefix="/api/settings", tags=["settings"])

HONCHO_ENV_PATH = os.environ.get("HONCHO_ENV_PATH", "")
HONCHO_COMPOSE_DIR = os.environ.get("HONCHO_COMPOSE_DIR", "")

# Hombre's own .env file (for Supabase config etc.)
_HOMBRE_ENV_PATH = Path(os.environ.get("HOMBRE_ENV_PATH", str(Path(__file__).parent.parent / ".env")))

BACKUP_DIR = Path(os.environ.get("HOMBRE_BACKUP_DIR", "/app/data/backups"))
COMPOSE_RESTART_TIMEOUT = 60

DIALECTIC_LEVELS = ["minimal", "low", "medium", "high", "max"]

# Virtual keys the frontend sends — mapped to all dialectic levels on write.
_DIALECTIC_VIRTUAL_KEYS = {
    "DIALECTIC_MODEL": "MODEL_CONFIG__MODEL",
    "DIALECTIC_BASE_URL": "MODEL_CONFIG__OVERRIDES__BASE_URL",
    "DIALECTIC_TRANSPORT": "MODEL_CONFIG__TRANSPORT",
}

WRITABLE_KEYS = {
    "LLM_OPENAI_API_KEY",
    "EMBEDDING_MODEL_CONFIG__MODEL",
    "EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL",
    "EMBEDDING_MODEL_CONFIG__TRANSPORT",
    "EMBEDDING_VECTOR_DIMENSIONS",
    "DERIVER_MODEL_CONFIG__MODEL",
    "DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL",
    "DERIVER_MODEL_CONFIG__TRANSPORT",
    "SUMMARY_MODEL_CONFIG__MODEL",
    "SUMMARY_MODEL_CONFIG__OVERRIDES__BASE_URL",
    "SUMMARY_MODEL_CONFIG__TRANSPORT",
    "DREAM_DEDUCTION_MODEL_CONFIG__MODEL",
    "DREAM_DEDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL",
    "DREAM_DEDUCTION_MODEL_CONFIG__TRANSPORT",
    "DREAM_INDUCTION_MODEL_CONFIG__MODEL",
    "DREAM_INDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL",
    "DREAM_INDUCTION_MODEL_CONFIG__TRANSPORT",
}
# Memory / dreaming / deriver / summary tunables (Honcho v3.7.0 config.py).
# Honcho refuses to start on out-of-range values, so each is validated here
# before it is written to the env file.
BOOL_KEYS = {
    "PEER_CARD_ENABLED",
    "DREAM_ENABLED",
    "DERIVER_ENABLED",
    "DERIVER_FLUSH_ENABLED",
    "SUMMARY_ENABLED",
}
INT_RANGES = {
    "DREAM_DOCUMENT_THRESHOLD": (1, 1000),
    "DREAM_IDLE_TIMEOUT_MINUTES": (1, 1440),
    "DREAM_MIN_HOURS_BETWEEN_DREAMS": (1, 72),
    "DERIVER_WORKERS": (1, 512),
    "DERIVER_REPRESENTATION_BATCH_MAX_AGE_SECONDS": (0, 604800),
    "DERIVER_REPRESENTATION_BATCH_TARGET_INPUT_TOKENS": (128, 16384),
    "SUMMARY_MESSAGES_PER_SHORT_SUMMARY": (1, 100),
    "SUMMARY_MESSAGES_PER_LONG_SUMMARY": (1, 500),
}
DREAM_TYPES = {"omni", "card_refresh"}
SECRET_KEYS = {"LLM_OPENAI_API_KEY", "LLM_ANTHROPIC_API_KEY", "LLM_GEMINI_API_KEY"}

WRITABLE_KEYS |= BOOL_KEYS | set(INT_RANGES) | {"DREAM_ENABLED_TYPES"} | {
    "LLM_ANTHROPIC_API_KEY",
    "LLM_GEMINI_API_KEY",
}


def validate_setting(key: str, value: str) -> str:
    """Return the normalised value for *key* or raise HTTP 400 if invalid."""
    value = value.strip()
    if key in SECRET_KEYS and not value:
        raise HTTPException(status_code=400, detail=f"invalid_value: {key} must not be empty")
    if key in BOOL_KEYS:
        if value.lower() not in ("true", "false"):
            raise HTTPException(status_code=400, detail=f"invalid_value: {key} must be true or false")
        return value.lower()
    if key in INT_RANGES:
        lo, hi = INT_RANGES[key]
        if not re.fullmatch(r"\d+", value) or not (lo <= int(value) <= hi):
            raise HTTPException(status_code=400, detail=f"invalid_value: {key} must be an integer {lo}-{hi}")
        return value
    if key == "DREAM_ENABLED_TYPES":
        extra = {
            t.strip()
            for t in os.environ.get("HONCHO_EXTRA_DREAM_TYPES", "").split(",")
            if t.strip()
        }
        allowed_dream_types = DREAM_TYPES | extra
        try:
            types = json.loads(value)
        except ValueError:
            types = None
        if not isinstance(types, list) or not types or not all(t in allowed_dream_types for t in types):
            raise HTTPException(
                status_code=400,
                detail='invalid_value: DREAM_ENABLED_TYPES must be a JSON list like ["omni","card_refresh"]',
            )
        return json.dumps(types, separators=(",", ":"))
    return value


# Add expanded dialectic level keys (broadcast by write_settings)
for _level in DIALECTIC_LEVELS:
    for _suffix in _DIALECTIC_VIRTUAL_KEYS.values():
        WRITABLE_KEYS.add(f"DIALECTIC_LEVELS__{_level}__{_suffix}")

# ---------------------------------------------------------------------------
# Audit logging
# ---------------------------------------------------------------------------

AUDIT_LOG_DIR = Path(os.environ.get("HOMBRE_LOG_DIR", "logs"))
AUDIT_LOG_FILE = AUDIT_LOG_DIR / "audit.log"

# Strong references to in-flight audit tasks. Without this, asyncio.create_task()
# may garbage-collect the task before it completes (Python destroys tasks that
# aren't awaited and have no other references). The set is auto-pruned via the
# done callback below.
_audit_tasks: set[asyncio.Task] = set()


async def _audit(action: str, user: str = "", detail: str = "") -> None:
    """Append an audit entry to the audit log."""
    now = datetime.now(timezone.utc).isoformat()

    # --- Supabase path ---
    if is_admin_configured():
        await _audit_supabase(action, user, detail, now)

    # --- File-based logging (always, as backup) ---
    await asyncio.to_thread(_write_audit_file, action, user, detail, now)


def _audit_fire_and_forget(action: str, user: str = "", detail: str = "") -> None:
    """Schedule an audit log write without awaiting it.

    Use this for endpoints that are polled frequently (e.g. the sidebar's
    sync status check). A slow or unreachable Supabase must never block the
    user-facing response — the audit log is best-effort, and the file-based
    backup runs in the same background task.

    Trade-off: if the server shuts down before the task completes, the
    entry is lost. Acceptable for non-critical events like status polls.
    The supabase-py client's built-in timeout (~60s with retries) still
    bounds the worst case for the background task itself.
    """
    task = asyncio.create_task(_audit(action, user=user, detail=detail))
    _audit_tasks.add(task)
    task.add_done_callback(_audit_tasks.discard)


def _write_audit_file(action: str, user: str, detail: str, now: str) -> None:
    """Sync helper: write a single audit line to disk."""
    AUDIT_LOG_DIR.mkdir(parents=True, exist_ok=True)
    parts = [now, action]
    if user:
        parts.append(f"user={user}")
    if detail:
        parts.append(detail)
    line = " ".join(parts) + "\n"
    try:
        with open(AUDIT_LOG_FILE, "a") as f:
            f.write(line)
    except OSError as e:
        log.warning("Failed to write audit log: %s", e)


async def _audit_supabase(action: str, user: str, detail: str, timestamp: str) -> None:
    """Insert an audit log entry into Supabase."""
    client = get_admin_client()
    if not client:
        return

    try:
        details = {"raw": detail} if detail else {}
        # CRITICAL FIX: supabase-py's .execute() is a synchronous HTTP call.
        # Wrap in a thread to avoid blocking the event loop.
        await asyncio.to_thread(
            lambda: client.table("audit_logs").insert(
                {
                    "action": action,
                    "username": user or None,
                    "details": details if details else None,
                }
            ).execute()
        )
    except Exception as e:
        log.warning("Failed to write audit log to Supabase: %s", e)


def _get_user(request: Request) -> str:
    """Extract username from request.state (set by auth middleware)."""
    return getattr(getattr(request, "state", None), "user", "") or "anonymous"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _require_env_path():
    if not HONCHO_ENV_PATH:
        raise HTTPException(status_code=403, detail="settings_not_configured")


def _require_compose_dir():
    if not HONCHO_COMPOSE_DIR:
        raise HTTPException(status_code=403, detail="settings_not_configured")


def parse_env_file(path: str) -> dict:
    env = {}
    try:
        content = Path(path).read_text()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="env_file_not_found")
    except PermissionError:
        raise HTTPException(status_code=403, detail="permission_denied")

    for line in content.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" in line:
            key, _, value = line.partition("=")
            env[key.strip()] = value.strip()
    return env


def sanitize_value(value: str) -> str:
    return value.replace("\n", "").replace("\r", "")


def write_env_file(path: str, data: dict) -> None:
    env_path = Path(path)
    if not env_path.exists():
        raise HTTPException(status_code=404, detail="env_file_not_found")

    invalid_keys = set(data.keys()) - WRITABLE_KEYS
    if invalid_keys:
        raise HTTPException(status_code=400, detail=f"invalid_keys: {', '.join(sorted(invalid_keys))}")

    # Validate every value before touching the file.
    for key, value in data.items():
        validate_setting(key, sanitize_value(str(value)))

    # Backup to writable directory before modifying
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    backup_path = BACKUP_DIR / (env_path.name + ".bak")
    shutil.copy2(env_path, backup_path)

    content = env_path.read_text()
    for key, value in data.items():
        sanitized = validate_setting(key, sanitize_value(str(value)))
        pattern = rf"^{re.escape(key)}=.*$"
        new_line = f"{key}={sanitized}"
        if re.search(pattern, content, re.MULTILINE):
            content = re.sub(pattern, lambda _: new_line, content, flags=re.MULTILINE)
        else:
            content = content.rstrip() + "\n" + new_line + "\n"
    env_path.write_text(content)


class SettingsWriteRequest(BaseModel):
    settings: dict


@router.get("/read")
async def read_settings(request: Request):
    _require_env_path()
    user = _get_user(request)
    # CRITICAL FIX: parse_env_file() calls Path.read_text() — synchronous I/O.
    env = await asyncio.to_thread(parse_env_file, HONCHO_ENV_PATH)
    await _audit("settings.read", user=user)
    sections = {
        "llm": {
            # Never return credentials to the browser; blank means unchanged.
            "LLM_OPENAI_API_KEY": "",
            "LLM_ANTHROPIC_API_KEY": "",
            "LLM_GEMINI_API_KEY": "",
        },
        "memory": {
            "PEER_CARD_ENABLED": env.get("PEER_CARD_ENABLED", ""),
            "DREAM_ENABLED": env.get("DREAM_ENABLED", ""),
            "DREAM_ENABLED_TYPES": env.get("DREAM_ENABLED_TYPES", ""),
            "DREAM_DOCUMENT_THRESHOLD": env.get("DREAM_DOCUMENT_THRESHOLD", ""),
            "DREAM_IDLE_TIMEOUT_MINUTES": env.get("DREAM_IDLE_TIMEOUT_MINUTES", ""),
            "DREAM_MIN_HOURS_BETWEEN_DREAMS": env.get("DREAM_MIN_HOURS_BETWEEN_DREAMS", ""),
        },
        "embeddings": {
            "EMBEDDING_MODEL_CONFIG__MODEL": env.get("EMBEDDING_MODEL_CONFIG__MODEL", ""),
            "EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL": env.get("EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "EMBEDDING_MODEL_CONFIG__TRANSPORT": env.get("EMBEDDING_MODEL_CONFIG__TRANSPORT", ""),
            "EMBEDDING_VECTOR_DIMENSIONS": env.get("EMBEDDING_VECTOR_DIMENSIONS", ""),
        },
        "deriver": {
            "DERIVER_MODEL_CONFIG__MODEL": env.get("DERIVER_MODEL_CONFIG__MODEL", ""),
            "DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL": env.get("DERIVER_MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "DERIVER_MODEL_CONFIG__TRANSPORT": env.get("DERIVER_MODEL_CONFIG__TRANSPORT", ""),
            "DERIVER_ENABLED": env.get("DERIVER_ENABLED", ""),
            "DERIVER_WORKERS": env.get("DERIVER_WORKERS", ""),
            "DERIVER_FLUSH_ENABLED": env.get("DERIVER_FLUSH_ENABLED", ""),
            "DERIVER_REPRESENTATION_BATCH_MAX_AGE_SECONDS": env.get("DERIVER_REPRESENTATION_BATCH_MAX_AGE_SECONDS", ""),
            "DERIVER_REPRESENTATION_BATCH_TARGET_INPUT_TOKENS": env.get("DERIVER_REPRESENTATION_BATCH_TARGET_INPUT_TOKENS", ""),
        },
        "dialectic": {
            "DIALECTIC_MODEL": env.get("DIALECTIC_LEVELS__minimal__MODEL_CONFIG__MODEL", ""),
            "DIALECTIC_BASE_URL": env.get("DIALECTIC_LEVELS__minimal__MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "DIALECTIC_TRANSPORT": env.get("DIALECTIC_LEVELS__minimal__MODEL_CONFIG__TRANSPORT", ""),
        },
        "summary": {
            "SUMMARY_MODEL_CONFIG__MODEL": env.get("SUMMARY_MODEL_CONFIG__MODEL", ""),
            "SUMMARY_MODEL_CONFIG__OVERRIDES__BASE_URL": env.get("SUMMARY_MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "SUMMARY_MODEL_CONFIG__TRANSPORT": env.get("SUMMARY_MODEL_CONFIG__TRANSPORT", ""),
            "SUMMARY_ENABLED": env.get("SUMMARY_ENABLED", ""),
            "SUMMARY_MESSAGES_PER_SHORT_SUMMARY": env.get("SUMMARY_MESSAGES_PER_SHORT_SUMMARY", ""),
            "SUMMARY_MESSAGES_PER_LONG_SUMMARY": env.get("SUMMARY_MESSAGES_PER_LONG_SUMMARY", ""),
        },
        "dream": {
            "DREAM_DEDUCTION_MODEL_CONFIG__MODEL": env.get("DREAM_DEDUCTION_MODEL_CONFIG__MODEL", ""),
            "DREAM_DEDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL": env.get("DREAM_DEDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "DREAM_DEDUCTION_MODEL_CONFIG__TRANSPORT": env.get("DREAM_DEDUCTION_MODEL_CONFIG__TRANSPORT", ""),
            "DREAM_INDUCTION_MODEL_CONFIG__MODEL": env.get("DREAM_INDUCTION_MODEL_CONFIG__MODEL", ""),
            "DREAM_INDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL": env.get("DREAM_INDUCTION_MODEL_CONFIG__OVERRIDES__BASE_URL", ""),
            "DREAM_INDUCTION_MODEL_CONFIG__TRANSPORT": env.get("DREAM_INDUCTION_MODEL_CONFIG__TRANSPORT", ""),
        },
        "advanced": {
            "VECTOR_STORE_TYPE": env.get("VECTOR_STORE_TYPE", ""),
            "AUTH_USE_AUTH": env.get("AUTH_USE_AUTH", ""),
            "CACHE_ENABLED": env.get("CACHE_ENABLED", ""),
            # Connection strings can contain passwords; do not return them.
            "CACHE_URL": "",
            "DB_CONNECTION_URI": "",
        },
    }
    return {"sections": sections, "env_path": HONCHO_ENV_PATH}


# ---------------------------------------------------------------------------
# Supabase configuration (Hombre's own env)
# ---------------------------------------------------------------------------

SUPABASE_ENV_KEYS = ("SUPABASE_URL", "SUPABASE_KEY", "SUPABASE_SERVICE_KEY")


def _mask_key(value: str) -> str:
    """Show first 4 + last 4 chars with **** in between. Short values fully masked."""
    if not value or len(value) <= 8:
        return "****" if value else ""
    return f"{value[:4]}****{value[-4:]}"


def _read_hombre_env() -> dict:
    """Read Hombre's own .env file as a dict.

    Delegates to :func:`parse_env_file`; silently returns an empty dict if the
    file is missing or unreadable (non-fatal for settings reads).
    """
    try:
        return parse_env_file(str(_HOMBRE_ENV_PATH))
    except HTTPException:
        return {}


def _write_hombre_env(data: dict) -> None:
    """Write/replace keys in Hombre's .env file. Creates if missing."""
    env = _read_hombre_env()
    env.update(data)

    lines = []
    for key, value in env.items():
        lines.append(f"{key}={sanitize_value(str(value))}")

    # Backup before modifying (consistent with _write_dashboard_users_to_env)
    if _HOMBRE_ENV_PATH.exists():
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        backup_path = BACKUP_DIR / (_HOMBRE_ENV_PATH.name + ".bak")
        shutil.copy2(_HOMBRE_ENV_PATH, backup_path)

    _HOMBRE_ENV_PATH.parent.mkdir(parents=True, exist_ok=True)
    _HOMBRE_ENV_PATH.write_text("\n".join(lines) + "\n")


@router.get("/supabase")
async def read_supabase_settings(request: Request):
    """Read Supabase config from Hombre's own env vars."""
    user = _get_user(request)
    await _audit("settings.supabase.read", user=user)

    env = _read_hombre_env()
    # Also pull live values from os.environ as fallback
    result = {}
    for key in SUPABASE_ENV_KEYS:
        raw = env.get(key) or os.environ.get(key, "")
        if key == "SUPABASE_URL":
            result[key] = raw
        else:
            result[key] = _mask_key(raw)

    configured = all(os.environ.get(k) for k in SUPABASE_ENV_KEYS)
    return {"supabase": result, "configured": configured}


class SupabaseWriteRequest(BaseModel):
    SUPABASE_URL: str = ""
    SUPABASE_KEY: str = ""
    SUPABASE_SERVICE_KEY: str = ""


@router.post("/supabase")
async def write_supabase_settings(req: SupabaseWriteRequest, request: Request):
    """Write Supabase config to Hombre's .env and set in os.environ."""
    user = _get_user(request)

    data = {
        "SUPABASE_URL": req.SUPABASE_URL.strip(),
        "SUPABASE_KEY": req.SUPABASE_KEY.strip(),
        "SUPABASE_SERVICE_KEY": req.SUPABASE_SERVICE_KEY.strip(),
    }

    # CRITICAL FIX: _write_hombre_env() calls shutil.copy2() and
    # Path.write_text() — synchronous I/O that blocks the event loop.
    await asyncio.to_thread(_write_hombre_env, data)

    # Update os.environ so values take effect immediately
    for key, value in data.items():
        if value:
            os.environ[key] = value
        elif key in os.environ:
            del os.environ[key]
    reset_clients()

    await _audit("settings.supabase.write", user=user, detail=f"keys={list(data.keys())}")
    return {"status": "ok"}


@router.post("/write")
async def write_settings(req: SettingsWriteRequest, request: Request):
    _require_env_path()
    user = _get_user(request)
    data = dict(req.settings)

    # Broadcast dialectic virtual keys to all 5 levels
    dialectic_expansions = {}
    for virtual_key, suffix in _DIALECTIC_VIRTUAL_KEYS.items():
        if virtual_key in data:
            for level in DIALECTIC_LEVELS:
                real_key = f"DIALECTIC_LEVELS__{level}__{suffix}"
                dialectic_expansions[real_key] = data[virtual_key]
            del data[virtual_key]
    data.update(dialectic_expansions)

    changed_keys = list(data.keys())
    # CRITICAL FIX: write_env_file() calls shutil.copy2(), Path.read_text(),
    # and Path.write_text() — all synchronous filesystem operations that block
    # the event loop. Move to a thread pool.
    await asyncio.to_thread(write_env_file, HONCHO_ENV_PATH, data)
    await _audit("settings.write", user=user, detail=f"keys={changed_keys}")
    return {"status": "ok", "env_path": HONCHO_ENV_PATH}


@router.post("/backup")
async def create_backup(request: Request):
    _require_env_path()
    user = _get_user(request)
    env_path = Path(HONCHO_ENV_PATH)
    if not env_path.exists():
        raise HTTPException(status_code=404, detail="env_file_not_found")
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    backup_path = BACKUP_DIR / (env_path.name + ".bak")
    # CRITICAL FIX: shutil.copy2() is synchronous I/O that blocks the event loop.
    await asyncio.to_thread(shutil.copy2, env_path, backup_path)
    await _audit("settings.backup", user=user)
    return {"status": "backed up", "backup_path": str(backup_path)}


@router.get("/backups")
async def list_backups(request: Request):
    """List all .bak files in the backup directory."""
    _require_env_path()
    user = _get_user(request)

    # CRITICAL FIX: iterdir() + stat() are synchronous filesystem operations.
    backups = await asyncio.to_thread(_list_backup_files)
    await _audit("settings.backups.list", user=user)
    return {"backups": backups}


def _list_backup_files() -> list[dict]:
    """Sync helper: list backup files with metadata."""
    if not BACKUP_DIR.exists():
        return []

    backups = []
    for f in sorted(BACKUP_DIR.iterdir()):
        if f.suffix == ".bak" and f.is_file():
            stat = f.stat()
            backups.append({
                "filename": f.name,
                "size": stat.st_size,
                "modified": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
            })
    return backups


class RestoreRequest(BaseModel):
    filename: str | None = None


@router.post("/restore")
async def restore_backup(request: Request, body: RestoreRequest | None = None):
    _require_env_path()
    user = _get_user(request)
    env_path = Path(HONCHO_ENV_PATH)

    if body and body.filename:
        # Validate filename to prevent path traversal
        filename = Path(body.filename).name
        if ".." in filename or "/" in filename or "\\" in filename:
            raise HTTPException(status_code=400, detail="invalid_filename")
        backup_path = BACKUP_DIR / filename
    else:
        backup_path = BACKUP_DIR / (env_path.name + ".bak")

    if not backup_path.exists():
        raise HTTPException(status_code=404, detail="backup_not_found")
    # CRITICAL FIX: shutil.copy2() is synchronous I/O that blocks the event loop.
    await asyncio.to_thread(shutil.copy2, backup_path, env_path)
    await _audit("settings.restore", user=user, detail=f"file={backup_path.name}")
    return {"status": "restored", "file": backup_path.name}


@router.post("/restart")
async def restart_containers(request: Request):
    _require_env_path()
    _require_compose_dir()
    user = _get_user(request)
    await _audit("settings.restart", user=user)
    try:
        proc = await asyncio.create_subprocess_exec(
            "docker", "compose", "up", "-d", "--force-recreate",
            cwd=HONCHO_COMPOSE_DIR,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=COMPOSE_RESTART_TIMEOUT)
        if proc.returncode != 0:
            log.error("Docker compose failed: %s", stderr.decode())
            raise HTTPException(status_code=500, detail="compose_restart_failed")
        return {"status": "restarting", "compose_dir": HONCHO_COMPOSE_DIR}
    except asyncio.TimeoutError:
        raise HTTPException(status_code=500, detail="compose_restart_timeout")
    except FileNotFoundError:
        raise HTTPException(status_code=500, detail="docker_not_found")


# ---------------------------------------------------------------------------
# Dashboard user management
# ---------------------------------------------------------------------------

class DashboardUser(BaseModel):
    username: str
    password: str | None = None
    role: str

    @field_validator("password")
    @classmethod
    def _validate_password(cls, v: str | None) -> str | None:
        if v is not None and len(v) < 8:
            raise ValueError("password must be at least 8 characters")
        return v


class DashboardUsersRequest(BaseModel):
    users: list[DashboardUser]


def _write_dashboard_users_to_env(
    users: list[DashboardUser],
    fallback_passwords: dict[str, str] | None = None,
) -> None:
    """Write the DASHBOARD_USERS env var to Hombre's own .env file."""
    env_path = _HOMBRE_ENV_PATH
    content = env_path.read_text() if env_path.exists() else ""

    # Read existing passwords from current env to preserve when None provided
    existing_passwords: dict[str, str] = dict(fallback_passwords or {})
    match = re.search(r"^DASHBOARD_USERS=(.*)$", content, re.MULTILINE)
    if match:
        for entry in match.group(1).split(","):
            parts = entry.split(":", 2)
            if len(parts) == 3 and parts[1]:
                existing_passwords[parts[0]] = parts[1]

    entries = ",".join([
        f"{u.username}:{u.password if u.password is not None else existing_passwords.get(u.username, '')}:{u.role}"
        for u in users
    ])
    new_line = f"DASHBOARD_USERS={entries}"

    pattern = r"^DASHBOARD_USERS=.*$"
    if re.search(pattern, content, re.MULTILINE):
        content = re.sub(pattern, lambda _: new_line, content, flags=re.MULTILINE)
    else:
        content = (content.rstrip() + "\n" if content.strip() else "") + new_line + "\n"

    if env_path.exists():
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        backup_path = BACKUP_DIR / (env_path.name + ".bak")
        shutil.copy2(env_path, backup_path)

    env_path.parent.mkdir(parents=True, exist_ok=True)
    env_path.write_text(content)


@router.get("/users")
async def list_users(request: Request):
    """List current dashboard users (passwords masked)."""
    user = _get_user(request)
    permissions = getattr(request.state, "permissions", set())
    if "settings" not in permissions:
        raise HTTPException(status_code=403, detail="forbidden")

    result = []
    for uname, info in _users_cache.items():
        result.append({
            "username": uname,
            "password": "••••",
            "role": info["role"],
        })

    await _audit("settings.users.read", user=user)
    return {"users": result}


@router.post("/users")
async def update_users(req: DashboardUsersRequest, request: Request):
    """Update dashboard users — writes Hombre's .env file + updates in-memory cache."""
    user = _get_user(request)
    permissions = getattr(request.state, "permissions", set())
    if "settings" not in permissions:
        raise HTTPException(status_code=403, detail="forbidden")

    # Validate usernames, passwords, and roles
    for u in req.users:
        if not VALID_ID.match(u.username):
            raise HTTPException(status_code=400, detail=f"invalid_username: {u.username}")
        if u.password is not None and any(ch in u.password for ch in (":", ",", "\r", "\n")):
            raise HTTPException(status_code=400, detail="invalid_password_characters")
        if u.role not in ROLE_PERMISSIONS:
            raise HTTPException(
                status_code=400,
                detail=f"invalid_role: {u.role} (valid: {', '.join(sorted(ROLE_PERMISSIONS))})",
            )

    # Snapshot existing passwords before mutating _users_cache
    existing_passwords = {uname: info.get("password", "") for uname, info in _users_cache.items()}

    # CRITICAL FIX: _write_dashboard_users_to_env() calls shutil.copy2(),
    # Path.read_text(), and Path.write_text() — synchronous I/O.
    await asyncio.to_thread(_write_dashboard_users_to_env, req.users, existing_passwords)

    # Update the in-memory cache (same dict object the middleware references)
    # Preserve existing passwords when not provided (None)
    _users_cache.clear()
    for u in req.users:
        password = u.password if u.password is not None else existing_passwords.get(u.username, "")
        _users_cache[u.username] = {"password": password, "role": u.role}

    await _audit("settings.users.write", user=user, detail=f"users={[u.username for u in req.users]}")
    return {"status": "ok", "count": len(req.users)}


# ─── Sync Router ──────────────────────────────────────────────────────────

sync_router = APIRouter(prefix="/api/sync", tags=["sync"])


class SyncTriggerRequest(BaseModel):
    workspace_id: str
    observer: str | None = None
    # Peer being observed; Honcho defaults to the observer (self-card).
    observed: str | None = None
    # Forward-compatible: allow any valid identifier (e.g. "omni", "card_refresh", or future types).
    dream_type: str = "omni"
    # card_refresh only: rebuild the card from stored conclusions.
    rebuild: bool = False


@sync_router.post("/trigger")
async def trigger_sync(req: SyncTriggerRequest, request: Request):
    """Trigger a manual sync (schedule_dream) for the specified workspace.

    Honcho requires ``observer`` and ``dream_type`` in the request body.
    If *observer* is not supplied by the caller we fetch the first peer from
    the workspace so the user never has to think about it.
    """
    if not VALID_ID.match(req.workspace_id):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")
    if not VALID_ID.match(req.dream_type):
        raise HTTPException(status_code=400, detail="invalid_dream_type")
    for peer_field in (req.observer, req.observed):
        if peer_field and not VALID_ID.match(peer_field):
            raise HTTPException(status_code=400, detail="invalid_peer_id")

    user = _get_user(request)

    # --- resolve observer ---------------------------------------------------
    observer = req.observer
    if not observer:
        try:
            peers_data = await _honcho_request(
                "POST",
                f"/workspaces/{req.workspace_id}/peers/list",
                body={"filters": {}},
            )
            items = peers_data.get("items", []) if isinstance(peers_data, dict) else []
            if items:
                observer = items[0].get("id", "")
        except HTTPException:
            pass  # will be caught below if still empty

    if not observer:
        raise HTTPException(
            status_code=400,
            detail="observer_required: no peers found and none supplied",
        )

    _audit_fire_and_forget("sync.trigger", user=user, detail=f"workspace={req.workspace_id} observer={observer}")

    log.info("Triggering manual sync for workspace %s (observer=%s, dream_type=%s)", req.workspace_id, observer, req.dream_type)
    try:
        body: dict = {"observer": observer, "dream_type": req.dream_type}
        if req.observed:
            body["observed"] = req.observed
        if req.rebuild:
            body["rebuild"] = True
        result = await _honcho_request("POST", f"/workspaces/{req.workspace_id}/schedule_dream", body=body)
        return {"status": "sync_triggered", "workspace_id": req.workspace_id, "result": result}
    except HTTPException as e:
        log.warning("Sync trigger failed for %s: %s", req.workspace_id, e.detail)
        raise HTTPException(status_code=502, detail=f"sync_trigger_failed: {e.detail}")


@sync_router.get("/status/{wid}")
async def sync_status(wid: str, request: Request):
    """Get queue status for a workspace (proxies to Honcho queue/status)."""
    if not VALID_ID.match(wid):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")

    user = _get_user(request)
    # Fire-and-forget: the sidebar polls this endpoint every few seconds.
    # A slow Supabase audit write must not block the response or the UI stalls.
    _audit_fire_and_forget("sync.status", user=user, detail=f"workspace={wid}")

    try:
        result = await _honcho_request("GET", f"/workspaces/{wid}/queue/status")
        return result
    except HTTPException as e:
        log.warning("Sync status failed for %s: %s", wid, e.detail)
        raise HTTPException(status_code=502, detail=f"sync_status_failed: {e.detail}")


class SyncBatchRequest(BaseModel):
    workspace_id: str | None = None
    dream_type: str = "card_refresh"
    rebuild: bool = True
    only_missing_cards: bool = True
    skip_unobserved: bool = True


@sync_router.post("/trigger-batch")
async def trigger_sync_batch(req: SyncBatchRequest, request: Request):
    """Schedule a dream for multiple peers (optionally only those missing a peer card)."""
    if req.workspace_id and not VALID_ID.match(req.workspace_id):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")
    if not VALID_ID.match(req.dream_type):
        raise HTTPException(status_code=400, detail="invalid_dream_type")

    user = _get_user(request)
    if req.workspace_id:
        workspace_ids = [req.workspace_id]
    else:
        workspaces = await honcho_paginate_post("/workspaces/list", {}, fallback_keys=("workspaces",))
        workspace_ids = [w["id"] for w in workspaces if w.get("id")]

    scheduled: list[str] = []
    skipped: list[dict[str, str]] = []
    errors: list[dict[str, str]] = []

    for wid in workspace_ids:
        if not VALID_ID.match(wid):
            continue
        try:
            peers = await honcho_paginate_post(
                f"/workspaces/{wid}/peers/list",
                {"filters": {}},
                fallback_keys=("peers",),
            )
        except HTTPException as e:
            errors.append({"peer": wid, "error": str(e.detail)})
            continue

        for peer in peers:
            pid = peer.get("id", "")
            if not pid or not VALID_ID.match(pid):
                continue

            if req.skip_unobserved and (peer.get("configuration") or {}).get("observe_me") is False:
                skipped.append({"peer": f"{wid}/{pid}", "reason": "observe_me_false"})
                continue

            if req.only_missing_cards:
                try:
                    card_resp = await _honcho_request("GET", f"/workspaces/{wid}/peers/{pid}/card")
                    card_items = card_resp.get("peer_card") if isinstance(card_resp, dict) else None
                    if card_items:
                        skipped.append({"peer": f"{wid}/{pid}", "reason": "has_card"})
                        continue
                except HTTPException:
                    pass

            body: dict = {"observer": pid, "dream_type": req.dream_type}
            if req.rebuild:
                body["rebuild"] = True

            try:
                await _honcho_request("POST", f"/workspaces/{wid}/schedule_dream", body=body)
                scheduled.append(f"{wid}/{pid}")
            except HTTPException as e:
                errors.append({"peer": f"{wid}/{pid}", "error": str(e.detail)})

    _audit_fire_and_forget(
        "sync.trigger_batch",
        user=user,
        detail=f"scheduled={len(scheduled)} skipped={len(skipped)} errors={len(errors)}",
    )
    return {
        "status": "ok",
        "scheduled": scheduled,
        "skipped": skipped,
        "errors": errors,
        "scheduled_count": len(scheduled),
        "skipped_count": len(skipped),
    }
