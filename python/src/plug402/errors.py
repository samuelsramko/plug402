"""Errors raised by plug402 (no third-party dependencies)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

__all__ = ["DeniedEntry", "PaymentDenied", "PaymentError", "PaymentFailed"]


class PaymentError(Exception):
    """Base class for every error plug402 raises about a payment."""


@dataclass(frozen=True)
class DeniedEntry:
    """Why one entry of ``accepts`` was not paid.

    Attributes:
        index: Position of the entry in the server's ``accepts`` list.
        reason: A reason code from spec section 3.1 (for example ``"over-daily"``),
            ``"needs-approval"`` for an entry that needed an approval it did not
            get, or one of the client-side codes ``"no-signer"`` (no signer for
            that chain family) and ``"unsupported"`` (a transfer method outside
            plug402 v0.1, such as Permit2).
    """

    index: int
    reason: str


class PaymentDenied(PaymentError):
    """Nothing was paid: no entry of ``accepts`` was allowed (spec section 3.2, step 4).

    Raised before anything is signed. ``entries`` holds, for every entry the
    server offered, its index and reason code.

    Attributes:
        entries: One :class:`DeniedEntry` per entry of ``accepts``, in the server's order.
        approval: ``"rejected"`` when the approval callback said no,
            ``"no-callback"`` when an entry needed approval and no callback was
            given, otherwise ``None``.
    """

    def __init__(
        self,
        entries: list[DeniedEntry],
        approval: Literal["rejected", "no-callback"] | None = None,
    ) -> None:
        self.entries = list(entries)
        self.approval = approval
        if self.entries:
            detail = ", ".join(f"#{e.index}: {e.reason}" for e in self.entries)
        else:
            detail = "the server offered no payment options"
        suffix = f" (approval {approval})" if approval else ""
        super().__init__(f"payment denied by the spend policy: {detail}{suffix}")

    @property
    def reasons(self) -> list[str]:
        """The reason codes, in the server's order."""
        return [e.reason for e in self.entries]


class PaymentFailed(PaymentError):
    """A payment was signed and sent, but the server did not accept it.

    Raised when the paid retry comes back ``402`` again. The request is never
    paid a second time automatically (spec section 2). The receipt is marked
    ``failed``.

    Attributes:
        status_code: HTTP status of the paid retry.
        receipt_id: Id of the receipt written for this payment.
        response: The HTTP response object of the paid retry (httpx or requests).
    """

    def __init__(self, message: str, *, status_code: int, receipt_id: str, response: object = None):
        super().__init__(message)
        self.status_code = status_code
        self.receipt_id = receipt_id
        self.response = response
