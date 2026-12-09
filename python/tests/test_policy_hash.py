"""The policy hash (spec 4.1) against spec/vectors/policy-hash.json."""

from __future__ import annotations

import hashlib
import json
from typing import Any

import pytest

from conftest import VECTORS_DIR
from plug402 import LimitRule, Policy, PolicyError, canonical_json

_VECTORS = json.loads((VECTORS_DIR / "policy-hash.json").read_text(encoding="utf-8"))


def _drop_nulls(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _drop_nulls(v) for k, v in value.items() if v is not None}
    if isinstance(value, list):
        return [_drop_nulls(v) for v in value]
    return value


def test_vectors_present() -> None:
    assert len(_VECTORS["policies"]) >= 8 and len(_VECTORS["jcs"]) >= 5 and len(_VECTORS["jcsRejects"]) >= 5


@pytest.mark.parametrize("case", _VECTORS["policies"], ids=[c["name"] for c in _VECTORS["policies"]])
def test_policy_hash_vector(case: dict[str, Any], tmp_path) -> None:
    parsed = json.loads(case["json"])
    assert canonical_json(_drop_nulls(parsed)) == case["canonical"]
    assert "sha256:" + hashlib.sha256(case["canonical"].encode("utf-8")).hexdigest() == case["policyHash"]
    # Through every loader: JSON text, an object, a file.
    assert Policy.from_json(case["json"]).policy_hash == case["policyHash"]
    assert Policy.from_dict(parsed).policy_hash == case["policyHash"]
    path = tmp_path / "policy.json"
    path.write_text(case["json"], encoding="utf-8")
    assert Policy.from_file(path).policy_hash == case["policyHash"]
    assert Policy.load(str(path)).policy_hash == case["policyHash"]


@pytest.mark.parametrize("case", _VECTORS["jcs"], ids=[c["name"] for c in _VECTORS["jcs"]])
def test_jcs_vector(case: dict[str, Any]) -> None:
    assert canonical_json(json.loads(case["json"])) == case["canonical"]


@pytest.mark.parametrize("case", _VECTORS["jcsRejects"], ids=[c["name"] for c in _VECTORS["jcsRejects"]])
def test_jcs_rejects(case: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        canonical_json(json.loads(case["json"]))


def test_a_policy_built_in_code_is_hashed_as_its_document() -> None:
    loaded = Policy.from_json(_VECTORS["policies"][0]["json"])
    built = Policy(
        networks=loaded.networks,
        limits=(LimitRule("eip155:84532", loaded.limits[0].asset, 100000, 1000000, 50000),),
        schemes=("exact",),
        max_payments_per_minute=30,
    )
    # The built policy writes allowHttp: false, which the section 3 document leaves out.
    doc = {**json.loads(_VECTORS["policies"][0]["json"]), "allowHttp": False}
    assert built.policy_hash == Policy.from_dict(doc).policy_hash
    assert built.policy_hash != loaded.policy_hash
    assert built == loaded  # equality ignores the document and its hash


def test_the_hash_follows_the_fields_when_they_no_longer_match_the_document() -> None:
    import dataclasses

    loaded = Policy.from_json(_VECTORS["policies"][0]["json"])
    changed = dataclasses.replace(loaded, max_payments_per_minute=31)
    assert changed.raw == loaded.raw  # replace copies the loaded document along
    assert changed.policy_hash != loaded.policy_hash
    built = Policy(**{f: getattr(changed, f) for f in Policy._fields(loaded.raw)})
    assert changed.policy_hash == built.policy_hash  # hashed as the document its fields describe
    assert dataclasses.replace(loaded).policy_hash == loaded.policy_hash


def test_policies_that_cannot_be_hashed_do_not_load() -> None:
    base = json.loads(_VECTORS["policies"][0]["json"])
    with pytest.raises(PolicyError):
        Policy.from_dict({**base, "maxPaymentsPerMinute": 2**53})
    with pytest.raises(PolicyError):
        Policy.from_dict({**base, "networks": ["eip155:1" + chr(0xD800)]})
