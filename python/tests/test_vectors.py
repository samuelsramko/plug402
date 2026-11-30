"""Cross-language vectors generated from the official TypeScript SDK (spec section 5).

- ``selection.json``: choosing among ``accepts`` (spec 3.2), checked twice: on the
  pure core (:func:`plug402.evaluate` / :func:`plug402.choose`) and end to end
  through :class:`plug402.httpx.X402Auth` against the mock server.
- ``evm-exact.json`` / ``svm-exact.json``: the official Python ``x402`` client,
  driven by plug402 with the vector's clock, nonce and RPC answers, must produce
  a payment equivalent to the official TypeScript client's. Byte identity is
  checked separately; where the two official SDKs differ, that check is a
  strict ``xfail`` naming the difference.

Each file is skipped with a reason when it is absent.
"""

from __future__ import annotations

import base64
import copy
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from conftest import VECTORS_DIR, httpx_transport
from mockx402 import MockX402Server, SpyEvmSigner, SpySvmSigner, b64json
from plug402 import ApprovalRequest, MemoryLedger, PaymentDenied, Policy, Receipt, State, choose, evaluate
from plug402.ledger import format_ts, new_receipt_id
from plug402.policy import V1_NETWORKS, same_address


def _load(name: str) -> list[dict[str, Any]]:
    path = VECTORS_DIR / name
    return json.loads(path.read_text())["cases"] if path.exists() else []


def _skip_if_absent(name: str) -> pytest.MarkDecorator:
    return pytest.mark.skipif(
        not (VECTORS_DIR / name).exists(),
        reason=f"spec/vectors/{name} not present (generated from the official TypeScript SDK)",
    )


def _ids(cases: list[dict[str, Any]]) -> list[str]:
    return [c["name"] for c in cases]


def _caip2(network: str) -> str:
    return V1_NETWORKS.get(network, network)


def _offer_io(payment_required: dict[str, Any]) -> tuple[Any, bytes | None]:
    """(get_header, body) of a 402 response carrying ``payment_required``."""
    if payment_required["x402Version"] == 1:
        return (lambda name: None), json.dumps(payment_required).encode()
    header = b64json(payment_required)
    return (lambda name: header if name.upper() == "PAYMENT-REQUIRED" else None), None


def _permissive_policy(network: str) -> dict[str, Any]:
    return {
        "version": 1,
        "networks": [network],
        "limits": [{"network": "*", "asset": "*", "maxPerRequest": str(2**256)}],
    }


# =============================================================================
# selection.json
# =============================================================================

SELECTION = _load("selection.json")
NOON = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)


def _state_for(case: dict[str, Any]):
    spent, minute = case["state"]["spentToday"], case["state"]["paymentsLastMinute"]

    def state_for(network: str, asset: str) -> State:
        total = sum(
            int(s["amount"])
            for s in spent
            if s["network"] == network and same_address(network, s["asset"], asset)
        )
        return State(spent_today=total, payments_last_minute=minute)

    return state_for


def _approval_dict(req: ApprovalRequest) -> dict[str, str]:
    return {
        "scheme": req.scheme,
        "network": req.network,
        "asset": req.asset,
        "amount": req.amount,
        "payTo": req.pay_to,
        "origin": req.origin,
    }


@_skip_if_absent("selection.json")
@pytest.mark.parametrize("case", SELECTION, ids=_ids(SELECTION))
def test_selection_core(case: dict[str, Any]) -> None:
    policy = Policy.from_dict(case["policy"])
    decisions = evaluate(policy, case["accepts"], case["x402Version"], _state_for(case))
    exp = case["expected"]
    got = [{"index": i, "decision": d.decision, "reason": d.reason} for i, d in enumerate(decisions)]
    assert got == exp["entries"]

    choice = choose(decisions)
    approval_request, outcome, paid = None, "deny", None
    if choice.action == "pay":
        outcome, paid = "pay", {"index": choice.index, "decision": "allow", "approvedBy": "policy"}
    elif choice.action == "ask" and case["approval"] != "absent":
        req = decisions[choice.index].requirement  # type: ignore[index]
        assert req is not None
        approval_request = {
            "scheme": req.scheme,
            "network": req.network,
            "asset": req.asset,
            "amount": str(req.amount),
            "payTo": req.pay_to,
            "origin": case["origin"],
        }
        if case["approval"] == "approve":
            outcome, paid = "pay", {"index": choice.index, "decision": "ask", "approvedBy": "human"}
    assert (approval_request, outcome, paid) == (exp["approvalRequest"], exp["outcome"], exp.get("paid"))


def _ledger_with_state(case: dict[str, Any]) -> MemoryLedger:
    """A ledger whose state at NOON is the case's: spentToday per pair, paymentsLastMinute in total."""
    ledger = MemoryLedger()

    def put(ts: datetime, network: str, asset: str, amount: str) -> None:
        ledger.put(
            Receipt(
                id=new_receipt_id(),
                ts=format_ts(ts),
                origin="https://elsewhere.example",
                network=network,
                asset=asset,
                amount=amount,
                pay_to="x",
                scheme="exact",
                x402_version=2,
                decision="allow",
                approved_by="policy",
                status="settled",
            )
        )

    for s in case["state"]["spentToday"]:  # earlier today, outside the rate window
        put(NOON - timedelta(hours=1), s["network"], s["asset"], s["amount"])
    for _ in range(case["state"]["paymentsLastMinute"]):  # inside the rate window, another pair
        put(NOON - timedelta(seconds=30), "eip155:999999", "0xrate", "0")
    return ledger


@_skip_if_absent("selection.json")
@pytest.mark.parametrize("case", SELECTION, ids=_ids(SELECTION))
def test_selection_end_to_end(case: dict[str, Any]) -> None:
    from plug402.httpx import X402Auth

    exp, version = case["expected"], case["x402Version"]
    ledger = _ledger_with_state(case)
    asked: list[ApprovalRequest] = []

    def approve(req: ApprovalRequest) -> bool:
        asked.append(req)
        return case["approval"] == "approve"

    evm, svm = SpyEvmSigner(), SpySvmSigner()
    auth = X402Auth([evm, svm], case["policy"], ledger, None if case["approval"] == "absent" else approve)
    auth.engine._clock = NOON.timestamp  # the ledger state above is relative to NOON
    server = MockX402Server(copy.deepcopy(case["accepts"]), version=version)
    with httpx.Client(auth=auth, transport=httpx_transport(server)) as client:
        if exp["outcome"] == "deny":
            with pytest.raises(PaymentDenied) as exc:
                client.get(case["origin"] + "/resource?x=1")
            assert [{"index": e.index, "reason": e.reason} for e in exc.value.entries] == [
                {"index": e["index"], "reason": e["reason"]} for e in exp["entries"]
            ]
            assert evm.calls == 0 and svm.calls == 0 and server.payments == []
        else:
            assert client.get(case["origin"] + "/resource?x=1").status_code == 200
            assert server.errors == [] and len(server.payments) == 1
            paid, sent = case["accepts"][exp["paid"]["index"]], server.payments[0]
            if version == 2:
                assert all(
                    sent["accepted"][k] == paid[k] for k in ("scheme", "network", "amount", "asset", "payTo")
                )
            else:
                assert (sent["scheme"], sent["network"]) == (paid["scheme"], paid["network"])
            (new,) = [r for r in ledger.receipts() if r.origin == case["origin"]]
            assert (new.decision, new.approved_by) == (exp["paid"]["decision"], exp["paid"]["approvedBy"])
    assert [_approval_dict(a) for a in asked] == ([exp["approvalRequest"]] if exp["approvalRequest"] else [])


# =============================================================================
# evm-exact.json
# =============================================================================

EVM = _load("evm-exact.json")


def _evm_sign(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> tuple[str, dict[str, Any]]:
    """Run plug402 + the official Python client on the vector input; (header name, decoded payload)."""
    import x402.mechanisms.evm.exact.client as v2c
    import x402.mechanisms.evm.exact.v1.client as v1c
    from eth_account import Account

    from plug402._engine import Engine

    inp = case["inputs"]
    for mod in (v2c, v1c):
        monkeypatch.setattr(mod, "time", SimpleNamespace(time=lambda: float(inp["now"])))
        monkeypatch.setattr(mod, "create_nonce", lambda: inp["nonce"])
    account = Account.from_key(inp["privateKey"])
    pr = inp["paymentRequired"]
    engine = Engine(account, _permissive_policy(_caip2(pr["accepts"][0]["network"])))
    payment = engine.pay_sync("https://api.example.com", *_offer_io(pr))
    assert payment is not None
    ((name, value),) = payment.headers.items()
    return name, json.loads(base64.b64decode(value))


def _checksum_authorization(payload: dict[str, Any]) -> dict[str, Any]:
    from eth_utils import to_checksum_address

    out = copy.deepcopy(payload)
    auth = out["payload"]["authorization"]
    auth["from"], auth["to"] = to_checksum_address(auth["from"]), to_checksum_address(auth["to"])
    return out


@_skip_if_absent("evm-exact.json")
@pytest.mark.parametrize("case", EVM, ids=_ids(EVM))
def test_evm_exact_vector(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """Same signature, same digest, same payload up to EIP-55 address case."""
    from eth_account import Account
    from eth_account.messages import _hash_eip191_message, encode_typed_data

    exp = case["expected"]
    typed = {
        "types": {
            "EIP712Domain": [
                {"name": "name", "type": "string"},
                {"name": "version", "type": "string"},
                {"name": "chainId", "type": "uint256"},
                {"name": "verifyingContract", "type": "address"},
            ],
            **exp["types"],
        },
        "primaryType": exp["primaryType"],
        "domain": exp["domain"],
        "message": {**exp["message"], "nonce": bytes.fromhex(exp["message"]["nonce"][2:])},
    }
    signable = encode_typed_data(full_message=typed)
    assert "0x" + _hash_eip191_message(signable).hex() == exp["digest"]
    assert Account.recover_message(signable, signature=exp["signature"]) == exp["payer"]

    name, sent = _evm_sign(case, monkeypatch)
    assert name == exp["headerName"]
    assert sent["payload"]["signature"] == exp["signature"], "same digest and key: RFC 6979 signatures match"
    assert _checksum_authorization(sent) == _checksum_authorization(exp["paymentPayload"])


def _evm_byte_marks(case: dict[str, Any]) -> list[pytest.MarkDecorator]:
    accept = case["inputs"]["paymentRequired"]["accepts"][0]
    pay_to = accept["payTo"]
    if (
        pay_to != pay_to.lower()
        or pay_to == case["expected"]["paymentPayload"]["payload"]["authorization"]["to"]
    ):
        return []
    return [
        pytest.mark.xfail(
            strict=True,
            reason="official Python x402 2.29.0 copies payTo into authorization.to as the server sent "
            "it (lowercase); official TypeScript @x402/evm writes it EIP-55 checksummed. The signature "
            "is identical (EIP-712 encodes the address as 20 bytes).",
        )
    ]


@_skip_if_absent("evm-exact.json")
@pytest.mark.parametrize("case", [pytest.param(c, marks=_evm_byte_marks(c)) for c in EVM], ids=_ids(EVM))
def test_evm_exact_vector_byte_identical(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    name, sent = _evm_sign(case, monkeypatch)
    assert sent == case["expected"]["paymentPayload"]


# =============================================================================
# svm-exact.json
# =============================================================================

SVM = _load("svm-exact.json")


def _svm_sign(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> tuple[str, dict[str, Any]]:
    import x402.mechanisms.svm.exact.client as v2c
    import x402.mechanisms.svm.exact.v1.client as v1c
    from solders.hash import Hash
    from solders.keypair import Keypair
    from solders.pubkey import Pubkey

    from plug402._engine import Engine

    inp = case["inputs"]
    rpc = inp["rpc"]

    class VectorRpc:
        def __init__(self, url: str, *a: Any, **k: Any) -> None:
            pass

        def get_account_info(self, pubkey: Any, *a: Any, **k: Any) -> Any:
            info = rpc["getAccountInfo"]
            assert str(pubkey) == info["address"]
            data = bytes(44) + bytes([info["decimals"]]) + bytes(37)
            return SimpleNamespace(value=SimpleNamespace(owner=Pubkey.from_string(info["owner"]), data=data))

        def get_latest_blockhash(self, *a: Any, **k: Any) -> Any:
            assert rpc["getLatestBlockhash"] is not None, "the client asked the RPC for a blockhash"
            return SimpleNamespace(
                value=SimpleNamespace(blockhash=Hash.from_string(rpc["getLatestBlockhash"]["blockhash"]))
            )

    memo = bytes.fromhex(inp["memoNonce"][2:]) if inp["memoNonce"] else None

    def urandom(n: int) -> bytes:
        assert memo is not None and n == len(memo), "unexpected randomness requested"
        return memo

    for mod in (v2c, v1c):
        monkeypatch.setattr(mod, "SvmRpcClient", VectorRpc)
        monkeypatch.setattr(mod, "os", SimpleNamespace(urandom=urandom))
    keypair = Keypair.from_seed(bytes.fromhex(inp["payerSeed"][2:]))
    assert str(keypair.pubkey()) == case["expected"]["payer"]
    pr = inp["paymentRequired"]
    engine = Engine(keypair, _permissive_policy(_caip2(pr["accepts"][0]["network"])))
    payment = engine.pay_sync("https://api.example.com", *_offer_io(pr))
    assert payment is not None
    ((name, value),) = payment.headers.items()
    return name, json.loads(base64.b64decode(value))


@_skip_if_absent("svm-exact.json")
@pytest.mark.parametrize("case", SVM, ids=_ids(SVM))
def test_svm_exact_vector(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """Same transaction content: header, account set, instructions (by address), blockhash, signer slots."""
    from solders.message import to_bytes_versioned
    from solders.pubkey import Pubkey
    from solders.signature import Signature
    from solders.transaction import VersionedTransaction

    exp = case["expected"]
    name, sent = _svm_sign(case, monkeypatch)
    assert name == exp["headerName"]
    tx = VersionedTransaction.from_bytes(base64.b64decode(sent["payload"]["transaction"]))
    msg = tx.message
    keys = [str(k) for k in msg.account_keys]
    h = msg.header
    assert (h.num_required_signatures, h.num_readonly_signed_accounts, h.num_readonly_unsigned_accounts) == (
        exp["message"]["header"]["numSignerAccounts"],
        exp["message"]["header"]["numReadonlySignerAccounts"],
        exp["message"]["header"]["numReadonlyNonSignerAccounts"],
    )
    # signers and writable accounts in the same slots; the read-only group as a set
    n_head = h.num_required_signatures + (
        len(keys) - h.num_required_signatures - h.num_readonly_unsigned_accounts
    )
    assert keys[:n_head] == exp["message"]["staticAccounts"][:n_head]
    assert sorted(keys) == sorted(exp["message"]["staticAccounts"])
    assert keys[0] == exp["feePayer"] and keys[1] == exp["payer"]
    got_ix = [
        {
            "programAddress": keys[ix.program_id_index],
            "accounts": [keys[a] for a in bytes(ix.accounts)],
            "data": "0x" + bytes(ix.data).hex(),
        }
        for ix in msg.instructions
    ]
    assert got_ix == exp["message"]["instructions"]
    assert str(msg.recent_blockhash) == exp["recentBlockhash"]
    assert tx.signatures[0] == Signature.default()  # the fee payer's slot stays empty
    assert tx.signatures[1].verify(Pubkey.from_string(exp["payer"]), to_bytes_versioned(msg))
    rest = {k: v for k, v in sent.items() if k != "payload"}
    assert rest == {k: v for k, v in exp["paymentPayload"].items() if k != "payload"}


_SVM_ORDER = (
    "account order differs between the official SDKs: Python x402 2.29.0 compiles with solders "
    "MessageV0.try_compile, which sorts the read-only non-signer accounts by public-key bytes "
    "(ComputeBudget, Memo, Token program, mint); TypeScript @x402/svm (@solana/kit) sorts them by "
    "base58 string (mint, ComputeBudget, Memo, Token program). Same header, account set and "
    "instructions; different message bytes, so a different (equally valid) payer signature."
)


@_skip_if_absent("svm-exact.json")
@pytest.mark.parametrize(
    "case",
    [pytest.param(c, marks=pytest.mark.xfail(strict=True, reason=_SVM_ORDER)) for c in SVM],
    ids=_ids(SVM),
)
def test_svm_exact_vector_byte_identical(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    _, sent = _svm_sign(case, monkeypatch)
    assert sent["payload"]["transaction"] == case["expected"]["transaction"]
