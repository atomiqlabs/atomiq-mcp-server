# Atomiq MCP Server — Progress Report

**Generated:** 2026-06-15 · **Repo:** `github.com/atomiqlabs/atomiq-mcp-server` (branch `main`, 6 commits) · **Status:** built and working at the tool layer; the full *agent-driven swap* loop is paused pending wallet-signing infrastructure.

This report reconstructs the work from the repo itself, its git history, the Claude Code session logs under `/Users/marci/dev/Atomiq/`, the sibling vibe-coded wallet experiments, and the 2026-06-08 call transcript with Adam. It is the "push these learnings" write-up agreed on that call: it records what exists, what we were trying to do, how far we got, and where it is blocked, so whoever picks this up next (including us) starts with context.

---

## 1. Executive summary

We built a working MCP server that exposes Atomiq's cross-chain swap engine as tools an AI agent can call. The server boots, registers 11 tools dynamically from the SDK, serves a swap guide resource, and returns live testnet data. That half is done.

The half we could not close is the **agent actually executing a swap end-to-end**. An Atomiq swap requires signing actions (`SignPSBT`, `SignSmartChainTransaction`) on the user's side, and the available third-party wallet MCPs (Solana, Starknet) can only sign transactions they construct themselves, not the external payloads Atomiq hands back. Combined with dead default RPCs, broken npx installs, rate-limited faucets, and private keys that would have to flow through the model, the conclusion on the 2026-06-08 call was: **the agent-wallet infrastructure is not there yet (Starknet especially), wiring it up properly is "a whole project," and it is not worth pushing further right now.** Decision: keep and publish the work with notes, document the requirements an agent wallet would need, and move on.

---

## 2. What the MCP server is (the built artifact)

A single-file (`src/index.ts`, ~306 lines) stdio MCP server that wraps the Atomiq SDK's `SwapperApi`. Tools are not hand-written — they are generated at startup by iterating `api.endpoints` and converting each endpoint's `inputSchema` into a Zod schema (`inputSchemaToZod` / `fieldToZod`). This means the tool surface tracks the SDK automatically.

### Capabilities

| Area | Detail |
|------|--------|
| **Tools (11)** | `getSupportedTokens`, `getSwapCounterTokens`, `getSwapLimits`, `parseAddress`, `getSpendableBalance`, `createSwap`, `getSwapStatus`, `submitTransaction`, `listSwaps`, `listPendingSwaps`, `settleWithLnurl` |
| **Resource** | `swap-guide` at `atomiq://docs/swap-guide` — an action-handling reference (SignPSBT / SignSmartChainTransaction / SendToAddress / Wait), terminal states, ApiAmount/ApiToken shapes, Lightning notes |
| **Chains** | Smart chains enabled by supplying an RPC env var: `STARKNET`, `SOLANA`, and EVM `BOTANIX`, `CITREA`, `ALPEN`, `GOAT`. Bitcoin via `BITCOIN_NETWORK` (`MAINNET` / `TESTNET` / `TESTNET4`) |
| **Storage** | Per-chain SQLite via `@atomiqlabs/storage-sqlite`, default `~/.atomiq/storage` (override `STORAGE_DIR`) |
| **Background work** | Two timers: `api.sync()` and `api.reloadLps()`, default every 300s |
| **Security model** | **Never handles private keys.** Signing actions are returned to the caller; the user signs externally and the result is posted back via `submitTransaction` |

### Architecture

```mermaid
flowchart TB
    subgraph Agent["AI Agent (Claude / MCP client)"]
        LLM["LLM reasoning loop"]
    end

    subgraph MCPServer["atomiq-mcp-server (stdio)"]
        REG["Dynamic tool registration<br/>(iterate api.endpoints)"]
        ZOD["inputSchema to Zod converter"]
        RES["swap-guide resource"]
        TIMERS["Background timers<br/>sync() + reloadLps()"]
        STORE[("SQLite storage<br/>~/.atomiq/storage")]
    end

    subgraph SDK["@atomiqlabs/sdk"]
        API["SwapperApi"]
        SWAPPER["Swapper / SwapperFactory"]
    end

    subgraph External["Atomiq network and chains"]
        LP["Atomiq LP / RFQ + REST API"]
        BTC["Bitcoin / Lightning"]
        CHAINS["Starknet · Solana · EVM RPCs"]
    end

    LLM -->|"tool call"| REG
    REG --> ZOD
    REG -->|"endpoint.callbackRaw(input)"| API
    RES -.->|"docs context"| LLM
    API --> SWAPPER
    SWAPPER --> LP
    SWAPPER --> CHAINS
    LP --> BTC
    TIMERS --> API
    SWAPPER --> STORE
```

---

## 3. What we were trying to do (the goal)

**Goal:** let an AI agent execute trustless Atomiq cross-chain swaps (BTC/Lightning ⇄ Starknet/Solana/EVM) through MCP tool calls, with **private keys never flowing through the LLM** — signing done by a separate wallet tool, not by pasting keys into the model context.

This sat inside a broader strategic thread explored in the sessions:

- **Why an MCP at all, given the skills-vs-MCP debate.** We researched the trend (skills increasingly replace MCPs because they can carry the same code snippets without clogging the agent's context). Conclusion: the MCP still earns its place here because a swap is a *live, stateful, long-running* process (poll-sign-submit over minutes), not a static snippet — that is exactly what an MCP server is good for.
- **Triggered by Cloudflare's agent-readiness checker** on `docs.atomiq.exchange`, which flagged discoverability/agent-readiness gaps. The MCP is one prong of making Atomiq agent-consumable; docs/skills are the other.
- **Design decision baked in — embed the SDK, don't proxy the container.** The starting question was whether to build the MCP *around the dockerized REST API* (`atomiq-api-docker`, over HTTP) or to embed the SDK directly. We chose embedding: the server instantiates the SDK's `SwapperApi` **in-process** and calls `endpoint.callbackRaw()` directly — it never HTTP-calls the docker API. The dockerized REST API and the MCP are therefore **siblings** built on the same `SwapperApi` class, not layered on each other. This is also why "the MCP runs the API, so it needs no API key" — it executes the API layer itself and talks straight to the chain RPCs/LPs, rather than hitting a hosted endpoint.
- **Other decisions:** configure via env vars in `.mcp.json` (no `config.yml`); tool descriptions audited against the SDK's actual `*Output` types so the agent gets accurate tool docs.

### Intended swap lifecycle

```mermaid
sequenceDiagram
    participant A as AI Agent
    participant M as Atomiq MCP
    participant W as Wallet signer (external)
    participant N as Atomiq LP + chains

    A->>M: getSupportedTokens / getSwapLimits
    M-->>A: pairs and min/max
    A->>M: createSwap(src, dst, amount)
    M->>N: request quote / open swap
    M-->>A: swapId
    loop poll until finished
        A->>M: getSwapStatus(swapId)
        M-->>A: next action (SignPSBT / SignSmartChainTx / SendToAddress / Wait)
        alt needs a signature
            A->>W: ask user/wallet to sign payload
            W-->>A: signed tx
            A->>M: submitTransaction(signed)
            M->>N: broadcast
        else SendToAddress
            A->>W: pay BTC address / LN invoice
        else Wait
            A->>A: sleep pollTimeSeconds
        end
    end
    M-->>A: isFinished = true (isSuccess / isFailed / isExpired)
```

---

## 4. How far we got — and where it broke

### Working ✅

- **Server builds and runs.** Boots, registers 11 tools, serves the swap-guide resource. Verified during pickup: returns 5 live testnet tokens from `getSupportedTokens`, and real min/max from `getSwapLimits` (e.g. BTC → STRK).
- **MCP wiring consolidated.** The server is registered in the project's `.mcp.json` (testnet: `BITCOIN_NETWORK=TESTNET`, Starknet Sepolia + Solana devnet RPCs, dedicated `storage-testnet` dir). An old orphaned `~/.claude.json` local-scope entry that "never actually loaded" was removed so there is one source of truth.
- **Tool descriptions audited** against the SDK's real return types and the action/step shapes — the agent-facing docs are grounded, not guessed.

### The blocker ❌ — signing external payloads

To test the agent actually *doing* a swap, we needed wallet MCPs that could sign what Atomiq returns. We researched and installed two, plus Electrum for Bitcoin PSBTs:

| Wallet MCP | Network | What we hit |
|------------|---------|-------------|
| `sendaifun/solana-mcp` | Solana devnet | `npx` route broken (`Cannot find module 'bn.js'` — flat install misses transitive deps). Fixed by a dedicated local install at `~/.local/atomiq-solana-mcp` with a throwaway key. Then the devnet **faucet was rate-limited → wallet at 0 SOL**, so no swap could be funded |
| `@mcpdotdirect/starknet-mcp-server` | Starknet Sepolia | Ships **hardcoded dead Blast-API RPCs and reads zero env vars** — had to vendor and patch a copy at `~/.local/atomiq-starknet-mcp`. No "get my wallet" accessor; the **private key is passed per tool call (it flows through the model)** — the exact thing we were trying to avoid |
| Electrum | Bitcoin | Intended for PSBT signing (the one signing path that was actually viable) |

The architectural gap underneath all of it:

```mermaid
flowchart LR
    SWAP["Atomiq getSwapStatus<br/>returns an EXTERNAL payload<br/>(SignPSBT / SignSmartChainTransaction)"]
    Q{"Can the wallet MCP sign an<br/>arbitrary external transaction?"}
    OK["Loop completes"]
    GAP["BLOCKED:<br/>wallet MCPs only sign txs<br/>they construct themselves<br/>(transfer / swap they build),<br/>not Atomiq's payload"]

    SWAP --> Q
    Q -->|"yes — needed"| OK
    Q -->|"no — reality today"| GAP
```

The Solana and Starknet wallet MCPs are built to construct-and-sign their *own* transfers, not to ingest and sign an unsigned transaction handed to them by another service. That is precisely what the Atomiq swap loop needs, and none of the off-the-shelf options did it. We also surveyed the proper-architecture references — `keep-starknet-strange/starknet-agentic` (session keys, spending limits, time bounds, emergency revocation; cloned at `Atomiq/starknet-agentic`) and `starkclaw` (split-key + remote signer) — and the takeaway was that doing this *right* is a project in itself, and nobody is going to wire up session-key policy infra just to test a swap.

### Parallel "vibe-coded wallet" experiments

Alongside the MCP, two throwaway Next.js wallets were vibe-coded to attack the same goal from the SDK side (keys in the browser, not in the model):

- **`atomiq-vibe-wallet`** — Next.js STRK wallet, keys stored in-browser, using the Atomiq SDK directly to send to BTC on-chain addresses and pay Lightning invoices.
- **`atomiq-strk-wallet`** — Starknet wallet that pays a Lightning invoice by routing STRK through the Atomiq hosted API (Bitcoin testnet3).

These proved the SDK-driven path is workable but confirmed the same headline: standing up the wallet + RPC + signing plumbing is a lot of hassle ("vibing the website to do the swap and set up the wallet is a lot").

---

## 5. Timeline

```mermaid
flowchart LR
    D1["May 25<br/>Build MCP server end-to-end<br/>dynamic tool generation<br/>on SDK 'api' branch"]
    D2["May 29<br/>Add swap-guide resource<br/>audit descriptions vs SDK types<br/>(last commit)"]
    D3["Jun 5 to 8<br/>Pick up, review, consolidate<br/>.mcp.json (testnet)<br/>verify boots + 11 tools"]
    D4["Jun 8<br/>Install wallet MCPs (Sol/Strk)<br/>fix dead Starknet RPC<br/>attempt agent swap"]
    D5["Jun 8 call<br/>Conclude infra not ready<br/>decide: document + pause"]

    D1 --> D2 --> D3 --> D4 --> D5
```

Git history backing this:

- `b5fba32` Initial project setup · `5b4ea50` implement MCP server with dynamic tool generation · `53b05eb` / `b9090cc` add then remove `@scure/bip39` override (Node exports compat) — **all May 25**
- `b12c40e` add swap guide as MCP resource + update SDK dependency · `c76969d` correct swap-guide resource to match actual SDK types — **May 29**
- **Uncommitted (working tree, Jun 8):** `package.json` dependency migration (see below)

---

## 6. Current repository state

| Item | State |
|------|-------|
| Branch | `main`, up to date with `origin/main` |
| Source | `src/index.ts` (single file); `dist/` last built **May 29** (source unchanged since) |
| **Uncommitted change** | `package.json`: `@atomiqlabs/sdk` moved from `github:atomiqlabs/atomiq-sdk#api` → npm **`^8.9.1`** (the published `@next` release that now exposes the `/api` subpath the server imports), and `@atomiqlabs/chain-solana` bumped `^13.4.1` → `^13.5.13`. `node_modules` SDK is now 8.9.1 with the `/api` subpath present. **`dist/` not rebuilt against it yet.** |
| `.mcp.json` (project) | Testnet config, gitignored — Alchemy key not committed |

This uncommitted bump is exactly the "update the Solana library to latest" + "install the SDK at `@next`" step agreed with Adam on the call. It is staged in the working tree but **not committed and `dist/` is not rebuilt**.

---

## 7. Conclusion and next steps

**Verdict:** the MCP server itself is solid and demonstrable at the tool layer. The blocker is entirely outside it — the wallet/agent-signing ecosystem (especially Starknet) can't yet sign Atomiq's external swap payloads without either flowing keys through the model or building real session-key signer infrastructure. That was judged not worth doing right now.

**Agreed direction (2026-06-08 call):**

1. **Publish the learnings, don't bin them.** This report is that artifact — it documents the working state and the requirements an agent wallet must meet (sign an *external* unsigned tx; keep the key out of the model; sane testnet RPC + funding). ← *you are here*
2. **Pause the agent-driven-swap vibe-coding.** Revisit when wallet MCPs / agent-wallet standards mature.
3. **Finish the SDK dependency migration:** commit the `@atomiqlabs/sdk@^8.9.1` + `chain-solana` bump, rebuild `dist/`, and rebase the MCP off the old `api` branch onto the published SDK / `master` so it no longer depends on a feature branch.
4. **Keep the testnet `.mcp.json`** for quick re-testing; flip to a mainnet entry only when doing real swap testing.

### What an agent wallet would need (requirements captured for next time)

- Sign an **arbitrary externally-provided** transaction / PSBT (not only self-constructed transfers).
- Keep the private key in a **separate signer**, never in the LLM context (session keys + spending limits + revocation, per the `starknet-agentic` model).
- Reliable, **env-configurable testnet RPCs** (the Starknet MCP's hardcoded dead defaults were a hard stop).
- Easy testnet **funding** (Solana `REQUEST_FUNDS` / a non-rate-limited faucet).

---

## Appendix — sources

- Repo: `atomiq-mcp-server` (`src/index.ts`, `README.md`, `package.json`, git log)
- Project `.mcp.json` at `/Users/marci/dev/Atomiq/.mcp.json`
- Claude Code sessions under `~/.claude/projects/-Users-marci-dev-Atomiq/` (build: `916ae0d7`; pickup + reconstruction: `036a0bf1`; wallet-MCP research/install: `2009be05`, `db3d766a`; RPC fix: `130bbeb4`) and sibling projects `atomiq-vibe-wallet`, `atomiq-strk-wallet`
- Call transcript: `beesy_recording-2026_06_08_14_06_53-oyy_waxz_rsu.txt`
- Reference repos surveyed: `keep-starknet-strange/starknet-agentic` (cloned at `Atomiq/starknet-agentic`), `starkclaw`
