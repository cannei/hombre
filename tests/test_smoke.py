"""Regression and smoke tests. Run:  python -m unittest discover -s tests -v

No Honcho needed: the upstream is replaced with an httpx.MockTransport that
records what Hombre sends. These guard the things automated dependency and
base-image updates are most likely to break (routing, query forwarding,
validation, the static frontend) and the bugs fixed against Honcho v3.7.0.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# Must be set before the app modules are imported (read at import time).
_TMP = tempfile.mkdtemp(prefix="hombre-test-")
os.environ["HOMBRE_BACKUP_DIR"] = str(Path(_TMP) / "backups")
os.environ["HOMBRE_LOG_DIR"] = str(Path(_TMP) / "logs")
os.environ.pop("DASHBOARD_USER", None)
os.environ.pop("DASHBOARD_PASSWORD", None)
os.environ.pop("DASHBOARD_USERS", None)
os.environ.setdefault("HONCHO_URL", "http://honcho.test")

import httpx  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
from routes import settings as settings_mod  # noqa: E402


class FakeHoncho:
    """Records every request Hombre makes upstream and answers with `{}`."""

    def __init__(self):
        self.calls = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = request.content.decode() if request.content else ""
        self.calls.append(
            {
                "method": request.method,
                "path": request.url.path,
                "query": dict(request.url.params),
                "json": json.loads(body) if body else None,
            }
        )
        return httpx.Response(200, json={})

    def last(self):
        return self.calls[-1]


class AppTestCase(unittest.TestCase):
    def setUp(self):
        self.fake = FakeHoncho()
        self._ctx = TestClient(app_module.app)
        self.client = self._ctx.__enter__()
        self._orig_client = app_module._client
        # Swap the live upstream client for the recording mock.
        app_module._client = httpx.AsyncClient(
            base_url="http://honcho.test", transport=httpx.MockTransport(self.fake.handler)
        )

    def tearDown(self):
        mock_client = app_module._client
        app_module._client = self._orig_client
        self._ctx.__exit__(None, None, None)
        if mock_client is not None:
            import asyncio
            asyncio.run(mock_client.aclose())


class TestBasics(AppTestCase):
    def test_health(self):
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"status": "ok"})

    def test_index_and_static_assets(self):
        r = self.client.get("/")
        self.assertEqual(r.status_code, 200)
        self.assertIn("Hombre", r.text)
        for asset in ("app.js", "features.js", "style.css"):
            self.assertEqual(self.client.get(f"/static/{asset}").status_code, 200, asset)

    def test_frontend_does_not_use_dead_create_routes(self):
        # Honcho v3.7.0 has POST /peers and /sessions; */create returns 405.
        for path in (ROOT / "static" / "app.js", ROOT / "routes" / "export.py"):
            text = path.read_text()
            self.assertNotIn("/peers/create", text, path.name)
            self.assertNotIn("/sessions/create", text, path.name)


class TestQueryForwarding(AppTestCase):
    """Honcho silently ignores ?target= / ?page= it never receives."""

    def test_get_forwards_target(self):  # served by routes.export.workspace_router
        self.client.get("/api/workspaces/w/peers/p/card?target=other")
        self.assertEqual(self.fake.last()["path"], "/v3/workspaces/w/peers/p/card")
        self.assertEqual(self.fake.last()["query"], {"target": "other"})

    def test_post_forwards_paging(self):  # workspace_router POST
        self.client.post("/api/workspaces/w/dreams/list?page=2&size=5", json={})
        self.assertEqual(self.fake.last()["query"], {"page": "2", "size": "5"})

    def test_put_forwards_target(self):  # generic proxy in app.py
        self.client.put("/api/workspaces/w/peers/p/card?target=other", json={"peer_card": ["x"]})
        call = self.fake.last()
        self.assertEqual(call["method"], "PUT")
        self.assertEqual(call["query"], {"target": "other"})
        self.assertEqual(call["json"], {"peer_card": ["x"]})

    def test_delete_with_body_is_forwarded(self):  # session peer removal
        r = self.client.request("DELETE", "/api/workspaces/w/sessions/s/peers", json=["a"])
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.fake.last()["json"], ["a"])

    def test_path_traversal_rejected(self):
        self.assertEqual(self.client.get("/api/%2e%2e/etc/passwd").status_code, 400)


class TestSyncTrigger(AppTestCase):
    def test_card_refresh_with_observed_and_rebuild(self):
        r = self.client.post(
            "/api/sync/trigger",
            json={"workspace_id": "w", "observer": "a", "observed": "b",
                  "dream_type": "card_refresh", "rebuild": True},
        )
        self.assertEqual(r.status_code, 200, r.text)
        call = self.fake.last()
        self.assertEqual(call["path"], "/v3/workspaces/w/schedule_dream")
        self.assertEqual(
            call["json"],
            {"observer": "a", "observed": "b", "dream_type": "card_refresh", "rebuild": True},
        )

    def test_omni_default_sends_no_rebuild(self):
        self.client.post("/api/sync/trigger", json={"workspace_id": "w", "observer": "a"})
        self.assertEqual(self.fake.last()["json"], {"observer": "a", "dream_type": "omni"})

    def test_rejects_unknown_dream_type_and_bad_ids(self):
        bad_type = self.client.post(
            "/api/sync/trigger", json={"workspace_id": "w", "observer": "a", "dream_type": "../bad"})
        self.assertEqual(bad_type.status_code, 400)
        bad_peer = self.client.post(
            "/api/sync/trigger", json={"workspace_id": "w", "observer": "../x"})
        self.assertEqual(bad_peer.status_code, 400)
        self.assertEqual(self.fake.calls, [])  # nothing reached Honcho

    def test_custom_valid_dream_type_is_forwarded(self):
        r = self.client.post(
            "/api/sync/trigger",
            json={"workspace_id": "w", "observer": "a", "dream_type": "deep_sync"},
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.fake.last()["json"], {"observer": "a", "dream_type": "deep_sync"})


class TestSettingsValidation(unittest.TestCase):
    """Honcho refuses to start on bad or empty values, so Hombre must not write them."""

    def check(self, key, value):
        try:
            return settings_mod.validate_setting(key, value)
        except HTTPException as e:
            return e

    def test_valid_values(self):
        self.assertEqual(self.check("DREAM_ENABLED", "TRUE"), "true")
        self.assertEqual(self.check("DREAM_DOCUMENT_THRESHOLD", "50"), "50")
        self.assertEqual(self.check("DERIVER_REPRESENTATION_BATCH_MAX_AGE_SECONDS", "0"), "0")
        self.assertEqual(
            self.check("DREAM_ENABLED_TYPES", '["omni", "card_refresh"]'), '["omni","card_refresh"]')

    def test_invalid_values(self):
        for key, value in [
            ("DREAM_ENABLED", "yes"), ("DREAM_ENABLED", ""),
            ("DREAM_DOCUMENT_THRESHOLD", "0"), ("DREAM_DOCUMENT_THRESHOLD", "1001"),
            ("DERIVER_WORKERS", "5x"), ("DERIVER_REPRESENTATION_BATCH_TARGET_INPUT_TOKENS", "64"),
            ("DREAM_ENABLED_TYPES", "omni"), ("DREAM_ENABLED_TYPES", "[]"),
            ("DREAM_ENABLED_TYPES", '["evil"]'),
            ("LLM_OPENAI_API_KEY", ""),
        ]:
            self.assertIsInstance(self.check(key, value), HTTPException, f"{key}={value!r}")

    def test_write_env_file_is_all_or_nothing(self):
        env = Path(_TMP) / "honcho.env"
        env.write_text("LOG_LEVEL=INFO\nDREAM_ENABLED=true\n")
        settings_mod.write_env_file(str(env), {"DREAM_ENABLED": "false", "DREAM_DOCUMENT_THRESHOLD": "25"})
        self.assertIn("DREAM_ENABLED=false", env.read_text())
        self.assertIn("DREAM_DOCUMENT_THRESHOLD=25", env.read_text())
        before = env.read_text()
        with self.assertRaises(HTTPException):  # one bad value: nothing is written
            settings_mod.write_env_file(
                str(env), {"DREAM_ENABLED": "true", "SUMMARY_MESSAGES_PER_LONG_SUMMARY": "9999"})
        self.assertEqual(env.read_text(), before)
        for key in ("AUTH_USE_AUTH", "AUTH_JWT_SECRET", "DB_CONNECTION_URI"):
            with self.assertRaises(HTTPException, msg=key):
                settings_mod.write_env_file(str(env), {key: "x"})
        self.assertEqual(env.read_text(), before)


if __name__ == "__main__":
    unittest.main()
