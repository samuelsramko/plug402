"""The payment engine shared by the httpx, requests and web3.py add-ons.

It sits between a ``402`` response and the official ``x402`` client:

1. read the ``PaymentRequired`` document (v2 header or v1 body) as raw JSON;
2. decide every ``accepts`` entry with the plug402 spend policy, in the
   server's order (spec 3.1, 3.2), and pick one, asking the approval callback
   when needed; ``PaymentDenied`` if nothing can be paid;
3. write a ``pending`` receipt while holding the ledger lock (spec 3.3);
4. hand the official ``x402Client`` / ``x402ClientSync`` a ``PaymentRequired``
   whose ``accepts`` holds **only the approved entry**, so the official
   selection can pick nothing else, and the official scheme mechanism
   (``ExactEvmScheme`` / ``ExactSvmScheme``) signs it;
5. after the paid retry, mark the receipt ``settled`` or ``failed`` from
   ``PAYMENT-RESPONSE``.

Defence in depth: every official client built here carries a
``before_payment_creation`` hook (the official hook that runs before the
scheme's ``create_payment_payload``, i.e. before anything is signed) that
aborts unless the engine issued a single-use permit for exactly that
requirement. Using the official client directly, or a second signing attempt
for the same 402, is refused.
"""

from __future__ import annotations

import inspect
import json
import time
from collections.abc import Callable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from x402 import x402Client, x402ClientSync
from x402.http.constants import PAYMENT_REQUIRED_HEADER
from x402.http.utils import safe_base64_decode
from x402.http.x402_http_client import x402HTTPClientSync
from x402.schemas import AbortResult, PaymentRequired, PaymentRequiredV1

from .errors import DeniedEntry, PaymentDenied, PaymentError
from .ledger import Ledger, MemoryLedger, Receipt, format_ts, new_receipt_id
from .policy import (
    ApprovalRequest,
    Approve,
    Decision,
    Policy,
    choose,
    evaluate,
    normalize_requirement,
)

GetHeader = Callable[[str], "str | None"]

# ----------------------------------------------------------------------------
# Signers
# ----------------------------------------------------------------------------


def _signer_kind(signer: Any) -> tuple[str, Any]:
    """Classify a signer as ``"evm"`` or ``"svm"`` and wrap raw keys in official signers."""
    try:
        from eth_account.signers.base import BaseAccount
    except ImportError:  # pragma: no cover - eth-account not installed
        BaseAccount = None  # type: ignore[assignment,misc]
    if BaseAccount is not None and isinstance(signer, BaseAccount):
        from x402.mechanisms.evm.signers import EthAccountSigner

        return "evm", EthAccountSigner(signer)  # type: ignore[arg-type]
    try:
        from solders.keypair import Keypair
    except ImportError:  # pragma: no cover - solders not installed
        Keypair = None  # type: ignore[assignment,misc]
    if Keypair is not None and isinstance(signer, Keypair):
        from x402.mechanisms.svm.signers import KeypairSigner

        return "svm", KeypairSigner(signer)

    # Look the attributes up statically: classifying a signer must not touch its key.
    def has(name: str) -> bool:
        return inspect.getattr_static(signer, name, None) is not None

    if has("sign_typed_data") and has("address"):
        return "evm", signer
    if has("keypair") and has("address"):
        return "svm", signer
    raise TypeError(
        "unsupported signer: pass an eth-account LocalAccount, a solders Keypair, "
        "or an official x402 client signer (EthAccountSigner, KeypairSigner)"
    )


# ----------------------------------------------------------------------------
# The signing permit (checked by the official before_payment_creation hook)
# ----------------------------------------------------------------------------


@dataclass
class _Permit:
    key: tuple[str, str, str, str, str]
    used: bool = False


_PERMIT: ContextVar[_Permit | None] = ContextVar("plug402_permit", default=None)

POLICY_ABORT_REASON = "plug402: not approved by the spend policy"


def _requirement_key(req: Any) -> tuple[str, str, str, str, str]:
    return (str(req.scheme), str(req.network), str(req.asset), str(req.get_amount()), str(req.pay_to))


def _policy_guard(ctx: Any) -> AbortResult | None:
    """Official ``before_payment_creation`` hook: abort unless plug402 issued a permit."""
    permit = _PERMIT.get()
    if permit is None or permit.used or permit.key != _requirement_key(ctx.selected_requirements):
        return AbortResult(reason=POLICY_ABORT_REASON)
    permit.used = True
    return None


# ----------------------------------------------------------------------------
# Reading the 402
# ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Offer:
    """The raw ``PaymentRequired`` document of a 402 response."""

    version: int
    doc: Mapping[str, Any]
    accepts: Sequence[Any]


def read_offer(get_header: GetHeader, body: bytes | None) -> Offer | None:
    """Read the v2 ``PAYMENT-REQUIRED`` header, else a v1 JSON body.

    Same order as the official ``x402HTTPClient.get_payment_required_response``.
    Returns ``None`` for a 402 that carries no x402 payment requirements.
    """
    header = get_header(PAYMENT_REQUIRED_HEADER)
    if isinstance(header, str) and header:
        try:
            doc = json.loads(safe_base64_decode(header))
        except Exception as e:
            raise PaymentError("malformed PAYMENT-REQUIRED header") from e
        if not isinstance(doc, dict):
            raise PaymentError("PAYMENT-REQUIRED header is not a JSON object")
        version = doc.get("x402Version", 2)
    elif body:
        try:
            doc = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(doc, dict) or doc.get("x402Version") != 1:
            return None
        version = 1
    else:
        return None
    if version not in (1, 2) or isinstance(version, bool):
        raise PaymentError(f"unsupported x402Version: {version!r}")
    accepts = doc.get("accepts")
    if not isinstance(accepts, list):
        raise PaymentError("PaymentRequired has no accepts array")
    return Offer(version=version, doc=doc, accepts=accepts)


def _extra(raw: Any) -> Mapping[str, Any]:
    extra = raw.get("extra") if isinstance(raw, Mapping) else None
    if isinstance(extra, str):  # v1 servers sometimes send extra as a JSON string
        try:
            extra = json.loads(extra)
        except ValueError:
            return {}
    return extra if isinstance(extra, Mapping) else {}


def _typed(offer: Offer, index: int) -> PaymentRequired | PaymentRequiredV1:
    """The official model of the document, narrowed to the one entry ``index``."""
    narrowed = {**offer.doc, "accepts": [offer.accepts[index]]}
    if offer.version == 1:
        return PaymentRequiredV1.model_validate(narrowed)
    return PaymentRequired.model_validate(narrowed)


# ----------------------------------------------------------------------------
# One payment in flight
# ----------------------------------------------------------------------------


class Payment:
    """A signed payment: the headers for the retry and its pending receipt."""

    def __init__(self, engine: Engine, receipt: Receipt, headers: dict[str, str]) -> None:
        self._engine = engine
        self.receipt = receipt
        self.headers = headers
        self._done = False

    def complete(self, status_code: int, get_header: GetHeader) -> Receipt:
        """Update the receipt from the paid response (spec 3.3).

        - ``settled`` when ``PAYMENT-RESPONSE`` says ``success: true``, whatever
          the HTTP status (money moved);
        - stays ``pending`` and records the transaction for ``success: false``
          with ``errorReason: "settlement_pending"`` (non-terminal in x402);
        - ``failed`` for any other ``success: false``, and for a non-2xx
          response (a second ``402`` included) without ``PAYMENT-RESPONSE``;
        - stays ``pending`` on a 2xx response without ``PAYMENT-RESPONSE``.

        A pending receipt keeps counting against the limits.
        """
        if self._done:
            return self.receipt
        self._done = True
        try:
            settle = self._engine.http.get_payment_settle_response(get_header)
        except Exception:
            settle = None
        if settle is None:
            if 200 <= status_code < 300:
                return self.receipt
            return self._update("failed", None)
        tx = settle.transaction or None
        if settle.success:
            return self._update("settled", tx)
        if settle.error_reason == "settlement_pending":
            return self._update("pending", tx) if tx else self.receipt
        return self._update("failed", tx)

    def fail(self) -> Receipt:
        """Mark the receipt ``failed`` (transport error before any response)."""
        if self._done:
            return self.receipt
        self._done = True
        return self._update("failed", None)

    def _update(self, status: str, tx: str | None) -> Receipt:
        self.receipt = self.receipt.with_status(status, tx)  # type: ignore[arg-type]
        self._engine.ledger.put(self.receipt)
        return self.receipt


# ----------------------------------------------------------------------------
# The engine
# ----------------------------------------------------------------------------


class Engine:
    """Policy, ledger, approval callback and official x402 clients for one add-on.

    Args:
        signers: One signer or a list (at most one EVM and one SVM signer):
            an eth-account ``LocalAccount``, a solders ``Keypair``, or an
            official ``EthAccountSigner`` / ``KeypairSigner``.
        policy: A :class:`~plug402.Policy`, a policy dict, or a path to a JSON file.
        ledger: Where receipts go; a new :class:`~plug402.MemoryLedger` by default.
        approve: Approval callback for ``ask`` decisions; ``None`` refuses them.
        svm_rpc_url: Solana RPC endpoint for the official SVM scheme (mint
            metadata and, when the server sends none, a recent blockhash).
        clock: Returns the current time in seconds (tests).
    """

    def __init__(
        self,
        signers: Any,
        policy: Policy | Mapping[str, Any] | str,
        ledger: Ledger | None = None,
        approve: Approve | None = None,
        *,
        svm_rpc_url: str | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.policy = Policy.load(policy)
        self.ledger: Ledger = ledger if ledger is not None else MemoryLedger()
        self.approve = approve
        self._clock = clock or time.time
        self._svm_rpc_url = svm_rpc_url
        if signers is None:
            signers = []
        if not isinstance(signers, (list, tuple)):
            signers = [signers]
        self._signers: dict[str, Any] = {}
        for s in signers:
            kind, wrapped = _signer_kind(s)
            if kind in self._signers:
                raise ValueError(f"more than one {kind.upper()} signer given; pass one per chain family")
            self._signers[kind] = wrapped
        if not self._signers:
            raise ValueError("at least one signer is required")
        self._sync_client: x402ClientSync | None = None
        self._async_client: x402Client | None = None
        self.http = x402HTTPClientSync(self.sync_client)

    # -- official clients --------------------------------------------------------

    def _build(self, client: Any) -> Any:
        # plug402's policy replaces the official spend controls (default-asset
        # allowlist and $1 cap): the policy is default-deny and explicit.
        client.set_spend_controls(False)
        if "evm" in self._signers:
            from x402.mechanisms.evm.exact import register_exact_evm_client

            register_exact_evm_client(client, self._signers["evm"])
        if "svm" in self._signers:
            from x402.mechanisms.svm.exact import register_exact_svm_client

            register_exact_svm_client(client, self._signers["svm"], rpc_url=self._svm_rpc_url)
        client.on_before_payment_creation(_policy_guard)
        return client

    @property
    def sync_client(self) -> x402ClientSync:
        """The official sync client (guarded: it signs only with a plug402 permit)."""
        if self._sync_client is None:
            self._sync_client = self._build(x402ClientSync())
        return self._sync_client

    @property
    def async_client(self) -> x402Client:
        """The official async client (guarded: it signs only with a plug402 permit)."""
        if self._async_client is None:
            self._async_client = self._build(x402Client())
        return self._async_client

    # -- policy -------------------------------------------------------------------

    def _now(self) -> datetime:
        return datetime.fromtimestamp(self._clock(), tz=timezone.utc)

    def _cannot_pay(self, offer: Offer, index: int, decision: Decision) -> str | None:
        """Why this client cannot pay an entry the policy allows or asks about, or ``None``.

        The answer becomes ``unsupported`` with this text as its detail (spec 3.2, step 1).
        """
        req = decision.requirement
        if req is None or req.network is None:  # the policy denies these before we get here
            return "not a payable requirement"
        if req.scheme != "exact":
            return f"scheme {req.scheme!r} is not implemented"
        extra = _extra(offer.accepts[index])
        family = req.network.split(":", 1)[0]
        if family == "eip155":
            if "evm" not in self._signers:
                return "no EVM signer configured"
            if extra.get("assetTransferMethod") not in (None, "eip3009"):  # null counts as absent
                return "only the EIP-3009 transfer method is implemented"
        elif family == "solana":
            if "svm" not in self._signers:
                return "no Solana signer configured"
            # The official Python client (x402 2.29) builds one TransferChecked of the full
            # amount to payTo's existing token account: it ignores splits and ATA creation, so
            # such a payment would not be the one the server asked for (spec 3.2, step 1).
            if extra.get("splits") not in (None, []):
                return "extra.splits is not implemented by the official x402 Python client"
            if extra.get("ataCreationRequired") is True:
                return "extra.ataCreationRequired is not implemented by the official x402 Python client"
            from x402.mechanisms.svm.utils import resolve_transaction_version

            try:  # the official client builds versions 0 and 1; refuse what it cannot build
                resolve_transaction_version(dict(extra))
            except ValueError as e:
                return f"Solana transaction version: {e}"
        else:
            return f"no signer for chain family {family!r}"
        try:
            _typed(offer, index)
        except Exception as e:
            return f"the official x402 SDK rejects the entry ({type(e).__name__})"
        return None

    def _client_check(self, offer: Offer, index: int, d: Decision) -> Decision:
        if d.decision == "deny":
            return d
        why = self._cannot_pay(offer, index, d)
        if why is None:
            return d
        return Decision("deny", "unsupported", d.requirement, d.rule, detail=why)

    def _decide_all(self, offer: Offer, origin: str, now: datetime) -> list[Decision]:
        decisions = evaluate(
            self.policy,
            offer.accepts,
            offer.version,
            lambda network, asset: self.ledger.state(network, asset, now),
            origin=origin,
        )
        return [self._client_check(offer, i, d) for i, d in enumerate(decisions)]

    def _decide_one(self, offer: Offer, index: int, now: datetime) -> Decision:
        raw = offer.accepts[index]
        req = normalize_requirement(raw, offer.version)
        state = None
        if req is not None and req.network is not None:
            state = self.ledger.state(req.network, req.asset, now)
        return self._client_check(offer, index, self.policy.decide(raw, state, offer.version))

    @staticmethod
    def _denied(decisions: Sequence[Decision]) -> list[DeniedEntry]:
        return [DeniedEntry(i, d.reason, d.detail) for i, d in enumerate(decisions)]

    def _reserve(
        self, offer: Offer, index: int, decision: Decision, origin: str, now: datetime, human: bool
    ) -> Receipt:
        req = decision.requirement
        assert req is not None and req.network is not None
        receipt = Receipt(
            id=new_receipt_id(),
            ts=format_ts(now),
            origin=origin,
            network=req.network,
            asset=req.asset,
            amount=str(req.amount),
            pay_to=req.pay_to,
            scheme=req.scheme,
            x402_version=offer.version,
            decision="ask" if human else "allow",
            approved_by="human" if human else "policy",
            status="pending",
            policy_hash=self.policy.policy_hash,
            # For an ask, ``decision`` is the one made again after approval (spec 3.2 step 3).
            rule=decision.rule_ref,
        )
        self.ledger.put(receipt)
        return receipt

    def _approval_request(self, decision: Decision, origin: str) -> ApprovalRequest:
        req = decision.requirement
        assert req is not None and req.network is not None
        return ApprovalRequest(
            network=req.network,
            asset=req.asset,
            amount=str(req.amount),
            pay_to=req.pay_to,
            scheme=req.scheme,
            origin=origin,
        )

    def _start(self, offer: Offer, origin: str) -> tuple[Receipt | None, list[Decision], int | None]:
        """Decide; reserve if allowed. Returns (receipt, decisions, ask_index)."""
        with self.ledger.lock():
            now = self._now()
            decisions = self._decide_all(offer, origin, now)
            choice = choose(decisions)
            if choice.action == "pay":
                assert choice.index is not None
                receipt = self._reserve(offer, choice.index, decisions[choice.index], origin, now, False)
                return receipt, decisions, choice.index
        if choice.action == "deny":
            raise PaymentDenied(self._denied(decisions))
        if self.approve is None:
            raise PaymentDenied(self._denied(decisions), approval="no-callback")
        return None, decisions, choice.index

    def _after_approval(
        self, offer: Offer, origin: str, decisions: list[Decision], index: int, approved: object
    ) -> Receipt:
        if approved is not True:
            raise PaymentDenied(self._denied(decisions), approval="rejected")
        with self.ledger.lock():  # the state may have moved while the human decided
            now = self._now()
            d = self._decide_one(offer, index, now)
            if d.decision == "deny":
                decisions = list(decisions)
                decisions[index] = d
                raise PaymentDenied(self._denied(decisions))
            return self._reserve(offer, index, d, origin, now, True)

    # -- sync and async entry points ----------------------------------------------

    def pay_sync(self, origin: str, get_header: GetHeader, body: bytes | None) -> Payment | None:
        """Decide, reserve and sign (sync). ``None`` when the 402 is not x402."""
        offer = read_offer(get_header, body)
        if offer is None:
            return None
        receipt, decisions, index = self._start(offer, origin)
        assert index is not None
        if receipt is None:
            assert self.approve is not None
            result = self.approve(self._approval_request(decisions[index], origin))
            if inspect.isawaitable(result):
                close = getattr(result, "close", None)
                if callable(close):
                    close()
                raise TypeError("an async approval callback needs the async httpx client")
            receipt = self._after_approval(offer, origin, decisions, index, result)
        typed = _typed(offer, index)
        token = _PERMIT.set(_Permit(_requirement_key(typed.accepts[0])))
        try:
            payload = self.sync_client.create_payment_payload(typed)
        except Exception as e:
            Payment(self, receipt, {}).fail()
            raise PaymentError(f"could not create the payment: {e}") from e
        finally:
            _PERMIT.reset(token)
        return Payment(self, receipt, self.http.encode_payment_signature_header(payload))

    async def pay_async(self, origin: str, get_header: GetHeader, body: bytes | None) -> Payment | None:
        """Decide, reserve and sign (async). ``None`` when the 402 is not x402."""
        offer = read_offer(get_header, body)
        if offer is None:
            return None
        receipt, decisions, index = self._start(offer, origin)
        assert index is not None
        if receipt is None:
            assert self.approve is not None
            result = self.approve(self._approval_request(decisions[index], origin))
            if inspect.isawaitable(result):
                result = await result
            receipt = self._after_approval(offer, origin, decisions, index, result)
        typed = _typed(offer, index)
        token = _PERMIT.set(_Permit(_requirement_key(typed.accepts[0])))
        try:
            payload = await self.async_client.create_payment_payload(typed)
        except Exception as e:
            Payment(self, receipt, {}).fail()
            raise PaymentError(f"could not create the payment: {e}") from e
        finally:
            _PERMIT.reset(token)
        return Payment(self, receipt, self.http.encode_payment_signature_header(payload))


def has_payment_header(get_header: GetHeader) -> bool:
    """Whether a request already carries a payment (then plug402 does not pay)."""
    from x402.http.constants import PAYMENT_SIGNATURE_HEADER, X_PAYMENT_HEADER

    return bool(get_header(PAYMENT_SIGNATURE_HEADER) or get_header(X_PAYMENT_HEADER))
