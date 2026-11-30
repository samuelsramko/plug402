"""plug402.web3: w3.x402 with the eth-account LocalAccount the developer already has."""

from __future__ import annotations

import pytest
from web3 import Web3
from web3.providers.base import BaseProvider

from mockx402 import EVM_ACCOUNT, PAID_URL, POLICY, SVM_KEYPAIR, MockX402Server, evm_req, svm_req
from plug402 import PaymentDenied
from plug402.web3 import X402Module, from_local_account, from_solders_keypair


class NoProvider(BaseProvider):
    """A provider that fails if anything tries to use it: payments must not need RPC."""

    def make_request(self, method, params):  # pragma: no cover - must not be called
        raise AssertionError(f"unexpected RPC call {method}")

    def is_connected(self, show_traceback: bool = False) -> bool:
        return False


def test_attach_modules_then_configure(requests_wire) -> None:
    server = MockX402Server([evm_req()])
    requests_wire(server)
    w3 = Web3(NoProvider())
    w3.attach_modules({"x402": X402Module})
    with pytest.raises(RuntimeError, match="not configured"):
        w3.x402.get(PAID_URL)
    w3.x402.configure(account=EVM_ACCOUNT, policy=POLICY)
    r = w3.x402.get(PAID_URL)
    assert r.status_code == 200 and server.errors == []
    (rec,) = w3.x402.ledger.receipts()
    assert rec.status == "settled" and rec.origin == "https://api.example.com:8443"
    assert w3.x402.client() is w3.x402.client()


def test_external_modules_with_config_and_solana(requests_wire) -> None:
    server = MockX402Server([svm_req(), evm_req()])
    requests_wire(server)
    w3 = Web3(
        NoProvider(),
        external_modules={
            "x402": X402Module.with_config(account=EVM_ACCOUNT, signers=[SVM_KEYPAIR], policy=POLICY)
        },
    )
    assert w3.x402.post(PAID_URL, json={"q": 1}).status_code == 200
    (rec,) = w3.x402.ledger.receipts()
    assert rec.network.startswith("solana:")  # the first allowed entry


def test_policy_is_enforced(requests_wire) -> None:
    requests_wire(MockX402Server([evm_req("100001")]))
    w3 = Web3(
        NoProvider(), external_modules={"x402": X402Module.with_config(account=EVM_ACCOUNT, policy=POLICY)}
    )
    with pytest.raises(PaymentDenied):
        w3.x402.get(PAID_URL)


def test_signer_helpers() -> None:
    from x402.mechanisms.evm.signers import EthAccountSigner
    from x402.mechanisms.svm.signers import KeypairSigner

    evm = from_local_account(EVM_ACCOUNT)
    svm = from_solders_keypair(SVM_KEYPAIR)
    assert isinstance(evm, EthAccountSigner) and evm.address == EVM_ACCOUNT.address
    assert isinstance(svm, KeypairSigner) and svm.address == str(SVM_KEYPAIR.pubkey())
    with pytest.raises(TypeError):
        from_local_account(SVM_KEYPAIR)
    with pytest.raises(TypeError):
        from_solders_keypair(EVM_ACCOUNT)
