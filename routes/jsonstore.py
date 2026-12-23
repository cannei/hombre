"""Small JSON files on disk: atomic writes, and a damaged file is never overwritten."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from pathlib import Path

from fastapi import HTTPException

log = logging.getLogger("hombre")


def load_json(path: Path, keys: tuple[str, ...]) -> dict:
    """Read a ``{key: [...]}`` file. A missing file or key reads as empty lists.

    A damaged or unreadable file raises instead of reading as empty: the next
    save would otherwise replace everything it held.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not all(isinstance(data.get(k, []), list) for k in keys):
            raise ValueError("unexpected structure")
    except FileNotFoundError:
        data = {}
    except (ValueError, OSError) as e:
        log.error("Cannot read %s: %s", path, e)
        raise HTTPException(status_code=500, detail=f"unreadable_data_file: {path.name}") from e
    return {**data, **{k: data.get(k, []) for k in keys}}


def save_json(path: Path, data: dict) -> None:
    """Write *data* atomically (temporary file, then rename)."""
    tmp_path = ""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=path.parent, prefix=f".{path.stem}-", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(data, indent=2))
        os.replace(tmp_path, path)
    except OSError as e:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)
        log.error("Failed to write %s: %s", path, e)
        raise HTTPException(status_code=500, detail="failed_to_save") from e
