"""Receipts and ledgers (spec sections 3.3 and 4). Pure Python, no third-party dependencies.

A ledger stores one :class:`Receipt` per payment and answers the two state
questions the policy needs: how much was spent today (UTC) on a network +
asset, and how many payments were made in the last 60 seconds. Receipts never
hold full URLs, queries, headers, bodies, signatures, payloads or keys.
"""

from __future__ import annotations

import dataclasses
import json
import os
import secrets
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Protocol, runtime_checkable
from urllib.parse import urlsplit

from .policy import State, parse_amount, same_address

__all__ = [
    "JsonlLedger",
    "Ledger",
    "MemoryLedger",
    "Receipt",
    "format_ts",
    "new_receipt_id",
    "origin_of",
    "parse_ts",
]

Status = Literal["pending", "settled", "failed"]

_DEFAULT_PORTS = {"http": 80, "https": 443}


def origin_of(url: object) -> str:
    """Scheme, host and port of ``url`` and nothing else.

    No user info, path, query or fragment. Default ports are omitted, as in a
    browser origin (``https://api.example.com``). Accepts a string or any
    object whose ``str()`` is the URL (``httpx.URL``).
    """
    parts = urlsplit(str(url))
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if not scheme or not host:
        raise ValueError("cannot take the origin of a URL without a scheme and host")
    if ":" in host:  # IPv6 literal
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        port = None
    if port is not None and port != _DEFAULT_PORTS.get(scheme):
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"


def format_ts(dt: datetime) -> str:
    """UTC timestamp with milliseconds, e.g. ``2026-11-30T12:00:00.000Z``."""
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def parse_ts(ts: str) -> datetime:
    """Parse a receipt timestamp (``Z`` suffix accepted on Python 3.10 too)."""
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    dt = datetime.fromisoformat(ts)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def new_receipt_id() -> str:
    """A 16-byte random hex string."""
    return secrets.token_hex(16)


@dataclass(frozen=True)
class Receipt:
    """One payment, as stored by a ledger (spec section 4).

    ``policy_hash`` (``"sha256:"`` and 64 hex digits, spec 4.1) and ``rule``
    (``limits[i]``) say which policy and which of its limit rules let the
    payment through; for an ``ask`` the rule of the decision made again after
    the human approved. Every receipt plug402 writes has both; receipts
    written by plug402 0.1 have neither (``None``).
    """

    id: str
    ts: str
    origin: str
    network: str
    asset: str
    amount: str
    pay_to: str
    scheme: str
    x402_version: int
    decision: Literal["allow", "ask"]
    approved_by: Literal["policy", "human"]
    status: Status = "pending"
    transaction: str | None = None
    v: int = 1
    policy_hash: str | None = None
    rule: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """The receipt in the spec's JSON shape (camelCase keys).

        ``policyHash`` and ``rule`` are left out when they are ``None`` (a
        receipt written by plug402 0.1).
        """
        doc: dict[str, Any] = {
            "v": self.v,
            "id": self.id,
            "ts": self.ts,
            "origin": self.origin,
            "network": self.network,
            "asset": self.asset,
            "amount": self.amount,
            "payTo": self.pay_to,
            "scheme": self.scheme,
            "x402Version": self.x402_version,
            "decision": self.decision,
            "approvedBy": self.approved_by,
            "status": self.status,
            "transaction": self.transaction,
        }
        if self.policy_hash is not None:
            doc["policyHash"] = self.policy_hash
        if self.rule is not None:
            doc["rule"] = self.rule
        return doc

    @classmethod
    def from_dict(cls, doc: dict[str, Any]) -> Receipt:
        """Build a receipt from its JSON shape."""
        return cls(
            v=int(doc.get("v", 1)),
            id=str(doc["id"]),
            ts=str(doc["ts"]),
            origin=str(doc["origin"]),
            network=str(doc["network"]),
            asset=str(doc["asset"]),
            amount=str(doc["amount"]),
            pay_to=str(doc["payTo"]),
            scheme=str(doc["scheme"]),
            x402_version=int(doc["x402Version"]),
            decision=doc["decision"],
            approved_by=doc["approvedBy"],
            status=doc["status"],
            transaction=doc.get("transaction"),
            policy_hash=_optional_str(doc.get("policyHash")),
            rule=_optional_str(doc.get("rule")),
        )

    def with_status(self, status: Status, transaction: str | None = None) -> Receipt:
        """A copy with a new status (and transaction, when given)."""
        return dataclasses.replace(
            self,
            status=status,
            transaction=transaction if transaction is not None else self.transaction,
        )

    @property
    def time(self) -> datetime:
        """``ts`` as an aware UTC datetime."""
        return parse_ts(self.ts)


def _optional_str(value: object) -> str | None:
    return value if isinstance(value, str) else None


@runtime_checkable
class Ledger(Protocol):
    """What plug402 needs from a ledger.

    ``lock()`` must be held while the policy decides and the pending receipt is
    written, so concurrent requests see each other's pending payments.
    """

    def put(self, receipt: Receipt) -> None:
        """Insert a receipt, or replace the receipt with the same id."""

    def get(self, receipt_id: str) -> Receipt | None:
        """The current receipt with this id, if any."""

    def receipts(self) -> list[Receipt]:
        """Current receipts (the latest version of each id), oldest first."""

    def state(self, network: str, asset: str, now: datetime | None = None) -> State:
        """``spentToday`` for network + asset and ``paymentsLastMinute`` at ``now``."""

    def lock(self) -> Any:
        """A context manager that serialises decide-and-reserve."""


class _BaseLedger:
    """Shared state computation; subclasses keep ``_by_id`` (insertion ordered)."""

    def __init__(self) -> None:
        self._by_id: dict[str, Receipt] = {}
        self._lock = threading.RLock()

    @contextmanager
    def lock(self) -> Iterator[None]:
        with self._lock:
            yield

    def get(self, receipt_id: str) -> Receipt | None:
        with self._lock:
            self._refresh()
            return self._by_id.get(receipt_id)

    def receipts(self) -> list[Receipt]:
        with self._lock:
            self._refresh()
            return list(self._by_id.values())

    def state(self, network: str, asset: str, now: datetime | None = None) -> State:
        now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
        today = now.date()
        minute_ago = now - timedelta(seconds=60)
        spent = 0
        recent = 0
        with self._lock:
            self._refresh()
            for r in self._by_id.values():
                if r.status == "failed":
                    continue
                try:
                    t = r.time
                except ValueError:
                    continue
                if t > minute_ago:
                    recent += 1
                if t.date() == today and r.network == network and same_address(network, r.asset, asset):
                    spent += parse_amount(r.amount) or 0
        return State(spent_today=spent, payments_last_minute=recent)

    def _refresh(self) -> None:
        """Pick up changes made elsewhere (the file ledger reads new lines)."""


class MemoryLedger(_BaseLedger):
    """The default ledger: receipts live in memory for the life of the process."""

    def put(self, receipt: Receipt) -> None:
        with self._lock:
            self._by_id[receipt.id] = receipt


class JsonlLedger(_BaseLedger):
    """Receipts appended to a JSON Lines file (spec section 4).

    One JSON object per line. A status change appends the updated object with
    the same ``id``; when reading, the last line for an ``id`` wins. Lines
    appended by another process are picked up on the next read. A torn or
    malformed line (for example after a crash) is skipped. The file is created
    with mode ``0600``.
    """

    def __init__(self, path: str | os.PathLike[str]) -> None:
        super().__init__()
        self.path = os.fspath(path)
        self._offset = 0
        self._partial = b""
        with self._lock:
            self._refresh()

    def put(self, receipt: Receipt) -> None:
        line = json.dumps(receipt.to_dict(), separators=(",", ":"), ensure_ascii=False) + "\n"
        data = line.encode("utf-8")
        with self._lock:
            self._refresh()
            fd = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                written = 0
                while written < len(data):
                    written += os.write(fd, data[written:])
            finally:
                os.close(fd)
            self._refresh()

    def _refresh(self) -> None:
        try:
            with open(self.path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                if size < self._offset:  # truncated or replaced: read from the start
                    self._offset = 0
                    self._partial = b""
                    self._by_id.clear()
                if size == self._offset:
                    return
                f.seek(self._offset)
                chunk = f.read(size - self._offset)
                self._offset = size
        except FileNotFoundError:
            return
        data = self._partial + chunk
        lines = data.split(b"\n")
        self._partial = lines.pop()  # incomplete last line, if any
        for raw in lines:
            if not raw.strip():
                continue
            try:
                receipt = Receipt.from_dict(json.loads(raw.decode("utf-8")))
            except (ValueError, KeyError, TypeError):
                continue
            self._by_id[receipt.id] = receipt
