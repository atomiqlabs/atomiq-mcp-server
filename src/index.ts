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
