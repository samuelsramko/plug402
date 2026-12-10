"""The plug402 spend policy (spec section 3). Pure Python, no third-party dependencies.

A :class:`Policy` decides one ``PaymentRequirements`` entry at a time
(:meth:`Policy.decide`, spec 3.1). :func:`evaluate` decides every entry of
``accepts`` in the server's order and :func:`choose` picks the one to pay
(spec 3.2). Amounts are arbitrary-precision ``int`` values, never floats.
:attr:`Policy.policy_hash` identifies the policy on every receipt (spec 4.1).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlsplit

__all__ = [
    "ApprovalRequest",
    "Approve",
    "Choice",
    "Decision",
    "LimitRule",
    "Policy",
    "PolicyError",
    "Requirement",
    "State",
    "V1_NETWORKS",
    "canonical_json",
    "choose",
    "evaluate",
    "is_insecure_origin",
    "normalize_requirement",
    "parse_amount",
    "same_address",
]

#: v1 network names plug402 v0.1 supports, mapped to CAIP-2 (spec section 2).
V1_NETWORKS: Mapping[str, str] = {
    "base": "eip155:8453",
    "base-sepolia": "eip155:84532",
    "solana": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
}

_AMOUNT = re.compile(r"(0|[1-9][0-9]*)")
#: Payment flows x402 defines (spec 3.1, step 1a); clients must not pay others.
PAYMENT_FLOWS = frozenset({"authorization", "upfront", "escrow"})
#: Hosts that count as loopback for ``http:`` origins (spec 3.2, step 0).
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_RULE_NETWORK = re.compile(r"(\*|[-a-z0-9]{3,8}:(\*|[-_a-zA-Z0-9]{1,32}))")

DecisionKind = Literal["allow", "ask", "deny"]


class PolicyError(ValueError):
    """The policy document does not match ``spec/policy.schema.json``."""


def parse_amount(value: object) -> int | None:
    """Parse a spec amount: a decimal string of a non-negative integer, no leading zeros.

    Returns ``None`` for anything else (numbers, ``"1e5"``, ``"010"``, ``" 1"``, ``""``).
    """
    if not isinstance(value, str) or _AMOUNT.fullmatch(value) is None:
        return None
    return int(value)


def _namespace(network: str) -> str:
    return network.split(":", 1)[0]


def same_address(network: str, a: str, b: str) -> bool:
    """Compare two addresses or asset ids the way the spec does for ``network``.

    EVM (``eip155:*``) compares case-insensitively; every other namespace
    (Solana included) compares exactly.
    """
    if _namespace(network) == "eip155":
        return a.lower() == b.lower()
    return a == b


# ----------------------------------------------------------------------------
# Canonical JSON and the policy hash (spec 4.1)
# ----------------------------------------------------------------------------

#: The largest integer every language reads exactly from JSON (2^53 - 1).
MAX_SAFE_INTEGER = 2**53 - 1

_JCS_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
}


def _jcs_string(s: str) -> str:
    out = ['"']
    for ch in s:
        code = ord(ch)
        if ch in _JCS_ESCAPES:
            out.append(_JCS_ESCAPES[ch])
        elif code < 0x20:
            out.append(f"\\u{code:04x}")
        elif 0xD800 <= code <= 0xDFFF:
            raise ValueError("a string with a lone surrogate cannot be canonicalised")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _jcs_number(n: int | float) -> str:
    if isinstance(n, float):
        if not math.isfinite(n) or not n.is_integer():
            raise ValueError(f"only integers can be canonicalised, not {n!r}")
        n = int(n)
    if abs(n) > MAX_SAFE_INTEGER:
        raise ValueError(f"only integers of magnitude at most 2^53 - 1 can be canonicalised, not {n}")
    return str(n)


def canonical_json(value: Any) -> str:
    """The RFC 8785 (JSON Canonicalization Scheme) form of a JSON value.

    Member names are sorted by UTF-16 code units; strings escape only ``"``,
    ``\\`` and U+0000 to U+001F. Numbers must be integers of magnitude at most
    2^53 - 1 (``1.0`` is written ``1``), the only numbers a valid policy holds
    (spec 4.1); anything else, and lone surrogates, raise ``ValueError``.
    """
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return _jcs_number(value)
    if isinstance(value, str):
        return _jcs_string(value)
    if isinstance(value, Mapping):
        names = sorted(value, key=lambda k: str(k).encode("utf-16-be", "surrogatepass"))
        members = []
        for name in names:
            if not isinstance(name, str):
                raise ValueError("object member names must be strings")
            members.append(f"{_jcs_string(name)}:{canonical_json(value[name])}")
        return "{" + ",".join(members) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    raise ValueError(f"not a JSON value: {type(value).__name__}")


def _drop_nulls(value: Any) -> Any:
    """``value`` without object members whose value is ``null`` (spec 4.1, step 2)."""
    if isinstance(value, Mapping):
        return {k: _drop_nulls(v) for k, v in value.items() if v is not None}
    if isinstance(value, (list, tuple)):
        return [_drop_nulls(v) for v in value]
    return value


def _document_hash(document: Mapping[str, Any]) -> str:
    canonical = canonical_json(_drop_nulls(document))
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# ----------------------------------------------------------------------------
# Policy document
# ----------------------------------------------------------------------------


@dataclass(frozen=True)
class LimitRule:
    """One entry of ``limits`` (spec section 3)."""

    network: str
    asset: str
    max_per_request: int
    max_per_day: int | None = None
    ask_above: int | None = None

    def matches(self, network: str, asset: str) -> bool:
        """Whether this rule covers ``network`` + ``asset``."""
        if self.network != "*" and self.network != network:
            if not (self.network.endswith(":*") and _namespace(network) == self.network[:-2]):
                return False
        return self.asset == "*" or same_address(network, self.asset, asset)


_POLICY_KEYS = {"version", "networks", "schemes", "payTo", "limits", "maxPaymentsPerMinute", "allowHttp"}
_RULE_KEYS = {"network", "asset", "maxPerRequest", "maxPerDay", "askAbove"}


def _string_list(value: object, name: str, *, min_length: int = 0, unique: bool = False) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise PolicyError(f"{name} must be an array of strings")
    if any(len(v) < min_length for v in value):
        raise PolicyError(f"{name} entries must be at least {min_length} characters long")
    if unique and len(set(value)) != len(value):
        raise PolicyError(f"{name} entries must be unique")
    return list(value)


def _rule_amount(raw: Mapping[str, Any], key: str, index: int, required: bool) -> int | None:
    if key not in raw:
        if required:
            raise PolicyError(f"limits[{index}].{key} is required")
        return None
    value = parse_amount(raw[key])
    if value is None:
        raise PolicyError(
            f"limits[{index}].{key} must be a decimal string of a non-negative integer without leading zeros"
        )
    return value


@dataclass(frozen=True)
class Policy:
    """A validated spend policy (``spec/policy.schema.json``).

    Build one with :meth:`from_dict`, :meth:`from_file`, :meth:`from_json` or
    :meth:`load`. Default deny: a payment that no limit rule covers is refused.

    :attr:`policy_hash` is computed once, here: ``"sha256:"`` and the hex
    SHA-256 of the RFC 8785 form of the document as loaded, ``null`` members
    dropped (spec 4.1). A policy built in code is hashed as its minimal
    document (defaults left out). Every receipt records it.
    """

    networks: tuple[str, ...]
    limits: tuple[LimitRule, ...]
    schemes: tuple[str, ...] = ("exact",)
    pay_to: tuple[str, ...] | None = None
    max_payments_per_minute: int | None = None
    allow_http: bool = False
    raw: Mapping[str, Any] = field(default_factory=dict, compare=False, repr=False)
    policy_hash: str = field(default="", init=False, compare=False)

    def __post_init__(self) -> None:
        document: Mapping[str, Any] = self._document()
        if self.raw:
            # The document as loaded, as long as the fields are still the ones it describes
            # (``dataclasses.replace`` copies ``raw`` along with changed fields).
            try:
                described: dict[str, Any] | None = Policy._fields(self.raw)
            except PolicyError:
                described = None
            if described is not None and all(getattr(self, k) == v for k, v in described.items()):
                document = self.raw
        try:
            digest = _document_hash(document)
        except ValueError as e:
            raise PolicyError(f"the policy cannot be hashed: {e}") from None
        object.__setattr__(self, "policy_hash", digest)

    def _document(self) -> dict[str, Any]:
        """The minimal JSON document of a policy built in code (spec 4.1, step 1).

        Members at their default (``schemes`` of ``["exact"]``, ``payTo`` of ``None``,
        ``allowHttp`` false) and unset optional members are left out.
        """
        limits = []
        for rule in self.limits:
            doc: dict[str, Any] = {
                "network": rule.network,
                "asset": rule.asset,
                "maxPerRequest": str(rule.max_per_request),
            }
            if rule.max_per_day is not None:
                doc["maxPerDay"] = str(rule.max_per_day)
            if rule.ask_above is not None:
                doc["askAbove"] = str(rule.ask_above)
            limits.append(doc)
        out: dict[str, Any] = {"version": 1, "networks": list(self.networks), "limits": limits}
        if tuple(self.schemes) != ("exact",):
            out["schemes"] = list(self.schemes)
        if self.pay_to is not None:
            out["payTo"] = list(self.pay_to)
        if self.max_payments_per_minute is not None:
            out["maxPaymentsPerMinute"] = self.max_payments_per_minute
        if self.allow_http:
            out["allowHttp"] = True
        return out

    # -- loading ---------------------------------------------------------------

    @classmethod
    def from_dict(cls, doc: Mapping[str, Any]) -> Policy:
        """Validate a policy object and build a :class:`Policy`."""
        return cls(**cls._fields(doc), raw=json.loads(json.dumps(doc)))

    @staticmethod
    def _fields(doc: Mapping[str, Any]) -> dict[str, Any]:
        """Validate a policy object; the constructor arguments it describes."""
        if not isinstance(doc, Mapping):
            raise PolicyError("a policy must be a JSON object")
        extra = set(doc) - _POLICY_KEYS
        if extra:
            raise PolicyError(f"unknown policy field(s): {', '.join(sorted(extra))}")
        if doc.get("version") != 1 or isinstance(doc.get("version"), bool):
            raise PolicyError("version must be 1")
        if "networks" not in doc:
            raise PolicyError("networks is required")
        networks = _string_list(doc["networks"], "networks", min_length=3, unique=True)

        schemes: list[str] = ["exact"]
        if "schemes" in doc:
            schemes = _string_list(doc["schemes"], "schemes", unique=True)

        pay_to: list[str] | None = None
        if doc.get("payTo") is not None:
            pay_to = _string_list(doc["payTo"], "payTo", min_length=1)

        if "limits" not in doc:
            raise PolicyError("limits is required (it may be empty)")
        if not isinstance(doc["limits"], list):
            raise PolicyError("limits must be an array")
        rules: list[LimitRule] = []
        for i, raw in enumerate(doc["limits"]):
            if not isinstance(raw, Mapping):
                raise PolicyError(f"limits[{i}] must be an object")
            extra = set(raw) - _RULE_KEYS
            if extra:
                raise PolicyError(f"unknown field(s) in limits[{i}]: {', '.join(sorted(extra))}")
            network = raw.get("network")
            if not isinstance(network, str) or _RULE_NETWORK.fullmatch(network) is None:
                raise PolicyError(
                    f"limits[{i}].network must be a CAIP-2 id, a namespace wildcard "
                    "such as 'eip155:*', or '*'"
                )
            asset = raw.get("asset")
            if not isinstance(asset, str) or not asset:
                raise PolicyError(f"limits[{i}].asset must be a non-empty string")
            rules.append(
                LimitRule(
                    network=network,
                    asset=asset,
                    max_per_request=_rule_amount(raw, "maxPerRequest", i, True),  # type: ignore[arg-type]
                    max_per_day=_rule_amount(raw, "maxPerDay", i, False),
                    ask_above=_rule_amount(raw, "askAbove", i, False),
                )
            )

        rate: int | None = None
        if "maxPaymentsPerMinute" in doc:
            rate = doc["maxPaymentsPerMinute"]
            if not isinstance(rate, int) or isinstance(rate, bool) or not 1 <= rate <= MAX_SAFE_INTEGER:
                raise PolicyError("maxPaymentsPerMinute must be an integer from 1 to 9007199254740991")

        allow_http = doc.get("allowHttp", False)
        if not isinstance(allow_http, bool):
            raise PolicyError("allowHttp must be true or false")

        return {
            "networks": tuple(networks),
            "limits": tuple(rules),
            "schemes": tuple(schemes),
            "pay_to": None if pay_to is None else tuple(pay_to),
            "max_payments_per_minute": rate,
            "allow_http": allow_http,
        }

    @classmethod
    def from_json(cls, text: str) -> Policy:
        """Parse and validate a policy from JSON text."""
        try:
            doc = json.loads(text)
        except json.JSONDecodeError as e:
            raise PolicyError(f"policy is not valid JSON: {e}") from None
        return cls.from_dict(doc)

    @classmethod
    def from_file(cls, path: str | os.PathLike[str]) -> Policy:
        """Load and validate a policy from a JSON file."""
        with open(path, encoding="utf-8") as f:
            return cls.from_json(f.read())

    @classmethod
    def load(cls, source: Policy | Mapping[str, Any] | str | os.PathLike[str]) -> Policy:
        """Accept a :class:`Policy`, a policy object, or a path to a JSON file."""
        if isinstance(source, Policy):
            return source
        if isinstance(source, Mapping):
            return cls.from_dict(source)
        if isinstance(source, (str, os.PathLike)):
            return cls.from_file(source)
        raise TypeError("policy must be a Policy, a dict, or a path to a JSON file")

    def to_dict(self) -> dict[str, Any]:
        """The policy as a JSON-ready object (as it was loaded)."""
        return json.loads(json.dumps(self.raw))

    # -- decision (spec 3.1) ---------------------------------------------------

    def find_rule(self, network: str, asset: str) -> LimitRule | None:
        """The first limit rule that covers ``network`` + ``asset``, or ``None``."""
        index = self.find_rule_index(network, asset)
        return None if index is None else self.limits[index]

    def find_rule_index(self, network: str, asset: str) -> int | None:
        """Index in ``limits`` of the first rule that covers ``network`` + ``asset``, or ``None``."""
        for i, rule in enumerate(self.limits):
            if rule.matches(network, asset):
                return i
        return None

    def decide(
        self,
        requirement: Mapping[str, Any],
        state: State | None = None,
        x402_version: int = 2,
    ) -> Decision:
        """Decide one ``PaymentRequirements`` entry (spec 3.1, steps 0 to 9, with 1a).

        Args:
            requirement: The entry as the server sent it (a JSON object; v1
                entries use ``maxAmountRequired`` and v1 network names).
            state: ``spentToday`` for this entry's network + asset and
                ``paymentsLastMinute``; defaults to nothing spent.
            x402_version: ``1`` or ``2``; selects the field names.
        """
        state = state or State()
        req = normalize_requirement(requirement, x402_version)
        if req is None:  # step 0
            return Decision("deny", "invalid-requirement")
        if req.scheme not in self.schemes:  # step 1
            return Decision("deny", "scheme-not-allowed", req)
        unsupported = _unsupported_extra(req.extra)  # step 1a
        if unsupported is not None:
            return Decision("deny", "unsupported", req, detail=unsupported)
        if req.network is None or req.network not in self.networks:  # step 2
            return Decision("deny", "network-not-allowed", req)
        network = req.network
        if self.pay_to is not None:  # step 3: payTo and every split recipient
            allowed = self.pay_to
            recipients = [req.pay_to, *_split_recipients(req.extra)]
            if not all(
                isinstance(r, str) and any(same_address(network, a, r) for a in allowed) for r in recipients
            ):
                return Decision("deny", "payto-not-allowed", req)
        i = self.find_rule_index(network, req.asset)
        if i is None:  # step 4
            return Decision("deny", "no-limit", req)
        rule = self.limits[i]
        if req.amount > rule.max_per_request:  # step 5
            return Decision("deny", "over-per-request", req, rule, rule_index=i)
        if rule.max_per_day is not None and state.spent_today + req.amount > rule.max_per_day:
            return Decision("deny", "over-daily", req, rule, rule_index=i)  # step 6
        if (
            self.max_payments_per_minute is not None
            and state.payments_last_minute >= self.max_payments_per_minute
        ):
            return Decision("deny", "rate-limited", req, rule, rule_index=i)  # step 7
        if rule.ask_above is not None and req.amount > rule.ask_above:
            return Decision("ask", "needs-approval", req, rule, rule_index=i)  # step 8
        return Decision("allow", "within-policy", req, rule, rule_index=i)  # step 9


# ----------------------------------------------------------------------------
# Requirements, state, decisions
# ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Requirement:
    """One ``accepts`` entry after mapping v1 fields to v2 names.

    ``network`` is the CAIP-2 id, or ``None`` for an unknown v1 network name.
    """

    scheme: str
    network: str | None
    asset: str
    amount: int
    pay_to: str
    x402_version: int
    raw_network: str
    max_timeout_seconds: int = 0
    extra: Mapping[str, Any] = field(default_factory=dict, compare=False, repr=False)


def _extra_of(raw: Mapping[str, Any]) -> Mapping[str, Any]:
    extra = raw.get("extra")
    if isinstance(extra, str):  # some v1 servers send extra as a JSON string
        try:
            extra = json.loads(extra)
        except ValueError:
            return {}
    return extra if isinstance(extra, Mapping) else {}


def _unsupported_extra(extra: Mapping[str, Any]) -> str | None:
    """Spec 3.1 step 1a: a transfer method or payment flow plug402 v0.1 does not pay.

    A JSON ``null`` counts as absent, as in the official TypeScript SDK.
    """
    method = extra.get("assetTransferMethod")
    if method is not None and method != "eip3009":
        return f"transfer method {method!r} is not in v0.1"
    flow = extra.get("paymentFlow")
    if flow is not None and flow not in PAYMENT_FLOWS:
        return f"unknown payment flow {flow!r}"
    return None


def _split_recipients(extra: Mapping[str, Any]) -> list[object]:
    """``extra.splits[].payTo``; an unreadable split yields ``None`` (never allowlisted).

    Absent or JSON ``null`` splits mean no extra recipients.
    """
    splits = extra.get("splits")
    if splits is None:
        return []
    if not isinstance(splits, list):
        return [None]
    return [s.get("payTo") if isinstance(s, Mapping) else None for s in splits]


def normalize_requirement(raw: Mapping[str, Any], x402_version: int = 2) -> Requirement | None:
    """Map one entry to v2 names; ``None`` when it fails spec step 0.

    Step 0: ``scheme``, ``network``, ``asset`` and ``payTo`` must be non-empty
    strings, ``maxTimeoutSeconds`` a positive integer, and the amount
    (``amount``, or ``maxAmountRequired`` in v1) a valid amount string.
    """
    if not isinstance(raw, Mapping):
        return None
    fields = {}
    for key in ("scheme", "network", "asset", "payTo"):
        value = raw.get(key)
        if not isinstance(value, str) or not value:
            return None
        fields[key] = value
    timeout = raw.get("maxTimeoutSeconds")
    if not isinstance(timeout, int) or isinstance(timeout, bool) or timeout <= 0:
        return None
    amount = parse_amount(raw.get("maxAmountRequired" if x402_version == 1 else "amount"))
    if amount is None:
        return None
    raw_network = fields["network"]
    network: str | None = raw_network
    if x402_version == 1:
        network = V1_NETWORKS.get(raw_network)
    return Requirement(
        scheme=fields["scheme"],
        network=network,
        asset=fields["asset"],
        amount=amount,
        pay_to=fields["payTo"],
        x402_version=x402_version,
        raw_network=raw_network,
        max_timeout_seconds=timeout,
        extra=_extra_of(raw),
    )


@dataclass(frozen=True)
class State:
    """Ledger state for one decision (spec 3.3)."""

    spent_today: int = 0
    payments_last_minute: int = 0

    @classmethod
    def from_dict(cls, doc: Mapping[str, Any]) -> State:
        """Build from the vector format ``{"spentToday": "0", "paymentsLastMinute": 0}``."""
        spent = parse_amount(doc.get("spentToday", "0"))
        if spent is None:
            raise ValueError("spentToday must be an amount string")
        return cls(spent_today=spent, payments_last_minute=int(doc.get("paymentsLastMinute", 0)))


@dataclass(frozen=True)
class Decision:
    """The answer for one entry: ``decision`` plus a spec reason code.

    ``detail`` is optional free text for ``unsupported`` (spec 3.2, step 1).
    ``rule_index`` is the index in ``limits`` of ``rule``, the limit rule steps
    5 to 9 checked the entry against; receipts record it as ``limits[i]``
    (spec 4). Both are ``None`` when the answer came before step 5.
    """

    decision: DecisionKind
    reason: str
    requirement: Requirement | None = None
    rule: LimitRule | None = None
    detail: str | None = None
    rule_index: int | None = None

    @property
    def rule_ref(self) -> str | None:
        """``rule_index`` as a receipt writes it: ``limits[i]``, or ``None``."""
        return None if self.rule_index is None else f"limits[{self.rule_index}]"


StateFor = Callable[[str, str], State]


def is_insecure_origin(origin: str, policy: Policy) -> bool:
    """Spec 3.2 step 0: a non-loopback ``http:`` origin the policy does not allow."""
    parts = urlsplit(origin)
    if parts.scheme.lower() != "http" or policy.allow_http:
        return False
    return (parts.hostname or "").lower() not in LOOPBACK_HOSTS


def evaluate(
    policy: Policy,
    accepts: Sequence[Mapping[str, Any]],
    x402_version: int = 2,
    state_for: StateFor | None = None,
    origin: str | None = None,
) -> list[Decision]:
    """Decide every entry of ``accepts``, in the server's order (spec 3.2, steps 0 and 1).

    ``state_for(network, asset)`` returns the :class:`State` for that pair;
    without it nothing counts as spent. With ``origin``, a non-loopback
    ``http:`` origin denies every entry with ``insecure-origin`` unless the
    policy sets ``allowHttp``.
    """
    if origin is not None and is_insecure_origin(origin, policy):
        return [Decision("deny", "insecure-origin") for _ in accepts]
    out: list[Decision] = []
    for raw in accepts:
        req = normalize_requirement(raw, x402_version)
        state = State()
        if state_for is not None and req is not None and req.network is not None:
            state = state_for(req.network, req.asset)
        out.append(policy.decide(raw, state, x402_version))
    return out


@dataclass(frozen=True)
class Choice:
    """What to do with an ``accepts`` list (spec 3.2).

    ``action`` is ``"pay"`` (pay entry ``index`` as the policy allows it),
    ``"ask"`` (entry ``index`` needs the approval callback) or ``"deny"``
    (nothing can be paid; ``index`` is ``None``).
    """

    action: Literal["pay", "ask", "deny"]
    index: int | None


def choose(decisions: Sequence[Decision]) -> Choice:
    """The first ``allow``; else the first ``ask``; else deny (spec 3.2, steps 2 to 4)."""
    for i, d in enumerate(decisions):
        if d.decision == "allow":
            return Choice("pay", i)
    for i, d in enumerate(decisions):
        if d.decision == "ask":
            return Choice("ask", i)
    return Choice("deny", None)


# ----------------------------------------------------------------------------
# Approval callback
# ----------------------------------------------------------------------------


@dataclass(frozen=True)
class ApprovalRequest:
    """Read-only data handed to the approval callback (spec 3.2, step 3).

    ``amount`` is the atomic amount as a decimal string; ``network`` is CAIP-2;
    ``origin`` is scheme, host and port only.
    """

    network: str
    asset: str
    amount: str
    pay_to: str
    scheme: str
    origin: str


#: The approval callback: return ``True`` to approve (anything else rejects).
#: Async callbacks are supported by the async httpx client.
Approve = Callable[[ApprovalRequest], bool | Awaitable[bool]]
