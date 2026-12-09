"""Receipts, ledgers and state (spec sections 3.3 and 4)."""

from __future__ import annotations

import json
import os
import stat
import threading
from datetime import datetime, timedelta, timezone

import pytest

from plug402 import JsonlLedger, MemoryLedger, Receipt, origin_of
from plug402.ledger import format_ts, new_receipt_id, parse_ts

NOW = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)
NET = "eip155:84532"
USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"


def receipt(ts: datetime, amount: str = "100", status: str = "settled", **over) -> Receipt:
    base = dict(
        id=new_receipt_id(),
        ts=format_ts(ts),
        origin="https://api.example.com",
        network=NET,
        asset=USDC,
        amount=amount,
        pay_to="0x1111111111111111111111111111111111111111",
        scheme="exact",
        x402_version=2,
        decision="allow",
        approved_by="policy",
        status=status,
        transaction=None,
    )
    base.update(over)
    return Receipt(**base)


@pytest.fixture(params=["memory", "jsonl"])
def ledger(request, tmp_path):
    if request.param == "memory":
        return MemoryLedger()
    return JsonlLedger(tmp_path / "receipts.jsonl")


def test_spent_today_is_utc_day_and_excludes_failed(ledger) -> None:
    ledger.put(receipt(NOW - timedelta(hours=11, minutes=59), "100"))  # 00:01 UTC today
    ledger.put(receipt(NOW - timedelta(hours=12, seconds=1), "1000"))  # 23:59:59 yesterday
    ledger.put(receipt(NOW - timedelta(hours=1), "10", status="pending"))
    ledger.put(receipt(NOW - timedelta(hours=1), "5000", status="failed"))
    assert ledger.state(NET, USDC, NOW).spent_today == 110


def test_spent_today_matches_network_and_asset(ledger) -> None:
    ledger.put(receipt(NOW, "100"))
    ledger.put(receipt(NOW, "7", asset=USDC.lower()))  # EVM: case-insensitive
    ledger.put(receipt(NOW, "1000", network="eip155:8453"))
    ledger.put(receipt(NOW, "1000", asset="0x000000000000000000000000000000000000dEaD"))
    assert ledger.state(NET, USDC, NOW).spent_today == 107


def test_solana_assets_compare_exactly(ledger) -> None:
    sol = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
    mint = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
    ledger.put(receipt(NOW, "5", network=sol, asset=mint))
    ledger.put(receipt(NOW, "9", network=sol, asset=mint.lower()))
    assert ledger.state(sol, mint, NOW).spent_today == 5


def test_payments_last_minute(ledger) -> None:
    ledger.put(receipt(NOW - timedelta(seconds=59)))
    ledger.put(receipt(NOW - timedelta(seconds=10), status="pending"))
    ledger.put(receipt(NOW - timedelta(seconds=5), status="failed"))
    ledger.put(receipt(NOW - timedelta(seconds=61)))
    ledger.put(receipt(NOW - timedelta(seconds=60)))  # now - ts < 60 s: exactly 60 s is outside
    ledger.put(receipt(NOW - timedelta(seconds=30), network="eip155:1"))  # across all networks
    assert ledger.state(NET, USDC, NOW).payments_last_minute == 3


def test_status_update_replaces_by_id(ledger) -> None:
    r = receipt(NOW, status="pending")
    ledger.put(r)
    ledger.put(r.with_status("settled", "0xabc"))
    assert len(ledger.receipts()) == 1
    got = ledger.get(r.id)
    assert got is not None and got.status == "settled" and got.transaction == "0xabc"


def test_jsonl_round_trip_last_line_wins(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    led = JsonlLedger(path)
    a = receipt(NOW, "1", status="pending")
    b = receipt(NOW, "2", status="pending")
    led.put(a)
    led.put(b)
    led.put(a.with_status("settled", "0xaaa"))
    led.put(b.with_status("failed"))
    lines = path.read_text().splitlines()
    assert len(lines) == 4
    assert [json.loads(line)["status"] for line in lines] == ["pending", "pending", "settled", "failed"]

    reopened = JsonlLedger(path)
    assert reopened.receipts() == led.receipts()
    assert [r.status for r in reopened.receipts()] == ["settled", "failed"]
    assert reopened.get(a.id).to_dict() == a.with_status("settled", "0xaaa").to_dict()  # type: ignore[union-attr]


def test_jsonl_receipt_shape(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    led = JsonlLedger(path)
    led.put(receipt(NOW))
    doc = json.loads(path.read_text())
    assert list(doc) == [
        "v",
        "id",
        "ts",
        "origin",
        "network",
        "asset",
        "amount",
        "payTo",
        "scheme",
        "x402Version",
        "decision",
        "approvedBy",
        "status",
        "transaction",
    ]
    assert doc["v"] == 1 and len(doc["id"]) == 32 and int(doc["id"], 16) >= 0
    assert doc["ts"] == "2026-11-30T12:00:00.000Z"


def test_policy_hash_and_rule_round_trip_and_0_1_receipts_still_load(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    old = receipt(NOW, "100")  # as plug402 0.1 wrote it: neither field
    path.write_text(json.dumps(old.to_dict(), separators=(",", ":")) + "\n")
    assert "policyHash" not in old.to_dict() and "rule" not in old.to_dict()
    led = JsonlLedger(path)
    new = receipt(NOW, "5", policy_hash="sha256:" + "ab" * 32, rule="limits[1]")
    led.put(new)
    doc = json.loads(path.read_text().splitlines()[-1])
    assert list(doc)[-2:] == ["policyHash", "rule"]
    assert (doc["policyHash"], doc["rule"]) == (new.policy_hash, "limits[1]")
    reopened = JsonlLedger(path).receipts()
    assert [(r.policy_hash, r.rule) for r in reopened] == [(None, None), (new.policy_hash, "limits[1]")]
    assert reopened[1].with_status("settled").rule == "limits[1]"
    assert JsonlLedger(path).state(NET, USDC, NOW).spent_today == 105


def test_jsonl_file_is_private(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    JsonlLedger(path).put(receipt(NOW))
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600


def test_jsonl_skips_torn_and_malformed_lines(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    good = receipt(NOW)
    path.write_text(json.dumps(good.to_dict()) + "\n" + "not json\n" + '{"id": "x"}\n' + '{"v":1,"id":"to')
    led = JsonlLedger(path)
    assert [r.id for r in led.receipts()] == [good.id]


def test_jsonl_sees_appends_from_another_writer(tmp_path) -> None:
    path = tmp_path / "receipts.jsonl"
    one, two = JsonlLedger(path), JsonlLedger(path)
    one.put(receipt(NOW, "40"))
    two.put(receipt(NOW, "2"))
    assert one.state(NET, USDC, NOW).spent_today == 42


def test_lock_is_reentrant_and_exclusive() -> None:
    led = MemoryLedger()
    entered = threading.Event()
    with led.lock():
        with led.lock():  # re-entrant for the same thread
            pass
        t = threading.Thread(target=lambda: (led.lock().__enter__(), entered.set()), daemon=True)
        t.start()
        t.join(0.1)
        assert not entered.is_set()


def test_timestamps() -> None:
    assert format_ts(datetime(2026, 1, 2, 3, 4, 5, 678901, tzinfo=timezone.utc)) == "2026-01-02T03:04:05.678Z"
    assert parse_ts("2026-01-02T03:04:05.678Z") == datetime(2026, 1, 2, 3, 4, 5, 678000, tzinfo=timezone.utc)
    assert len(new_receipt_id()) == 32 and new_receipt_id() != new_receipt_id()


@pytest.mark.parametrize(
    "url,origin",
    [
        ("https://api.example.com/v1/x?token=abc#frag", "https://api.example.com"),
        ("https://API.Example.com:443/x", "https://api.example.com"),
        ("http://api.example.com:80/x", "http://api.example.com"),
        ("https://api.example.com:8443/x?q=1", "https://api.example.com:8443"),
        ("https://user:pass@api.example.com/x", "https://api.example.com"),
        ("http://[::1]:8080/x", "http://[::1]:8080"),
    ],
)
def test_origin_is_scheme_host_port_only(url: str, origin: str) -> None:
    assert origin_of(url) == origin


def test_origin_requires_scheme_and_host() -> None:
    with pytest.raises(ValueError):
        origin_of("/relative/path")
