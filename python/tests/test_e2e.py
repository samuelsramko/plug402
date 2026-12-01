"""End-to-end payments against public testnets (Base Sepolia, Solana devnet).

Run only with ``PLUG402_E2E=1``. Keys and endpoints come from the environment or
a git-ignored ``.env`` (``python/.env``, then the repository root ``.env``); they
are never printed. The names are the same in every language (spec section 5):

    PLUG402_E2E_EVM_PRIVATE_KEY=0x...    # a Base Sepolia test key holding test USDC
    PLUG402_E2E_EVM_URL=https://...      # an x402 endpoint that charges on eip155:84532
    PLUG402_E2E_SOLANA_SECRET_KEY=...    # devnet keypair: base58, or a JSON byte array (solana-keygen)
    PLUG402_E2E_SVM_URL=https://...      # an x402 endpoint that charges on Solana devnet
    PLUG402_E2E_SOLANA_RPC_URL=https://...  # optional devnet RPC for the official SVM scheme

A local resource server for the two URLs is in ``e2e/server``. The policy
allows the two testnets only, at most 0.10 USDC a request, so a server asking
for a mainnet payment is refused before anything is signed. The public
transaction id is printed (``pytest -s``).
"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path

import pytest

pytestmark = [
    pytest.mark.e2e,
    pytest.mark.skipif(
        os.environ.get("PLUG402_E2E") != "1", reason="end-to-end tests run only with PLUG402_E2E=1"
    ),
]

BASE_SEPOLIA = "eip155:84532"
USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
PAYMENT_HEADERS = ("PAYMENT-SIGNATURE", "X-PAYMENT")


def _env() -> dict[str, str]:
    """The repository root .env, then python/.env, then the environment; empty values count as unset."""
    values: dict[str, str] = {}
    here = Path(__file__).resolve().parents[1]
    for path in (here.parent / ".env", here / ".env"):
        if path.is_file():
            for line in path.read_text().splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, _, value = line.partition("=")
                    key = key.strip().removeprefix("export ").strip()
                    value = value.strip().strip('"').strip("'")
                    if value:
                        values[key] = value
    values.update({k: v for k, v in os.environ.items() if k.startswith("PLUG402_E2E_") and v})
    return values


def _need(env: dict[str, str], *names: str) -> list[str]:
    missing = [n for n in names if not env.get(n)]
    if missing:
        pytest.skip(f"set {', '.join(missing)} in .env to run this test")
    return [env[n] for n in names]


def _policy(network: str, asset: str, max_per_request: str = "100000") -> dict:
    limit = {"network": network, "asset": asset, "maxPerRequest": max_per_request, "maxPerDay": "1000000"}
    return {"version": 1, "networks": [network], "limits": [limit]}


def _solana_keypair(secret: str):
    from solders.keypair import Keypair

    if secret.lstrip().startswith("["):
        return Keypair.from_bytes(bytes(json.loads(secret)))
    return Keypair.from_base58_string(secret)


def _settlement(headers) -> dict:
    value = headers.get("PAYMENT-RESPONSE")
    assert value, "PAYMENT-RESPONSE header"
    return json.loads(base64.b64decode(value))


def _check(receipts: list, settle: dict, network: str) -> None:
    (receipt,) = receipts
    assert receipt.network == network, "testnet only"
    assert receipt.status == "settled"
    assert receipt.transaction
    assert settle["success"] is True and settle["network"] == network
    assert receipt.transaction == settle["transaction"], "receipt transaction = PAYMENT-RESPONSE transaction"
    print(f"e2e: settled {receipt.amount} on {receipt.network}, transaction {receipt.transaction}")


def _recorder() -> tuple[list[bool], dict]:
    """httpx event hooks that record whether each request carried a payment (names only, never values)."""
    sent: list[bool] = []

    def on_request(request) -> None:
        sent.append(any(h in request.headers for h in PAYMENT_HEADERS))

    return sent, {"request": [on_request]}


def test_base_sepolia_httpx() -> None:
    import httpx
    from eth_account import Account

    from plug402.httpx import X402Auth

    env = _env()
    key, url = _need(env, "PLUG402_E2E_EVM_PRIVATE_KEY", "PLUG402_E2E_EVM_URL")
    auth = X402Auth(Account.from_key(key), _policy(BASE_SEPOLIA, USDC_BASE_SEPOLIA))
    sent, hooks = _recorder()
    with httpx.Client(auth=auth, timeout=60, event_hooks=hooks) as client:
        r = client.get(url)
    assert r.status_code == 200
    assert sent == [False, True], "one unpaid request, then one paid retry"
    _check(auth.ledger.receipts(), _settlement(r.headers), BASE_SEPOLIA)


def test_solana_devnet_requests() -> None:
    from plug402.requests import x402_session

    env = _env()
    secret, url = _need(env, "PLUG402_E2E_SOLANA_SECRET_KEY", "PLUG402_E2E_SVM_URL")
    session = x402_session(
        _solana_keypair(secret),
        _policy(SOLANA_DEVNET, USDC_DEVNET),
        svm_rpc_url=env.get("PLUG402_E2E_SOLANA_RPC_URL") or None,
    )
    r = session.get(url, timeout=60)
    assert r.status_code == 200
    _check(session.get_adapter("https://").ledger.receipts(), _settlement(r.headers), SOLANA_DEVNET)


def test_over_per_request_is_denied_before_signing() -> None:
    import httpx
    from eth_account import Account

    from plug402 import PaymentDenied
    from plug402.httpx import X402Auth

    env = _env()
    key, url = _need(env, "PLUG402_E2E_EVM_PRIVATE_KEY", "PLUG402_E2E_EVM_URL")
    # The e2e server charges 1000 atomic units; allow at most 999.
    auth = X402Auth(Account.from_key(key), _policy(BASE_SEPOLIA, USDC_BASE_SEPOLIA, "999"))
    sent, hooks = _recorder()
    with httpx.Client(auth=auth, timeout=60, event_hooks=hooks) as client:
        with pytest.raises(PaymentDenied) as err:
            client.get(url)
    assert err.value.reasons == ["over-per-request"]
    assert sent == [False], "one unpaid request, no payment sent"
    assert auth.ledger.receipts() == []
    print("e2e: denied over-per-request, nothing signed")
