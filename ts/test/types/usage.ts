// Compile-only checks (npm run typecheck): the README examples type-check
// against the real viem, ethers, Kit and web3.js types. Never executed.
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { Wallet } from "ethers";
import { createClient, createKeyPairSignerFromBytes, type TransactionSigner } from "@solana/kit";
import { Keypair } from "@solana/web3.js";
import {
  JsonlLedger,
  PaymentDenied,
  wrapFetch,
  type ApprovalRequest,
  type PaidFetch,
  type Policy,
  type Receipt,
} from "../../src/index.js";
import { toX402Signer, x402Actions } from "../../src/viem.js";
import { fromEthersSigner } from "../../src/ethers.js";
import { x402 } from "../../src/kit.js";
import { fromWeb3jsKeypair } from "../../src/web3js.js";

declare const policy: Policy;
const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

export async function viemExample(): Promise<Response> {
  const client = createWalletClient({ account: privateKeyToAccount(key), chain: baseSepolia, transport: http() }).extend(
    x402Actions({ policy, approve: (r: ApprovalRequest) => r.amount === "1" }),
  );
  const paid: PaidFetch = client.x402.fetch;
  const receipts = await client.x402.ledger.list();
  receipts satisfies readonly Receipt[];
  void client.account.address; // the viem client keeps its own fields
  return paid("https://api.example.com/paid");
}

export async function viemSigner(): Promise<Response> {
  const pay = wrapFetch(fetch, { signers: { evm: toX402Signer(privateKeyToAccount(key)) }, policy });
  return pay("https://api.example.com/paid");
}

export async function ethersExample(): Promise<Response> {
  const evm = await fromEthersSigner(new Wallet(key));
  const pay = wrapFetch(fetch, { signers: { evm }, policy, ledger: new JsonlLedger("receipts.jsonl") });
  try {
    return await pay("https://api.example.com/paid");
  } catch (error) {
    if (error instanceof PaymentDenied) error.entries satisfies readonly { index: number; reason: string }[];
    throw error;
  }
}

export async function kitExample(secret: Uint8Array): Promise<Response> {
  const payer: TransactionSigner = await createKeyPairSignerFromBytes(secret);
  const client = createClient({ payer }).use(x402({ policy }));
  void client.payer; // Kit client fields survive the plugin
  return client.x402.fetch("https://api.example.com/paid");
}

export async function web3jsExample(secret: Uint8Array): Promise<Response> {
  const svm = await fromWeb3jsKeypair(Keypair.fromSecretKey(secret));
  return wrapFetch(fetch, { signers: { svm }, policy })("https://api.example.com/paid");
}
