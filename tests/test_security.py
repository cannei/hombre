"""Security, middleware ordering, RBAC, rate-limiting, and auth endpoint tests."""

import asyncio
import base64
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="hombre-sec-test-")
os.environ.setdefault("HOMBRE_BACKUP_DIR", str(Path(_TMP) / "backups"))
os.environ.setdefault("HOMBRE_LOG_DIR", str(Path(_TMP) / "logs"))
os.environ.setdefault("HONCHO_URL", "http://honcho.test")

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
from routes import security as sec_mod  # noqa: E402
from routes import supabase as supa_mod  # noqa: E402


def _basic_header(user: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    return {"Authorization": f"Basic {token}"}


class _FakeAuth:
    def __init__(self, users_by_token=None):
        self.users_by_token = users_by_token or {}

    def get_user(self, token: str):
        u = self.users_by_token.get(token)
        return SimpleNamespace(user=u) if u else SimpleNamespace(user=None)

    def sign_in_with_password(self, creds: dict):
        if creds.get("email") == "alice@example.com" and creds.get("password") == "secret123":
            return SimpleNamespace(
                session=SimpleNamespace(access_token="jwt-alice"),
                user=SimpleNamespace(id="u1", email="alice@example.com", app_metadata={"role": "editor"}),
            )
        raise ValueError("Invalid login")

    def sign_in_with_otp(self, creds: dict):
        if not creds.get("email"):
            raise ValueError("Missing email")
        return SimpleNamespace()

    def sign_out(self):
        return None


class _FakeSupaClient:
    def __init__(self, users_by_token=None):
        self.auth = _FakeAuth(users_by_token)


class SecurityTestCase(unittest.TestCase):
    def setUp(self):
        self._orig_users = dict(sec_mod._users_cache)
        self._orig_env = {
            k: os.environ.get(k)
            for k in ("DASHBOARD_USER", "DASHBOARD_PASSWORD", "DASHBOARD_USERS", "SUPABASE_URL", "SUPABASE_KEY", "SUPABASE_SERVICE_KEY")
        }
        sec_mod._users_cache.clear()
        for k in self._orig_env:
            os.environ.pop(k, None)
        supa_mod.reset_clients()

        self.ctx = TestClient(app_module.app)
        self.client = self.ctx.__enter__()
        self._orig_http = app_module._client
        app_module._client = httpx.AsyncClient(
            base_url="http://honcho.test",
            transport=httpx.MockTransport(lambda req: httpx.Response(200, json={"items": []})),
        )
        # Clear rate limiter buckets between tests
        self._clear_rate_limiter()

    def tearDown(self):
        mock_http = app_module._client
        app_module._client = self._orig_http
        self.ctx.__exit__(None, None, None)
        if mock_http is not None:
            asyncio.run(mock_http.aclose())
        sec_mod._users_cache.clear()
        sec_mod._users_cache.update(self._orig_users)
        for k, v in self._orig_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        supa_mod.reset_clients()

    def _clear_rate_limiter(self):
        stack = app_module.app.middleware_stack
        while stack is not None:
            if isinstance(stack, sec_mod.RateLimitMiddleware):
                stack.limiter._requests.clear()
            stack = getattr(stack, "app", None)

    def test_security_headers_present_on_401_and_403(self):
        sec_mod._users_cache["viewer1"] = {"password": "pw1", "role": "viewer"}
        r401 = self.client.get("/api/workspaces/list")
        self.assertEqual(r401.status_code, 401)
        self.assertEqual(r401.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(r401.headers.get("x-frame-options"), "DENY")
        self.assertIn("Content-Security-Policy", r401.headers)

        r403 = self.client.post("/api/workspaces/w/peers", json={"id": "p"}, headers=_basic_header("viewer1", "pw1"))
        self.assertEqual(r403.status_code, 403)
        self.assertEqual(r403.headers.get("x-content-type-options"), "nosniff")

    def test_basic_auth_rbac_roles(self):
        sec_mod._users_cache.update({
            "adm": {"password": "pw", "role": "admin"},
            "edt": {"password": "pw", "role": "editor"},
            "vwr": {"password": "pw", "role": "viewer"},
        })
        # Viewer: GET allowed, POST/DELETE/settings blocked
        self.assertEqual(self.client.get("/api/workspaces/w/peers/p/card", headers=_basic_header("vwr", "pw")).status_code, 200)
        self.assertEqual(self.client.post("/api/workspaces/w/peers", json={"id": "p"}, headers=_basic_header("vwr", "pw")).status_code, 403)
        self.assertEqual(self.client.delete("/api/workspaces/w", headers=_basic_header("vwr", "pw")).status_code, 403)
        self.assertEqual(self.client.get("/api/settings/users", headers=_basic_header("vwr", "pw")).status_code, 403)

        # Editor: POST allowed, DELETE and settings blocked
        self.assertEqual(self.client.post("/api/workspaces/w/peers", json={"id": "p"}, headers=_basic_header("edt", "pw")).status_code, 200)
        self.assertEqual(self.client.delete("/api/workspaces/w", headers=_basic_header("edt", "pw")).status_code, 403)
        self.assertEqual(self.client.post("/api/settings/write", json={"settings": {}}, headers=_basic_header("edt", "pw")).status_code, 403)

        # Admin: DELETE and settings allowed
        self.assertEqual(self.client.delete("/api/workspaces/w", headers=_basic_header("adm", "pw")).status_code, 200)
        self.assertEqual(self.client.get("/api/settings/users", headers=_basic_header("adm", "pw")).status_code, 200)

    def test_infer_permission_table(self):
        # Honcho v3 reads with POST: lists, search, chat and representation need only "read".
        cases = [
            ("POST", "/api/workspaces/list", "read"),
            ("POST", "/api/workspaces/w/peers/list", "read"),
            ("POST", "/api/workspaces/w/sessions/list", "read"),
            ("POST", "/api/workspaces/w/sessions/list/all", "read"),
            ("POST", "/api/workspaces/w/conclusions/list", "read"),
            ("POST", "/api/workspaces/w/conclusions/list/all", "read"),
            ("POST", "/api/workspaces/w/dreams/list", "read"),
            ("POST", "/api/workspaces/w/sessions/s/messages/list", "read"),
            ("POST", "/api/workspaces/w/sessions/s/messages/list/all", "read"),
            ("POST", "/api/workspaces/w/conclusions/query", "read"),
            ("POST", "/api/workspaces/w/search", "read"),
            ("POST", "/api/workspaces/w/peers/p/search", "read"),
            ("POST", "/api/workspaces/w/peers/p/representation", "read"),
            ("POST", "/api/workspaces/w/peers/p/chat", "read"),
            ("POST", "/api/workspaces/merge/preview", "read"),
            ("POST", "/api/soft-delete/check", "read"),
            ("POST", "/api/export/workspace/w", "export"),
            ("POST", "/api/export/peer/w/p", "export"),
            ("POST", "/api/export/conclusions/w", "export"),
            ("POST", "/api/export/import/workspace", "import"),
            ("POST", "/api/export/import/confirm", "import"),
            # Writes stay writes.
            ("POST", "/api/workspaces", "write"),
            ("POST", "/api/workspaces/w/peers", "write"),
            ("POST", "/api/workspaces/w/sessions", "write"),
            ("POST", "/api/workspaces/w/sessions/s/messages", "write"),
            ("POST", "/api/workspaces/w/conclusions", "write"),
            ("POST", "/api/workspaces/w/schedule_dream", "write"),
            ("POST", "/api/workspaces/merge", "write"),
            ("POST", "/api/workspaces/w/peers/list/extra", "write"),
            ("PUT", "/api/workspaces/w/peers/p/card", "write"),
            ("POST", "/api/trash/conclusions/c/restore", "write"),
            ("POST", "/api/sync/trigger", "write"),
            ("DELETE", "/api/workspaces/w/conclusions/c", "delete"),
            ("POST", "/api/settings/write", "settings"),
            ("GET", "/api/workspaces/w/peers/p/card", "read"),
        ]
        for method, path, want in cases:
            req = SimpleNamespace(method=method, url=SimpleNamespace(path=path))
            self.assertEqual(sec_mod.infer_permission(req), want, f"{method} {path}")

    def test_viewer_can_browse_and_export_but_not_write_or_import(self):
        sec_mod._users_cache.update({
            "vwr": {"password": "pw", "role": "viewer"},
            "edt": {"password": "pw", "role": "editor"},
        })
        v = _basic_header("vwr", "pw")
        for path in ("/api/workspaces/list", "/api/workspaces/w/peers/list", "/api/workspaces/w/sessions/s/messages/list",
                     "/api/workspaces/w/peers/p/representation", "/api/workspaces/w/conclusions/query"):
            self.assertEqual(self.client.post(path, json={}, headers=v).status_code, 200, path)
        self.assertEqual(self.client.post("/api/workspaces/w/peers/p/chat", json={"query": "q"}, headers=v).status_code, 200)
        self.assertEqual(self.client.post("/api/export/workspace/w", headers=v).status_code, 200)
        self.assertEqual(self.client.post("/api/workspaces/w/peers", json={"id": "p"}, headers=v).status_code, 403)
        self.assertEqual(self.client.post("/api/workspaces/w/schedule_dream", json={}, headers=v).status_code, 403)
        self.assertEqual(self.client.post("/api/sync/trigger", json={"workspace_id": "w"}, headers=v).status_code, 403)
        # Import needs the "import" permission, which only admins hold.
        r = self.client.post("/api/export/import/confirm", json={"workspace_id": "w", "data": {}}, headers=_basic_header("edt", "pw"))
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json().get("required_permission"), "import")

    def test_supabase_jwt_enforces_rbac_and_coexists_with_basic_auth(self):
        os.environ["SUPABASE_URL"] = "http://supa.test"
        os.environ["SUPABASE_KEY"] = "anon-key"
        os.environ["SUPABASE_SERVICE_KEY"] = "srv-key"
        sec_mod._users_cache["adm"] = {"password": "pw", "role": "admin"}

        fake_client = _FakeSupaClient({
            "tok-viewer": SimpleNamespace(id="u1", email="v@example.com", app_metadata={"role": "viewer"}),
            "tok-admin": SimpleNamespace(id="u2", email="a@example.com", app_metadata={"role": "admin"}),
        })

        with patch("routes.security.get_admin_client", return_value=fake_client):
            # Supabase viewer cannot write or delete
            r_write = self.client.post(
                "/api/workspaces/w/peers",
                json={"id": "p"},
                headers={"Authorization": "Bearer tok-viewer"},
            )
            self.assertEqual(r_write.status_code, 403)

            # Supabase admin can write
            r_adm = self.client.post(
                "/api/workspaces/w/peers",
                json={"id": "p"},
                headers={"Authorization": "Bearer tok-admin"},
            )
            self.assertEqual(r_adm.status_code, 200)

            # Basic Auth still works alongside Supabase
            r_basic = self.client.get("/api/settings/users", headers=_basic_header("adm", "pw"))
            self.assertEqual(r_basic.status_code, 200)

            # Invalid Bearer token is rejected with 401
            r_bad = self.client.get("/api/workspaces/w/peers/p/card", headers={"Authorization": "Bearer invalid"})
            self.assertEqual(r_bad.status_code, 401)

    def test_supabase_auth_endpoints(self):
        os.environ["SUPABASE_URL"] = "http://supa.test"
        os.environ["SUPABASE_KEY"] = "anon-key"
        fake_client = _FakeSupaClient()

        with patch("routes.security.new_client", return_value=fake_client):
            ok = self.client.post("/api/auth/login", json={"email": "alice@example.com", "password": "secret123"})
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.json()["token"], "jwt-alice")
            self.assertEqual(ok.json()["user"]["role"], "editor")

            bad = self.client.post("/api/auth/login", json={"email": "alice@example.com", "password": "wrong"})
            self.assertEqual(bad.status_code, 401)

            otp = self.client.post("/api/auth/magic-link", json={"email": "alice@example.com"})
            self.assertEqual(otp.status_code, 200)

            out = self.client.post("/api/auth/logout")
            self.assertEqual(out.status_code, 200)

    def test_chat_rate_limit_and_distinct_jwt_keys(self):
        # 5 requests/min for /api/workspaces/{wid}/peers/{pid}/chat
        for i in range(5):
            r = self.client.post(
                "/api/workspaces/w/peers/p/chat",
                json={"query": "hi"},
                headers={"Authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.userA"},
            )
            self.assertEqual(r.status_code, 200, f"call {i}")

        r_limited = self.client.post(
            "/api/workspaces/w/peers/p/chat",
            json={"query": "hi"},
            headers={"Authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.userA"},
        )
        self.assertEqual(r_limited.status_code, 429)
        self.assertIn("Retry-After", r_limited.headers)
        self.assertEqual(r_limited.headers.get("x-content-type-options"), "nosniff")

        # Different JWT sharing the same >20-char prefix must NOT share the bucket
        r_other = self.client.post(
            "/api/workspaces/w/peers/p/chat",
            json={"query": "hi"},
            headers={"Authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.userB"},
        )
        self.assertEqual(r_other.status_code, 200)

    def test_workspace_router_rejects_path_traversal(self):
        self.assertEqual(self.client.get("/api/workspaces/%2e%2e/etc/passwd").status_code, 400)
        self.assertEqual(self.client.post("/api/workspaces/%2e%2e/etc/passwd", json={}).status_code, 400)

    def test_workspace_requests_do_not_consume_chat_rate_limit(self):
        for i in range(10):
            r = self.client.get("/api/workspaces/w/peers/p/card")
            self.assertEqual(r.status_code, 200, f"workspace call {i}")

        for i in range(5):
            r = self.client.post("/api/workspaces/w/peers/p/chat", json={"query": "hi"})
            self.assertEqual(r.status_code, 200, f"chat call {i}")

        r_limited = self.client.post("/api/workspaces/w/peers/p/chat", json={"query": "hi"})
        self.assertEqual(r_limited.status_code, 429)

    def test_auth_status_resolves_supabase_bearer_token(self):
        os.environ["SUPABASE_URL"] = "http://supa.test"
        os.environ["SUPABASE_KEY"] = "anon-key"
        fake_client = _FakeSupaClient({
            "tok-admin": SimpleNamespace(id="u2", email="a@example.com", app_metadata={"role": "admin"}),
        })

        with patch("routes.supabase.get_admin_client", return_value=fake_client):
            r_anon = self.client.get("/api/auth/status")
            self.assertEqual(r_anon.status_code, 200)
            self.assertIsNone(r_anon.json()["user"])

            r_auth = self.client.get("/api/auth/status", headers={"Authorization": "Bearer tok-admin"})
            self.assertEqual(r_auth.status_code, 200)
            self.assertEqual(r_auth.json()["user"], {"id": "u2", "email": "a@example.com", "role": "admin"})


    def test_supabase_role_ignores_user_editable_metadata(self):
        user = SimpleNamespace(user_metadata={"role": "admin"}, app_metadata={})
        self.assertEqual(sec_mod.supabase_role(user), "viewer")
        user.app_metadata = {"role": "editor"}
        self.assertEqual(sec_mod.supabase_role(user), "editor")

    def test_encoded_paths_cannot_bypass_permissions(self):
        sec_mod._users_cache["vwr"] = {"password": "pw", "role": "viewer"}
        sent = []
        app_module._client = httpx.AsyncClient(
            base_url="http://honcho.test",
            transport=httpx.MockTransport(lambda req: sent.append(req) or httpx.Response(200, json={})),
        )
        for path in ("w%252Fpeers%253Fx/search", "w%2Fpeers%3Fx/search", "w%2F..%2Fw/search", "w%5Cpeers/search", "w//search"):
            r = self.client.post(f"/api/workspaces/{path}", json={"id": "p"}, headers=_basic_header("vwr", "pw"))
            self.assertIn(r.status_code, (400, 403), path)
        self.assertEqual(sent, [])

    def test_honcho_admin_endpoints_need_admin(self):
        for role, allowed in (("viewer", False), ("editor", False), ("admin", True)):
            sec_mod._users_cache["u"] = {"password": "pw", "role": role}
            for path in ("/api/keys", "/api/tenants"):
                for method in ("GET", "POST"):
                    r = self.client.request(method, path, headers=_basic_header("u", "pw"))
                    self.assertEqual(r.status_code != 403, allowed, (role, method, path))

    def test_viewer_can_list_everything(self):
        sec_mod._users_cache["vwr"] = {"password": "pw", "role": "viewer"}
        for path in ("workspaces/list/all", "workspaces/w/peers/list/all", "workspaces/w/conclusions/list/all"):
            r = self.client.post(f"/api/{path}", json={}, headers=_basic_header("vwr", "pw"))
            self.assertEqual(r.status_code, 200, path)

    def test_non_ascii_credentials(self):
        sec_mod._users_cache["zoé"] = {"password": "pässwörd", "role": "admin"}
        self.assertEqual(self.client.get("/api/settings/users", headers=_basic_header("zoé", "pässwörd")).status_code, 200)
        self.assertEqual(self.client.get("/api/settings/users", headers=_basic_header("é", "x")).status_code, 401)

    def test_parse_users(self):
        def parse(**env):
            with patch.dict(os.environ, env):
                return sec_mod._parse_users()

        self.assertEqual(
            parse(DASHBOARD_USERS="a:pa:ss:admin, b:pw:viewer"),
            {"a": {"password": "pa:ss", "role": "admin"}, "b": {"password": "pw", "role": "viewer"}},
        )
        self.assertEqual(list(parse(DASHBOARD_USERS="a:pw:admin,broken")), ["a"])
        with self.assertRaises(RuntimeError):  # never fall back to open access
            parse(DASHBOARD_USERS="a:pw:amdin")
        self.assertEqual(parse(DASHBOARD_USER="a", DASHBOARD_PASSWORD="p", DASHBOARD_ROLE="amdin")["a"]["role"], "viewer")
        self.assertEqual(parse(), {})

    def test_static_files_are_revalidated(self):
        self.assertEqual(self.client.get("/static/app.js").headers["cache-control"], "no-cache")


if __name__ == "__main__":
    unittest.main()
