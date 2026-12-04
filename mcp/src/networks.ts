/**
 * Networks and assets the server knows by name: which networks are testnets
 * (everything else counts as mainnet) and how to show USDC amounts.
 */

/**
 * CAIP-2 ids of public testnets. A policy may name only these unless the
 * configuration sets `allowMainnet: true`. A network missing from this list
 * is treated as mainnet, on purpose: the safe default for an unknown chain.
 */
export const TESTNETS: Readonly<Record<string, string>> = Object.freeze({
  "eip155:84532": "Base Sepolia",
  "eip155:11155111": "Ethereum Sepolia",
  "eip155:421614": "Arbitrum Sepolia",
  "eip155:11155420": "OP Sepolia",
  "eip155:80002": "Polygon Amoy",
  "eip155:43113": "Avalanche Fuji",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "Solana devnet",
  "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z": "Solana testnet",
});

const MAINNETS: Readonly<Record<string, string>> = Object.freeze({
  "eip155:8453": "Base",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "Solana",
});

/** True for a CAIP-2 id on the testnet list. */
export function isTestnet(network: string): boolean {
  return Object.prototype.hasOwnProperty.call(TESTNETS, network);
}

/** "Base Sepolia (eip155:84532, testnet)", or the bare id for an unknown network. */
export function describeNetwork(network: string): string {
  if (isTestnet(network)) return `${TESTNETS[network]} (${network}, testnet)`;
  const name = MAINNETS[network];
  return name ? `${name} (${network}, MAINNET)` : `${network} (not a known testnet)`;
}

/** USDC on the networks of the spec's well-known asset table (spec/README.md section 2), 6 decimals. */
const KNOWN_ASSETS: ReadonlyArray<{ network: string; asset: string; symbol: string; decimals: number }> = [
  { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 },
  { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC", decimals: 6 },
  { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 },
  { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", symbol: "USDC", decimals: 6 },
];

function knownAsset(network: string, asset: string) {
  return KNOWN_ASSETS.find(
    k =>
      k.network === network &&
      (network.startsWith("eip155:") ? k.asset.toLowerCase() === asset.toLowerCase() : k.asset === asset),
  );
}

/** The asset's symbol when it is a well-known one (USDC), else undefined. */
export function assetSymbol(network: string, asset: string): string | undefined {
  return knownAsset(network, asset)?.symbol;
}

/** Atomic units to a decimal string: (75000n, 6) -> "0.075". */
export function formatUnits(amount: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = amount / base;
  const fraction = (amount % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * "0.075 USDC" for a well-known asset, else "75000 atomic units". Amounts are
 * decimal strings of atomic units, as in the policy and receipts.
 */
export function displayAmount(network: string, asset: string, amount: string | bigint): string {
  const value = typeof amount === "bigint" ? amount : BigInt(amount);
  const known = knownAsset(network, asset);
  return known ? `${formatUnits(value, known.decimals)} ${known.symbol}` : `${value} atomic units`;
}
