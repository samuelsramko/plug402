//! Network identifiers: CAIP-2 ids (v2) and the v1 names plug402 supports (spec §2).

/// Base mainnet.
pub const BASE: &str = "eip155:8453";
/// Base Sepolia (testnet).
pub const BASE_SEPOLIA: &str = "eip155:84532";
/// Solana mainnet.
pub const SOLANA_MAINNET: &str = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/// Solana devnet.
pub const SOLANA_DEVNET: &str = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

/// Maps a v1 network name to its CAIP-2 id. Only the four names in spec §2 are
/// supported in v0.1; any other name returns `None` and is denied with
/// `network-not-allowed`.
pub fn v1_to_caip2(name: &str) -> Option<&'static str> {
    match name {
        "base" => Some(BASE),
        "base-sepolia" => Some(BASE_SEPOLIA),
        "solana" => Some(SOLANA_MAINNET),
        "solana-devnet" => Some(SOLANA_DEVNET),
        _ => None,
    }
}

/// The CAIP-2 namespace (`eip155`, `solana`, ...) of a network id.
pub fn namespace(network: &str) -> Option<&str> {
    network.split_once(':').map(|(ns, _)| ns)
}

/// Whether `network` is an EVM (`eip155:*`) network.
pub fn is_evm(network: &str) -> bool {
    namespace(network) == Some("eip155")
}

/// Whether `network` is a Solana (`solana:*`) network.
pub fn is_solana(network: &str) -> bool {
    namespace(network) == Some("solana")
}

/// The EVM chain id of an `eip155:<id>` network.
pub fn evm_chain_id(network: &str) -> Option<u64> {
    let reference = network.strip_prefix("eip155:")?;
    if reference.is_empty() || !reference.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    reference.parse().ok()
}

/// Compares two addresses on `network`: EVM addresses case-insensitively,
/// everything else (Solana base58) exactly (spec §3).
pub fn same_address(network: &str, a: &str, b: &str) -> bool {
    if is_evm(network) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_names() {
        assert_eq!(v1_to_caip2("base-sepolia"), Some(BASE_SEPOLIA));
        assert_eq!(v1_to_caip2("solana-devnet"), Some(SOLANA_DEVNET));
        assert_eq!(v1_to_caip2("polygon-amoy"), None);
        assert_eq!(v1_to_caip2("eip155:84532"), None);
    }

    #[test]
    fn chain_ids() {
        assert_eq!(evm_chain_id("eip155:84532"), Some(84532));
        assert_eq!(evm_chain_id("eip155:"), None);
        assert_eq!(evm_chain_id("eip155:+1"), None);
        assert_eq!(evm_chain_id("solana:abc"), None);
    }

    #[test]
    fn address_comparison() {
        assert!(same_address("eip155:1", "0xAbC", "0xabc"));
        assert!(!same_address("solana:x", "AbC", "abc"));
    }
}
