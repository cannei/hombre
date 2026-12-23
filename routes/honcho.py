"""Shared Honcho API client, path validation, and pagination helpers."""

from __future__ import annotations

import logging
import os
import re
import sys
from typing import Any

import httpx
from fastapi import HTTPException

log = logging.getLogger("hombre")

VALID_ID = re.compile(r"^[a-zA-Z0-9_-]+$")


def get_api_prefix() -> str:
    """Return the configured Honcho API version prefix (default '/v3')."""
    raw = os.environ.get("HONCHO_API_PREFIX", "/v3").strip("/")
    return f"/{raw}" if raw else "/v3"


# Honcho IDs are [A-Za-z0-9_-], so no valid path needs an escape or a delimiter.
_UNSAFE_PATH = re.compile(r"[?#%\\\x00-\x1f\x7f]")


def validate_proxy_path(path: str) -> str | None:
    """Return *path* (relative, already URL-decoded once by the server) if it is safe to proxy.

    Permissions are checked against the path as received. A path that would mean
    something else upstream (another layer of %-encoding, a ``?``, dot or empty
    segments) could pass one check and reach a different endpoint, so it is
    rejected rather than cleaned up.
    """
    if _UNSAFE_PATH.search(path):
        return None
    if any(seg in ("", ".", "..") for seg in path.removesuffix("/").split("/")):
        return None
    return path


def get_honcho_client() -> httpx.AsyncClient | None:
    """Get the shared httpx.AsyncClient from the running app module."""
    for key in ("app", "__main__"):
        mod = sys.modules.get(key)
        if mod is not None and getattr(mod, "_client", None) is not None:
            return mod._client
    return None


def _build_honcho_path(path: str) -> str:
    prefix = get_api_prefix()
    clean = path if path.startswith("/") else f"/{path}"
    if clean.startswith(f"{prefix}/") or clean == prefix or re.match(r"^/v\d+(/|$)", clean):
        return clean
    return f"{prefix}{clean}"


async def honcho_request(
    method: str,
    path: str,
    body: Any = None,
    params: Any = None,
) -> Any:
    """Make a request to the Honcho API through the app's httpx client."""
    client = get_honcho_client()
    if client is None:
        raise HTTPException(status_code=503, detail="honcho_client_not_ready")

    target_path = _build_honcho_path(path)
    try:
        if method == "GET":
            resp = await client.get(target_path, params=params)
        elif method == "POST":
            resp = await client.post(target_path, json=body if body is not None else {}, params=params)
        elif method == "PUT":
            resp = await client.put(target_path, json=body if body is not None else {}, params=params)
        elif method == "DELETE":
            if body is not None:
                resp = await client.request("DELETE", target_path, json=body, params=params)
            else:
                resp = await client.delete(target_path, params=params)
        else:
            raise HTTPException(status_code=400, detail=f"unsupported_method: {method}")

        if resp.status_code >= 400:
            detail: Any = ""
            try:
                resp_json = resp.json()
                if isinstance(resp_json, dict) and "detail" in resp_json:
                    detail = resp_json["detail"]
                else:
                    detail = resp_json
            except Exception:
                detail = resp.text
            log.warning("Honcho API error %d on %s %s: %s", resp.status_code, method, target_path, detail)
            raise HTTPException(status_code=resp.status_code, detail=detail)

        try:
            return resp.json()
        except Exception:
            return resp.text

    except httpx.ConnectError as e:
        log.error("Honcho unreachable during %s %s: %s", method, target_path, e)
        raise HTTPException(status_code=502, detail="honcho_unreachable") from e
    except httpx.TimeoutException as e:
        log.error("Honcho timeout on %s %s: %s", method, target_path, e)
        raise HTTPException(status_code=504, detail="honcho_timeout") from e
    except httpx.TransportError as e:
        log.error("Honcho transport error on %s %s: %s", method, target_path, e)
        raise HTTPException(status_code=502, detail=f"honcho_transport_error: {e}") from e
    except HTTPException:
        raise
    except Exception as e:
        log.error("Honcho request failed: %s %s — %s", method, target_path, e)
        raise HTTPException(status_code=502, detail="honcho_proxy_error") from e


def extract_items(result: Any, *fallback_keys: str) -> list[dict]:
    """Extract a list of items from bare-list or paginated-dict Honcho responses."""
    if isinstance(result, list):
        return result
    if isinstance(result, dict):
        for key in ("items", *fallback_keys, "results"):
            val = result.get(key)
            if isinstance(val, list):
                return val
    return []


async def honcho_paginate_post(
    path: str,
    body: dict | None = None,
    size: int = 100,
    max_pages: int = 1000,
    fallback_keys: tuple[str, ...] = (),
) -> list[dict]:
    """Fetch every page of a Honcho POST list endpoint.

    An error on any page raises: a partial list looks complete to the caller,
    which then exports, merges or compares against missing items.
    """
    all_items: list[dict] = []
    for page in range(1, max_pages + 1):
        result = await honcho_request(
            "POST",
            path,
            body=body if body is not None else {},
            params={"page": page, "size": size},
        )
        items = extract_items(result, *fallback_keys)
        all_items.extend(items)
        if len(items) < size or (isinstance(result, dict) and page >= result.get("pages", 1)):
            return all_items
    log.warning("Stopped listing %s after %d pages", path, max_pages)
    return all_items
