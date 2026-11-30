// Public test values and spy signers shared by the tests.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { blockNetwork, createSolanaRpcMock, MOCK_RPC_URL, TOKEN_PROGRAM } from "./offline.mjs";

export const EVM_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // Anvil/Hardhat #0
export const SOLANA_SEED = new Uint8Array(32).fill(1);
export const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const USDC_SOLANA_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
export const PAYTO_EVM = "0x1111111111111111111111111111111111111111";
export const PAYTO_SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
export const FEE_PAYER = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4";
export const URL_PAID = "https://api.example.com/premium-data?token=secret-query-value#frag";
export const NOW_MS = Date.UTC(2026, 10, 30, 12, 0, 0);

const here = dirname(fileURLToPath(import.meta.url));
export function readVectors(file) {
  return JSON.parse(readFileSync(join(here, "..", "..", "..", "spec", "vectors", file), "utf8"));
}

export const POLICY = Object.freeze({
  version: 1,
  networks: ["eip155:84532", SOLANA_DEVNET],
  schemes: ["exact"],
  payTo: null,
  limits: [
    { network: "eip155:84532", asset: USDC_BASE_SEPOLIA, maxPerRequest: "100000", maxPerDay: "1000000", askAbove: "50000" },
    { network: "solana:*", asset: USDC_SOLANA_DEVNET, maxPerRequest: "200000", maxPerDay: "1000000", askAbove: "150000" },
  ],
  maxPaymentsPerMinute: 30,
});

export const evmReq = (amount = "10000", more = {}) => ({
  scheme: "exact",
  network: "eip155:84532",
  amount,
  asset: USDC_BASE_SEPOLIA,
  payTo: PAYTO_EVM,
  maxTimeoutSeconds: 60,
  extra: { name: "USDC", version: "2" },
  ...more,
});

export const solReq = (amount = "10000", more = {}) => ({
  scheme: "exact",
  network: SOLANA_DEVNET,
  amount,
  asset: USDC_SOLANA_DEVNET,
  payTo: PAYTO_SOL,
  maxTimeoutSeconds: 60,
  extra: { feePayer: FEE_PAYER },
  ...more,
});

export const evmReqV1 = (amount = "10000", network = "base-sepolia") => ({
  scheme: "exact",
  network,
  maxAmountRequired: amount,
  resource: "https://api.example.com/premium-data",
  description: "",
  mimeType: "application/json",
  payTo: PAYTO_EVM,
  maxTimeoutSeconds: 60,
  asset: USDC_BASE_SEPOLIA,
  extra: { name: "USDC", version: "2" },
});

export const solReqV1 = (amount = "10000") => ({
  scheme: "exact",
  network: "solana-devnet",
  maxAmountRequired: amount,
  resource: "https://api.example.com/premium-data",
  description: "",
  mimeType: "application/json",
  payTo: PAYTO_SOL,
  maxTimeoutSeconds: 60,
  asset: USDC_SOLANA_DEVNET,
  extra: { feePayer: FEE_PAYER },
});

/** The Anvil #0 viem account, counting signTypedData calls. */
export function spyEvmSigner() {
  const account = privateKeyToAccount(EVM_PRIVATE_KEY);
  const spy = {
    calls: 0,
    address: account.address,
    async signTypedData(args) {
      spy.calls += 1;
      return account.signTypedData(args);
    },
  };
  return spy;
}

/** The seed-0x01 Kit signer, counting signTransactions calls. */
export async function spySvmSigner() {
  const keyPair = await createKeyPairSignerFromPrivateKeyBytes(SOLANA_SEED);
  const spy = {
    calls: 0,
    address: keyPair.address,
    async signTransactions(transactions) {
      spy.calls += 1;
      return keyPair.signTransactions(transactions);
    },
  };
  return spy;
}

/** Blocks the network and serves a mock Solana RPC at MOCK_RPC_URL. Returns { rpc, restore }. */
export function offlineSolana() {
  const rpc = createSolanaRpcMock({
    mints: { [USDC_SOLANA_DEVNET]: { decimals: 6, owner: TOKEN_PROGRAM } },
    blockhash: "USxhdMQhkMoYC52vEK6giwuQeu2F5SWuXeqS3EeyidB",
  });
  const restore = blockNetwork({ [MOCK_RPC_URL]: request => rpc.handle(request) });
  return { rpc, restore };
}

export const SVM_CONFIG = Object.freeze({ rpcUrl: MOCK_RPC_URL });
