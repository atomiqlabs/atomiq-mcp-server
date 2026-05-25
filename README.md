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

## Security

This server **never handles private keys**. When a swap requires signing, the tool returns transaction details for the user to sign externally.
