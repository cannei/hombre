"""Route tests: user management, env writing, soft-delete, trash, export/import, HONCHO_API_PREFIX."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="hombre-routes-test-")
os.environ.setdefault("HOMBRE_BACKUP_DIR", str(Path(_TMP) / "backups"))
os.environ.setdefault("HOMBRE_LOG_DIR", str(Path(_TMP) / "logs"))
os.environ["HOMBRE_DATA_DIR"] = str(Path(_TMP) / "data")
os.environ.setdefault("HONCHO_URL", "http://honcho.test")

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
from routes import deletes as deletes_mod  # noqa: E402
from routes import export as export_mod  # noqa: E402
from routes import security as sec_mod  # noqa: E402
from routes import settings as settings_mod  # noqa: E402


class RoutesTestCase(unittest.TestCase):
    def setUp(self):
        self._orig_users = dict(sec_mod._users_cache)
        self._orig_hombre_env = settings_mod._HOMBRE_ENV_PATH
        self._orig_data_dir = deletes_mod.DATA_DIR
        self._orig_deleted_file = deletes_mod.DELETED_FILE
        self._orig_trash_dir = export_mod.TRASH_DIR
        self._orig_prefix = os.environ.get("HONCHO_API_PREFIX")

        sec_mod._users_cache.clear()
        self.tmp_dir = Path(tempfile.mkdtemp(dir=_TMP))
        settings_mod._HOMBRE_ENV_PATH = self.tmp_dir / "hombre.env"
        deletes_mod.DATA_DIR = self.tmp_dir / "data"
        deletes_mod.DELETED_FILE = deletes_mod.DATA_DIR / "deleted.json"
        export_mod.TRASH_DIR = self.tmp_dir / "data" / "trash"

        self.calls = []
        self.ctx = TestClient(app_module.app)
        self.client = self.ctx.__enter__()
        self._orig_http = app_module._client

    def tearDown(self):
        mock_http = app_module._client
        app_module._client = self._orig_http
        self.ctx.__exit__(None, None, None)
        if mock_http is not None:
            asyncio.run(mock_http.aclose())
        sec_mod._users_cache.clear()
        sec_mod._users_cache.update(self._orig_users)
        settings_mod._HOMBRE_ENV_PATH = self._orig_hombre_env
        deletes_mod.DATA_DIR = self._orig_data_dir
        deletes_mod.DELETED_FILE = self._orig_deleted_file
        export_mod.TRASH_DIR = self._orig_trash_dir
        if self._orig_prefix is None:
            os.environ.pop("HONCHO_API_PREFIX", None)
        else:
            os.environ["HONCHO_API_PREFIX"] = self._orig_prefix

    def _set_mock(self, handler):
        app_module._client = httpx.AsyncClient(
            base_url="http://honcho.test",
            transport=httpx.MockTransport(handler),
        )

    def test_update_users_preserves_password_and_writes_hombre_env(self):
        sec_mod._users_cache["admin1"] = {"password": "keep-this-password", "role": "admin"}
        r = self.client.post(
            "/api/settings/users",
            json={
                "users": [
                    {"username": "admin1", "password": None, "role": "admin"},
                    {"username": "viewer1", "password": "viewerpass1", "role": "viewer"},
                ]
            },
        )
        # Unauthenticated request when users are configured -> 401
        self.assertEqual(r.status_code, 401)

        import base64
        auth = {"Authorization": "Basic " + base64.b64encode(b"admin1:keep-this-password").decode()}
        r2 = self.client.post(
            "/api/settings/users",
            headers=auth,
            json={
                "users": [
                    {"username": "admin1", "password": None, "role": "admin"},
                    {"username": "viewer1", "password": "viewerpass1", "role": "viewer"},
                ]
            },
        )
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(sec_mod._users_cache["admin1"]["password"], "keep-this-password")
        env_text = settings_mod._HOMBRE_ENV_PATH.read_text()
        self.assertIn("DASHBOARD_USERS=admin1:keep-this-password:admin,viewer1:viewerpass1:viewer", env_text)

        # Reject colon in password
        bad = self.client.post(
            "/api/settings/users",
            headers=auth,
            json={"users": [{"username": "admin1", "password": "bad:password", "role": "admin"}]},
        )
        self.assertEqual(bad.status_code, 400)

    def test_write_env_file_handles_backslashes_safely(self):
        env_file = self.tmp_dir / "honcho.env"
        env_file.write_text("LLM_OPENAI_API_KEY=old\n")
        settings_mod.write_env_file(str(env_file), {"LLM_OPENAI_API_KEY": r"sk-\1\2\end"})
        self.assertIn(r"LLM_OPENAI_API_KEY=sk-\1\2\end", env_file.read_text())

    def test_soft_delete_round_trip(self):
        self._set_mock(lambda req: httpx.Response(200, json={}))
        r1 = self.client.post("/api/soft-delete", json={"type": "peer", "id": "p1", "workspace_id": "w1"})
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["status"], "deleted")

        r_chk = self.client.post("/api/soft-delete/check", json={"type": "peer", "ids": ["p1", "p2"], "workspace_id": "w1"})
        self.assertEqual(r_chk.json()["results"], {"p1": True, "p2": False})

        r_res = self.client.post("/api/soft-delete/restore", json={"type": "peer", "id": "p1", "workspace_id": "w1"})
        self.assertEqual(r_res.status_code, 200)
        r_chk2 = self.client.post("/api/soft-delete/check", json={"type": "peer", "ids": ["p1"], "workspace_id": "w1"})
        self.assertEqual(r_chk2.json()["results"], {"p1": False})

    # A conclusion as Honcho v3.7/v3.8 returns it from GET /conclusions/{id}.
    _HONCHO_CONCLUSION = {
        "id": "c1", "content": "Likes tea", "observer_id": "alice", "observed_id": "alice",
        "session_id": "s1", "level": "explicit", "created_at": "2026-12-01T00:00:00Z",
        "source_ids": [], "source_message_ids": None, "times_derived": 1,
    }

    def test_conclusion_trash_and_restore_round_trip(self):
        posted = []

        def handler(req: httpx.Request) -> httpx.Response:
            self.calls.append((req.method, req.url.path))
            if req.method == "GET" and req.url.path.endswith("/conclusions/c1"):
                return httpx.Response(200, json=self._HONCHO_CONCLUSION)
            if req.method == "POST" and req.url.path.endswith("/workspaces/w1/conclusions"):
                posted.append(json.loads(req.content))
                return httpx.Response(200, json=[{**self._HONCHO_CONCLUSION, "id": "c1-new"}])
            return httpx.Response(200, json={"id": "c1"})

        self._set_mock(handler)
        d = self.client.delete("/api/workspaces/w1/conclusions/c1")
        self.assertEqual(d.status_code, 200)

        listed = self.client.get("/api/trash/conclusions").json()
        self.assertEqual(len(listed["conclusions"]), 1)
        self.assertEqual(listed["conclusions"][0]["conclusion"]["content"], "Likes tea")

        restored = self.client.post("/api/trash/conclusions/c1/restore")
        self.assertEqual(restored.status_code, 200)
        self.assertEqual(restored.json()["new_conclusion_id"], "c1-new")
        # Honcho's create endpoint takes a batch of ConclusionCreate: writable fields only.
        self.assertEqual(posted, [{"conclusions": [{
            "content": "Likes tea", "observer_id": "alice", "observed_id": "alice", "session_id": "s1",
        }]}])
        listed_after = self.client.get("/api/trash/conclusions").json()
        self.assertEqual(listed_after["conclusions"], [])

    def test_failed_restore_keeps_conclusion_in_trash(self):
        def handler(req: httpx.Request) -> httpx.Response:
            if req.method == "GET" and req.url.path.endswith("/conclusions/c1"):
                return httpx.Response(200, json=self._HONCHO_CONCLUSION)
            if req.method == "POST" and req.url.path.endswith("/conclusions"):
                return httpx.Response(422, json={"detail": "nope"})
            return httpx.Response(200, json={})

        self._set_mock(handler)
        self.assertEqual(self.client.delete("/api/workspaces/w1/conclusions/c1").status_code, 200)
        r = self.client.post("/api/trash/conclusions/c1/restore")
        self.assertEqual(r.status_code, 422)
        listed = self.client.get("/api/trash/conclusions").json()
        self.assertEqual([i["conclusion"]["id"] for i in listed["conclusions"]], ["c1"])

    def test_paginated_export_and_non_n1_import_confirm(self):
        def handler(req: httpx.Request) -> httpx.Response:
            page = int(req.url.params.get("page", "1"))
            self.calls.append((req.method, req.url.path, page))
            if req.url.path.endswith("/peers/list"):
                if page == 1:
                    return httpx.Response(200, json={"items": [{"id": f"p{i}"} for i in range(100)], "pages": 2})
                return httpx.Response(200, json={"items": [{"id": "p100"}], "pages": 2})
            if req.url.path.endswith("/sessions/list"):
                return httpx.Response(200, json={"items": [{"id": "s1"}], "pages": 1})
            return httpx.Response(200, json={"items": [], "pages": 1})

        self._set_mock(handler)
        exp = self.client.post("/api/export/workspace/w1")
        self.assertEqual(exp.status_code, 200)
        self.assertEqual(len(exp.json()["data"]["peers"]), 101)

        self.calls.clear()
        imp = self.client.post(
            "/api/export/import/confirm",
            json={
                "workspace_id": "w1",
                "conflict_strategy": "skip",
                "data": {
                    "peers": [{"id": "p1"}, {"id": "new_p1"}, {"id": "new_p2"}],
                    "sessions": [{"id": "s1"}, {"id": "new_s1"}],
                },
            },
        )
        self.assertEqual(imp.status_code, 200)
        peer_list_calls = [c for c in self.calls if c[1].endswith("/peers/list")]
        session_list_calls = [c for c in self.calls if c[1].endswith("/sessions/list")]
        # Fetched once (2 pages) before the loop, not N times inside the loop
        self.assertEqual(len(peer_list_calls), 2)
        self.assertEqual(len(session_list_calls), 1)

    def test_honcho_api_prefix_override(self):
        os.environ["HONCHO_API_PREFIX"] = "/v4"
        self._set_mock(lambda req: (self.calls.append(req.url.path), httpx.Response(200, json={}))[1])
        r = self.client.get("/api/workspaces/w1/peers/p1/card")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.calls[-1], "/v4/workspaces/w1/peers/p1/card")

    def test_capabilities_report_chat_as_of(self):
        for props, expected in (({"query": {}, "as_of": {}}, True), ({"query": {}}, False)):
            spec = {"info": {"version": "x"}, "paths": {}, "components": {"schemas": {"DialecticOptions": {"properties": props}}}}
            self._set_mock(lambda req, spec=spec: httpx.Response(200, json=spec))
            app_module._capabilities_cache = None
            self.addCleanup(setattr, app_module, "_capabilities_cache", None)
            r = self.client.get("/api/honcho/capabilities")
            self.assertEqual(r.json()["features"], {"chat_as_of": expected})

    def test_sync_trigger_batch_filters_cards_and_unobserved(self):
        scheduled_calls = []

        def handler(req: httpx.Request) -> httpx.Response:
            path = req.url.path
            if path == "/v3/workspaces/list":
                return httpx.Response(200, json={"items": [{"id": "w1"}, {"id": "w2"}], "pages": 1})
            if path == "/v3/workspaces/w1/peers/list":
                return httpx.Response(200, json={
                    "items": [
                        {"id": "has_card", "configuration": {"observe_me": True}},
                        {"id": "missing_card", "configuration": {}},
                        {"id": "assistant", "configuration": {"observe_me": False}},
                        {"id": "old_alice", "configuration": {}, "merged_into": "has_card"},
                    ],
                    "pages": 1,
                })
            if path == "/v3/workspaces/w2/peers/list":
                return httpx.Response(200, json={"items": [{"id": "p2", "configuration": {}}], "pages": 1})
            if path == "/v3/workspaces/w1/peers/has_card/card":
                return httpx.Response(200, json={"peer_card": ["fact"]})
            if path.endswith("/card"):
                return httpx.Response(200, json={"peer_card": []})
            if path.endswith("/schedule_dream"):
                scheduled_calls.append((path, json.loads(req.content.decode())))
                return httpx.Response(200, json={"status": "ok"})
            return httpx.Response(200, json={})

        self._set_mock(handler)

        # Single workspace, only missing cards
        r1 = self.client.post("/api/sync/trigger-batch", json={"workspace_id": "w1"})
        self.assertEqual(r1.status_code, 200)
        d1 = r1.json()
        self.assertEqual(d1["scheduled"], ["w1/missing_card"])
        self.assertEqual(d1["skipped_count"], 3)
        self.assertIn({"peer": "w1/old_alice", "reason": "merged"}, d1["skipped"])
        self.assertEqual(len(scheduled_calls), 1)
        self.assertEqual(scheduled_calls[0][1], {"observer": "missing_card", "dream_type": "card_refresh", "rebuild": True})

        # All workspaces, include peers that already have cards
        scheduled_calls.clear()
        r2 = self.client.post("/api/sync/trigger-batch", json={"only_missing_cards": False})
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["scheduled"], ["w1/has_card", "w1/missing_card", "w2/p2"])

        # Invalid workspace_id rejected
        bad = self.client.post("/api/sync/trigger-batch", json={"workspace_id": "../bad"})
        self.assertEqual(bad.status_code, 400)


    # ── Env files ──

    def _env_files(self):
        """Point Honcho's and Hombre's env files at two files that are both called .env."""
        honcho, own = self.tmp_dir / "honcho" / ".env", self.tmp_dir / "own" / ".env"
        for f, text in ((honcho, "DREAM_ENABLED=true\n"), (own, "# mine\nOTHER=1\nSUPABASE_KEY=abcd1234efgh5678\n")):
            f.parent.mkdir()
            f.write_text(text)
        for target, name, value in (
            (settings_mod, "HONCHO_ENV_PATH", str(honcho)),
            (settings_mod, "_HOMBRE_ENV_PATH", own),
            (settings_mod, "BACKUP_DIR", self.tmp_dir / "bak"),
        ):
            p = patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        p = patch.dict(os.environ, {k: "" for k in settings_mod.SUPABASE_ENV_KEYS})
        p.start()
        self.addCleanup(p.stop)
        return honcho, own

    def test_hombre_env_never_restored_over_honcho_env(self):
        honcho, _ = self._env_files()
        self.assertEqual(self.client.post("/api/settings/write", json={"settings": {"DREAM_ENABLED": "false"}}).status_code, 200)
        self.assertEqual(self.client.post("/api/settings/supabase", json={"SUPABASE_URL": "http://s"}).status_code, 200)
        listed = self.client.get("/api/settings/backups").json()["backups"]
        self.assertEqual([b["filename"] for b in listed], [".env.bak"])
        self.assertEqual(self.client.post("/api/settings/restore", json={}).status_code, 200)
        self.assertEqual(honcho.read_text(), "DREAM_ENABLED=true\n")
        # A backup written by an older version may hold Hombre's file under Honcho's name.
        (self.tmp_dir / "bak" / ".env.bak").write_text("DASHBOARD_USERS=a:b:admin\n")
        self.assertEqual(self.client.post("/api/settings/restore", json={}).status_code, 409)
        self.assertEqual(honcho.read_text(), "DREAM_ENABLED=true\n")

    def test_supabase_settings_keep_masked_keys_and_comments(self):
        _, own = self._env_files()
        self.client.post("/api/settings/supabase", json={"SUPABASE_URL": "http://s", "SUPABASE_KEY": "abcd****5678"})
        self.assertEqual(own.read_text(), "# mine\nOTHER=1\nSUPABASE_KEY=abcd1234efgh5678\nSUPABASE_URL=http://s\n")
        self.client.post("/api/settings/supabase", json={"SUPABASE_URL": "", "SUPABASE_KEY": ""})
        self.assertEqual(own.read_text(), "# mine\nOTHER=1\n")

    def test_env_value_with_backslashes(self):
        f = self.tmp_dir / "x.env"
        f.write_text("A=1\nB=2")
        settings_mod.update_env_file(f, {"A": r"\1\g<0>\n", "B": "3"}, "x.bak")
        self.assertEqual(f.read_text(), "A=\\1\\g<0>\\n\nB=3\n")

    def test_update_users_rejects_lockout_and_open_access(self):
        self._env_files()
        before = {"boss": {"password": "keep-this-password", "role": "admin"}}
        sec_mod._users_cache.update(before)
        for users, error in (
            ([], "at_least_one_admin_required"),
            ([{"username": "v", "role": "viewer", "password": "longenough"}], "at_least_one_admin_required"),
            ([{"username": "new", "role": "admin"}], "password_required"),
            ([{"username": "a", "role": "admin", "password": "longenough"}] * 2, "duplicate_username"),
        ):
            r = self.client.post("/api/settings/users", json={"users": users}, auth=("boss", "keep-this-password"))
            self.assertEqual(r.status_code, 400, users)
            self.assertIn(error, r.json()["detail"])
        self.assertEqual(sec_mod._users_cache, before)

    def test_kept_password_with_comma_is_not_saved(self):
        _, own = self._env_files()
        sec_mod._users_cache["boss"] = {"password": "pa,ss", "role": "admin"}
        r = self.client.post("/api/settings/users", json={"users": [{"username": "boss", "role": "admin"}]}, auth=("boss", "pa,ss"))
        self.assertEqual(r.status_code, 400)
        self.assertNotIn("DASHBOARD_USERS", own.read_text())

    def test_sync_finds_an_observer_past_the_first_page(self):
        def handler(req: httpx.Request) -> httpx.Response:
            self.calls.append((req.url.path, json.loads(req.content)))
            if not req.url.path.endswith("/list"):
                return httpx.Response(204)
            items = [{"id": f"m{i}", "merged_into": "x"} for i in range(100)] if req.url.params["page"] == "1" else [{"id": "ok"}]
            return httpx.Response(200, json={"items": items, "pages": 2})

        self._set_mock(handler)
        self.assertEqual(self.client.post("/api/sync/trigger", json={"workspace_id": "w"}).status_code, 200)
        self.assertEqual(self.calls[-1][1]["observer"], "ok")

    # ── Lists, trash and merge ──

    def test_list_all_forwards_filters_and_fails_on_a_failed_page(self):
        bodies = []

        def handler(req: httpx.Request) -> httpx.Response:
            bodies.append(json.loads(req.content))
            page = int(req.url.params["page"])
            if page == 2 and "peers" in req.url.path:
                return httpx.Response(500, json={"detail": "boom"})
            return httpx.Response(200, json={"items": [{"id": f"{page}-{i}"} for i in range(100)], "pages": 2})

        self._set_mock(handler)
        r = self.client.post("/api/workspaces/w/conclusions/list/all", json={"filters": {"observer_id": "a"}})
        self.assertEqual(r.json()["count"], 200)
        self.assertEqual(bodies, [{"filters": {"observer_id": "a"}}] * 2)
        self.assertGreaterEqual(self.client.post("/api/workspaces/w/peers/list/all", json={}).status_code, 500)

    def test_conclusion_stays_when_it_cannot_be_trashed(self):
        # Honcho may have deleted it before a 5xx or a timeout: then the trash keeps the only copy.
        for failing, status, kept in (("GET", 500, 0), ("DELETE", 403, 0), ("DELETE", 504, 1), ("DELETE", 500, 1)):
            methods = []

            def handler(req: httpx.Request, failing=failing, status=status, methods=methods) -> httpx.Response:
                methods.append(req.method)
                return httpx.Response(status if req.method == failing else 200, json=self._HONCHO_CONCLUSION)

            self._set_mock(handler)
            self.assertEqual(self.client.delete("/api/workspaces/w1/conclusions/c1").status_code, status)
            self.assertEqual("DELETE" in methods, failing == "DELETE")
            self.assertEqual(len(self.client.get("/api/trash/conclusions").json()["conclusions"]), kept)

    def test_damaged_registry_is_not_overwritten(self):
        deletes_mod.DELETED_FILE.parent.mkdir(parents=True)
        deletes_mod.DELETED_FILE.write_text('{"peers": [')
        r = self.client.post("/api/soft-delete", json={"type": "peer", "id": "p", "workspace_id": "w"})
        self.assertEqual(r.status_code, 500)
        self.assertEqual(deletes_mod.DELETED_FILE.read_text(), '{"peers": [')

    def _merge_mock(self, created, fail_target=False):
        data = {"src": ["a", "b"], "dst": ["b"]}

        def handler(req: httpx.Request) -> httpx.Response:
            path = req.url.path
            if path.endswith("/workspaces/list"):
                return httpx.Response(200, json={"items": [{"id": "src"}, {"id": "dst"}]})
            if path.endswith("/list"):
                wid = path.split("/")[-3]
                if fail_target and wid == "dst":
                    return httpx.Response(500, json={"detail": "boom"})
                return httpx.Response(200, json={"items": [{"id": i} for i in data[wid]] if "/peers/" in path else []})
            created.append((path, json.loads(req.content)["id"]))
            return httpx.Response(201, json={})

        self._set_mock(handler)

    def test_merge_strategies(self):
        for strategy, want in (("skip", ["a"]), ("rename", ["a", "b-merged"])):
            created: list = []
            self._merge_mock(created)
            body = {"source_workspace_id": "src", "target_workspace_id": "dst", "conflict_strategy": strategy}
            self.assertEqual(self.client.post("/api/workspaces/merge/preview", json=body).status_code, 200)
            self.assertEqual(created, [])
            r = self.client.post("/api/workspaces/merge", json=body).json()
            self.assertEqual([c[1] for c in created], want)
            self.assertEqual((r["conflicts"], r["peers_copied"], r["errors"]), (["b"], len(want), []))

    def test_merge_stops_when_conflicts_cannot_be_read(self):
        created: list = []
        self._merge_mock(created, fail_target=True)
        r = self.client.post("/api/workspaces/merge", json={"source_workspace_id": "src", "target_workspace_id": "dst", "conflict_strategy": "skip"})
        self.assertGreaterEqual(r.status_code, 500)
        self.assertEqual(created, [])


if __name__ == "__main__":
    unittest.main()
