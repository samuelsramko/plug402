"""Cross-language vectors generated from the official TypeScript SDK (spec section 5).

- ``selection.json``: choosing among ``accepts`` (spec 3.2), checked twice: on the
  pure core (:func:`plug402.evaluate` / :func:`plug402.choose`) and end to end
  through :class:`plug402.httpx.X402Auth` against the mock server.
- ``evm-exact.json`` / ``svm-exact.json``: the official Python ``x402`` client,
  driven by plug402 with the vector's clock, nonce and RPC answers, must produce
  a payment equal by content to the official TypeScript client's (spec section 5).
  ``test_documented_official_sdk_byte_differences`` documents where the bytes differ.

Each file is skipped with a reason when it is absent.
"""

from __future__ import annotations

import base64
import copy
import json
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from conftest import VECTORS_DIR, httpx_transport
from mockx402 import MockX402Server, SpyEvmSigner, SpySvmSigner, b64json
from plug402 import (
    ApprovalRequest,
    Decision,
    MemoryLedger,
    PaymentDenied,
    Policy,
    Receipt,
    State,
    choose,
    evaluate,
)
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
    decisions = evaluate(
        policy, case["accepts"], case["x402Version"], _state_for(case), origin=case["origin"]
    )
    # the client check (spec 3.2 step 1): an allow/ask entry on a family without a signer
    families = set(case.get("signers", ["eip155", "solana"]))
    decisions = [
        Decision("deny", "unsupported", d.requirement, d.rule)
        if d.decision != "deny"
        and d.requirement is not None
        and (d.requirement.network or "").split(":", 1)[0] not in families
        else d
        for d in decisions
    ]
    exp = case["expected"]
    got = [{"index": i, "decision": d.decision, "reason": d.reason} for i, d in enumerate(decisions)]
    assert got == exp["entries"]

    def receipt_fields(index: int, decision: Decision, approved_by: str) -> dict[str, Any]:
        return {
            "index": index,
            "decision": decision.decision,
            "approvedBy": approved_by,
            "policyHash": policy.policy_hash,
            "rule": decision.rule_ref,
        }

    choice = choose(decisions)
    approval_request, outcome, paid = None, "deny", None
    if choice.action == "pay":
        assert choice.index is not None
        outcome, paid = "pay", receipt_fields(choice.index, decisions[choice.index], "policy")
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
            # Decided again after approval (spec 3.2 step 3); the receipt records this decision.
            assert choice.index is not None
            again = policy.decide(
                case["accepts"][choice.index],
                _state_for(case)(req.network or "", req.asset),
                case["x402Version"],
            )
            outcome, paid = "pay", receipt_fields(choice.index, again, "human")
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
    families = case.get("signers", ["eip155", "solana"])  # absent means both
    signers = [s for family, s in (("eip155", evm), ("solana", svm)) if family in families]
    auth = X402Auth(signers, case["policy"], ledger, None if case["approval"] == "absent" else approve)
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
            assert (new.policy_hash, new.rule) == (exp["paid"]["policyHash"], exp["paid"]["rule"])
            assert auth.engine.policy.policy_hash == exp["paid"]["policyHash"]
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


_EVM_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")


def _fold_evm_addresses(obj: Any) -> Any:
    """Lower-case every 20-byte hex address (EIP-55 case is a representation, not a value)."""
    if isinstance(obj, dict):
        return {k: _fold_evm_addresses(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_fold_evm_addresses(v) for v in obj]
    if isinstance(obj, str) and _EVM_ADDRESS.fullmatch(obj):
        return obj.lower()
    return obj


@_skip_if_absent("evm-exact.json")
@pytest.mark.parametrize("case", EVM, ids=_ids(EVM))
def test_evm_exact_vector(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """By content (spec 5): EIP-712 digest and signature exact, addresses case-insensitive."""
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
    auth = sent["payload"]["authorization"]
    for field in ("validAfter", "validBefore", "nonce", "value"):
        assert auth[field] == exp["message"][field]
    assert sent["payload"]["signature"] == exp["signature"], "same digest and key: RFC 6979 signatures match"
    assert _fold_evm_addresses(sent) == _fold_evm_addresses(exp["paymentPayload"])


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


def _account_flags(n_signers: int, n_ro_signers: int, n_ro_unsigned: int, keys: list[str]) -> set[tuple]:
    """(address, is_signer, is_writable) for every static account of a compiled message."""
    out = set()
    for i, key in enumerate(keys):
        signer = i < n_signers
        writable = i < n_signers - n_ro_signers if signer else i < len(keys) - n_ro_unsigned
        out.add((key, signer, writable))
    return out


def _decode_tx(sent: dict[str, Any]) -> Any:
    from solders.transaction import VersionedTransaction

    return VersionedTransaction.from_bytes(base64.b64decode(sent["payload"]["transaction"]))


@_skip_if_absent("svm-exact.json")
@pytest.mark.parametrize("case", SVM, ids=_ids(SVM))
def test_svm_exact_vector(case: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """By content (spec 5): header counts, accounts with signer/writable flags, instructions,
    blockhash, the empty fee-payer slot, and the payer signature over the message built here."""
    from solders.message import to_bytes_versioned
    from solders.pubkey import Pubkey
    from solders.signature import Signature

    exp = case["expected"]
    name, sent = _svm_sign(case, monkeypatch)
    assert name == exp["headerName"]
    tx = _decode_tx(sent)
    msg = tx.message
    keys = [str(k) for k in msg.account_keys]
    h = msg.header
    counts = (h.num_required_signatures, h.num_readonly_signed_accounts, h.num_readonly_unsigned_accounts)
    eh = exp["message"]["header"]
    exp_counts = (
        eh["numSignerAccounts"],
        eh["numReadonlySignerAccounts"],
        eh["numReadonlyNonSignerAccounts"],
    )
    assert counts == exp_counts
    assert _account_flags(*counts, keys) == _account_flags(*exp_counts, exp["message"]["staticAccounts"])
    assert keys[0] == exp["feePayer"]  # the fee payer is account 0 in every compiled message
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
    payer_slot = keys.index(exp["payer"])
    assert tx.signatures[payer_slot].verify(Pubkey.from_string(exp["payer"]), to_bytes_versioned(msg))
    rest = {k: v for k, v in sent.items() if k != "payload"}
    assert rest == {k: v for k, v in exp["paymentPayload"].items() if k != "payload"}


# =============================================================================
# Documentation, not a correctness check: where the official SDKs differ in bytes
# =============================================================================


@pytest.mark.skipif(
    not (VECTORS_DIR / "evm-exact.json").exists() or not (VECTORS_DIR / "svm-exact.json").exists(),
    reason="signing vectors not present",
)
def test_documented_official_sdk_byte_differences(monkeypatch: pytest.MonkeyPatch) -> None:
    """DOCUMENTS the byte-level differences between the official Python and TypeScript SDKs.

    The payments are equivalent; the tests above compare them by content, as spec
    section 5 requires. This test passes when every vector is byte-identical or
    differs only in one of the two known, harmless ways, and fails only if a new
    kind of difference appears:

    1. EVM: official Python ``x402`` copies ``payTo`` into ``authorization.to`` as the
       server sent it (e.g. lowercase); official TypeScript ``@x402/evm`` writes it
       EIP-55 checksummed. The EIP-712 signature is the same.
    2. Solana: official Python compiles with solders ``MessageV0.try_compile``, which
       orders each group of non-signer accounts by public-key bytes; ``@solana/kit``
       orders them by base58 string (``ComputeBudget111…`` comes before the mint by
       bytes, after it by string). Same accounts, flags and instructions; other
       message bytes, so another, equally valid, payer signature.
    """
    from solders.pubkey import Pubkey

    seen: list[str] = []
    for case in EVM:
        _, sent = _evm_sign(case, monkeypatch)
        exp = case["expected"]["paymentPayload"]
        if sent != exp:
            assert _fold_evm_addresses(sent) == _fold_evm_addresses(exp), "an undocumented EVM difference"
            seen.append(f"evm {case['name']}: address case only")
    for case in SVM:
        _, sent = _svm_sign(case, monkeypatch)
        if sent["payload"]["transaction"] == case["expected"]["transaction"]:
            continue
        keys = [str(k) for k in _decode_tx(sent).message.account_keys]
        exp_keys = case["expected"]["message"]["staticAccounts"]
        h = _decode_tx(sent).message.header
        n_signers, first_ro = h.num_required_signatures, len(keys) - h.num_readonly_unsigned_accounts
        assert keys[:n_signers] == exp_keys[:n_signers], "an undocumented difference in the signer accounts"
        for lo, hi in ((n_signers, first_ro), (first_ro, len(keys))):  # writable, then read-only non-signers
            ours, theirs = keys[lo:hi], exp_keys[lo:hi]
            assert sorted(ours) == sorted(theirs), "an undocumented difference in the account set"
            assert ours == sorted(ours, key=lambda k: bytes(Pubkey.from_string(k))), (
                "Python orders by key bytes"
            )
        seen.append(f"svm {case['name']}: non-signer account order only")
    print("official SDK byte differences:", *seen, sep="\n  ")
