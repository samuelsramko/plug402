"""requests add-on: an ``HTTPAdapter`` and a session helper that pay ``402`` responses.

::

    from plug402.requests import x402_session

    session = x402_session(account, policy="policy.json")
    r = session.get("https://api.example.com/paid")

:class:`X402Adapter` subclasses the official ``x402.http.clients.requests.
x402HTTPAdapter``: it keeps the official adapter's set-up (the official
``x402HTTPClientSync`` for the header wire format) and its handling of
streamed and capped ``402`` bodies, and replaces the payment step so the
plug402 spend policy runs before anything is signed. Signing is done by the
official ``x402ClientSync`` and exact schemes.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import requests
from requests.adapters import HTTPAdapter
from x402.http.clients.requests import x402HTTPAdapter
from x402.http.utils import read_limited_body

from ._engine import Engine, has_payment_header
from .errors import PaymentFailed
from .ledger import Ledger, origin_of
from .policy import Approve, Policy

__all__ = ["X402Adapter", "x402_session"]


def _read_capped(resp: requests.Response) -> bytes:
    """Read a 402 body with the official size cap and keep it on the response."""
    if resp._content_consumed:  # type: ignore[attr-defined]
        return resp.content or b""
    try:
        raw = resp.raw
        stream = getattr(raw, "stream", None)
        content = read_limited_body(stream(decode_content=True) if callable(stream) else raw)
    finally:
        resp.close()
    resp._content = content  # type: ignore[attr-defined]
    resp._content_consumed = True  # type: ignore[attr-defined]
    for name in ("content-encoding", "content-length"):
        resp.headers.pop(name, None)
    return content


class X402Adapter(x402HTTPAdapter):
    """A requests transport adapter that pays ``402`` responses under a spend policy.

    Mount it on a session (``session.mount("https://", adapter)``) or use
    :func:`x402_session`. Same arguments and errors as
    :class:`plug402.httpx.X402Auth`; extra keyword arguments go to
    ``requests.adapters.HTTPAdapter``. The approval callback must be sync.
    """

    def __init__(
        self,
        signers: Any,
        policy: Policy | Mapping[str, Any] | str,
        ledger: Ledger | None = None,
        approve: Approve | None = None,
        *,
        svm_rpc_url: str | None = None,
        **adapter_kwargs: Any,
    ) -> None:
        engine = Engine(signers, policy, ledger, approve, svm_rpc_url=svm_rpc_url)
        super().__init__(engine.http, **adapter_kwargs)
        self.engine = engine

    @property
    def ledger(self) -> Ledger:
        """The ledger receipts are written to."""
        return self.engine.ledger

    @property
    def policy(self) -> Policy:
        """The spend policy in force."""
        return self.engine.policy

    def send(self, request: requests.PreparedRequest, **kwargs: Any) -> requests.Response:  # type: ignore[override]
        """Send; on a ``402``, decide, sign with the official client, retry once."""
        if has_payment_header(request.headers.get):
            return HTTPAdapter.send(self, request, **kwargs)

        caller_wants_stream = kwargs.pop("stream", False)
        send_kwargs = {**kwargs, "stream": True}

        def finalize(resp: requests.Response) -> requests.Response:
            if not caller_wants_stream:
                _ = resp.content
            return resp

        response = HTTPAdapter.send(self, request, **send_kwargs)
        if response.status_code != 402:
            return finalize(response)

        body = _read_capped(response)
        payment = self.engine.pay_sync(origin_of(request.url), response.headers.get, body)
        if payment is None:  # a 402 without x402 payment requirements: hand it back
            return response

        paid_request = request.copy()
        paid_request.headers.update(payment.headers)
        try:
            paid = HTTPAdapter.send(self, paid_request, **send_kwargs)
        except BaseException:
            payment.fail()  # transport error before any response
            raise
        payment.complete(paid.status_code, paid.headers.get)
        if paid.status_code == 402:
            _read_capped(paid)
            raise PaymentFailed(
                "the paid request was answered with 402 again; it is not paid twice",
                status_code=paid.status_code,
                receipt_id=payment.receipt.id,
                response=paid,
            )
        return finalize(paid)


def x402_session(
    signers: Any,
    policy: Policy | Mapping[str, Any] | str,
    ledger: Ledger | None = None,
    approve: Approve | None = None,
    *,
    session: requests.Session | None = None,
    svm_rpc_url: str | None = None,
    **adapter_kwargs: Any,
) -> requests.Session:
    """A ``requests.Session`` (new, or the one given) with :class:`X402Adapter` mounted.

    The adapter is mounted for ``https://`` and ``http://``; it is reachable as
    ``session.get_adapter("https://")``.
    """
    session = session if session is not None else requests.Session()
    adapter = X402Adapter(signers, policy, ledger, approve, svm_rpc_url=svm_rpc_url, **adapter_kwargs)
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    return session
