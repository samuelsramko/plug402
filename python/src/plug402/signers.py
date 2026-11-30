"""Turn the keys a developer already has into official x402 client signers.

``from_local_account`` needs ``plug402[evm]`` (eth-account, via ``x402[evm]``);
``from_solders_keypair`` needs ``plug402[svm]`` (solders, via ``x402[svm]``).
Every add-on also accepts a ``LocalAccount`` or a ``Keypair`` directly.
"""

from __future__ import annotations

from typing import Any

__all__ = ["from_local_account", "from_solders_keypair"]


def from_local_account(account: Any) -> Any:
    """Wrap an eth-account ``LocalAccount`` in the official ``EthAccountSigner``.

    The key stays inside the account object; plug402 never reads or stores it.
    """
    from eth_account.signers.base import BaseAccount
    from x402.mechanisms.evm.signers import EthAccountSigner

    if not isinstance(account, BaseAccount):
        raise TypeError("from_local_account expects an eth-account LocalAccount")
    return EthAccountSigner(account)  # type: ignore[arg-type]


def from_solders_keypair(keypair: Any) -> Any:
    """Wrap a solders ``Keypair`` in the official ``KeypairSigner``."""
    from solders.keypair import Keypair
    from x402.mechanisms.svm.signers import KeypairSigner

    if not isinstance(keypair, Keypair):
        raise TypeError("from_solders_keypair expects a solders Keypair")
    return KeypairSigner(keypair)
