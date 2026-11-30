from __future__ import annotations

import io
import socket
from collections.abc import Callable
from pathlib import Path

import pytest

SPEC_DIR = Path(__file__).resolve().parents[2] / "spec"
VECTORS_DIR = SPEC_DIR / "vectors"


@pytest.fixture(autouse=True)
def _offline(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """Unit and conformance tests never touch the network (spec section 5)."""
    if request.node.get_closest_marker("e2e"):
        return

    def refuse(*args: object, **kwargs: object) -> None:
        raise RuntimeError("network access attempted in an offline test")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket.socket, "connect_ex", refuse)
    monkeypatch.setattr(socket, "getaddrinfo", refuse)


@pytest.fixture(autouse=True)
def _fake_solana_rpc(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    """The official SVM scheme reads mint metadata over RPC; answer it in-process."""
    if request.node.get_closest_marker("e2e"):
        return
    try:
        import x402.mechanisms.svm.exact.client as v2
        import x402.mechanisms.svm.exact.v1.client as v1
    except ImportError:
        return
    from mockx402 import FakeSvmRpc

    monkeypatch.setattr(v2, "SvmRpcClient", FakeSvmRpc)
    monkeypatch.setattr(v1, "SvmRpcClient", FakeSvmRpc)


# --- httpx: an httpx.MockTransport in front of the mock server -------------------


def httpx_transport(server, fail_paid: bool = False):
    """An ``httpx.MockTransport`` that serves ``server``; optionally drops the paid retry."""
    import httpx

    def handler(request: httpx.Request) -> httpx.Response:
        if fail_paid and ("payment-signature" in request.headers or "x-payment" in request.headers):
            raise httpx.ConnectError("connection reset", request=request)
        res = server.handle(request.method, str(request.url), dict(request.headers), request.content)
        return httpx.Response(res.status, headers=res.headers, content=res.body)

    return httpx.MockTransport(handler)


# --- requests: the adapter's wire send routed to the mock server -------------------


@pytest.fixture
def requests_wire(monkeypatch: pytest.MonkeyPatch) -> Callable[..., None]:
    """Route ``requests.adapters.HTTPAdapter.send`` (the wire) to a mock server.

    Responses are real urllib3 responses (streamed bodies), built by the
    adapter's own ``build_response``, so the add-on's 402 body handling runs.
    """
    import requests
    import urllib3
    from requests.adapters import HTTPAdapter

    def install(server, fail_paid: bool = False) -> None:
        def send(self, request, stream=False, timeout=None, verify=True, cert=None, proxies=None):
            headers = dict(request.headers)
            if fail_paid and ("PAYMENT-SIGNATURE" in request.headers or "X-PAYMENT" in request.headers):
                raise requests.exceptions.ConnectionError("connection reset")
            body = request.body or b""
            if isinstance(body, str):
                body = body.encode()
            res = server.handle(request.method, request.url, headers, body)
            raw = urllib3.HTTPResponse(
                body=io.BytesIO(res.body),
                headers=res.headers,
                status=res.status,
                preload_content=False,
                decode_content=False,
            )
            resp = self.build_response(request, raw)
            if not stream:
                _ = resp.content
            return resp

        monkeypatch.setattr(HTTPAdapter, "send", send)

    return install
