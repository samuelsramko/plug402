"""Spend policy: every case of spec/vectors/policy.json, schema checks, selection (spec 3)."""

from __future__ import annotations

import json

import pytest

from conftest import VECTORS_DIR
from plug402 import Choice, Decision, Policy, PolicyError, State, choose, evaluate
from plug402.policy import is_insecure_origin, normalize_requirement, parse_amount

_VECTOR_FILE = VECTORS_DIR / "policy.json"
_CASES = json.loads(_VECTOR_FILE.read_text())["cases"] if _VECTOR_FILE.exists() else []


@pytest.mark.skipif(not _CASES, reason="spec/vectors/policy.json not found (run from the repository)")
@pytest.mark.parametrize("case", _CASES, ids=[c["name"] for c in _CASES])
def test_policy_vector(case: dict) -> None:
    policy = Policy.from_dict(case["policy"])
    state = State.from_dict(case["state"])
    d = policy.decide(case["requirement"], state, case.get("x402Version", 2))
    expected = case["expected"]
    assert (d.decision, d.reason, d.rule_ref) == (expected["decision"], expected["reason"], expected["rule"])
    if d.rule_index is not None:
        assert d.rule is policy.limits[d.rule_index]


def test_policy_vectors_present() -> None:
    assert len(_CASES) >= 39, "expected all policy vectors to be loaded"


# --- amounts --------------------------------------------------------------------


@pytest.mark.parametrize(
    "value,expected",
    [
        ("0", 0),
        ("10000", 10000),
        ("340282366920938463463374607431768211456", 2**128),
        ("010", None),
        ("1e5", None),
        ("-1", None),
        (" 1", None),
        ("1 ", None),
        ("", None),
        ("١٢", None),  # non-ASCII digits
        (10000, None),
        (None, None),
    ],
)
def test_parse_amount(value: object, expected: int | None) -> None:
    assert parse_amount(value) == expected


# --- loading and schema ------------------------------------------------------------

_BASE = {"version": 1, "networks": ["eip155:84532"], "limits": []}


@pytest.mark.parametrize(
    "patch",
    [
        {"version": 2},
        {"version": True},
        {"networks": "eip155:84532"},
        {"networks": ["ab"]},
        {"networks": ["eip155:1", "eip155:1"]},
        {"schemes": "exact"},
        {"payTo": "0x1"},
        {"payTo": [""]},
        {"limits": None},
        {"limits": [{"network": "eip155:84532", "asset": "*"}]},
        {"limits": [{"network": "eip155:84532", "asset": "*", "maxPerRequest": 100}]},
        {"limits": [{"network": "eip155:84532", "asset": "*", "maxPerRequest": "01"}]},
        {"limits": [{"network": "EIP155:1", "asset": "*", "maxPerRequest": "1"}]},
        {"limits": [{"network": "eip155:1", "asset": "", "maxPerRequest": "1"}]},
        {"limits": [{"network": "eip155:1", "asset": "*", "maxPerRequest": "1", "foo": 1}]},
        {"maxPaymentsPerMinute": 0},
        {"maxPaymentsPerMinute": 2**53},
        {"maxPaymentsPerMinute": "3"},
        {"maxPaymentsPerMinute": True},
        {"allowHttp": "true"},
        {"allowHttp": 1},
        {"unknown": 1},
    ],
)
def test_invalid_policies_are_rejected(patch: dict) -> None:
    with pytest.raises(PolicyError):
        Policy.from_dict({**_BASE, **patch})


def test_missing_required_fields() -> None:
    for key in ("version", "networks", "limits"):
        doc = dict(_BASE)
        del doc[key]
        with pytest.raises(PolicyError):
            Policy.from_dict(doc)


def test_load_from_file_dict_and_policy(tmp_path) -> None:
    doc = {**_BASE, "limits": [{"network": "*", "asset": "*", "maxPerRequest": "5"}]}
    path = tmp_path / "policy.json"
    path.write_text(json.dumps(doc))
    from_file = Policy.load(str(path))
    from_dict = Policy.load(doc)
    assert from_file == from_dict
    assert Policy.load(from_file) is from_file
    assert from_file.schemes == ("exact",)
    assert from_file.to_dict() == doc


def test_invalid_json_file(tmp_path) -> None:
    path = tmp_path / "policy.json"
    path.write_text("{not json")
    with pytest.raises(PolicyError):
        Policy.from_file(path)


# --- rule matching -------------------------------------------------------------------


def test_network_wildcards() -> None:
    policy = Policy.from_dict(
        {
            "version": 1,
            "networks": ["eip155:1", "eip155:8453", "solana:abc"],
            "limits": [
                {"network": "eip155:*", "asset": "*", "maxPerRequest": "10"},
                {"network": "*", "asset": "*", "maxPerRequest": "20"},
            ],
        }
    )
    assert policy.find_rule("eip155:8453", "0xA").max_per_request == 10  # type: ignore[union-attr]
    assert policy.find_rule("solana:abc", "Mint").max_per_request == 20  # type: ignore[union-attr]
    # "eip155:*" must not match a namespace that merely starts with "eip155"
    assert policy.find_rule("eip1550:1", "x").max_per_request == 20  # type: ignore[union-attr]


def test_v1_names_map_to_caip2() -> None:
    req = normalize_requirement(
        {
            "scheme": "exact",
            "network": "solana-devnet",
            "maxAmountRequired": "5",
            "asset": "Mint",
            "payTo": "Dest",
            "maxTimeoutSeconds": 60,
        },
        1,
    )
    assert req is not None and req.network == "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
    # a v2 entry must use "amount", a v1 entry "maxAmountRequired"
    v1_shaped = {
        "scheme": "exact",
        "network": "eip155:1",
        "maxAmountRequired": "5",
        "asset": "a",
        "payTo": "b",
    }
    assert normalize_requirement({**v1_shaped, "maxTimeoutSeconds": 60}, 2) is None


_ANY = {
    "version": 1,
    "networks": ["eip155:1"],
    "limits": [{"network": "*", "asset": "*", "maxPerRequest": "9"}],
}
_REQ = {
    "scheme": "exact",
    "network": "eip155:1",
    "amount": "1",
    "asset": "0xa",
    "payTo": "0xb",
    "maxTimeoutSeconds": 60,
}


@pytest.mark.parametrize("missing", ["scheme", "network", "asset", "payTo", "amount", "maxTimeoutSeconds"])
def test_step0_missing_or_empty(missing: str) -> None:
    policy = Policy.from_dict(_ANY)
    assert policy.decide(_REQ).reason == "within-policy"
    req = {k: v for k, v in _REQ.items() if k != missing}
    assert policy.decide(req).reason == "invalid-requirement"
    assert policy.decide({**_REQ, missing: ""}).reason == "invalid-requirement"


@pytest.mark.parametrize("timeout", [0, -1, 1.5, "60", True, None])
def test_step0_max_timeout_must_be_a_positive_integer(timeout: object) -> None:
    assert (
        Policy.from_dict(_ANY).decide({**_REQ, "maxTimeoutSeconds": timeout}).reason == "invalid-requirement"
    )


@pytest.mark.parametrize(
    "extra,reason",
    [
        ({"assetTransferMethod": "permit2"}, "unsupported"),
        ({"assetTransferMethod": "erc7710"}, "unsupported"),
        ({"assetTransferMethod": None}, "within-policy"),  # JSON null counts as absent
        ({"assetTransferMethod": "eip3009"}, "within-policy"),
        ({"paymentFlow": "layaway"}, "unsupported"),
        ({"paymentFlow": None}, "within-policy"),  # JSON null counts as absent
        ({"paymentFlow": "authorization"}, "within-policy"),
        ({"paymentFlow": "upfront"}, "within-policy"),
        ({"paymentFlow": "escrow"}, "within-policy"),
        ('{"assetTransferMethod": "permit2"}', "unsupported"),  # v1 servers may send a JSON string
        ({}, "within-policy"),
    ],
)
def test_step1a_transfer_method_and_payment_flow(extra: object, reason: str) -> None:
    d = Policy.from_dict(_ANY).decide({**_REQ, "extra": extra})
    assert d.reason == reason
    assert (d.detail is not None) == (reason == "unsupported")


def test_step1a_comes_after_scheme_and_before_network() -> None:
    policy = Policy.from_dict(_ANY)
    permit2 = {"extra": {"assetTransferMethod": "permit2"}}
    assert policy.decide({**_REQ, **permit2, "scheme": "upto"}).reason == "scheme-not-allowed"
    assert policy.decide({**_REQ, **permit2, "network": "eip155:2"}).reason == "unsupported"


@pytest.mark.parametrize(
    "splits,reason",
    [
        ([{"payTo": "0xB", "amount": "1"}], "within-policy"),  # EVM: case-insensitive
        ([{"payTo": "0xb"}, {"payTo": "0xc"}], "payto-not-allowed"),
        ([{"amount": "1"}], "payto-not-allowed"),  # unreadable recipient is never allowlisted
        ("0xb", "payto-not-allowed"),
        ([], "within-policy"),
        (None, "within-policy"),  # JSON null counts as absent
    ],
)
def test_step3_split_recipients(splits: object, reason: str) -> None:
    policy = Policy.from_dict({**_ANY, "payTo": ["0xb"]})
    assert policy.decide({**_REQ, "extra": {"splits": splits}}).reason == reason
    # without an allowlist, splits are not checked
    assert Policy.from_dict(_ANY).decide({**_REQ, "extra": {"splits": splits}}).reason == "within-policy"


@pytest.mark.parametrize(
    "origin,allow_http,insecure",
    [
        ("https://api.example.com", False, False),
        ("http://api.example.com", False, True),
        ("http://api.example.com:8080", True, False),
        ("http://localhost:3000", False, False),
        ("http://127.0.0.1:8080", False, False),
        ("http://[::1]:8080", False, False),
        ("http://LOCALHOST", False, False),
        ("http://127.0.0.2", False, True),  # spec lists localhost, 127.0.0.1 and ::1 only
    ],
)
def test_insecure_origin(origin: str, allow_http: bool, insecure: bool) -> None:
    policy = Policy.from_dict({**_ANY, "allowHttp": allow_http})
    assert is_insecure_origin(origin, policy) is insecure
    ds = evaluate(policy, [_REQ, {"scheme": "exact"}], 2, origin=origin)
    expected = ["insecure-origin"] * 2 if insecure else ["within-policy", "invalid-requirement"]
    assert [d.reason for d in ds] == expected


def test_max_per_day_counts_spent_today() -> None:
    policy = Policy.from_dict(
        {
            "version": 1,
            "networks": ["eip155:1"],
            "limits": [{"network": "*", "asset": "*", "maxPerRequest": "10", "maxPerDay": "25"}],
        }
    )
    req = {**_REQ, "amount": "10"}
    assert policy.decide(req, State(spent_today=15)).decision == "allow"
    assert policy.decide(req, State(spent_today=16)).reason == "over-daily"


# --- selection (spec 3.2) --------------------------------------------------------------

_SEL_POLICY = Policy.from_dict(
    {
        "version": 1,
        "networks": ["eip155:1", "eip155:2"],
        "limits": [{"network": "*", "asset": "*", "maxPerRequest": "100", "askAbove": "50"}],
    }
)


def _r(network: str, amount: str) -> dict:
    return {**_REQ, "network": network, "amount": amount}


def test_choose_first_allow_in_server_order() -> None:
    ds = evaluate(
        _SEL_POLICY, [_r("eip155:9", "1"), _r("eip155:1", "60"), _r("eip155:2", "10"), _r("eip155:1", "20")]
    )
    assert [d.reason for d in ds] == [
        "network-not-allowed",
        "needs-approval",
        "within-policy",
        "within-policy",
    ]
    assert choose(ds) == Choice("pay", 2)


def test_choose_first_ask_when_nothing_allowed() -> None:
    ds = evaluate(_SEL_POLICY, [_r("eip155:1", "500"), _r("eip155:1", "70"), _r("eip155:2", "60")])
    assert choose(ds) == Choice("ask", 1)


def test_choose_deny_when_nothing_payable() -> None:
    ds = evaluate(_SEL_POLICY, [_r("eip155:1", "500"), {"scheme": "exact"}])
    assert choose(ds) == Choice("deny", None)
    assert choose([]) == Choice("deny", None)


def test_evaluate_uses_state_per_network_and_asset() -> None:
    policy = Policy.from_dict(
        {
            "version": 1,
            "networks": ["eip155:1", "eip155:2"],
            "limits": [{"network": "*", "asset": "*", "maxPerRequest": "10", "maxPerDay": "10"}],
        }
    )
    spent = {("eip155:1", "0xa"): State(spent_today=5)}
    ds = evaluate(
        policy, [_r("eip155:1", "10"), _r("eip155:2", "10")], 2, lambda n, a: spent.get((n, a), State())
    )
    assert [d.reason for d in ds] == ["over-daily", "within-policy"]
    assert isinstance(ds[0], Decision)
