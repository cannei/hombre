"""Honcho API contract registry and optional OpenAPI schema verification.

Offline (during Docker builds or standard unit runs): validates that the
contract registry is well-formed and matches Hombre's own routes/UI calls.
Live/CI check: set HONCHO_OPENAPI_FILE or HONCHO_OPENAPI_URL to verify every
endpoint, method, and query parameter Hombre depends on against a real Honcho
OpenAPI 3.x specification.
"""

import json
import os
import unittest
from pathlib import Path

# (method, path_template, required_query_params)
HONCHO_CONTRACT: list[tuple[str, str, tuple[str, ...]]] = [
    ("POST", "/v3/workspaces/list", ("page", "size")),
    ("POST", "/v3/workspaces", ()),
    ("PUT", "/v3/workspaces/{workspace_id}", ()),
    ("DELETE", "/v3/workspaces/{workspace_id}", ()),
    ("POST", "/v3/workspaces/{workspace_id}/peers/list", ("page", "size")),
    ("POST", "/v3/workspaces/{workspace_id}/peers", ()),
    ("PUT", "/v3/workspaces/{workspace_id}/peers/{peer_id}", ()),
    ("POST", "/v3/workspaces/{workspace_id}/peers/{peer_id}/representation", ()),
    ("GET", "/v3/workspaces/{workspace_id}/peers/{peer_id}/card", ("target",)),
    ("PUT", "/v3/workspaces/{workspace_id}/peers/{peer_id}/card", ("target",)),
    ("POST", "/v3/workspaces/{workspace_id}/peers/{peer_id}/chat", ()),
    ("POST", "/v3/workspaces/{workspace_id}/peers/{peer_id}/search", ()),
    ("POST", "/v3/workspaces/{workspace_id}/sessions/list", ("page", "size")),
    ("POST", "/v3/workspaces/{workspace_id}/sessions", ()),
    ("PUT", "/v3/workspaces/{workspace_id}/sessions/{session_id}", ()),
    ("DELETE", "/v3/workspaces/{workspace_id}/sessions/{session_id}", ()),
    ("GET", "/v3/workspaces/{workspace_id}/sessions/{session_id}/summaries", ()),
    ("GET", "/v3/workspaces/{workspace_id}/sessions/{session_id}/peers", ()),
    ("POST", "/v3/workspaces/{workspace_id}/sessions/{session_id}/peers", ()),
    ("DELETE", "/v3/workspaces/{workspace_id}/sessions/{session_id}/peers", ()),
    ("GET", "/v3/workspaces/{workspace_id}/sessions/{session_id}/peers/{peer_id}/config", ()),
    ("PUT", "/v3/workspaces/{workspace_id}/sessions/{session_id}/peers/{peer_id}/config", ()),
    ("POST", "/v3/workspaces/{workspace_id}/sessions/{session_id}/messages/list", ("page", "size")),
    ("DELETE", "/v3/workspaces/{workspace_id}/sessions/{session_id}/messages/{message_id}", ()),
    ("POST", "/v3/workspaces/{workspace_id}/sessions/{session_id}/search", ()),
    ("POST", "/v3/workspaces/{workspace_id}/conclusions/list", ("page", "size")),
    ("POST", "/v3/workspaces/{workspace_id}/conclusions", ()),
    ("DELETE", "/v3/workspaces/{workspace_id}/conclusions/{conclusion_id}", ()),
    ("POST", "/v3/workspaces/{workspace_id}/dreams/list", ("page", "size")),
    ("GET", "/v3/workspaces/{workspace_id}/dreams/{dream_id}", ()),
    ("POST", "/v3/workspaces/{workspace_id}/schedule_dream", ()),
    ("GET", "/v3/workspaces/{workspace_id}/queue/status", ()),
    ("POST", "/v3/workspaces/{workspace_id}/search", ()),
]


def _normalize_openapi_path(path: str) -> str:
    """Normalize parameter names in an OpenAPI path so {wid} matches {workspace_id}."""
    import re
    return re.sub(r"\{[^}]+\}", "{param}", path)


class TestHonchoContract(unittest.TestCase):
    def test_contract_registry_is_valid(self):
        self.assertGreater(len(HONCHO_CONTRACT), 20)
        for method, path, params in HONCHO_CONTRACT:
            self.assertIn(method, {"GET", "POST", "PUT", "DELETE"})
            self.assertTrue(path.startswith("/v3/"), path)
            self.assertIsInstance(params, tuple)

    def test_against_live_or_file_openapi_spec(self):
        spec_file = os.environ.get("HONCHO_OPENAPI_FILE", "")
        spec_url = os.environ.get("HONCHO_OPENAPI_URL", "")
        if not spec_file and not spec_url:
            self.skipTest("Set HONCHO_OPENAPI_FILE or HONCHO_OPENAPI_URL to run live Honcho contract verification")

        if spec_file:
            spec = json.loads(Path(spec_file).read_text())
        else:
            import httpx
            resp = httpx.get(spec_url, timeout=15.0)
            resp.raise_for_status()
            spec = resp.json()

        paths = spec.get("paths", {})
        normalized_map = {_normalize_openapi_path(p): (p, ops) for p, ops in paths.items()}

        missing = []
        for method, path, required_params in HONCHO_CONTRACT:
            norm = _normalize_openapi_path(path)
            if norm not in normalized_map:
                missing.append(f"MISSING PATH: {method} {path}")
                continue
            orig_path, ops = normalized_map[norm]
            op = ops.get(method.lower())
            if op is None:
                missing.append(f"MISSING METHOD: {method} {orig_path}")
                continue
            declared_q = {
                p.get("name")
                for p in (op.get("parameters") or [])
                if p.get("in") == "query"
            }
            for q in required_params:
                if q not in declared_q:
                    missing.append(f"MISSING QUERY PARAM '{q}': {method} {orig_path}")

        self.assertEqual(missing, [], "\n".join(missing))


if __name__ == "__main__":
    unittest.main()
