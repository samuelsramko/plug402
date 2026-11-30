"""web3.py add-on: ``w3.x402``, x402 payments with the account you already use.

Attach it like any web3.py external module, then configure it with your
eth-account ``LocalAccount`` and a policy::

    from web3 import Web3
    from plug402.web3 import X402Module

    w3 = Web3(Web3.HTTPProvider(rpc_url))
    w3.attach_modules({"x402": X402Module})
    w3.x402.configure(account=acct, policy="policy.json")
    r = w3.x402.get("https://api.example.com/paid")

or in one step::

    w3 = Web3(provider, external_modules={
        "x402": X402Module.with_config(account=acct, policy="policy.json"),
    })

HTTP goes through :class:`plug402.requests.X402Adapter` (requests is a
web3.py dependency). Payment signing never touches the web3 provider: the
EIP-712 authorization is signed locally by the official ``EthAccountSigner``.
Sync ``Web3`` only in v0.1.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, ClassVar

import requests
from web3.module import Module

from .ledger import Ledger
from .policy import Approve, Policy
from .requests import X402Adapter
from .signers import from_local_account, from_solders_keypair

__all__ = ["X402Module", "from_local_account", "from_solders_keypair"]


class X402Module(Module):
    """The ``w3.x402`` module.

    Methods:
        configure: set the account (and optional Solana signer), policy, ledger
            and approval callback.
        client: a ``requests.Session`` that pays ``402`` responses.
        request / get / post: one-off requests through that session.
    """

    _plug402_defaults: ClassVar[dict[str, Any] | None] = None

    def __init__(self, w3: Any) -> None:
        super().__init__(w3)
        self._adapter: X402Adapter | None = None
        self._session: requests.Session | None = None
        if self._plug402_defaults is not None:
            self.configure(**self._plug402_defaults)

    @classmethod
    def with_config(
        cls,
        *,
        policy: Policy | Mapping[str, Any] | str,
        account: Any = None,
        signers: list[Any] | None = None,
        ledger: Ledger | None = None,
        approve: Approve | None = None,
        svm_rpc_url: str | None = None,
    ) -> type[X402Module]:
        """A pre-configured module class for ``attach_modules`` or ``external_modules``."""
        defaults = {
            "policy": policy,
            "account": account,
            "signers": signers,
            "ledger": ledger,
            "approve": approve,
            "svm_rpc_url": svm_rpc_url,
        }
        return type(cls.__name__, (cls,), {"_plug402_defaults": defaults})

    def configure(
        self,
        *,
        policy: Policy | Mapping[str, Any] | str,
        account: Any = None,
        signers: list[Any] | None = None,
        ledger: Ledger | None = None,
        approve: Approve | None = None,
        svm_rpc_url: str | None = None,
    ) -> X402Module:
        """Set the signer(s), policy, ledger and approval callback.

        Args:
            account: The eth-account ``LocalAccount`` that pays on EVM networks.
            signers: Further signers, e.g. a solders ``Keypair`` for Solana.
            policy: A :class:`~plug402.Policy`, a policy dict, or a JSON file path.
            ledger: Receipt store; a :class:`~plug402.MemoryLedger` by default.
            approve: Sync approval callback for ``ask`` decisions.
            svm_rpc_url: Solana RPC endpoint for the official SVM scheme.
        """
        all_signers = ([account] if account is not None else []) + list(signers or [])
        self._adapter = X402Adapter(all_signers, policy, ledger, approve, svm_rpc_url=svm_rpc_url)
        if self._session is not None:
            self._session.close()
        self._session = None
        return self

    def _require(self) -> X402Adapter:
        if self._adapter is None:
            raise RuntimeError("w3.x402 is not configured: call w3.x402.configure(account=..., policy=...)")
        return self._adapter

    @property
    def ledger(self) -> Ledger:
        """The ledger receipts are written to."""
        return self._require().ledger

    @property
    def policy(self) -> Policy:
        """The spend policy in force."""
        return self._require().policy

    def client(self) -> requests.Session:
        """The ``requests.Session`` that pays ``402`` responses (one per module)."""
        adapter = self._require()
        if self._session is None:
            session = requests.Session()
            session.mount("https://", adapter)
            session.mount("http://", adapter)
            self._session = session
        return self._session

    def request(self, method: str, url: str, **kwargs: Any) -> requests.Response:
        """Send one request, paying a ``402`` under the policy."""
        return self.client().request(method, url, **kwargs)

    def get(self, url: str, **kwargs: Any) -> requests.Response:
        """``GET`` ``url``, paying a ``402`` under the policy."""
        return self.request("GET", url, **kwargs)

    def post(self, url: str, **kwargs: Any) -> requests.Response:
        """``POST`` to ``url``, paying a ``402`` under the policy."""
        return self.request("POST", url, **kwargs)
