// Offline helpers shared by the tests and scripts/gen-vectors.mjs:
// a mock Solana JSON-RPC endpoint and a global fetch guard that blocks the network.

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const MOCK_RPC_URL = "http://solana-rpc.mock.invalid";

/** SPL Token mint account data (82 bytes): no authorities, supply 0, initialized. */
export function mintAccountData(decimals) {
  const data = new Uint8Array(82);
  data[44] = decimals; // decimals
  data[45] = 1; // is_initialized
  return data;
}

/**
 * A mock Solana RPC: getAccountInfo for known mints, getLatestBlockhash.
 * Records every call. Answers like a real node (JSON-RPC 2.0).
 */
export function createSolanaRpcMock({ mints, blockhash, lastValidBlockHeight = 1000 }) {
  const calls = [];
  function result(method, params) {
    if (method === "getLatestBlockhash") {
      return { context: { slot: 1 }, value: { blockhash, lastValidBlockHeight } };
    }
    if (method === "getAccountInfo") {
      const mint = mints[params[0]];
      if (!mint) return { context: { slot: 1 }, value: null };
      return {
        context: { slot: 1 },
        value: {
          data: [Buffer.from(mintAccountData(mint.decimals)).toString("base64"), "base64"],
          executable: false,
          lamports: 1461600,
          owner: mint.owner ?? TOKEN_PROGRAM,
          rentEpoch: 0,
          space: 82,
        },
      };
    }
    throw new Error(`mock RPC: unexpected method ${method}`);
  }
  return {
    calls,
    async handle(request) {
      const body = JSON.parse(await request.text());
      calls.push(body.method);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: result(body.method, body.params) });
    },
  };
}

/**
 * Replaces globalThis.fetch: requests to `routes[origin]` go to that handler,
 * anything else throws, so a test can never reach the network. Returns restore().
 */
export function blockNetwork(routes = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const origin = new URL(request.url).origin;
    const handler = routes[origin];
    if (!handler) throw new Error(`network access blocked in tests: ${origin}`);
    return handler(request);
  };
  return () => {
    globalThis.fetch = original;
  };
}

/**
 * Replaces crypto.getRandomValues so that requests for `n` bytes return the
 * queued fixed bytes of that length. Any other request throws. Returns restore().
 */
export function fixRandomness(byLength) {
  const c = globalThis.crypto;
  const original = c.getRandomValues;
  c.getRandomValues = array => {
    const bytes = byLength[array.length];
    if (!bytes) throw new Error(`unexpected randomness request of ${array.length} bytes`);
    array.set(bytes);
    return array;
  };
  return () => {
    c.getRandomValues = original;
  };
}

/** Replaces Date.now with a fixed time in seconds. Returns restore(). */
export function fixClock(unixSeconds) {
  const original = Date.now;
  Date.now = () => unixSeconds * 1000;
  return () => {
    Date.now = original;
  };
}

export const hex = bytes => `0x${Buffer.from(bytes).toString("hex")}`;
export const b64 = bytes => Buffer.from(bytes).toString("base64");
export const range = (start, n) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
