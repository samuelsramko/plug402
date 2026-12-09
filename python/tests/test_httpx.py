"""plug402.httpx.X402Auth against the in-process mock x402 server (spec section 5)."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from conftest import httpx_transport
from mockx402 import (
    EVM_ACCOUNT,
    EVM_PAYER,
    FEE_PAYER,
    PAID_URL,
    PAY_TO_SVM,
    POLICY,
    SVM_KEYPAIR,
    MockX402Server,
    SpyEvmSigner,
    SpySvmSigner,
    evm_req,
    svm_req,
    unb64json,
)
from plug402 import (
    ApprovalRequest,
    JsonlLedger,
    MemoryLedger,
    PaymentDenied,
    PaymentError,
    PaymentFailed,
    Receipt,
)
from plug402.httpx import X402Auth


def get(auth: X402Auth, server: MockX402Server, url: str = PAID_URL, **kw) -> httpx.Response:
    with httpx.Client(auth=auth, transport=httpx_transport(server, **kw)) as client:
        return client.get(url)


async def aget(auth: X402Auth, server: MockX402Server, url: str = PAID_URL) -> httpx.Response:
    async with httpx.AsyncClient(auth=auth, transport=httpx_transport(server)) as client:
        return await client.get(url)


def only_receipt(auth: X402Auth) -> Receipt:
    receipts = auth.ledger.receipts()
    assert len(receipts) == 1
    return receipts[0]


# --- the happy paths: v2 and v1, EVM and SVM, sync and async ---------------------------

CASES = [
    pytest.param(2, "evm", id="v2-evm"),
    pytest.param(1, "evm", id="v1-evm"),
    pytest.param(2, "svm", id="v2-svm"),
    pytest.param(1, "svm", id="v1-svm"),
]


def _setup(version: int, family: str) -> tuple[MockX402Server, object]:
    if family == "evm":
        return MockX402Server([evm_req(version=version)], version=version), EVM_ACCOUNT
    return MockX402Server([svm_req(version=version)], version=version), SVM_KEYPAIR


@pytest.mark.parametrize("version,family", CASES)
def test_pays_and_settles_sync(version: int, family: str) -> None:
    server, signer = _setup(version, family)
    auth = X402Auth(signer, POLICY)
    r = get(auth, server)

    assert r.status_code == 200 and r.json() == {"report": "sunny"}
    assert server.errors == []
    assert len(server.payments) == 1 and len(server.paid_requests) == 1
    assert len(r.history) == 1 and r.history[0].status_code == 402

    rec = only_receipt(auth)
    assert rec.status == "settled" and rec.transaction
    assert rec.origin == "https://api.example.com:8443"
    assert rec.network == ("eip155:84532" if family == "evm" else "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1")
    assert (rec.amount, rec.scheme, rec.x402_version) == ("10000", "exact", version)
    assert (rec.decision, rec.approved_by) == ("allow", "policy")
    assert rec.policy_hash == auth.engine.policy.policy_hash
    assert rec.rule == ("limits[0]" if family == "evm" else "limits[1]")


@pytest.mark.parametrize("version,family", CASES)
def test_pays_and_settles_async(version: int, family: str) -> None:
    server, signer = _setup(version, family)
    auth = X402Auth(signer, POLICY)
    r = asyncio.run(aget(auth, server))
    assert r.status_code == 200 and server.errors == [] and len(server.payments) == 1
    assert only_receipt(auth).status == "settled"


def test_v2_evm_signature_recovers_to_payer_and_header_shape() -> None:
    server = MockX402Server([evm_req()])
    get(X402Auth(EVM_ACCOUNT, POLICY), server)
    sent = server.paid_requests[0]["headers"]
    payload = unb64json(sent["payment-signature"])
    assert set(payload) >= {"x402Version", "payload", "accepted"}
    assert payload["accepted"]["amount"] == "10000"
    assert payload["payload"]["authorization"]["from"] == EVM_PAYER
    assert server.errors == []  # the mock recovered the EIP-712 signer and compared it


def test_v1_sends_x_payment_header() -> None:
    server = MockX402Server([evm_req(version=1)], version=1)
    get(X402Auth(EVM_ACCOUNT, POLICY), server)
    sent = server.paid_requests[0]["headers"]
    assert "x-payment" in sent and "payment-signature" not in sent
    assert unb64json(sent["x-payment"])["network"] == "base-sepolia"


def test_both_signers_pick_first_allowed_entry() -> None:
    # entry 0 is over the per-request limit, entry 1 (Solana) is allowed
    server = MockX402Server([evm_req("100001"), svm_req("10000")])
    auth = X402Auth([EVM_ACCOUNT, SVM_KEYPAIR], POLICY)
    assert get(auth, server).status_code == 200
    assert only_receipt(auth).network.startswith("solana:")


# --- nothing is signed before the policy allows it -------------------------------------


def test_denial_never_calls_the_signer() -> None:
    server = MockX402Server([evm_req("100001"), evm_req("10", network="eip155:8453"), {"scheme": "exact"}])
    spy = SpyEvmSigner()
    auth = X402Auth(spy, POLICY)
    with pytest.raises(PaymentDenied) as exc:
        get(auth, server)
    assert [(e.index, e.reason) for e in exc.value.entries] == [
        (0, "over-per-request"),
        (1, "network-not-allowed"),
        (2, "invalid-requirement"),
    ]
    assert spy.calls == 0
    assert server.paid_requests == [] and auth.ledger.receipts() == []


def test_denial_never_touches_the_solana_keypair() -> None:
    server = MockX402Server([svm_req("200001")])
    spy = SpySvmSigner()
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY), server)
    assert exc.value.reasons == ["over-per-request"]
    assert spy.calls == 0


def test_empty_policy_limits_deny_by_default() -> None:
    spy = SpyEvmSigner()
    policy = {**POLICY, "limits": []}
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, policy), MockX402Server([evm_req()]))
    assert exc.value.reasons == ["no-limit"] and spy.calls == 0


def test_no_signer_for_the_chain_family_is_unsupported() -> None:
    server = MockX402Server([svm_req(), evm_req()])
    spy = SpyEvmSigner()
    auth = X402Auth(spy, POLICY)
    assert get(auth, server).status_code == 200  # skips the Solana entry, pays EVM
    assert spy.calls == 1
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(SpyEvmSigner(), POLICY), MockX402Server([svm_req()]))
    (entry,) = exc.value.entries
    assert (entry.reason, entry.detail) == ("unsupported", "no Solana signer configured")
    assert "no Solana signer configured" in str(exc.value)


def test_policy_denial_reason_wins_over_unsupported() -> None:
    # the policy decides first; only entries it allows or asks about get the client check
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(SpyEvmSigner(), POLICY), MockX402Server([svm_req("200001")]))
    assert exc.value.reasons == ["over-per-request"]


@pytest.mark.parametrize(
    "extra",
    [
        {"name": "USDC", "version": "2", "assetTransferMethod": "permit2"},
        {"name": "USDC", "version": "2", "paymentFlow": "layaway"},
    ],
    ids=["permit2", "unknown-flow"],
)
def test_unsupported_transfer_method_or_flow_is_not_paid(extra: dict) -> None:
    spy = SpyEvmSigner()
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY), MockX402Server([evm_req(extra=extra)]))
    assert exc.value.reasons == ["unsupported"] and spy.calls == 0


def test_null_transfer_method_and_flow_count_as_absent() -> None:
    extra = {"name": "USDC", "version": "2", "assetTransferMethod": None, "paymentFlow": None}
    server = MockX402Server([evm_req(extra=extra)])
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    assert get(auth, server).status_code == 200 and server.errors == []  # an EIP-3009 payment
    assert only_receipt(auth).status == "settled"


def test_unsupported_solana_transaction_version() -> None:
    spy = SpySvmSigner()
    req = svm_req(extra={"feePayer": svm_req()["extra"]["feePayer"], "transactionVersions": [7]})
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY), MockX402Server([req]))
    (entry,) = exc.value.entries
    assert entry.reason == "unsupported" and "transaction version" in (entry.detail or "")
    assert spy.calls == 0


def test_split_recipient_outside_the_allowlist_is_not_paid() -> None:
    other = "0x2222222222222222222222222222222222222222"
    req = evm_req(extra={"name": "USDC", "version": "2", "splits": [{"payTo": other, "amount": "100"}]})
    spy = SpyEvmSigner()
    policy = {**POLICY, "payTo": [req["payTo"]]}
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, policy), MockX402Server([req]))
    assert exc.value.reasons == ["payto-not-allowed"] and spy.calls == 0


def _svm_extra(**more: object) -> dict:
    return {"feePayer": svm_req()["extra"]["feePayer"], **more}


@pytest.mark.parametrize(
    "extra,detail",
    [
        (_svm_extra(splits=[{"payTo": PAY_TO_SVM, "amount": "100"}]), "extra.splits"),
        (_svm_extra(ataCreationRequired=True), "extra.ataCreationRequired"),
    ],
    ids=["splits", "ata-creation"],
)
def test_solana_payments_the_official_client_cannot_build_are_unsupported(extra: dict, detail: str) -> None:
    # official x402 2.29 (Python) builds one transfer of the full amount to payTo's existing
    # token account; it ignores splits and ATA creation, so plug402 refuses these entries
    spy = SpySvmSigner()
    policy = {**POLICY, "payTo": [PAY_TO_SVM]}  # recipients allowlisted: this is the client check
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, policy), MockX402Server([svm_req(extra=extra)]))
    (entry,) = exc.value.entries
    assert entry.reason == "unsupported" and detail in (entry.detail or "")
    assert spy.calls == 0


def test_solana_split_payto_check_comes_before_the_client_check() -> None:
    extra = _svm_extra(splits=[{"payTo": FEE_PAYER, "amount": "100"}])
    with pytest.raises(PaymentDenied) as exc:
        get(
            X402Auth(SpySvmSigner(), {**POLICY, "payTo": [PAY_TO_SVM]}),
            MockX402Server([svm_req(extra=extra)]),
        )
    assert exc.value.reasons == ["payto-not-allowed"]


@pytest.mark.parametrize(
    "more",
    [{"splits": []}, {"splits": None}, {"ataCreationRequired": False}, {"ataCreationRequired": None}],
    ids=["empty-splits", "null-splits", "ata-false", "ata-null"],
)
def test_solana_without_splits_or_ata_creation_is_paid(more: dict) -> None:
    server = MockX402Server(
        [svm_req(extra=_svm_extra(recentBlockhash=svm_req()["extra"]["recentBlockhash"], **more))]
    )
    auth = X402Auth(SVM_KEYPAIR, POLICY)
    assert get(auth, server).status_code == 200 and server.errors == []


# --- plain http: (spec 3.2, step 0) ---------------------------------------------------------


def test_http_origin_is_refused_unless_allowed() -> None:
    spy = SpyEvmSigner()
    url = "http://api.example.com/v1/report?q=1"
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY), MockX402Server([evm_req(), svm_req()]), url)
    assert exc.value.reasons == ["insecure-origin", "insecure-origin"] and spy.calls == 0

    auth = X402Auth(EVM_ACCOUNT, {**POLICY, "allowHttp": True})
    assert get(auth, MockX402Server([evm_req()]), url).status_code == 200
    assert only_receipt(auth).origin == "http://api.example.com"


@pytest.mark.parametrize("url", ["http://localhost:8080/x", "http://127.0.0.1/x", "http://[::1]:3000/x"])
def test_http_loopback_is_allowed(url: str) -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    assert get(auth, MockX402Server([evm_req()]), url).status_code == 200


def test_official_client_refuses_to_sign_without_a_policy_permit() -> None:
    from x402.schemas import PaymentAbortedError, PaymentRequired

    spy = SpyEvmSigner()
    auth = X402Auth(spy, POLICY)
    pr = PaymentRequired.model_validate({"x402Version": 2, "accepts": [evm_req()]})
    with pytest.raises(PaymentAbortedError):
        auth.engine.sync_client.create_payment_payload(pr)
    with pytest.raises(PaymentAbortedError):
        asyncio.run(auth.engine.async_client.create_payment_payload(pr))
    assert spy.calls == 0


# --- approval (ask) -------------------------------------------------------------------


def test_ask_calls_the_approval_callback_and_records_human() -> None:
    asked: list[ApprovalRequest] = []

    def approve(req: ApprovalRequest) -> bool:
        asked.append(req)
        return True

    server = MockX402Server([evm_req("60000")])
    auth = X402Auth(EVM_ACCOUNT, POLICY, approve=approve)
    assert get(auth, server).status_code == 200
    assert asked == [
        ApprovalRequest(
            network="eip155:84532",
            asset="0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            amount="60000",
            pay_to="0x1111111111111111111111111111111111111111",
            scheme="exact",
            origin="https://api.example.com:8443",
        )
    ]
    rec = only_receipt(auth)
    assert (rec.decision, rec.approved_by, rec.status) == ("ask", "human", "settled")
    assert (rec.policy_hash, rec.rule) == (auth.engine.policy.policy_hash, "limits[0]")


def _second_rule_asks() -> dict:
    """A wildcard rule that never covers Solana, then the Solana rule with askAbove."""
    return {
        **POLICY,
        "limits": [
            {"network": "eip155:*", "asset": "*", "maxPerRequest": "100000"},
            {
                "network": "solana:*",
                "asset": "*",
                "maxPerRequest": "200000",
                "maxPerDay": "300000",
                "askAbove": "150000",
            },
        ],
    }


def _land_concurrent_payment(auth: X402Auth, amount: str) -> None:
    req = svm_req()
    auth.ledger.put(
        Receipt(
            id="concurrent",
            ts=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            origin="https://other.example",
            network=req["network"],
            asset=req["asset"],
            amount=amount,
            pay_to=req["payTo"],
            scheme="exact",
            x402_version=2,
            decision="allow",
            approved_by="policy",
            status="pending",
        )
    )


def test_ask_receipt_records_the_rule_of_the_decision_made_after_approval() -> None:
    auth: X402Auth

    def approve(req: ApprovalRequest) -> bool:
        _land_concurrent_payment(auth, "100000")  # while the human decides; still within the limits
        return True

    auth = X402Auth(SVM_KEYPAIR, _second_rule_asks(), approve=approve)
    assert get(auth, MockX402Server([svm_req("160000")])).status_code == 200
    (rec,) = [r for r in auth.ledger.receipts() if r.id != "concurrent"]
    assert (rec.decision, rec.approved_by, rec.status) == ("ask", "human", "settled")
    assert rec.rule == "limits[1]"
    assert rec.policy_hash == auth.engine.policy.policy_hash


def test_ask_is_refused_when_the_decision_after_approval_is_over_the_limit() -> None:
    auth: X402Auth

    def approve(req: ApprovalRequest) -> bool:
        _land_concurrent_payment(auth, "200000")  # 200000 + 160000 > maxPerDay 300000
        return True

    auth = X402Auth(SVM_KEYPAIR, _second_rule_asks(), approve=approve)
    with pytest.raises(PaymentDenied) as exc:
        get(auth, MockX402Server([svm_req("160000")]))
    assert exc.value.reasons == ["over-daily"]
    assert [r.id for r in auth.ledger.receipts()] == ["concurrent"]


def test_ask_rejected_or_without_callback_refuses() -> None:
    spy = SpyEvmSigner()
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY, approve=lambda r: False), MockX402Server([evm_req("60000")]))
    assert exc.value.approval == "rejected" and exc.value.reasons == ["needs-approval"]
    with pytest.raises(PaymentDenied) as exc:
        get(X402Auth(spy, POLICY), MockX402Server([evm_req("60000")]))
    assert exc.value.approval == "no-callback"
    with pytest.raises(PaymentDenied):  # only True approves
        get(X402Auth(spy, POLICY, approve=lambda r: "yes"), MockX402Server([evm_req("60000")]))
    assert spy.calls == 0


def test_allow_wins_over_an_earlier_ask() -> None:
    asked = []
    server = MockX402Server([evm_req("60000"), evm_req("20000")])
    auth = X402Auth(EVM_ACCOUNT, POLICY, approve=lambda r: asked.append(r) or True)
    get(auth, server)
    assert asked == [] and only_receipt(auth).amount == "20000"


def test_async_approval_callback() -> None:
    async def approve(req: ApprovalRequest) -> bool:
        await asyncio.sleep(0)
        return req.amount == "60000"

    server = MockX402Server([evm_req("60000")])
    auth = X402Auth(EVM_ACCOUNT, POLICY, approve=approve)
    assert asyncio.run(aget(auth, server)).status_code == 200
    assert only_receipt(auth).approved_by == "human"


def test_async_approval_callback_on_sync_client_is_an_error() -> None:
    async def approve(req: ApprovalRequest) -> bool:
        return True

    spy = SpyEvmSigner()
    with pytest.raises(TypeError):
        get(X402Auth(spy, POLICY, approve=approve), MockX402Server([evm_req("60000")]))
    assert spy.calls == 0


# --- never paid twice, failures ---------------------------------------------------------


def test_second_402_is_an_error_not_a_second_payment() -> None:
    server = MockX402Server([evm_req()], repeat_402=True)
    spy = SpyEvmSigner()
    auth = X402Auth(spy, POLICY)
    with pytest.raises(PaymentFailed) as exc:
        get(auth, server)
    assert exc.value.status_code == 402 and exc.value.receipt_id == only_receipt(auth).id
    assert spy.calls == 1 and len(server.paid_requests) == 1 and len(server.seen) == 2
    assert only_receipt(auth).status == "failed"


def test_second_402_async() -> None:
    server = MockX402Server([svm_req()], repeat_402=True)
    auth = X402Auth(SVM_KEYPAIR, POLICY)
    with pytest.raises(PaymentFailed):
        asyncio.run(aget(auth, server))
    assert len(server.paid_requests) == 1 and only_receipt(auth).status == "failed"


def test_settlement_failure_marks_failed() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    r = get(auth, MockX402Server([evm_req()], settle_success=False))
    assert r.status_code == 200
    assert only_receipt(auth).status == "failed"


def test_settlement_pending_stays_pending_and_records_the_transaction() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    get(auth, MockX402Server([evm_req()], settle_success=False, settle_error="settlement_pending"))
    rec = only_receipt(auth)
    assert rec.status == "pending" and rec.transaction == "0x" + "ab" * 32


def test_success_settles_whatever_the_http_status() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    r = get(auth, MockX402Server([evm_req()], paid_status=500))
    assert r.status_code == 500 and only_receipt(auth).status == "settled"


def test_non_2xx_paid_response_marks_failed() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    r = get(auth, MockX402Server([evm_req()], paid_status=500, settle_header=False))
    assert r.status_code == 500 and only_receipt(auth).status == "failed"


def test_2xx_without_payment_response_stays_pending() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    get(auth, MockX402Server([evm_req()], settle_header=False))
    assert only_receipt(auth).status == "pending"


def test_transport_error_on_paid_retry_marks_failed() -> None:
    auth = X402Auth(EVM_ACCOUNT, POLICY)
    with pytest.raises(httpx.ConnectError):
        get(auth, MockX402Server([evm_req()]), fail_paid=True)
    assert only_receipt(auth).status == "failed"


def test_payment_creation_error_marks_failed() -> None:
    # no EIP-712 domain in extra and an asset the SDK does not know: signing fails
    req = evm_req(asset="0x000000000000000000000000000000000000dEaD", extra={})
    policy = {**POLICY, "limits": [{"network": "*", "asset": "*", "maxPerRequest": "100000"}]}
    auth = X402Auth(EVM_ACCOUNT, policy)
    with pytest.raises(PaymentError, match="could not create the payment"):
        get(auth, MockX402Server([req]))
    assert only_receipt(auth).status == "failed"


# --- what is not an x402 payment ---------------------------------------------------------


def test_non_x402_402_is_returned_unchanged() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(402, json={"message": "subscribe first"})

    auth = X402Auth(EVM_ACCOUNT, POLICY)
    with httpx.Client(auth=auth, transport=httpx.MockTransport(handler)) as client:
        r = client.get(PAID_URL)
    assert r.status_code == 402 and r.json() == {"message": "subscribe first"}
    assert auth.ledger.receipts() == []


def test_malformed_payment_required_header_is_an_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(402, headers={"PAYMENT-REQUIRED": "%%%not-base64%%%"})

    with httpx.Client(auth=X402Auth(EVM_ACCOUNT, POLICY), transport=httpx.MockTransport(handler)) as c:
        with pytest.raises(PaymentError):
            c.get(PAID_URL)


def test_request_that_already_carries_a_payment_is_not_paid_again() -> None:
    server = MockX402Server([evm_req()])
    spy = SpyEvmSigner()
    with httpx.Client(auth=X402Auth(spy, POLICY), transport=httpx_transport(server)) as client:
        r = client.get(PAID_URL, headers={"PAYMENT-SIGNATURE": "e30="})
    assert r.status_code == 400 and spy.calls == 0  # the mock rejected the bogus payment


def test_post_body_is_resent_with_the_payment() -> None:
    server = MockX402Server([evm_req()])
    with httpx.Client(auth=X402Auth(EVM_ACCOUNT, POLICY), transport=httpx_transport(server)) as client:
        r = client.post(PAID_URL, json={"city": "Bratislava"})
    assert r.status_code == 200
    assert [json.loads(s["body"]) for s in server.seen] == [{"city": "Bratislava"}] * 2


# --- limits from the ledger -----------------------------------------------------------------


def test_daily_limit_from_the_ledger() -> None:
    policy = {
        **POLICY,
        "limits": [{"network": "eip155:84532", "asset": "*", "maxPerRequest": "10000", "maxPerDay": "25000"}],
    }
    auth = X402Auth(EVM_ACCOUNT, policy)
    server = MockX402Server([evm_req("10000")])
    get(auth, server)
    get(auth, server)
    with pytest.raises(PaymentDenied) as exc:
        get(auth, server)
    assert exc.value.reasons == ["over-daily"] and len(server.payments) == 2


def test_daily_limit_ignores_yesterday_and_failed() -> None:
    ledger = MemoryLedger()
    now = datetime.now(timezone.utc)
    from plug402.ledger import format_ts, new_receipt_id

    for ts, status in ((now - timedelta(days=1), "settled"), (now, "failed")):
        ledger.put(
            Receipt(
                id=new_receipt_id(),
                ts=format_ts(ts),
                origin="https://a.example",
                network="eip155:84532",
                asset="0x036CbD53842c5426634e7929541eC2318f3dCF7e",
                amount="1000000",
                pay_to="0x1",
                scheme="exact",
                x402_version=2,
                decision="allow",
                approved_by="policy",
                status=status,
            )
        )
    auth = X402Auth(EVM_ACCOUNT, POLICY, ledger)
    assert get(auth, MockX402Server([evm_req()])).status_code == 200


def test_rate_limit_from_the_ledger() -> None:
    auth = X402Auth(EVM_ACCOUNT, {**POLICY, "maxPaymentsPerMinute": 2})
    server = MockX402Server([evm_req()])
    get(auth, server)
    get(auth, server)
    with pytest.raises(PaymentDenied) as exc:
        get(auth, server)
    assert exc.value.reasons == ["rate-limited"]


def test_concurrent_requests_count_pending_payments() -> None:
    policy = {
        **POLICY,
        "limits": [{"network": "eip155:84532", "asset": "*", "maxPerRequest": "10000", "maxPerDay": "30000"}],
    }
    auth = X402Auth(EVM_ACCOUNT, policy)
    server = MockX402Server([evm_req("10000")])

    async def main() -> list:
        async with httpx.AsyncClient(auth=auth, transport=httpx_transport(server)) as client:
            return await asyncio.gather(*(client.get(PAID_URL) for _ in range(6)), return_exceptions=True)

    results = asyncio.run(main())
    paid = [r for r in results if isinstance(r, httpx.Response) and r.status_code == 200]
    denied = [r for r in results if isinstance(r, PaymentDenied)]
    assert len(paid) == 3 and len(denied) == 3 and len(server.payments) == 3


# --- receipts stay minimal ----------------------------------------------------------------


def test_jsonl_receipts_hold_origin_only(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    auth = X402Auth(EVM_ACCOUNT, POLICY, JsonlLedger(path))
    server = MockX402Server([evm_req()])
    get(auth, server)
    text = path.read_text()
    lines = [json.loads(line) for line in text.splitlines()]
    assert [line["status"] for line in lines] == ["pending", "settled"]
    sig = server.paid_requests[0]["headers"]["payment-signature"]
    inner = unb64json(sig)["payload"]
    for forbidden in (
        "/v1/report",
        "token",
        "SECRET123",
        "weather",
        "?",
        sig,
        inner["signature"],
        inner["authorization"]["nonce"],
        "payment-signature",
        "PAYMENT",
    ):
        assert forbidden not in text
    assert JsonlLedger(path).receipts() == auth.ledger.receipts()
