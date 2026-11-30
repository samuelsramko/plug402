"""httpx add-on: ``X402Auth``, an ``httpx.Auth`` that pays ``402`` responses.

Works with both ``httpx.Client`` and ``httpx.AsyncClient``, new or existing::

    import httpx
    from plug402.httpx import X402Auth

    auth = X402Auth(account, policy="policy.json")
    with httpx.Client(auth=auth) as client:
        r = client.get("https://api.example.com/paid")

Why an ``httpx.Auth`` and not the official ``x402AsyncTransport``: an auth flow
is the httpx extension point for "send, look at the response, send again", it
plugs into an existing client (``auth=``, or per request) without replacing its
transport, and it runs on sync and async clients alike. The official package
ships only an async transport. The wire format and the signing still come from
the official package (``x402HTTPClientSync`` header helpers, ``x402Client`` /
``x402ClientSync`` and the official exact schemes).
"""

from __future__ import annotations

from collections.abc import AsyncGenerator, Generator, Mapping
from typing import Any

import httpx
from x402.http.constants import PAYMENT_REQUIRED_HEADER

from ._engine import Engine, Payment, has_payment_header
from .errors import PaymentFailed
from .ledger import Ledger, origin_of
from .policy import Approve, Policy

__all__ = ["X402Auth"]


class X402Auth(httpx.Auth):
    """Pay ``402 Payment Required`` responses under a plug402 spend policy.

    On a ``402`` the policy decides every offered entry; nothing is signed
    unless one is allowed (or approved). The request is retried once with the
    payment. A second ``402`` raises :class:`~plug402.PaymentFailed`; it is
    never paid twice.

    Args:
        signers: An eth-account ``LocalAccount``, a solders ``Keypair``, an
            official ``EthAccountSigner`` / ``KeypairSigner``, or a list with
            at most one EVM and one Solana signer.
        policy: A :class:`~plug402.Policy`, a policy dict, or a path to a JSON file.
        ledger: Receipt store; a :class:`~plug402.MemoryLedger` by default.
        approve: Called with an :class:`~plug402.ApprovalRequest` when the
            policy says ``ask``; return ``True`` to pay. It may be ``async``
            when used with ``httpx.AsyncClient``.
        svm_rpc_url: Solana RPC endpoint for the official SVM scheme.

    Raises (from the request call):
        PaymentDenied: nothing could be paid; nothing was signed.
        PaymentFailed: the paid retry came back ``402``.
        PaymentError: the 402 was malformed or the payment could not be created.
    """

    requires_request_body = True  # the paid retry resends the body

    def __init__(
        self,
        signers: Any,
        policy: Policy | Mapping[str, Any] | str,
        ledger: Ledger | None = None,
        approve: Approve | None = None,
        *,
        svm_rpc_url: str | None = None,
    ) -> None:
        self.engine = Engine(signers, policy, ledger, approve, svm_rpc_url=svm_rpc_url)

    @property
    def ledger(self) -> Ledger:
        """The ledger receipts are written to."""
        return self.engine.ledger

    @property
    def policy(self) -> Policy:
        """The spend policy in force."""
        return self.engine.policy

    @staticmethod
    def _wants_payment(request: httpx.Request, response: httpx.Response) -> bool:
        return response.status_code == 402 and not has_payment_header(request.headers.get)

    @staticmethod
    def _failed(payment: Payment, response: httpx.Response) -> PaymentFailed:
        return PaymentFailed(
            "the paid request was answered with 402 again; it is not paid twice",
            status_code=response.status_code,
            receipt_id=payment.receipt.id,
            response=response,
        )

    def sync_auth_flow(self, request: httpx.Request) -> Generator[httpx.Request, httpx.Response, None]:
        request.read()
        response = yield request
        if not self._wants_payment(request, response):
            return
        body = None if response.headers.get(PAYMENT_REQUIRED_HEADER) else response.read()
        payment = self.engine.pay_sync(origin_of(request.url), response.headers.get, body)
        if payment is None:  # a 402 without x402 payment requirements: hand it back
            return
        request.headers.update(payment.headers)
        try:
            paid = yield request
        except GeneratorExit:  # transport error (or cancellation) before any response
            payment.fail()
            raise
        payment.complete(paid.status_code, paid.headers.get)
        if paid.status_code == 402:
            paid.read()
            raise self._failed(payment, paid)

    async def async_auth_flow(self, request: httpx.Request) -> AsyncGenerator[httpx.Request, httpx.Response]:
        await request.aread()
        response = yield request
        if not self._wants_payment(request, response):
            return
        body = None if response.headers.get(PAYMENT_REQUIRED_HEADER) else await response.aread()
        payment = await self.engine.pay_async(origin_of(request.url), response.headers.get, body)
        if payment is None:
            return
        request.headers.update(payment.headers)
        try:
            paid = yield request
        except GeneratorExit:
            payment.fail()
            raise
        payment.complete(paid.status_code, paid.headers.get)
        if paid.status_code == 402:
            await paid.aread()
            raise self._failed(payment, paid)
