"""
Export/Import routes for Hombre.

Provides endpoints to export workspace data (peers, sessions, conclusions, messages)
to a portable JSON format, and import from that format into a workspace.
"""

import json
import os
import asyncio
import logging
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel

from routes.honcho import (
    VALID_ID,
    honcho_paginate_post,
    honcho_request as _honcho_request,
)
from routes.jsonstore import load_json, save_json

log = logging.getLogger("hombre")

router = APIRouter(prefix="/api/export", tags=["export"])
workspace_router = APIRouter(prefix="/api/workspaces", tags=["workspaces"])

EXPORT_VERSION = "1.0"
MAX_IMPORT_SIZE = 10 * 1024 * 1024  # 10MB limit for import files

TRASH_DIR = Path(os.environ.get("HOMBRE_DATA_DIR", "data")) / "trash"
_trash_lock = asyncio.Lock()

# ─── Helpers ──────────────────────────────────────────────────────────────


def validate_export_format(data: dict) -> tuple[bool, str]:
    """Validate the JSON structure of an import file.

    Returns (is_valid, error_message).
    """
    if not isinstance(data, dict):
        return False, "Root must be a JSON object"

    if not data.get("hombre_export"):
        return False, "Missing or false 'hombre_export' field"

    if not data.get("version"):
        return False, "Missing 'version' field"

    if not data.get("export_date"):
        return False, "Missing 'export_date' field"

    if not data.get("workspace_id"):
        return False, "Missing 'workspace_id' field"

    data_section = data.get("data")
    if not isinstance(data_section, dict):
        return False, "Missing or invalid 'data' section"

    for key in ("peers", "sessions", "conclusions"):
        if key not in data_section:
            return False, f"Missing '{key}' in data section"
        if not isinstance(data_section[key], list):
            return False, f"'data.{key}' must be an array"
        if not all(isinstance(item, dict) for item in data_section[key]):
            return False, f"'data.{key}' must contain objects"

    if "messages" in data_section and not isinstance(data_section["messages"], dict):
        return False, "'data.messages' must be an object (keyed by session_id)"

    return True, ""


async def _export_messages(wid: str, sessions: list[dict]) -> tuple[dict[str, list[dict]], list[str]]:
    """All messages keyed by session ID, and a warning for each session that failed."""
    warnings: list[str] = []
    slots = asyncio.Semaphore(8)

    async def fetch(sid: str) -> list[dict]:
        async with slots:
            try:
                return await honcho_paginate_post(
                    f"/workspaces/{wid}/sessions/{sid}/messages/list",
                    {"filters": {}},
                    fallback_keys=("messages",),
                )
            except HTTPException as e:
                log.warning("Failed to export messages for session %s: %s", sid, e.detail)
                warnings.append(f"messages of session '{sid}' are missing: {e.detail}")
                return []

    ids = [s["id"] for s in sessions if s.get("id")]
    return dict(zip(ids, await asyncio.gather(*(fetch(sid) for sid in ids)), strict=True)), warnings


def _strip_internal_fields(items: list[dict]) -> list[dict]:
    """Remove any Honcho-internal fields that shouldn't be in an export."""
    cleaned = []
    for item in items:
        cleaned.append({k: v for k, v in item.items() if not k.startswith("_")})
    return cleaned


# ─── Trash Helpers ────────────────────────────────────────────────────────


def _load_trash() -> dict:
    """Load trashed conclusions from disk."""
    return load_json(TRASH_DIR / "conclusions.json", ("conclusions",))


def _save_trash(data: dict) -> None:
    """Persist trashed conclusions to disk atomically."""
    save_json(TRASH_DIR / "conclusions.json", data)


# ─── Export Endpoints ─────────────────────────────────────────────────────


@router.post("/workspace/{wid}")
async def export_workspace(wid: str):
    """Export entire workspace: peers, sessions, conclusions, messages.

    Returns a JSON file with all data and metadata.
    """
    if not VALID_ID.match(wid):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")

    log.info("Exporting workspace %s", wid)

    raw_peers = await honcho_paginate_post(f"/workspaces/{wid}/peers/list", {"filters": {}}, fallback_keys=("peers",))
    raw_sessions = await honcho_paginate_post(f"/workspaces/{wid}/sessions/list", {"filters": {}}, fallback_keys=("sessions",))
    raw_conclusions = await honcho_paginate_post(f"/workspaces/{wid}/conclusions/list", {"filters": {}}, fallback_keys=("conclusions",))

    peers = _strip_internal_fields(raw_peers)
    sessions = _strip_internal_fields(raw_sessions)
    conclusions = _strip_internal_fields(raw_conclusions)

    messages, warnings = await _export_messages(wid, sessions)

    export: dict = {
        "hombre_export": True,
        "version": EXPORT_VERSION,
        "export_date": datetime.now(timezone.utc).isoformat(),
        "workspace_id": wid,
        "data": {
            "peers": peers,
            "sessions": sessions,
            "conclusions": conclusions,
            "messages": messages,
        },
        # Not empty: this file is not a complete backup.
        "warnings": warnings,
    }

    log.info(
        "Export complete: %d peers, %d sessions, %d conclusions, %d message sessions",
        len(peers), len(sessions), len(conclusions), len(messages),
    )
    return export


@router.post("/peer/{wid}/{pid}")
async def export_peer(wid: str, pid: str):
    """Export a single peer's data: peer info, representation, card, and related messages."""
    if not VALID_ID.match(wid) or not VALID_ID.match(pid):
        raise HTTPException(status_code=400, detail="invalid_id")

    log.info("Exporting peer %s/%s", wid, pid)

    # Get peer info
    peers_list = await honcho_paginate_post(f"/workspaces/{wid}/peers/list", {"filters": {}}, fallback_keys=("peers",))
    peer = next((p for p in peers_list if p.get("id") == pid), None)
    if not peer:
        raise HTTPException(status_code=404, detail="peer_not_found")

    # Get representation and card
    try:
        representation = await _honcho_request("POST", f"/workspaces/{wid}/peers/{pid}/representation", {})
    except HTTPException:
        representation = {}

    try:
        card = await _honcho_request("GET", f"/workspaces/{wid}/peers/{pid}/card")
    except HTTPException:
        card = {}

    # Get conclusions for this peer
    conclusions_list = await honcho_paginate_post(
        f"/workspaces/{wid}/conclusions/list",
        {"filters": {"observer_id": pid}},
        fallback_keys=("conclusions",),
    )

    export: dict = {
        "hombre_export": True,
        "version": EXPORT_VERSION,
        "export_date": datetime.now(timezone.utc).isoformat(),
        "workspace_id": wid,
        "peer_id": pid,
        "data": {
            "peer": _strip_internal_fields([peer])[0] if peer else None,
            "representation": representation,
            "card": card,
            "conclusions": _strip_internal_fields(conclusions_list),
        },
    }

    log.info("Peer export complete: %s/%s", wid, pid)
    return export


@router.post("/conclusions/{wid}")
async def export_conclusions(wid: str):
    """Export all conclusions for a workspace."""
    if not VALID_ID.match(wid):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")

    log.info("Exporting conclusions for workspace %s", wid)

    conclusions_list = await honcho_paginate_post(
        f"/workspaces/{wid}/conclusions/list",
        {"filters": {}},
        fallback_keys=("conclusions",),
    )

    export: dict = {
        "hombre_export": True,
        "version": EXPORT_VERSION,
        "export_date": datetime.now(timezone.utc).isoformat(),
        "workspace_id": wid,
        "data": {
            "conclusions": _strip_internal_fields(conclusions_list),
        },
    }

    log.info("Conclusions export complete: %d items", len(export["data"]["conclusions"]))
    return export


# ─── Import Endpoints ─────────────────────────────────────────────────────


class ImportConfirmRequest(BaseModel):
    workspace_id: str
    data: dict
    id_mapping: dict[str, str] | None = None  # old_id -> new_id for conflicts
    conflict_strategy: str = "skip"  # skip | overwrite | rename


class MergeRequest(BaseModel):
    source_workspace_id: str
    target_workspace_id: str
    conflict_strategy: str = "rename"  # skip | rename


# ─── Workspace Helpers ────────────────────────────────────────────────────


# These raise when Honcho fails. Reading a failure as "nothing there" would make
# every ID look free of conflicts.


async def _workspace_exists(wid: str) -> bool:
    """Check if a workspace exists by listing all workspaces."""
    workspaces = await honcho_paginate_post("/workspaces/list", {"filters": {}}, fallback_keys=("workspaces",))
    return any(w.get("id") == wid for w in workspaces)


async def _fetch_ids(wid: str, kind: str) -> set[str]:
    """IDs of all peers or sessions of a workspace."""
    return {item["id"] for item in await _fetch(wid, kind) if item.get("id")}


async def _fetch(wid: str, kind: str) -> list[dict]:
    """All peers or sessions of a workspace."""
    return await honcho_paginate_post(f"/workspaces/{wid}/{kind}/list", {"filters": {}}, fallback_keys=(kind,))


async def _create_missing(
    wid: str, kind: str, source_ids: list[str], strategy: str, suffix: str, id_mapping: dict[str, str] | None = None
) -> dict[str, list]:
    """Create peers or sessions in *wid*, resolving IDs that already exist there.

    strategy: skip | rename | overwrite (create anyway; Honcho keeps the existing one)
    """
    existing = await _fetch_ids(wid, kind)
    singular = kind.removesuffix("s")
    done: dict[str, list] = {"created": [], "skipped": [], "renamed": [], "errors": []}
    for old_id in source_ids:
        new_id = (id_mapping or {}).get(old_id, old_id)
        renamed = False
        if new_id in existing:
            if strategy == "skip":
                done["skipped"].append(old_id)
                continue
            if strategy == "rename":
                new_id = _resolve_conflict_id(new_id, existing, suffix=suffix)
                renamed = True
        try:
            await _honcho_request("POST", f"/workspaces/{wid}/{kind}", {"id": new_id})
        except HTTPException as e:
            done["errors"].append(f"{singular} '{old_id}': {e.detail}")
            log.warning("Failed to create %s %s: %s", singular, old_id, e.detail)
            continue
        existing.add(new_id)
        done["created"].append({"old_id": old_id, "new_id": new_id})
        if renamed:
            done["renamed"].append(old_id)
    return done


def _resolve_conflict_id(base_id: str, existing_ids: set[str], suffix: str = "merged") -> str:
    """Generate a unique ID by appending a suffix with incrementing counter."""
    candidate = f"{base_id}-{suffix}"
    counter = 1
    while candidate in existing_ids:
        candidate = f"{base_id}-{suffix}-{counter}"
        counter += 1
    return candidate


# ─── Merge Preview ────────────────────────────────────────────────────────


async def _check_merge_request(req: MergeRequest) -> None:
    """Shared validation of a merge and its preview."""
    if req.conflict_strategy not in ("skip", "rename"):
        raise HTTPException(status_code=400, detail="conflict_strategy_must_be_skip_or_rename")
    if not VALID_ID.match(req.source_workspace_id) or not VALID_ID.match(req.target_workspace_id):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")
    if req.source_workspace_id == req.target_workspace_id:
        raise HTTPException(status_code=400, detail="source_and_target_must_differ")
    if not await _workspace_exists(req.source_workspace_id):
        raise HTTPException(status_code=404, detail=f"source_workspace_not_found: {req.source_workspace_id}")
    if not await _workspace_exists(req.target_workspace_id):
        raise HTTPException(status_code=404, detail=f"target_workspace_not_found: {req.target_workspace_id}")


@workspace_router.post("/merge/preview")
async def merge_preview(req: MergeRequest):
    """Preview what a merge would do without actually merging anything.

    Shows conflict count, non-conflicting peers, and detailed conflict info.
    """
    await _check_merge_request(req)

    # Fetch peers from both workspaces
    source_peers = await _fetch(req.source_workspace_id, "peers")
    target_peers = await _fetch(req.target_workspace_id, "peers")

    source_peer_ids = {p.get("id", "") for p in source_peers if p.get("id")}
    target_peer_ids = {p.get("id", "") for p in target_peers if p.get("id")}

    conflicts = sorted(source_peer_ids & target_peer_ids)
    non_conflicting = sorted(source_peer_ids - target_peer_ids)

    # Build conflict details with creation dates
    source_peer_map = {p.get("id", ""): p for p in source_peers}
    target_peer_map = {p.get("id", ""): p for p in target_peers}

    conflict_details = []
    for cid in conflicts:
        sp = source_peer_map.get(cid, {})
        tp = target_peer_map.get(cid, {})
        conflict_details.append({
            "id": cid,
            "source_created": sp.get("created_at", sp.get("createdAt", "unknown")),
            "target_created": tp.get("created_at", tp.get("createdAt", "unknown")),
        })

    # Preview sessions too
    source_session_ids = await _fetch_ids(req.source_workspace_id, "sessions")
    target_session_ids = await _fetch_ids(req.target_workspace_id, "sessions")

    session_conflicts = sorted(source_session_ids & target_session_ids)

    result = {
        "source_peers": len(source_peer_ids),
        "target_peers": len(target_peer_ids),
        "source_sessions": len(source_session_ids),
        "target_sessions": len(target_session_ids),
        "peers_non_conflicting": len(non_conflicting),
        "peers_conflicting": len(conflicts),
        "conflicts": conflicts,
        "conflict_details": conflict_details,
        "non_conflicting": non_conflicting,
        "sessions_non_conflicting": len(source_session_ids - target_session_ids),
        "sessions_conflicting": len(session_conflicts),
        "session_conflicts": session_conflicts,
    }

    log.info(
        "Merge preview: %d source peers, %d target peers, %d peer conflicts, %d session conflicts",
        len(source_peer_ids), len(target_peer_ids), len(conflicts), len(session_conflicts),
    )
    return result


# ─── Merge Execute ────────────────────────────────────────────────────────


@workspace_router.post("/merge")
async def merge_workspaces(req: MergeRequest):
    """Merge source workspace into target workspace with conflict detection.

    Handles peer and session merging based on the chosen conflict strategy:
    - skip:     don't copy conflicting items
    - rename:   add -merged suffix (-merged-1, -merged-2, etc.)
    """
    await _check_merge_request(req)
    source_wid, target_wid = req.source_workspace_id, req.target_workspace_id
    log.info("Merging workspace %s -> %s (strategy: %s)", source_wid, target_wid, req.conflict_strategy)

    # Read the whole source before anything is written
    source = {kind: sorted(await _fetch_ids(source_wid, kind)) for kind in ("peers", "sessions")}
    conflicts = sorted(set(source["peers"]) & await _fetch_ids(target_wid, "peers"))
    report: dict = {
        "status": "complete",
        "source": source_wid,
        "target": target_wid,
        "conflicts": conflicts,
        "errors": [],
    }
    for kind, ids in source.items():
        done = await _create_missing(target_wid, kind, ids, req.conflict_strategy, "merged")
        report[f"{kind}_copied"] = len(done["created"])
        report[f"{kind}_skipped"] = len(done["skipped"])
        report[f"{kind}_renamed"] = len(done["renamed"])
        report["errors"] += done["errors"]

    log.info("Merge complete: %s", {k: v if isinstance(v, int) else len(v) for k, v in report.items() if k != "status"})
    return report


# ─── Hard-Delete Endpoints (Honcho proxy) ──────────────────────────────────


@workspace_router.delete("/{wid}/conclusions/{cid}")
async def delete_conclusion(wid: str, cid: str):
    """Move a conclusion to trash and delete from Honcho.

    Saves the conclusion data to a local trash file before removing it
    from Honcho, allowing recovery via the trash/restore endpoint.
    """
    if not VALID_ID.match(wid):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")
    if not VALID_ID.match(cid):
        raise HTTPException(status_code=400, detail="invalid_conclusion_id")

    log.info("Moving conclusion %s to trash and deleting from workspace %s", cid, wid)

    # Without its content the trash entry could not be restored, so a failure here stops the delete.
    conclusion = await _honcho_request("GET", f"/workspaces/{wid}/conclusions/{cid}")
    entry = {
        "workspace_id": wid,
        "conclusion": conclusion,
        "deleted_at": datetime.now(timezone.utc).isoformat(),
    }

    # Save to trash first, and take it back out only if Honcho clearly refused the
    # delete. After a timeout or a 5xx it may be gone, and this is the last copy.
    async with _trash_lock:
        trash = await asyncio.to_thread(_load_trash)
        trash["conclusions"] = [
            t for t in trash["conclusions"]
            if t.get("workspace_id") != wid or (t.get("conclusion") or {}).get("id") != cid
        ] + [entry]
        await asyncio.to_thread(_save_trash, trash)
        try:
            await _honcho_request("DELETE", f"/workspaces/{wid}/conclusions/{cid}")
        except HTTPException as e:
            if 400 <= e.status_code < 500 and e.status_code != 404:
                trash["conclusions"].remove(entry)
                await asyncio.to_thread(_save_trash, trash)
            raise
    return {"status": "deleted", "workspace_id": wid, "conclusion_id": cid}


# ─── Trash Endpoints ──────────────────────────────────────────────────────

trash_router = APIRouter(prefix="/api/trash", tags=["trash"])


@trash_router.get("/conclusions")
async def list_trashed_conclusions():
    """List all conclusions currently in trash."""
    async with _trash_lock:
        return await asyncio.to_thread(_load_trash)


@trash_router.post("/conclusions/{cid}/restore")
async def restore_trashed_conclusion(cid: str):
    """Restore a trashed conclusion back to Honcho.

    Posts the conclusion data back via POST /v3/workspaces/{wid}/conclusions,
    then removes it from the local trash file.
    """
    if not VALID_ID.match(cid):
        raise HTTPException(status_code=400, detail="invalid_conclusion_id")

    async with _trash_lock:
        trash = await asyncio.to_thread(_load_trash)
        idx = next(
            (i for i, item in enumerate(trash["conclusions"]) if item["conclusion"].get("id") == cid),
            None,
        )
        if idx is None:
            raise HTTPException(status_code=404, detail="conclusion_not_found_in_trash")

        item = trash["conclusions"][idx]
        wid = item["workspace_id"]
        conclusion = item["conclusion"]

        if not VALID_ID.match(wid):
            raise HTTPException(status_code=400, detail="invalid_workspace_id")

        log.info("Restoring conclusion %s to workspace %s", cid, wid)

        # Post back to Honcho. Its create endpoint (v3.7.0+) takes a batch of
        # ConclusionCreate, and only the writable fields: the stored copy also
        # carries server fields (id, level, created_at, ...) it rejects.
        create = {k: conclusion.get(k) for k in ("content", "observer_id", "observed_id")}
        missing = [k for k, v in create.items() if not v]
        if missing:
            raise HTTPException(status_code=422, detail=f"trashed_conclusion_missing_fields: {missing}")
        if conclusion.get("session_id"):
            create["session_id"] = conclusion["session_id"]
        created = await _honcho_request("POST", f"/workspaces/{wid}/conclusions", {"conclusions": [create]})
        new_id = created[0].get("id") if isinstance(created, list) and created and isinstance(created[0], dict) else None

        # Remove from trash only once Honcho has it again
        trash["conclusions"].pop(idx)
        await asyncio.to_thread(_save_trash, trash)

    return {"status": "restored", "conclusion_id": cid, "new_conclusion_id": new_id, "workspace_id": wid}


@trash_router.delete("/conclusions/{cid}")
async def permanent_delete_from_trash(cid: str):
    """Permanently delete a conclusion from the trash file."""
    if not VALID_ID.match(cid):
        raise HTTPException(status_code=400, detail="invalid_conclusion_id")

    async with _trash_lock:
        trash = await asyncio.to_thread(_load_trash)
        idx = next(
            (i for i, item in enumerate(trash["conclusions"]) if item["conclusion"].get("id") == cid),
            None,
        )
        if idx is None:
            raise HTTPException(status_code=404, detail="conclusion_not_found_in_trash")

        log.info("Permanently deleting conclusion %s from trash", cid)
        trash["conclusions"].pop(idx)
        await asyncio.to_thread(_save_trash, trash)

    return {"status": "permanently_deleted", "conclusion_id": cid}


@router.post("/import/workspace")
async def import_preview(file: UploadFile = File(...)):
    """Upload a JSON export file and get an import preview with conflict info.

    Returns the parsed data along with any detected conflicts.
    """
    if not file.filename or not file.filename.endswith(".json"):
        raise HTTPException(status_code=400, detail="file_must_be_json")

    # Check file size before reading to prevent memory exhaustion
    if file.size and file.size > MAX_IMPORT_SIZE:
        raise HTTPException(status_code=413, detail=f"file_too_large: max {MAX_IMPORT_SIZE // (1024 * 1024)}MB")

    try:
        content = await file.read()
        data = json.loads(content.decode("utf-8"))
    except json.JSONDecodeError as e:
        raise HTTPException(status_code=400, detail=f"invalid_json: {e}") from e
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="file_must_be_utf8") from None

    # Validate format
    is_valid, error = validate_export_format(data)
    if not is_valid:
        raise HTTPException(status_code=400, detail=f"invalid_export_format: {error}")

    target_ws = data["workspace_id"]
    if not isinstance(target_ws, str) or not VALID_ID.match(target_ws):
        raise HTTPException(status_code=400, detail="invalid_export_format: invalid workspace_id")
    export_data = data.get("data", {})

    # Build conflict report
    conflicts = await _check_conflicts(target_ws, export_data)

    report = {
        "status": "preview",
        "source_workspace": target_ws,
        "export_date": data.get("export_date"),
        "export_version": data.get("version"),
        "summary": {
            "peers": len(export_data.get("peers", [])),
            "sessions": len(export_data.get("sessions", [])),
            "conclusions": len(export_data.get("conclusions", [])),
            "message_sessions": len(export_data.get("messages", {})),
        },
        "conflicts": conflicts,
        "data": export_data,
    }

    log.info("Import preview generated: %s", report["summary"])
    return report


async def _check_conflicts(target_ws: str, export_data: dict) -> dict:
    """Check for existing resources that would conflict with the import."""
    conflicts: dict = {
        "peer_conflicts": [],
        "session_conflicts": [],
        "has_conflicts": False,
        "workspace_exists": await _workspace_exists(target_ws),
    }
    if not conflicts["workspace_exists"]:
        return conflicts

    for kind, key in (("peers", "peer_conflicts"), ("sessions", "session_conflicts")):
        existing = await _fetch_ids(target_ws, kind)
        conflicts[key] = [item["id"] for item in export_data.get(kind, []) if item.get("id") in existing]
    conflicts["has_conflicts"] = bool(conflicts["peer_conflicts"] or conflicts["session_conflicts"])
    return conflicts


@router.post("/import/confirm")
async def import_confirm(req: ImportConfirmRequest):
    """Confirm and execute an import with conflict resolution.

    id_mapping: optional dict mapping old peer/session IDs to new IDs (for rename strategy)
    conflict_strategy: skip | overwrite | rename
    """
    if not VALID_ID.match(req.workspace_id):
        raise HTTPException(status_code=400, detail="invalid_workspace_id")

    if req.conflict_strategy not in ("skip", "overwrite", "rename"):
        raise HTTPException(status_code=400, detail="conflict_strategy_must_be_skip_overwrite_or_rename")

    data = req.data
    source: dict[str, list[str]] = {}
    for kind in ("peers", "sessions"):
        items = data.get(kind, [])
        if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
            raise HTTPException(status_code=400, detail=f"invalid_import_data: {kind}")
        source[kind] = [item["id"] for item in items if item.get("id")]

    log.info("Importing workspace %s with strategy '%s'", req.workspace_id, req.conflict_strategy)

    imported: dict[str, list] = {"errors": []}
    for kind, ids in source.items():
        done = await _create_missing(
            req.workspace_id, kind, ids, req.conflict_strategy, "imported", req.id_mapping
        )
        imported[f"{kind}_created"] = done["created"]
        imported[f"{kind}_skipped"] = done["skipped"]
        imported["errors"] += done["errors"]

    # Note about conclusions and messages
    conclusions_count = len(data.get("conclusions", []))
    message_sessions = len(data.get("messages", {}))

    log.info(
        "Import complete: %d peers created, %d skipped, %d sessions created, %d skipped, %d errors",
        len(imported["peers_created"]),
        len(imported["peers_skipped"]),
        len(imported["sessions_created"]),
        len(imported["sessions_skipped"]),
        len(imported["errors"]),
    )

    result: dict = {
        "status": "complete",
        "workspace_id": req.workspace_id,
        "imported": imported,
        "notes": [],
    }

    if conclusions_count > 0:
        result["notes"].append(
            f"{conclusions_count} conclusions were in the export. "
            "Conclusions are generated by Honcho and cannot be directly imported. "
            "They will be regenerated as conversations occur."
        )

    if message_sessions > 0:
        result["notes"].append(
            f"{message_sessions} message sessions were in the export. "
            "Messages are generated by conversations and cannot be directly imported. "
            "They will be recreated as new sessions begin."
        )

    return result
