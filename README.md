# @atomiqlabs/mcp-server

MCP server for [Atomiq](https://atomiq.exchange) cross-chain swaps. Enables AI agents to execute trustless swaps between Bitcoin/Lightning Network and smart chains (Solana, Starknet, EVM).

## Quick Start

Add to your MCP client configuration:

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "atomiq": {
      "command": "npx",
      "args": ["-y", "@atomiqlabs/mcp-server"],
      "env": {
        "BITCOIN_NETWORK": "MAINNET",
        "STARKNET_RPC": "https://starknet-mainnet.public.blastapi.io",
        "SOLANA_RPC": "https://api.mainnet-beta.solana.com"
      }
    }
  }
}
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BITCOIN_NETWORK` | No | `MAINNET` (default), `TESTNET3`, or `TESTNET4` |
| `STORAGE_DIR` | No | Path for swap state databases (default: `~/.atomiq/storage`) |
| `STARKNET_RPC` | No | Starknet RPC URL (omit to disable) |
| `SOLANA_RPC` | No | Solana RPC URL (omit to disable) |
| `BOTANIX_RPC` | No | Botanix RPC URL (omit to disable) |
| `CITREA_RPC` | No | Citrea RPC URL (omit to disable) |
| `ALPEN_RPC` | No | Alpen RPC URL (omit to disable) |
| `GOAT_RPC` | No | Goat RPC URL (omit to disable) |
| `SWAP_SYNC_INTERVAL` | No | Sync interval in seconds (default: 300) |
| `LP_RELOAD_INTERVAL` | No | LP reload interval in seconds (default: 300) |

Enable chains by providing their RPC URL. Omit the variable to disable a chain.

## How it works

The server is a thin, self-describing adapter over the Atomiq SDK. Three design choices define it:

**Embed the SDK, don't proxy a REST API.** The server instantiates the SDK's `SwapperApi` in-process and calls `endpoint.callbackRaw()` directly — it never makes HTTP calls to a hosted endpoint. It talks straight to chain RPCs and Atomiq liquidity providers, which is why it needs RPC URLs but no API key. The dockerized Atomiq REST API and this MCP server are siblings built on the same `SwapperApi` class, not layered on each other.

**Tools are generated, not hand-written.** At startup the server iterates `api.endpoints` and registers one MCP tool per SDK endpoint, converting each endpoint's `inputSchema` into a Zod schema. The descriptions an agent reads are authored once, in the SDK itself — so adding an endpoint upstream makes a documented MCP tool appear automatically, and the tool surface always tracks the SDK.

**Two channels of guidance, separated by context cost.** Short, always-on orientation (the swap lifecycle and the one hard rule) ships in the MCP `initialize` handshake as the server `instructions`, so the model has it before the first call. A long reference is exposed as a resource at `atomiq://docs/swap-guide` and pulled only on demand — the detailed manual costs zero context until an agent actually needs it.

For a line-by-line code walkthrough, see [HOW-IT-WORKS.md](./HOW-IT-WORKS.md).

## The swap lifecycle

A swap is a long-running, stateful process (typically 1–10 minutes), so the server is poll-driven rather than blocking. The agent drives it as a state machine:

1. `getSupportedTokens` / `getSwapCounterTokens` — discover tradable pairs.
2. `getSwapLimits` — check min/max for the pair.
3. `createSwap` — open the swap; returns a `swapId`.
4. Poll `getSwapStatus(swapId)` — it returns the **next required action** rather than making the agent infer it:

   | Action | What the agent must do |
   |--------|------------------------|
   | `SignPSBT` | Have the user sign a Bitcoin PSBT |
   | `SignSmartChainTransaction` | Have the user sign a Solana / Starknet / EVM transaction |
   | `SendToAddress` | Send funds to a BTC address or pay a Lightning invoice |
   | `Wait` | Still processing — poll again in 30–60s |

5. After the payload is signed externally, call `submitTransaction` with the signed data.
6. Keep polling until `isFinished` (terminal flags: `isSuccess` / `isFailed` / `isExpired`).

## Available Tools

The server exposes these tools to AI agents:

- **getSupportedTokens** — List available tokens
- **getSwapCounterTokens** — Find valid trading pairs
- **getSwapLimits** — Check min/max amounts
- **parseAddress** — Validate addresses and invoices
- **getSpendableBalance** — Query wallet balances
- **createSwap** — Initiate a cross-chain swap
- **getSwapStatus** — Poll swap progress and next action
- **submitTransaction** — Submit signed transactions
- **listSwaps** — List all swaps
- **listPendingSwaps** — List swaps needing action
- **settleWithLnurl** — Settle via LNURL

It also serves one resource: **swap-guide** (`atomiq://docs/swap-guide`) — a deep reference covering every action type's fields, terminal-state flags, swap-step states, the `ApiAmount` / `ApiToken` shapes, and Lightning specifics.

## Signing model (non-custodial)

This server **never handles private keys.** When a swap requires a signature, the tool returns the transaction details (a PSBT, or an unsigned chain transaction) for the user to sign externally; the signed result is posted back via `submitTransaction`. Keys never flow through the model or the server.

> A practical consequence: driving a swap fully autonomously needs a wallet that can sign an *arbitrary, externally-provided* payload (the PSBT or unsigned tx Atomiq hands back), with the key kept out of the model context. That agent-wallet layer is still maturing — most current wallet tooling only signs transactions it constructs itself. See [HOW-IT-WORKS.md](./HOW-IT-WORKS.md) for the full picture.
