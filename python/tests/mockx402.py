"""An in-process mock x402 resource server (spec section 5) and test fixtures data.

Public test keys only: the Anvil/Hardhat account #0 key, and a Solana keypair
from a 32-byte seed of 0x01 bytes. Never a key with real funds.
"""

from __future__ import annotations

import base64
import json
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

from eth_account import Account
from eth_account.messages import encode_typed_data
from solders.hash import Hash
from solders.keypair import Keypair
from solders.message import to_bytes_versioned
from solders.pubkey import Pubkey
from solders.transaction import VersionedTransaction

# --- public test keys --------------------------------------------------------

ANVIL0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
EVM_ACCOUNT = Account.from_key(ANVIL0_KEY)
EVM_PAYER = EVM_ACCOUNT.address  # 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
SVM_KEYPAIR = Keypair.from_seed(bytes([1] * 32))
SVM_PAYER = str(SVM_KEYPAIR.pubkey())
FEE_PAYER = str(Keypair.from_seed(bytes([2] * 32)).pubkey())

# --- networks and assets (spec section 2) -------------------------------------

BASE_SEPOLIA = "eip155:84532"
USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
PAY_TO_EVM = "0x1111111111111111111111111111111111111111"
PAY_TO_SVM = str(Keypair.from_seed(bytes([3] * 32)).pubkey())
TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
BLOCKHASH = str(Hash(bytes([7] * 32)))

V1_NAMES = {BASE_SEPOLIA: "base-sepolia", SOLANA_DEVNET: "solana-devnet"}

PAID_URL = "https://api.example.com:8443/v1/report?token=SECRET123&q=weather"

POLICY: dict[str, Any] = {
    "version": 1,
    "networks": [BASE_SEPOLIA, SOLANA_DEVNET],
    "schemes": ["exact"],
    "payTo": None,
    "limits": [
        {
            "network": BASE_SEPOLIA,
            "asset": USDC_BASE_SEPOLIA,
            "maxPerRequest": "100000",
            "maxPerDay": "1000000",
            "askAbove": "50000",
        },
        {"network": "solana:*", "asset": USDC_DEVNET, "maxPerRequest": "200000"},
    ],
    "maxPaymentsPerMinute": 30,
}


def evm_req(amount: str = "10000", version: int = 2, **over: Any) -> dict[str, Any]:
    """An exact EVM PaymentRequirements entry on Base Sepolia (v2 or v1 shape)."""
    if version == 1:
        req = {
            "scheme": "exact",
            "network": "base-sepolia",
            "maxAmountRequired": amount,
            "resource": "https://api.example.com/v1/report",
            "description": "weather report",
            "mimeType": "application/json",
            "payTo": PAY_TO_EVM,
            "maxTimeoutSeconds": 60,
            "asset": USDC_BASE_SEPOLIA,
            "extra": {"name": "USDC", "version": "2"},
        }
    else:
        req = {
            "scheme": "exact",
            "network": BASE_SEPOLIA,
            "amount": amount,
            "asset": USDC_BASE_SEPOLIA,
            "payTo": PAY_TO_EVM,
            "maxTimeoutSeconds": 60,
            "extra": {"name": "USDC", "version": "2"},
        }
    req.update(over)
    return req


def svm_req(amount: str = "10000", version: int = 2, **over: Any) -> dict[str, Any]:
    """An exact SVM PaymentRequirements entry on Solana devnet (v2 or v1 shape)."""
    if version == 1:
        req = {
            "scheme": "exact",
            "network": "solana-devnet",
            "maxAmountRequired": amount,
            "resource": "https://api.example.com/v1/report",
            "description": "weather report",
            "mimeType": "application/json",
            "payTo": PAY_TO_SVM,
            "maxTimeoutSeconds": 60,
            "asset": USDC_DEVNET,
            "extra": {"feePayer": FEE_PAYER},
        }
    else:
        req = {
            "scheme": "exact",
            "network": SOLANA_DEVNET,
            "amount": amount,
            "asset": USDC_DEVNET,
            "payTo": PAY_TO_SVM,
            "maxTimeoutSeconds": 60,
            "extra": {"feePayer": FEE_PAYER, "recentBlockhash": BLOCKHASH},
        }
    req.update(over)
    return req


def b64json(obj: Any) -> str:
    return base64.b64encode(json.dumps(obj).encode()).decode()


def unb64json(value: str) -> Any:
    return json.loads(base64.b64decode(value))


# --- signature checks (independent of the official SDK helpers) ---------------

_TRANSFER_TYPES = {
    "EIP712Domain": [
        {"name": "name", "type": "string"},
        {"name": "version", "type": "string"},
        {"name": "chainId", "type": "uint256"},
        {"name": "verifyingContract", "type": "address"},
    ],
    "TransferWithAuthorization": [
        {"name": "from", "type": "address"},
        {"name": "to", "type": "address"},
        {"name": "value", "type": "uint256"},
        {"name": "validAfter", "type": "uint256"},
        {"name": "validBefore", "type": "uint256"},
        {"name": "nonce", "type": "bytes32"},
    ],
}


def recover_evm_payer(inner: Mapping[str, Any], network: str, asset: str, extra: Mapping[str, Any]) -> str:
    """Recover the EIP-3009 TransferWithAuthorization signer (EIP-712)."""
    auth = inner["authorization"]
    typed = {
        "types": _TRANSFER_TYPES,
        "primaryType": "TransferWithAuthorization",
        "domain": {
            "name": extra["name"],
            "version": extra["version"],
            "chainId": int(network.split(":")[1]),
            "verifyingContract": asset,
        },
        "message": {
            "from": auth["from"],
            "to": auth["to"],
            "value": int(auth["value"]),
            "validAfter": int(auth["validAfter"]),
            "validBefore": int(auth["validBefore"]),
            "nonce": bytes.fromhex(auth["nonce"][2:]),
        },
    }
    return Account.recover_message(encode_typed_data(full_message=typed), signature=inner["signature"])


def check_svm_transaction(tx_b64: str, payer: str, amount: int, fee_payer: str = FEE_PAYER) -> None:
    """Check the partially signed transaction: payer signature, fee payer slot, amount."""
    tx = VersionedTransaction.from_bytes(base64.b64decode(tx_b64))
    msg = tx.message
    keys = list(msg.account_keys)
    payer_key = Pubkey.from_string(payer)
    assert str(keys[0]) == fee_payer, "fee payer must be account 0"
    assert tx.signatures[0] == type(tx.signatures[0]).default(), "fee payer slot is left empty"
    idx = keys.index(payer_key)
    assert tx.signatures[idx].verify(payer_key, to_bytes_versioned(msg)), "payer signature invalid"
    transfers = [ix for ix in msg.instructions if bytes(ix.data)[:1] == b"\x0c"]
    assert len(transfers) == 1, "exactly one TransferChecked instruction"
    data = bytes(transfers[0].data)
    assert int.from_bytes(data[1:9], "little") == amount, "transfer amount"
    assert str(keys[transfers[0].program_id_index]) == TOKEN_PROGRAM


# --- the server ---------------------------------------------------------------


@dataclass
class MockResponse:
    status: int
    headers: dict[str, str]
    body: bytes


@dataclass
class MockX402Server:
    """Returns 402 with payment requirements, checks the paid retry, settles.

    Args:
        accepts: The ``accepts`` entries (v2 or v1 shape, matching ``version``).
        version: 2 (``PAYMENT-REQUIRED`` header) or 1 (JSON body).
        repeat_402: answer even a valid paid request with 402 again.
        settle_success: the ``success`` flag in ``PAYMENT-RESPONSE``.
        settle_error: ``errorReason`` when ``settle_success`` is false.
        paid_status: HTTP status of the paid response.
        settle_header: send a ``PAYMENT-RESPONSE`` header on the paid response.
    """

    accepts: list[dict[str, Any]]
    version: int = 2
    repeat_402: bool = False
    settle_success: bool = True
    settle_error: str = "insufficient_funds"
    paid_status: int = 200
    settle_header: bool = True
    seen: list[dict[str, Any]] = field(default_factory=list)
    payments: list[dict[str, Any]] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    def _payment_required(self) -> MockResponse:
        if self.version == 2:
            doc = {
                "x402Version": 2,
                "error": "payment required",
                "resource": {"url": "https://api.example.com/v1/report", "description": "weather report"},
                "accepts": self.accepts,
            }
            return MockResponse(402, {"PAYMENT-REQUIRED": b64json(doc)}, b"{}")
        doc = {"x402Version": 1, "error": "X-PAYMENT header is required", "accepts": self.accepts}
        return MockResponse(402, {"content-type": "application/json"}, json.dumps(doc).encode())

    def _match(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        if self.version == 2:
            assert payload["x402Version"] == 2
            acc = payload["accepted"]
            for r in self.accepts:
                if all(acc.get(k) == r.get(k) for k in ("scheme", "network", "amount", "asset", "payTo")):
                    return r
        else:
            assert payload["x402Version"] == 1
            for r in self.accepts:
                if payload["scheme"] == r["scheme"] and payload["network"] == r["network"]:
                    return r
        raise AssertionError("payment does not match any offered requirement")

    def _verify(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        r = self._match(payload)
        amount = r["amount"] if self.version == 2 else r["maxAmountRequired"]
        network = r["network"] if self.version == 2 else {v: k for k, v in V1_NAMES.items()}[r["network"]]
        inner = payload["payload"]
        if network.startswith("eip155:"):
            auth = inner["authorization"]
            assert auth["to"].lower() == r["payTo"].lower()
            assert auth["value"] == amount
            assert int(auth["validBefore"]) > time.time()
            payer = recover_evm_payer(inner, network, r["asset"], r["extra"])
            assert payer == auth["from"] == EVM_PAYER, "signature must recover to the payer"
        else:
            check_svm_transaction(inner["transaction"], SVM_PAYER, int(amount), r["extra"]["feePayer"])
        return r

    def handle(self, method: str, url: str, headers: Mapping[str, str], body: bytes) -> MockResponse:
        lower = {k.lower(): v for k, v in headers.items()}
        self.seen.append({"method": method, "url": url, "headers": lower, "body": body})
        sig = lower.get("payment-signature" if self.version == 2 else "x-payment")
        if not sig:
            return self._payment_required()
        try:
            payload = unb64json(sig)
            r = self._verify(payload)
        except Exception as e:  # report, do not settle
            self.errors.append(f"{type(e).__name__}: {e}")
            return MockResponse(400, {}, b'{"error":"invalid payment"}')
        self.payments.append(payload)
        if self.repeat_402:
            return self._payment_required()
        network = r["network"]
        tx = "0x" + "ab" * 32 if "eip155" in network or network.startswith("base") else "5" * 64
        settle = {"success": self.settle_success, "transaction": tx, "network": network}
        if not self.settle_success:
            settle["errorReason"] = self.settle_error
            if self.settle_error != "settlement_pending":  # a pending settlement keeps its transaction
                settle["transaction"] = ""
        name = "PAYMENT-RESPONSE" if self.version == 2 else "X-PAYMENT-RESPONSE"
        out = {name: b64json(settle)} if self.settle_header else {}
        return MockResponse(self.paid_status, out, b'{"report":"sunny"}')

    @property
    def paid_requests(self) -> list[dict[str, Any]]:
        h = "payment-signature" if self.version == 2 else "x-payment"
        return [s for s in self.seen if h in s["headers"]]


# --- offline Solana RPC stand-in -----------------------------------------------


class FakeSvmRpc:
    """Replaces the official SvmRpcClient: mint metadata and a blockhash, no network."""

    instances: list[FakeSvmRpc] = []

    def __init__(self, url: str, *args: Any, **kwargs: Any) -> None:
        self.url = url
        FakeSvmRpc.instances.append(self)

    def get_account_info(self, pubkey: Any, *args: Any, **kwargs: Any) -> Any:
        data = bytes(44) + bytes([6]) + bytes(37)  # SPL mint: decimals at offset 44
        return SimpleNamespace(value=SimpleNamespace(owner=Pubkey.from_string(TOKEN_PROGRAM), data=data))

    def get_latest_blockhash(self, *args: Any, **kwargs: Any) -> Any:
        return SimpleNamespace(value=SimpleNamespace(blockhash=Hash.from_string(BLOCKHASH)))


# --- spy signers ---------------------------------------------------------------


class SpyEvmSigner:
    """An official EthAccountSigner that counts signatures."""

    def __init__(self) -> None:
        from x402.mechanisms.evm.signers import EthAccountSigner

        self._inner = EthAccountSigner(EVM_ACCOUNT)
        self.calls = 0

    @property
    def address(self) -> str:
        return self._inner.address

    def sign_typed_data(self, *args: Any, **kwargs: Any) -> bytes:
        self.calls += 1
        return self._inner.sign_typed_data(*args, **kwargs)


class SpySvmSigner:
    """An official KeypairSigner that counts uses of the keypair (signing)."""

    def __init__(self) -> None:
        from x402.mechanisms.svm.signers import KeypairSigner

        self._inner = KeypairSigner(SVM_KEYPAIR)
        self.calls = 0

    @property
    def address(self) -> str:
        return self._inner.address

    @property
    def keypair(self) -> Keypair:
        self.calls += 1
        return self._inner.keypair

    def sign_transaction(self, tx: Any) -> Any:
        self.calls += 1
        return self._inner.sign_transaction(tx)
