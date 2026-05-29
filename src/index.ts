#!/usr/bin/env node

import { mkdirSync } from "fs";
import * as path from "path";
import * as os from "os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BitcoinNetwork, SwapperFactory } from "@atomiqlabs/sdk";
import { SqliteStorageManager, SqliteUnifiedStorage } from "@atomiqlabs/storage-sqlite";
import { SwapperApi } from "@atomiqlabs/sdk/api";
import { StarknetInitializer } from "@atomiqlabs/chain-starknet";
import { SolanaInitializer } from "@atomiqlabs/chain-solana";
import { AlpenInitializer, BotanixInitializer, CitreaInitializer, GoatInitializer } from "@atomiqlabs/chain-evm";
type AnyField = {
    type: string;
    required: boolean;
    description: string;
    properties?: Record<string, AnyField>;
    items?: AnyField;
    allowedValues?: unknown[];
};

// ── Environment variables ──────────────────────────────────────────

const env = process.env;

const bitcoinNetworkStr = env.BITCOIN_NETWORK ?? "MAINNET";
const bitcoinNetwork = bitcoinNetworkStr === "TESTNET4"
    ? BitcoinNetwork.TESTNET4
    : bitcoinNetworkStr === "TESTNET"
        ? BitcoinNetwork.TESTNET
        : BitcoinNetwork.MAINNET;

const storageDir = env.STORAGE_DIR ?? path.join(os.homedir(), ".atomiq", "storage");
mkdirSync(storageDir, { recursive: true });
const resolveStoragePath = (fileName: string) => path.join(storageDir, fileName);

const swapSyncInterval = parseInt(env.SWAP_SYNC_INTERVAL ?? "300", 10);
const lpReloadInterval = parseInt(env.LP_RELOAD_INTERVAL ?? "300", 10);

// ── SDK initialization ─────────────────────────────────────────────

const chains = [
    StarknetInitializer,
    SolanaInitializer,
    BotanixInitializer,
    CitreaInitializer,
    AlpenInitializer,
    GoatInitializer
] as const;

const Factory = new SwapperFactory(chains as any);

const swapper = Factory.newSwapper({
    chains: {
        STARKNET: env.STARKNET_RPC == null ? null! : { rpcUrl: env.STARKNET_RPC },
        SOLANA: env.SOLANA_RPC == null ? null! : { rpcUrl: env.SOLANA_RPC },
        BOTANIX: env.BOTANIX_RPC == null ? null! : { rpcUrl: env.BOTANIX_RPC },
        CITREA: env.CITREA_RPC == null ? null! : { rpcUrl: env.CITREA_RPC },
        ALPEN: env.ALPEN_RPC == null ? null! : { rpcUrl: env.ALPEN_RPC },
        GOAT: env.GOAT_RPC == null ? null! : { rpcUrl: env.GOAT_RPC }
    },
    bitcoinNetwork,
    swapStorage: chainId => new SqliteUnifiedStorage(resolveStoragePath("CHAIN_" + chainId + ".sqlite3")),
    chainStorageCtor: name => new SqliteStorageManager(resolveStoragePath("STORE_" + name + ".sqlite3"))
});

const api = new SwapperApi(swapper);

// ── InputSchema → Zod conversion ───────────────────────────────────

function fieldToZod(field: AnyField): z.ZodTypeAny {
    let schema: z.ZodTypeAny;

    if (field.allowedValues && field.allowedValues.length > 0) {
        const vals = field.allowedValues.map(v => String(v));
        schema = z.enum(vals as [string, ...string[]]);
    } else {
        switch (field.type) {
            case "string":
                schema = z.string();
                break;
            case "number":
                schema = z.number();
                break;
            case "bigint":
                schema = z.string().describe((field.description ?? "") + " (integer as string)");
                break;
            case "boolean":
                schema = z.boolean();
                break;
            case "array":
                schema = z.array(field.items ? fieldToZod(field.items) : z.string());
                break;
            case "object":
                if (field.properties) {
                    const shape: Record<string, z.ZodTypeAny> = {};
                    for (const [key, prop] of Object.entries(field.properties)) {
                        shape[key] = fieldToZod(prop);
                    }
                    schema = z.object(shape);
                } else {
                    schema = z.record(z.unknown());
                }
                break;
            default:
                schema = z.unknown();
        }
    }

    if (field.description && field.type !== "bigint") {
        schema = schema.describe(field.description);
    }

    if (!field.required) {
        schema = schema.optional();
    }

    return schema;
}

function inputSchemaToZod(inputSchema: Record<string, AnyField>): z.ZodObject<Record<string, z.ZodTypeAny>> {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, field] of Object.entries(inputSchema)) {
        shape[key] = fieldToZod(field);
    }
    return z.object(shape);
}

// ── MCP server setup ───────────────────────────────────────────────

const SERVER_INSTRUCTIONS = `Atomiq enables trustless cross-chain swaps between Bitcoin/Lightning Network and smart chains (Solana, Starknet, EVM chains).

SWAP LIFECYCLE:
1. Call getSupportedTokens to find available token pairs
2. Call getSwapLimits to check min/max amounts for a pair
3. Call createSwap to initiate — returns a swapId
4. Poll getSwapStatus with the swapId — it returns the next required action:
   - SignPSBT: Ask the user to sign a Bitcoin PSBT
   - SignSmartChainTransaction: Ask the user to sign with their smart chain wallet
   - SendToAddress: Ask the user to send funds to the specified address
   - Wait: Swap is processing — poll again in 30-60 seconds
5. After the user signs, call submitTransaction with the signed data
6. Continue polling getSwapStatus until isFinished is true

This is a LONG-RUNNING process. A typical swap takes 1-10 minutes. After creating a swap, poll getSwapStatus periodically rather than expecting an immediate result.

IMPORTANT: This server never handles private keys. All signing happens on the user's side. When a signing action is returned, present the transaction details to the user and ask them to sign externally.`;

const server = new McpServer(
    { name: "atomiq", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS }
);

// ── Dynamic tool registration ──────────────────────────────────────

for (const [name, endpoint] of Object.entries(api.endpoints)) {
    const zodSchema = inputSchemaToZod(endpoint.inputSchema as unknown as Record<string, AnyField>);

    (server as any).registerTool(name, {
        description: (endpoint as any).description as string,
        inputSchema: zodSchema
    }, async (input: any) => {
        try {
            const result = await endpoint.callbackRaw(input);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (err: any) {
            return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true };
        }
    });
}

// ── Documentation resource ─────────────────────────────────────────

const SWAP_GUIDE = `# Atomiq Swap Guide

## Action Handling Reference

When polling getSwapStatus, the currentAction field tells you what the user needs to do next.

### SignPSBT
The API has built a Bitcoin PSBT (Partially Signed Bitcoin Transaction) for the user's deposit.
- action.txs contains PSBT objects with psbtHex/psbtBase64, signInputs array, and feeRate
- Ask the user to sign the inputs listed in signInputs with their Bitcoin wallet
- Submit the signed PSBT(s) as hex or base64 strings via submitTransaction
- Order of signedTxs must match order of action.txs

### SignSmartChainTransaction
The API has pre-built smart chain transactions that need the user's wallet signature.
- action.chain indicates which chain: SOLANA, STARKNET, or an EVM chain
- action.txs contains serialized unsigned transactions (format varies by chain):
  - Solana: JSON envelope {tx (hex), signers (hex[]), lastValidBlockheight} — use partialSign()
  - Starknet: JSON envelope {type (INVOKE|DEPLOY_ACCOUNT), tx, details, signed, txId} — coerce resourceBounds to BigInt before signing
  - EVM (Botanix/Citrea/Alpen/Goat): hex-encoded unsigned transaction, ready to sign
- Submit signed transactions via submitTransaction
- Note: submitTransaction may take longer for smart chain txs as it waits for confirmation

### SendToAddress
The user needs to pay to a Bitcoin address or Lightning invoice from an external wallet.
- action.txs contains objects with type (BITCOIN_ADDRESS or BOLT11_PAYMENT_REQUEST), address, amount (ApiAmount), and hyperlink (for QR/deeplink); the human-readable name and description are on the action object itself
- Show the address and amount to the user
- The hyperlink field can be used for QR codes or clickable deeplinks
- Keep polling getSwapStatus — the server detects payment automatically
- No need to call submitTransaction

### Wait
Nothing actionable — the API is waiting for confirmations, counterparty action, or a timer.
- Wait action.pollTimeSeconds before polling again
- action.expectedTimeSeconds provides an ETA for UI rendering
- action.name and action.description provide human-readable status

## Terminal States

A swap is finished when isFinished === true. Check these mutually exclusive flags:
- isSuccess: swap completed, user received destination tokens
- isFailed: swap failed after funds committed — typically results in refund
- isExpired: quote expired before user paid, no on-chain state created

## Swap Steps (UX hints)

Every swap has a steps array for rendering progress:
- Setup: destination-side escrow creation (status: awaiting, completed, soft_expired, expired)
- Payment: user's source-side payment (status: inactive, awaiting, received, confirmed, soft_expired, expired)
- Settlement: destination-side payout (status: inactive, waiting_lp, awaiting_automatic, awaiting_manual, soft_settled, soft_expired, settled, expired)
- Refund: source-side refund after failure (status: inactive, awaiting, refunded)

## Common Types

### ApiAmount
All amounts are returned as ApiAmount objects:
{ amount: "0.0015", rawAmount: "150000", decimals: 8, symbol: "BTC", chain: "BITCOIN" }
- amount: human-readable decimal string
- rawAmount: base units string (sats, wei, etc.)
- decimals: number of decimal places
- symbol: token ticker
- chain: chain identifier

### ApiToken
Token information returned by getSupportedTokens and getSwapCounterTokens:
{ id: "STARKNET-STRK", chainId: "STARKNET", ticker: "STRK", name: "Starknet Token", decimals: 18, address: "0x0471..." }
- id: canonical identifier used throughout the API (format: <chainId>-<ticker>)

## Lightning-specific Notes

- For Lightning → Smart chain swaps, generate a random 32-byte secret, hash with SHA-256 to get paymentHash, pass paymentHash to createSwap
- When getSwapStatus returns requiresSecretReveal: true, pass the secret parameter in subsequent getSwapStatus calls
- Lightning swaps can also be settled via LNURL-withdraw using the settleWithLnurl endpoint

Full documentation: https://docs.atomiq.exchange/rest-api-guide
`;

(server as any).resource("swap-guide", "atomiq://docs/swap-guide", async () => ({
    contents: [{
        uri: "atomiq://docs/swap-guide",
        mimeType: "text/plain",
        text: SWAP_GUIDE
    }]
}));

// ── Background timers ──────────────────────────────────────────────

function scheduleSyncTimer() {
    let run: () => Promise<void>;
    run = async () => {
        try {
            await api.sync();
        } catch (e) {
            console.error("Swaps sync error:", e);
        }
        setTimeout(run, swapSyncInterval * 1000);
    };
    setTimeout(run, swapSyncInterval * 1000);
}

function scheduleLpReloadTimer() {
    let run: () => Promise<void>;
    run = async () => {
        try {
            await api.reloadLps();
        } catch (e) {
            console.error("LP reload error:", e);
        }
        setTimeout(run, lpReloadInterval * 1000);
    };
    setTimeout(run, lpReloadInterval * 1000);
}

// ── Start ──────────────────────────────────────────────────────────

async function main() {
    console.error("Initializing Atomiq MCP server...");
    await api.init();
    scheduleSyncTimer();
    scheduleLpReloadTimer();
    console.error(`Atomiq MCP server ready. Chains: ${swapper.getSmartChains().join(", ")}`);

    const transport = new StdioServerTransport();
    await server.connect(transport);
}

main().catch(err => {
    console.error("Failed to start Atomiq MCP server:", err);
    process.exit(1);
});
