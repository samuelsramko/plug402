"""plug402: x402 payments for the Python HTTP client and keys you already use.

The core (this module) has no third-party dependencies: the spend policy,
receipts, ledgers and errors. The add-ons need extras:

- ``plug402.httpx`` (``plug402[httpx]``): ``X402Auth`` for ``httpx.Client`` and ``httpx.AsyncClient``.
- ``plug402.requests`` (``plug402[requests]``): ``X402Adapter`` and ``x402_session``.
- ``plug402.web3`` (``plug402[web3]``): ``w3.x402`` for web3.py.
- ``plug402.signers``: ``from_local_account`` (``plug402[evm]``) and
  ``from_solders_keypair`` (``plug402[svm]``).
"""

from .errors import DeniedEntry, PaymentDenied, PaymentError, PaymentFailed
from .ledger import JsonlLedger, Ledger, MemoryLedger, Receipt, origin_of
from .policy import (
    ApprovalRequest,
    Approve,
    Choice,
    Decision,
    LimitRule,
    Policy,
    PolicyError,
    State,
    canonical_json,
    choose,
    evaluate,
)

__version__ = "0.1.0"

__all__ = [
    "ApprovalRequest",
    "Approve",
    "Choice",
    "Decision",
    "DeniedEntry",
    "JsonlLedger",
    "Ledger",
    "LimitRule",
    "MemoryLedger",
    "PaymentDenied",
    "PaymentError",
    "PaymentFailed",
    "Policy",
    "PolicyError",
    "Receipt",
    "State",
    "__version__",
    "canonical_json",
    "choose",
    "evaluate",
    "origin_of",
]
