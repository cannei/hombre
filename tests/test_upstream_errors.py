"""Chat proxy error handling and the shared Honcho client's cookie policy.

Regression tests for three bugs found by an A/B black-box run:
  1. Chat with Honcho down returned 200 with an empty body (and logged an
     unhandled ASGI exception) instead of an error status.
  2. Chat with a malformed JSON body returned 502 proxy_error instead of 400.
  3. The shared Honcho client stored cookies from upstream responses and sent
     them on every later request, whoever made it.
"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TMP = tempfile.mkdtemp(prefix="hombre-upstream-test-")
os.environ.setdefault("HOMBRE_BACKUP_DIR", str(Path(_TMP) / "backups"))
os.environ.setdefault("HOMBRE_LOG_DIR", str(Path(_TMP) / "logs"))
os.environ.setdefault("HONCHO_URL", "http://honcho.test")

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
from routes import security as sec_mod  # noqa: E402

CHAT = "/api/workspaces/w/peers/p/chat"


class ChatUpstreamErrorTests(unittest.TestCase):
    def setUp(self):
        self._orig_users = dict(sec_mod._users_cache)
        sec_mod._users_cache.clear()
        self.ctx = TestClient(app_module.app)
        self.client = self.ctx.__enter__()
        self._orig_http = app_module._client
        stack = app_module.app.middleware_stack
        while stack is not None:
            if isinstance(stack, sec_mod.RateLimitMiddleware):
                stack.limiter._requests.clear()
            stack = getattr(stack, "app", None)

    def tearDown(self):
        mock_http = app_module._client
        app_module._client = self._orig_http
        self.ctx.__exit__(None, None, None)
        if mock_http is not None and mock_http is not self._orig_http:
            asyncio.run(mock_http.aclose())
        sec_mod._users_cache.clear()
        sec_mod._users_cache.update(self._orig_users)

    def _upstream(self, handler):
        app_module._client = httpx.AsyncClient(
            base_url="http://honcho.test", transport=httpx.MockTransport(handler)
        )

    def test_streams_upstream_sse(self):
        seen = {}

        def handler(req):
            seen["path"] = req.url.path
            seen["body"] = req.content
            return httpx.Response(
                200, headers={"content-type": "text/event-stream"},
                content=b'data: {"delta": "hi"}\n\ndata: [DONE]\n\n',
            )

        self._upstream(handler)
        r = self.client.post(CHAT, json={"query": "hello", "stream": True})
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.headers["content-type"].startswith("text/event-stream"))
        self.assertEqual(r.headers.get("cache-control"), "no-cache")
        self.assertIn(b"data: [DONE]", r.content)
        self.assertEqual(seen["path"], "/v3/workspaces/w/peers/p/chat")
        self.assertIn(b'"query"', seen["body"])

    def test_upstream_unreachable_is_502(self):
        def handler(req):
            raise httpx.ConnectError("refused", request=req)

        self._upstream(handler)
        r = self.client.post(CHAT, json={"query": "q"})
        self.assertEqual(r.status_code, 502)
        self.assertEqual(r.json(), {"error": "upstream_unreachable"})

    def test_upstream_timeout_is_504(self):
        def handler(req):
            raise httpx.ConnectTimeout("slow", request=req)

        self._upstream(handler)
        r = self.client.post(CHAT, json={"query": "q"})
        self.assertEqual(r.status_code, 504)
        self.assertEqual(r.json(), {"error": "upstream_timeout"})

    def test_upstream_5xx_is_masked(self):
        self._upstream(lambda req: httpx.Response(500, json={"detail": "stack trace"}))
        r = self.client.post(CHAT, json={"query": "q"})
        self.assertEqual(r.status_code, 500)
        self.assertEqual(r.json(), {"error": "upstream_error"})

    def test_upstream_4xx_passes_through(self):
        self._upstream(lambda req: httpx.Response(404, json={"detail": "peer not found"}))
        r = self.client.post(CHAT, json={"query": "q"})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json(), {"detail": "peer not found"})

    def test_malformed_json_is_400_and_never_reaches_upstream(self):
        calls = []
        self._upstream(lambda req: calls.append(req) or httpx.Response(200))
        r = self.client.post(CHAT, content=b"{oops", headers={"content-type": "application/json"})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json(), {"error": "invalid_json"})
        self.assertEqual(calls, [])


class SharedClientCookieTests(unittest.TestCase):
    def test_upstream_cookies_are_not_stored_or_replayed(self):
        sent_cookies = []

        def handler(req):
            sent_cookies.append(req.headers.get("cookie"))
            return httpx.Response(200, json={}, headers={"set-cookie": "session=abc; Path=/"})

        async def run():
            client = app_module.build_honcho_client(transport=httpx.MockTransport(handler))
            try:
                await client.get("/v3/a")
                await client.get("/v3/b")
                return len(client.cookies)
            finally:
                await client.aclose()

        stored = asyncio.run(run())
        self.assertEqual(stored, 0)
        self.assertEqual(sent_cookies, [None, None])

    def test_default_headers_are_kept(self):
        async def run():
            client = app_module.build_honcho_client({"Authorization": "Bearer k"})
            try:
                return client.headers.get("authorization"), str(client.base_url)
            finally:
                await client.aclose()

        auth, base = asyncio.run(run())
        self.assertEqual(auth, "Bearer k")
        self.assertTrue(base.startswith(os.environ["HONCHO_URL"]))


if __name__ == "__main__":
    unittest.main()
