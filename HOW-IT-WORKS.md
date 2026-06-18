# How the Atomiq MCP Server Works — a code walkthrough

**Subject:** `src/index.ts` · **MCP SDK:** `@modelcontextprotocol/sdk@1.29.0` · **Generated:** 2026-06-15

This is a line-of-sight explanation of the single source file. It explains the two `@modelcontextprotocol/sdk` imports, the overall shape of the code, the difference between `SERVER_INSTRUCTIONS` and `SWAP_GUIDE`, and the exact mechanics of `new McpServer(...)`, `registerTool(...)`, `server.resource(...)`, and `server.connect(...)`. Everything below is grounded in the installed SDK's type declarations, not from memory.

---

## 1. What is MCP, in one paragraph

MCP (Model Context Protocol) is a client/server protocol that lets an AI host (Claude Desktop, Claude Code, etc.) call external capabilities — **tools** (functions the model can invoke), **resources** (documents the model can read), and **prompts** (templated messages). Messages are **JSON-RPC 2.0**. The host runs an MCP *client*; each capability provider is an MCP *server*. Our file is a server. It speaks JSON-RPC over a **transport**, and here that transport is stdio (stdin/stdout).

```mermaid
flowchart LR
    subgraph HostProc["AI Host process (Claude Code / Desktop)"]
        LLM["LLM"]
        CLIENT["MCP Client"]
    end
    subgraph ServerProc["atomiq-mcp-server process (this file)"]
        MCP["McpServer"]
        SDK["@atomiqlabs/sdk SwapperApi"]
    end
    LLM <-->|"tool calls / results"| CLIENT
    CLIENT <-->|"JSON-RPC 2.0 over stdio<br/>(stdin / stdout)"| MCP
    MCP -->|"endpoint.callbackRaw()"| SDK
    SDK -->|"chain RPCs · Atomiq LPs"| NET["Bitcoin / Starknet / Solana / EVM"]
```

---

## 2. The two SDK imports

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
```

### `McpServer` — the high-level server object

`McpServer` is the **ergonomic façade** over the protocol. Its own doc comment says: *"High-level MCP server that provides a simpler API for working with resources, tools, and prompts."* You give it tools/resources with one method call each, and it handles the JSON-RPC plumbing: advertising capabilities, answering `tools/list`, routing `tools/call` to your callback, validating input, formatting results and errors.

Under the hood it wraps a lower-level `Server` instance, exposed as `mcpServer.server` for advanced use (custom request handlers, server-initiated notifications). The layering is:

```mermaid
flowchart TB
    A["McpServer<br/>(tools / resources / prompts registries)"] --> B["Server<br/>(MCP semantics: initialize, capabilities)"]
    B --> C["Protocol<br/>(JSON-RPC request/response/notification routing)"]
    C --> D["Transport (interface)"]
    D --> E["StdioServerTransport<br/>(concrete: stdin/stdout framing)"]
```

`McpServer` keeps private registries (`_registeredTools`, `_registeredResources`, `_registeredResourceTemplates`, `_registeredPrompts`). The first time you register a tool it lazily installs the `tools/list` + `tools/call` request handlers on the inner `Server` and advertises the `tools` capability; same pattern for resources and prompts. So **capabilities are declared implicitly by what you register** — you don't hand-write a capabilities object.

### `StdioServerTransport` — the wire

`StdioServerTransport implements Transport`. It is the concrete pipe: it reads JSON-RPC messages from **stdin**, writes them to **stdout**, with newline-delimited framing and an internal read buffer. Its declared surface:

```ts
class StdioServerTransport implements Transport {
    constructor(_stdin?: Readable, _stdout?: Writable);  // defaults: process.stdin / process.stdout
    start(): Promise<void>;                 // begin listening on stdin
    send(message: JSONRPCMessage): Promise<void>;  // write to stdout
    close(): Promise<void>;
    onmessage?: (m: JSONRPCMessage) => void;  // set by Protocol when connected
    onerror?: ...; onclose?: ...;
}
```

A direct consequence shows up in our code: **stdout is reserved for the protocol**, so every log line in `index.ts` uses `console.error` (stderr), never `console.log`. A stray `console.log` would corrupt the JSON-RPC stream. MCP also offers HTTP/SSE transports (`streamableHttp`, `sse`); we use stdio because the host launches the server as a subprocess (`command: "node", args: ["dist/index.js"]` in `.mcp.json`).

---

## 3. The main structure of the file

`index.ts` reads top-to-bottom as eight sequential sections — configuration, then the SDK, then the MCP server, then "go":

```mermaid
flowchart TD
    S1["1 · Env vars<br/>BITCOIN_NETWORK, *_RPC,<br/>STORAGE_DIR, intervals"]
    S2["2 · SDK init<br/>SwapperFactory → newSwapper →<br/>new SwapperApi(swapper)"]
    S3["3 · Schema bridge<br/>fieldToZod / inputSchemaToZod<br/>(SDK inputSchema → Zod)"]
    S4["4 · Create server<br/>new McpServer(info, {instructions})"]
    S5["5 · Dynamic tools<br/>for each api.endpoints →<br/>registerTool(name, …)"]
    S6["6 · Resource<br/>server.resource('swap-guide', …)"]
    S7["7 · Background timers<br/>api.sync() · api.reloadLps()"]
    S8["8 · main()<br/>api.init() → connect(stdio)"]
    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7 --> S8
```

| # | Lines | Role |
|---|-------|------|
| 1 | `const env = process.env` … | Read configuration. Each smart chain is enabled only if its `*_RPC` is set; otherwise it is passed `null!` and disabled. |
| 2 | `SwapperFactory` → `newSwapper` → `new SwapperApi(swapper)` | Build the in-process Atomiq engine. `api.endpoints` is the machine-readable catalog of operations the MCP will expose. |
| 3 | `fieldToZod`, `inputSchemaToZod` | Translate each endpoint's `inputSchema` (a plain `{type, required, description, …}` description) into a **Zod** schema, because that is what `registerTool` consumes. |
| 4 | `new McpServer(...)` | Create the server object with identity + instructions. |
| 5 | `for (const [name, endpoint] of Object.entries(api.endpoints))` | Register one MCP tool per SDK endpoint — the tool surface is generated, not hand-listed. |
| 6 | `server.resource(...)` | Attach the `swap-guide` document as a readable resource. |
| 7 | `scheduleSyncTimer`, `scheduleLpReloadTimer` | Keep swap state and LP quotes fresh on a timer (default 300s). |
| 8 | `main()` | `await api.init()`, start timers, then `server.connect(new StdioServerTransport())` and wait for the client. |

The defining idea is section 5: tools are **derived** from `api.endpoints`. Add an endpoint to the SDK and a corresponding MCP tool appears for free, with its description and input schema carried across.

---

## 4. `new McpServer(...)` in detail

```ts
const server = new McpServer(
    { name: "atomiq", version: "1.0.0" },     // ← Implementation (serverInfo)
    { instructions: SERVER_INSTRUCTIONS }     // ← ServerOptions
);
```

The constructor signature is `constructor(serverInfo: Implementation, options?: ServerOptions)`.

- **`serverInfo` (`{ name, version }`)** is the server's identity. It is returned to the client inside the `initialize` response (`serverInfo` field) and is what the host shows as the server's name/version. It does not change behaviour; it labels the connection.
- **`options.instructions`** is the interesting one. Internally the inner `Server` stores it as `this._instructions = options?.instructions` and, when answering the client's `initialize` request, splices it into the response:

  ```js
  // server/index.js (paraphrased from the built SDK)
  ...(this._instructions && { instructions: this._instructions })
  ```

  So `SERVER_INSTRUCTIONS` is delivered **once, at connection time, as the protocol-level `instructions` field of the `initialize` result.** The host receives it before any tool is called and is expected to surface it to the model as "how to use this server." `ServerOptions` also accepts `capabilities`, but we don't pass any — `McpServer` fills capabilities in automatically as we register tools/resources (section 2 above).

This is the precise reason the next section matters: instructions ride the handshake; the guide does not.

---

## 5. `SERVER_INSTRUCTIONS` vs `SWAP_GUIDE` — the key distinction

Both are long strings of guidance for the agent. They differ in **how and when the model receives them**, which is the whole point of having two.

| | `SERVER_INSTRUCTIONS` | `SWAP_GUIDE` |
|---|---|---|
| **Delivered as** | `instructions` field of the `initialize` response | An MCP **resource** at `atomiq://docs/swap-guide` |
| **When the model sees it** | Automatically, at connection — always present | Only if the client explicitly issues `resources/read` — pull-on-demand |
| **Cost** | Always in context (so it must stay short) | Zero until read (so it can be long and detailed) |
| **Content here** | The 6-step swap lifecycle + the hard "never handles private keys" rule | A deep reference: every action type's fields, terminal-state flags, swap-step states, `ApiAmount`/`ApiToken` shapes, Lightning specifics |
| **Analogy** | The label on the box — read first, every time | The manual in the drawer — opened when you need a detail |

In other words: `SERVER_INSTRUCTIONS` is the always-on **orientation** that tells the agent the shape of the workflow and the one rule it must never break. `SWAP_GUIDE` is the on-demand **encyclopedia** the agent consults when it hits a specific action (e.g. "I got a `SignPSBT` action — what exactly is in `action.txs`?"). Keeping the encyclopedia out of the always-on channel is what keeps the agent's context lean — the same skills-vs-MCP context-economy argument that motivated the project.

```mermaid
sequenceDiagram
    participant Client as MCP Client (host)
    participant Server as McpServer

    Note over Client,Server: connection / handshake
    Client->>Server: initialize
    Server-->>Client: serverInfo + capabilities + instructions (= SERVER_INSTRUCTIONS)
    Note over Client: SERVER_INSTRUCTIONS now in model context (always-on)

    Note over Client,Server: later, only if needed
    Client->>Server: resources/read (uri = atomiq://docs/swap-guide)
    Server-->>Client: contents[].text (= SWAP_GUIDE)
    Note over Client: SWAP_GUIDE pulled on demand
```

---

## 6. `server.resource("swap-guide", ...)` in detail

```ts
(server as any).resource("swap-guide", "atomiq://docs/swap-guide", async () => ({
    contents: [{
        uri: "atomiq://docs/swap-guide",
        mimeType: "text/plain",
        text: SWAP_GUIDE
    }]
}));
```

This registers a **static resource**. The overload used is `resource(name, uri, readCallback)`:

- **`"swap-guide"`** — the human/agent-facing name. It appears in the `resources/list` response so a client can discover the document exists.
- **`"atomiq://docs/swap-guide"`** — the resource **URI**, the stable handle a client passes to `resources/read` to fetch it. The `atomiq://` scheme is arbitrary; it just needs to be unique within this server.
- **the async `readCallback`** — invoked when a client reads the URI. It must return a `ReadResourceResult`: an object with a `contents` array. Each entry carries its own `uri`, a `mimeType` (here `text/plain`), and the payload (`text` for text, or `blob` for binary). Our callback ignores its arguments and always returns the same constant `SWAP_GUIDE` string, which is what makes this a *static* resource.

Note `(server as any)`: `.resource(...)` is marked `@deprecated` in 1.29.0 (the SDK now prefers `registerResource(name, uri, config, cb)` with an explicit metadata/config object), and the codebase casts to `any` here and at the tool-registration site to sidestep the SDK's strict generic typing while registering things dynamically. Functionally `.resource(...)` still works and returns a `RegisteredResource`.

A resource is **passive**: registering it does not push anything to the model. It advertises availability via `resources/list` and serves content via `resources/read`. The decision to actually read it is the client's/model's.

---

## 7. Tool registration (the loop that feeds it all)

For completeness, the engine behind the tools — section 5:

```ts
for (const [name, endpoint] of Object.entries(api.endpoints)) {
    const zodSchema = inputSchemaToZod(endpoint.inputSchema as ...);
    (server as any).registerTool(name, {
        description: endpoint.description,
        inputSchema: zodSchema
    }, async (input) => {
        try {
            const result = await endpoint.callbackRaw(input);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (err) {
            return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true };
        }
    });
}
```

`registerTool(name, config, cb)` takes a config (`description`, `inputSchema`, optional `outputSchema`/`annotations`/`title`) and a callback. The SDK converts the Zod `inputSchema` into JSON Schema for the `tools/list` response (this is how the client tells the model what arguments the tool takes), and **validates incoming arguments against it before** invoking the callback. The callback returns a `CallToolResult`: a `content` array (here a single JSON text block). On failure it returns the same shape with `isError: true`, so the error surfaces to the model as a tool result rather than crashing the server. Each tool simply forwards validated input to the SDK's `endpoint.callbackRaw(input)` and serialises whatever comes back.

```mermaid
flowchart LR
    EP["api.endpoints entry<br/>{ description, inputSchema, callbackRaw }"]
    Z["inputSchemaToZod()<br/>→ Zod schema"]
    RT["registerTool(name, {description, inputSchema}, cb)"]
    JS["JSON Schema in tools/list<br/>(model sees the args)"]
    CB["cb: validate → callbackRaw(input)<br/>→ {content:[text]} or {isError}"]
    EP --> Z --> RT
    RT --> JS
    RT --> CB
```

---

## 8. Startup and `server.connect(...)`

```ts
async function main() {
    await api.init();           // SDK: load LPs, open storage, etc.
    scheduleSyncTimer();
    scheduleLpReloadTimer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch(err => { console.error(...); process.exit(1); });
```

`server.connect(transport)` *"attaches to the given transport, starts it, and starts listening for messages."* Concretely it wires the transport's `onmessage`/`onerror`/`onclose` to the protocol layer and calls `transport.start()` (which begins reading stdin). From that moment the server is a passive responder: it waits for the client's `initialize`, replies with identity + capabilities + instructions, then answers `tools/list`, `tools/call`, `resources/list`, and `resources/read` as they arrive. The two timers run alongside on the Node event loop, independent of any request. The whole process is kept alive by `connect`; `main().catch` ensures a fatal init error exits with a non-zero code (and logs to stderr, never stdout).

### Full connection lifecycle

```mermaid
sequenceDiagram
    participant C as MCP Client
    participant S as McpServer
    participant API as SwapperApi (SDK)

    Note over S: main(): api.init(), start timers
    S->>S: connect(StdioServerTransport) — listen on stdin

    C->>S: initialize
    S-->>C: serverInfo, capabilities, instructions

    C->>S: tools/list
    S-->>C: 11 tools (names + JSON Schemas)

    C->>S: tools/call (createSwap, args)
    S->>API: endpoint.callbackRaw(args)
    API-->>S: result
    S-->>C: content[text] (or isError)

    opt agent needs reference detail
        C->>S: resources/read (atomiq://docs/swap-guide)
        S-->>C: SWAP_GUIDE text
    end
```

---

## 9. One-line mental model

`McpServer` over a stdio transport speaks JSON-RPC to the host. **`SERVER_INSTRUCTIONS`** is shipped automatically in the `initialize` handshake (always-on orientation). **Tools** are generated from `api.endpoints` and answer `tools/call` by forwarding to the SDK. **`SWAP_GUIDE`** sits behind a resource URI and is fetched only on demand (pull reference). The SDK does the actual swapping; the MCP layer is a thin, self-describing adapter that exposes it to an agent.

---

## Appendix — sources

- `src/index.ts` (this repo)
- `@modelcontextprotocol/sdk@1.29.0` type declarations: `dist/esm/server/mcp.d.ts` (`McpServer`, `registerTool`, `resource`/`registerResource`, `connect`), `dist/esm/server/stdio.d.ts` (`StdioServerTransport`), `dist/esm/server/index.d.ts` (`Server`, `ServerOptions.instructions`), and the built `server/index.js` (instructions spliced into the `initialize` result)
