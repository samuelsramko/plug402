# plug402-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude Code, Cursor or any MCP client pay [x402](https://github.com/x402-foundation/x402) `402 Payment Required` APIs from a wallet you configure, under the **plug402 spend policy**, and **asks a person** before any payment above a threshold.

It is the TypeScript [`plug402`](../ts/) package (`wrapFetch`, the policy, the receipts) behind three MCP tools, on the official MCP TypeScript SDK ([`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server) v2), over stdio.

> Status: v0.1, in development, not published to npm yet. **Testnets by default.**

## Tools

| Tool | Input | What it does |
|---|---|---|
| `pay_fetch` | `url` (string, required), `method` (`GET` default, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`), `headers` (object of strings), `body` (string, not with `GET`/`HEAD`) | Makes one HTTP request to an allowlisted origin. If it answers `402` with x402 terms, the plug402 policy decides; the wallet signs only if the policy (or a person) allows it; the request is retried once with the payment. Returns the status, the body (capped, text only) and the receipt. |
| `spend_status` | none | The policy in force: networks, origins, maximum per request, daily budget and what is left of it today (UTC), the approval threshold, the rate limit, the wallet addresses, recent payments. |
| `receipts` | `limit` (1 to 100, default 20) | Recent receipts, newest first, in the [spec's receipt format](../spec/README.md#4-receipts): origin only, never URLs. A receipt records the policy hash (`policyHash`) and the limit rule that decided it (`rule`, `limits[i]`); receipts written by plug402 0.1 have neither. |

The tool descriptions tell the model that payments are limited and that a person may be asked. `pay_fetch` is annotated `readOnlyHint: false, destructiveHint: true`, a hint clients can use to ask before running it.

## How a payment is decided

1. **The URL.** Its origin (scheme, host, port) must be on the server's allowlist, exactly. Anything else is refused before a byte is sent, including `localhost` and private addresses, unless you list them. An allowlisted host name that resolves to a loopback, private, link-local or similar address is refused too, unless `allowPrivateNetwork` is set. Redirects are never followed: a `3xx` comes back with its `Location`.
2. **The policy.** A `402` is decided by the plug402 policy ([spec section 3](../spec/README.md#3-spend-policy)): default deny, `maxPerRequest`, `maxPerDay` (per UTC day, from the receipts file), `maxPaymentsPerMinute`, allowed `networks`, assets and `payTo` recipients, and `askAbove`. Nothing is signed before the policy allows the payment, and a request is paid at most once.
3. **A person, above `askAbove`.** The server asks through MCP elicitation, a form with the amount, recipient, network, asset and URL (without the query) and a "Pay this amount" checkbox. Only an accepted form with the box ticked pays; decline, dismiss or an unticked box refuse. The approval covers exactly those terms and that request, once: if the server's terms change in between, it is refused. If the client does not support elicitation, the payment is refused with the reason and how a person can raise the limit.

Under the hood the approval question is a multi-round-trip `input_required` result (MCP revision 2026-07-28). On a 2025-era connection the SDK sends a classic `elicitation/create` request instead. Either way the server repeats the unpaid request once after the answer, and decides again with the current budget.

## Safety

- **Testnets by default.** The server refuses to start if the policy names a network that is not a known testnet (Base Sepolia, Ethereum Sepolia, Arbitrum Sepolia, OP Sepolia, Polygon Amoy, Avalanche Fuji, Solana devnet and testnet), unless you set `allowMainnet: true` (or `PLUG402_ALLOW_MAINNET=1`). **That switch lets the agent spend real money**, within the policy.
- **The private key** comes only from an environment variable or a file named by one, never from the config file. It is never returned in a tool result, an error, a log line or a receipt; every text the server returns or logs also passes a redaction filter. The variables are removed from the process environment once read.
- **Default deny** everywhere: no origin, network, asset or limit means no request or no payment.
- **Receipts are minimal**: origin only, never the URL, query, headers, body, signature or payload. Logs (stderr) carry the origin and the amount only.
- **Keep the agent away from the controls.** Put the key file and the policy outside every project the agent works in, `chmod 600` the key file, and deny the agent's own file tools access to them (in Claude Code, `permissions.deny` rules such as `Read(~/.plug402/**)` and `Edit(~/.plug402/**)`). The policy is read once at start; changes need a restart of the server. Use a dedicated wallet with a small balance.

## Install (from source, until it is on npm)

```sh
git clone https://github.com/samuelsramko/plug402
cd plug402/ts && npm ci --ignore-scripts && npm run build
cd ../mcp && npm ci --ignore-scripts && npm run build
# the server: node /absolute/path/to/plug402/mcp/dist/cli.js
```

Node.js 20.18 or later. No install scripts.

## Configure

Three files, outside your projects (for example in `~/.plug402/`):

`policy.json`, the [shared plug402 policy](../spec/README.md#3-spend-policy):

```json
{
  "version": 1,
  "networks": ["eip155:84532"],
  "limits": [
    { "network": "eip155:84532", "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "maxPerRequest": "100000", "maxPerDay": "1000000", "askAbove": "10000" }
  ],
  "maxPaymentsPerMinute": 10
}
```

That is at most 0.10 USDC a request and 1 USDC a day on Base Sepolia; a person is asked above 0.01 USDC.

`config.json` (paths are relative to this file):

```json
{
  "policy": "policy.json",
  "origins": ["https://api.example.com"]
}
```

`evm.key`: the private key, hex (with or without `0x`), `chmod 600`. For Solana, a 64-byte secret key in base58 or as the JSON byte array `solana-keygen` writes.

| Config file | Environment variable | Default | |
|---|---|---|---|
| (`--config <path>`) | `PLUG402_MCP_CONFIG` | none | The config file. |
| `policy` | `PLUG402_POLICY` | required | A policy file path (or, in the config file, the policy object). |
| `origins` | `PLUG402_ORIGINS` (comma-separated) | required | The only origins the server may call. Exact `scheme://host[:port]`. |
| `allowMainnet` | `PLUG402_ALLOW_MAINNET=1` | `false` | Allow policy networks that are not known testnets. **Real money.** |
| `allowPrivateNetwork` | | `false` | Allow allowlisted host names that resolve to loopback, private or link-local addresses. |
| `receipts` | `PLUG402_RECEIPTS` | `~/.plug402/receipts.jsonl` | The receipts file, which also carries the daily budget across restarts. `"memory"` keeps receipts in memory (budgets then reset on every restart). |
| `maxResponseBytes` | | `65536` | Response bodies are cut here. |
| `requestTimeoutMs` | | `30000` | Per HTTP request. |
| `solanaRpcUrl` | `PLUG402_SOLANA_RPC_URL` | the SDK's public RPC | Solana RPC for mint lookups and the blockhash. |
| (never) | `PLUG402_EVM_PRIVATE_KEY_FILE` or `PLUG402_EVM_PRIVATE_KEY` | | EVM key, hex. Prefer the file: an environment value ends up in the client's MCP config file. |
| (never) | `PLUG402_SOLANA_SECRET_KEY_FILE` or `PLUG402_SOLANA_SECRET_KEY` | | Solana secret key. |

The environment wins over the config file. At least one key is required.

## Claude Code

```sh
claude mcp add --scope user \
  --env PLUG402_EVM_PRIVATE_KEY_FILE="$HOME/.plug402/evm.key" \
  --transport stdio plug402 \
  -- node /absolute/path/to/plug402/mcp/dist/cli.js --config "$HOME/.plug402/config.json"
```

(`--transport stdio` sits between `--env` and the name on purpose: `claude mcp add` would read a name right after `--env` as another `KEY=value` pair.) Check it with `claude mcp list` or `/mcp`.

Claude Code supports MCP elicitation in interactive sessions: a payment above `askAbove` opens a dialog in the terminal, which you fill in and accept, or decline. In `claude -p` (headless) runs there is no one to ask, so those payments are refused or cancelled; only payments within the policy go through. Leave `pay_fetch` out of your allow rules so Claude Code also asks before each call; `spend_status` and `receipts` are read-only. Do not set an [`Elicitation` hook](https://code.claude.com/docs/en/hooks#elicitation) that answers this server automatically: it would approve payments without you.

## Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "plug402": {
      "command": "node",
      "args": ["/absolute/path/to/plug402/mcp/dist/cli.js", "--config", "/absolute/path/to/.plug402/config.json"],
      "env": { "PLUG402_EVM_PRIVATE_KEY_FILE": "/absolute/path/to/.plug402/evm.key" }
    }
  }
}
```

Cursor supports MCP elicitation (since 1.5). If a client shows no dialog, an approval left unanswered expires after 10 minutes and nothing is paid.

## Limits (v0.1)

- One request per call, at most one payment per request; no streaming.
- The private-address check runs before the request; the HTTP client resolves the name again when it connects, so a DNS answer that changes in between (DNS rebinding) is not caught. The exact origin allowlist is the main control.
- Origins are exact; there are no wildcards.
- Approvals live in the server process, for 10 minutes, one use each.
- The receipts file is shared safely within one server process. Two clients running two servers on the same file do not coordinate their writes (see the TypeScript package's `JsonlLedger`).
- This server pays x402 over HTTP. x402's own MCP transport (MCP tools that charge per call) is out of scope, as in the [spec](../spec/README.md#1-scope-of-v01).
- Response bodies that are not text (`image/*`, `application/octet-stream`, ...) are not returned, only their size.

## Development

```sh
(cd ../ts && npm ci --ignore-scripts && npm run build)   # mcp depends on ../ts
npm ci --ignore-scripts
npm test             # build + offline tests: an in-process mock x402 server, fake DNS, both MCP protocol eras, the CLI over stdio
npm run typecheck
PLUG402_E2E=1 npm run test:e2e   # Base Sepolia through the CLI; key and URL in a git-ignored .env (see ../ts/.env.example), server in ../e2e/server
```

## License

Apache-2.0
