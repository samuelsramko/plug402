"""End-to-end payments against public testnets (Base Sepolia, Solana devnet).

Run only with ``PLUG402_E2E=1``. Keys and endpoints come from a git-ignored
``.env`` (``python/.env`` or the repository root ``.env``) or the environment;
they are never printed. The policy allows testnets only, so a server asking
for a mainnet payment is refused before anything is signed.

    PLUG402_E2E_EVM_PRIVATE_KEY=0x...   # a Base Sepolia test key holding test USDC
    PLUG402_E2E_EVM_URL=https://...     # an x402 v2 endpoint that charges on eip155:84532
    PLUG402_E2E_SVM_PRIVATE_KEY=...     # base58 Solana devnet keypair holding devnet USDC
    PLUG402_E2E_SVM_URL=https://...     # an x402 v2 endpoint that charges on Solana devnet
    PLUG402_E2E_MAX_PER_REQUEST=100000  # optional, atomic units (0.10 USDC)
"""

from __future__ import annotations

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


def _env() -> dict[str, str]:
    values: dict[str, str] = {}
    here = Path(__file__).resolve().parents[1]
    for path in (here.parent / ".env", here / ".env"):
        if path.is_file():
            for line in path.read_text().splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, _, value = line.partition("=")
                    values[key.strip()] = value.strip().strip('"').strip("'")
    values.update({k: v for k, v in os.environ.items() if k.startswith("PLUG402_E2E_")})
    return values


def _need(env: dict[str, str], *names: str) -> list[str]:
    missing = [n for n in names if not env.get(n)]
    if missing:
        pytest.skip(f"set {', '.join(missing)} in .env to run this test")
    return [env[n] for n in names]


def _policy(network: str, asset: str, env: dict[str, str]) -> dict:
    cap = env.get("PLUG402_E2E_MAX_PER_REQUEST", "100000")
    return {
        "version": 1,
        "networks": [network],
        "limits": [
            {"network": network, "asset": asset, "maxPerRequest": cap, "maxPerDay": str(int(cap) * 10)}
        ],
    }


def test_base_sepolia_httpx() -> None:
    import httpx
    from eth_account import Account

    from plug402.httpx import X402Auth

    env = _env()
    key, url = _need(env, "PLUG402_E2E_EVM_PRIVATE_KEY", "PLUG402_E2E_EVM_URL")
    auth = X402Auth(Account.from_key(key), _policy(BASE_SEPOLIA, USDC_BASE_SEPOLIA, env))
    with httpx.Client(auth=auth, timeout=60) as client:
        r = client.get(url)
    assert r.status_code == 200
    (receipt,) = auth.ledger.receipts()
    assert receipt.network == BASE_SEPOLIA and receipt.status == "settled" and receipt.transaction


def test_solana_devnet_requests() -> None:
    from solders.keypair import Keypair

    from plug402.requests import x402_session

    env = _env()
    key, url = _need(env, "PLUG402_E2E_SVM_PRIVATE_KEY", "PLUG402_E2E_SVM_URL")
    session = x402_session(
        Keypair.from_base58_string(key),
        _policy(SOLANA_DEVNET, USDC_DEVNET, env),
        svm_rpc_url=env.get("PLUG402_E2E_SVM_RPC_URL"),
    )
    r = session.get(url, timeout=60)
    assert r.status_code == 200
    (receipt,) = session.get_adapter("https://").ledger.receipts()
    assert receipt.network == SOLANA_DEVNET and receipt.status == "settled" and receipt.transaction
