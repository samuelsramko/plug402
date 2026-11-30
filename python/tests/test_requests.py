"""plug402.requests against the in-process mock x402 server (spec section 5)."""

from __future__ import annotations

import pytest
import requests

from mockx402 import (
    EVM_ACCOUNT,
    PAID_URL,
    POLICY,
    SVM_KEYPAIR,
    MockX402Server,
    SpyEvmSigner,
    evm_req,
    svm_req,
    unb64json,
)
from plug402 import ApprovalRequest, JsonlLedger, PaymentDenied, PaymentFailed
from plug402.requests import X402Adapter, x402_session


@pytest.mark.parametrize(
    "version,family",
    [
        pytest.param(2, "evm", id="v2-evm"),
        pytest.param(1, "evm", id="v1-evm"),
        pytest.param(2, "svm", id="v2-svm"),
        pytest.param(1, "svm", id="v1-svm"),
    ],
)
def test_pays_and_settles(requests_wire, version: int, family: str) -> None:
    if family == "evm":
        server, signer = MockX402Server([evm_req(version=version)], version=version), EVM_ACCOUNT
    else:
        server, signer = MockX402Server([svm_req(version=version)], version=version), SVM_KEYPAIR
    requests_wire(server)
    session = x402_session(signer, POLICY)
    r = session.get(PAID_URL)

    assert r.status_code == 200 and r.json() == {"report": "sunny"}
    assert server.errors == [] and len(server.payments) == 1 and len(server.paid_requests) == 1
    adapter = session.get_adapter("https://")
    assert isinstance(adapter, X402Adapter)
    (rec,) = adapter.ledger.receipts()
    assert rec.status == "settled" and rec.origin == "https://api.example.com:8443"
    assert rec.x402_version == version


def test_adapter_is_the_official_adapter_subclass() -> None:
    from x402.http.clients.requests import x402HTTPAdapter

    assert issubclass(X402Adapter, x402HTTPAdapter)


def test_existing_session_is_reused(requests_wire) -> None:
    server = MockX402Server([evm_req()])
    requests_wire(server)
    s = requests.Session()
    s.headers["User-Agent"] = "my-app"
    assert x402_session(EVM_ACCOUNT, POLICY, session=s) is s
    assert s.get(PAID_URL).status_code == 200
    assert server.seen[1]["headers"]["user-agent"] == "my-app"


def test_denial_never_calls_the_signer(requests_wire) -> None:
    server = MockX402Server(
        [evm_req("100001"), evm_req("10", payTo="0x2222222222222222222222222222222222222222")]
    )
    requests_wire(server)
    spy = SpyEvmSigner()
    policy = {**POLICY, "payTo": ["0x3333333333333333333333333333333333333333"]}
    with pytest.raises(PaymentDenied) as exc:
        x402_session(spy, policy).get(PAID_URL)
    assert [(e.index, e.reason) for e in exc.value.entries] == [
        (0, "payto-not-allowed"),
        (1, "payto-not-allowed"),
    ]
    assert spy.calls == 0 and server.paid_requests == []


def test_http_origin_is_refused_unless_allowed(requests_wire) -> None:
    server = MockX402Server([evm_req()])
    requests_wire(server)
    spy = SpyEvmSigner()
    with pytest.raises(PaymentDenied) as exc:
        x402_session(spy, POLICY).get("http://api.example.com/v1/report")
    assert exc.value.reasons == ["insecure-origin"] and spy.calls == 0
    session = x402_session(EVM_ACCOUNT, {**POLICY, "allowHttp": True})
    assert session.get("http://api.example.com/v1/report").status_code == 200
    assert x402_session(EVM_ACCOUNT, POLICY).get("http://localhost:8080/x").status_code == 200


def test_ask_approval(requests_wire) -> None:
    server = MockX402Server([evm_req("60000")])
    requests_wire(server)
    asked: list[ApprovalRequest] = []
    session = x402_session(EVM_ACCOUNT, POLICY, approve=lambda r: asked.append(r) or True)
    assert session.get(PAID_URL).status_code == 200
    assert [a.amount for a in asked] == ["60000"]
    (rec,) = session.get_adapter("https://").ledger.receipts()
    assert (rec.decision, rec.approved_by) == ("ask", "human")


def test_second_402_is_an_error_not_a_second_payment(requests_wire) -> None:
    server = MockX402Server([evm_req()], repeat_402=True)
    requests_wire(server)
    spy = SpyEvmSigner()
    session = x402_session(spy, POLICY)
    with pytest.raises(PaymentFailed) as exc:
        session.get(PAID_URL)
    assert exc.value.status_code == 402 and spy.calls == 1 and len(server.paid_requests) == 1
    assert exc.value.response is not None and exc.value.response.status_code == 402
    (rec,) = session.get_adapter("https://").ledger.receipts()
    assert rec.status == "failed"


def test_transport_error_on_paid_retry_marks_failed(requests_wire) -> None:
    requests_wire(MockX402Server([evm_req()]), fail_paid=True)
    session = x402_session(EVM_ACCOUNT, POLICY)
    with pytest.raises(requests.exceptions.ConnectionError):
        session.get(PAID_URL)
    (rec,) = session.get_adapter("https://").ledger.receipts()
    assert rec.status == "failed"


def test_non_x402_402_is_returned_with_its_body(requests_wire) -> None:
    class Plain:
        seen: list = []

        def handle(self, method, url, headers, body):
            from mockx402 import MockResponse

            return MockResponse(402, {"content-type": "application/json"}, b'{"message":"subscribe"}')

    requests_wire(Plain())
    r = x402_session(EVM_ACCOUNT, POLICY).get(PAID_URL)
    assert r.status_code == 402 and r.json() == {"message": "subscribe"}


def test_streamed_response_after_payment(requests_wire) -> None:
    requests_wire(MockX402Server([evm_req()]))
    r = x402_session(EVM_ACCOUNT, POLICY).get(PAID_URL, stream=True)
    assert r.status_code == 200 and b"".join(r.iter_content(4)) == b'{"report":"sunny"}'


def test_jsonl_receipts_hold_origin_only(requests_wire, tmp_path) -> None:
    server = MockX402Server([evm_req()])
    requests_wire(server)
    path = tmp_path / "r.jsonl"
    x402_session(EVM_ACCOUNT, POLICY, JsonlLedger(path)).get(PAID_URL)
    text = path.read_text()
    sig = server.paid_requests[0]["headers"]["payment-signature"]
    for forbidden in ("/v1/report", "SECRET123", "?", sig, unb64json(sig)["payload"]["signature"]):
        assert forbidden not in text
