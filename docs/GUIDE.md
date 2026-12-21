# dom2mcp Guide & Reference

Complete guide for **`dom2mcp` v1.5.0** — Chrome WebMCP (`document.modelContext`, legacy `navigator.modelContext` fallback), `waitForToolsUntil()`, declarative form auto-discovery, Vercel AI SDK adapter, local stdio MCP CLI bridge (`npx dom2mcp mcp`) with MCP Resources, and universal browser AI agent bridge with schema validation, human-in-the-loop approval guards, output sanitization, and Playwright helpers.

- **[Live Interactive Playground →](https://ytahirkose.github.io/dom2mcp/)**
- **[Changelog →](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)**

---

## Why `dom2mcp`?

| Browser Agents Scraping Raw DOM | `dom2mcp` WebMCP + Universal Fallback Bridge |
| --- | --- |
| Fragile CSS/XPath selectors break on UI refactors | Typed contracts via Standard JSON Schema v1, Zod v3/v4, or JSON Schema |
| Burns context tokens parsing raw HTML trees | Concise tool specs + live read-only `get_page_context` |
| Breaks when `modelContext` is unavailable | Registers on `document.modelContext` / `navigator.modelContext` **and** `window.__DOM2MCP__` |
| Unchecked clicks & prompt-injection risks | Privilege-isolated facade, `<AgentGuard />` HITL modal, rate limits, and `sanitizeAgentOutput` |

---

## Chrome WebMCP & Universal Fallback

`dom2mcp` targets the WebMCP API that Chrome currently ships, keeps fallbacks for older builds, and works the same way in browsers without WebMCP (Safari, Firefox, Electron, Playwright, embedded AI sidebars) through `window.__DOM2MCP__`.

### What Chrome ships today, and what `dom2mcp` does with it

| Chrome WebMCP API | Status in Chrome | `dom2mcp` behaviour |
| --- | --- | --- |
| `document.modelContext` | Current entry point (`navigator.modelContext` deprecated in 150, removed in 152) | Checked first; `navigator.modelContext` is still used as a fallback for older builds |
| `registerTool(tool, { signal })` | Current; returns a Promise that rejects on duplicate names / invalid schemas | Called with an `AbortController` signal; rejections go to `onNativeError` |
| Unregistering | `unregisterTool()` removed in 148 — abort the signal instead | Aborts the signal; still calls `unregisterTool()` when a legacy build has it |
| `provideContext()` / `clearContext()` | Removed in 147 | Used only when `registerTool` is absent (legacy builds) |
| `execute(input, { signal })` | Current (153+) | The signal is forwarded to `callTool()`: agent cancellation aborts a pending approval and the handler's `ctx.signal` |
| `annotations` | `readOnlyHint`, `consequentialHint`, `untrustedContentHint` | All three are emitted (`destructiveHint` is also sent for MCP-style consumers) |
| `outputSchema` | Optional (159+) | Emitted when the tool has one |
| `waitForToolsUntil(promise)` | 160+ | `bridge.waitUntilReady(promise)` forwards to it; `bridge.whenReady()` works everywhere |
| `client.requestUserInteraction()` | Legacy (no longer in the spec) | Used around `<AgentGuard />` approval only when the browser passes it; fails closed otherwise |

The spec draft is moving tool registration to a new `window.toolManager` object; no browser implements it yet, so `dom2mcp` does not use it. Supporting it would happen inside the bridge; app code that calls `registerTool()` / `useAgentAction()` would not change.

### Tool hints

```ts
bridge.registerTool({
  name: "read_reviews",
  description: "Read the latest product reviews",
  readOnlyHint: true,          // WebMCP + MCP
  untrustedContentHint: true,  // WebMCP: result is user-generated content, treat as data
  idempotentHint: true,        // MCP export / CLI only
  openWorldHint: false,        // MCP export / CLI only
  handler: () => api.reviews(),
});
```

### Observing native failures

Chrome rejects `registerTool()` for duplicate names (for example when a declarative `<form toolname>` already registered the same name) or invalid schemas. The fallback registry keeps working either way; pass `onNativeError` to see why a tool is missing from the browser's list:

```ts
const bridge = createAgentBridge({
  onNativeError: (error, { operation, toolName }) =>
    console.warn(`[webmcp] ${operation} failed for ${toolName ?? "-"}`, error),
});
```

### Privilege-isolated `window.__DOM2MCP__` facade

- By default (`unsafeExposeDevtools: false`), `window.__DOM2MCP__` exposes **only** `{ version, listTools, callTool, getContext, listResources, readResource, whenReady, detectWebMcpSupport }`. Approval (`approve`, `reject`), `getPendingApprovals`, `getAuditLog`, and raw `bridge` controls are **never** exposed to page scripts unless explicitly opted in for local debugging.
- Multi-provider ownership protection prevents secondary `<AgentProvider>` mounts from clobbering an active `window.__DOM2MCP__` owner and hands off ownership cleanly on unmount.

---

## Vercel AI SDK

AI SDK v5+ only accepts Zod, Standard Schema, or `jsonSchema()`-wrapped schemas as `inputSchema`. Pass the `jsonSchema` helper so `dom2mcp` can wrap its JSON Schemas without depending on `ai`:

```ts
import { generateText, jsonSchema } from "ai";
import { createVercelAITools } from "dom2mcp";

const { text } = await generateText({
  model,
  tools: createVercelAITools(bridge, { jsonSchema, include: ["search_catalog", "cart.add"] }),
  prompt: "Add the cheapest 75% keyboard to my cart",
});
```

Every `execute()` goes through `bridge.callTool()` (validation, rate limits, `<AgentGuard />` approval, sanitization, audit log). Names such as `cart.add` are exposed as `cart_add`. Failed calls throw `[CODE] message` so the SDK reports a tool error; pass `throwOnError: false` to receive the raw `AgentCallResult` instead.

---

## Zod / Standard Schema / JSON Schema Examples

`toJsonSchema(schema)` and `validateArgs(schema, input)` support Standard JSON Schema v1 (`~standard.jsonSchema`), `.toJSONSchema()`, Zod v3/v4, Standard Schema v1 (`~standard.validate`), and plain JSON Schema objects — with zero bundle dependencies:

```tsx
import { z } from "zod"; // optional peer/app dependency
import { useAgentAction } from "dom2mcp/react";

const InvoiceSchema = z.object({
  customerEmail: z.string().email().describe("Customer billing email"),
  amountUsd: z.number().positive().describe("Invoice total in USD"),
  notes: z.string().max(200).optional(),
});

export function InvoiceForm() {
  const { formProps, isRunning, lastError } = useAgentAction({
    name: "create_invoice",
    title: "Create Invoice",
    description: "Create a draft customer invoice",
    inputSchema: InvoiceSchema,
    maxCallsPerMinute: 10,
    handler: async (args) => api.createInvoice(args),
  });

  return (
    <form {...formProps}>
      <input name="customerEmail" type="email" required toolparamtitle="Customer Email" />
      <input name="amountUsd" type="number" required toolparamtitle="Amount (USD)" />
      <button type="submit" disabled={isRunning}>Create Invoice</button>
      {lastError && <p role="alert">{lastError}</p>}
    </form>
  );
}
```

`<form {...formProps}>` automatically calls `event.preventDefault()`, extracts and coerces `FormData`, emits declarative WebMCP attributes (`toolname`, `tooldescription`, `toolautosubmit`, `data-agent-action`), and integrates `event.agentInvoked` / `event.respondWith()`.

---

## Human-in-the-Loop `<AgentGuard />` & shadcn/ui Block

Install the shadcn v4 registry block directly:

```bash
npx shadcn@latest add https://raw.githubusercontent.com/ytahirkose/dom2mcp/main/registry/agent-guard.json
```

Or customize `<AgentGuard />` using `renderPrompt` with shadcn/ui `AlertDialog`:

```tsx
import { AgentGuard } from "dom2mcp/react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export function ShadcnAgentGuard() {
  return (
    <AgentGuard
      renderPrompt={({ pending, formattedArgs, approve, reject }) => (
        <AlertDialog open onOpenChange={(open) => !open && reject("Dismissed")}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Approve agent action: {pending.toolName}?</AlertDialogTitle>
              <AlertDialogDescription>{pending.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <pre className="rounded bg-muted p-3 text-xs overflow-auto">
              <code>{formattedArgs}</code>
            </pre>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => reject("User cancelled")}>Reject</AlertDialogCancel>
              <AlertDialogAction onClick={approve}>Approve</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    />
  );
}
```

`<AgentGuard />` portals to `document.body` (SSR-safe), uses React `useId()`, traps `Tab`/`Shift+Tab` focus, restores focus on close, and rejects on `Escape` while focus is inside the built-in dialog. With `renderPrompt`, keyboard handling (including `Escape`) is left to your custom prompt.

> **Not a security boundary:** `<AgentGuard />` is a UX confirmation step. An agent able to drive the DOM (click, dispatch events, run page scripts) can click "Approve" itself. Enforce authorization for sensitive operations server-side.

---

## Playwright Integration (`dom2mcp/playwright`)

Discover and invoke `dom2mcp` actions from Playwright without brittle DOM selectors:

```ts
import { test, expect } from "@playwright/test";
import { getPageTools, callPageTool, getPageContext, detectPageWebMcpSupport } from "dom2mcp/playwright";

test("checkout flow via dom2mcp", async ({ page }) => {
  await page.goto("http://localhost:3000");

  const support = await detectPageWebMcpSupport(page);
  const tools = await getPageTools(page);
  expect(tools.some((t) => t.name === "add_to_cart")).toBe(true);

  const res = await callPageTool(page, "add_to_cart", { sku: "kb_75", qty: 1 });
  expect(res.ok).toBe(true);

  const ctx = await getPageContext(page);
  expect(ctx.cart).toBeDefined();
});
```

---

## Local Stdio MCP CLI Bridge (`npx dom2mcp`)

Bridge any live web app exposing `window.__DOM2MCP__` directly to Claude Code, Cursor, Codex, or your terminal without custom glue code:

```bash
# 1. Register as a zero-dependency stdio JSON-RPC 2.0 MCP server in Claude Code
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000

# 2. List all registered page tools & live page context from terminal
npx dom2mcp list http://localhost:3000
npx dom2mcp list http://localhost:3000 --json

# 3. Call a tool directly on the live page (recorded with source: "mcp-cli")
npx dom2mcp call http://localhost:3000 add_to_cart '{"sku":"kb_75"}'
```

How `dom2mcp mcp <url>` works:
- Connects lazily on the first `tools/list` or `tools/call` using project-installed `playwright` / `playwright-core`, or launches local Chrome / Chromium / Edge headless via zero-dependency Node CDP (`fetch` + native `WebSocket`).
- Discovers all `window.__DOM2MCP__` tools via `getPageTools(page)` and exposes each as a top-level MCP tool alongside the built-in `dom2mcp_get_context` tool (`getPageContext(page)`).
- Forwards `tools/call` directly into `callPageTool(page, name, args, { source: "mcp-cli" })` and returns sanitized MCP text content (`isError: true/false`). Object results are also returned as `structuredContent`, and tools with an object `outputSchema` advertise it in `tools/list`.
- Negotiates MCP protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05` (the handshake-based versions current MCP SDK clients use).
- Waits up to 5s (`--wait <ms>` or `DOM2MCP_BRIDGE_TIMEOUT_MS`) for `window.__DOM2MCP__` after load and prints a warning on stderr if it never appears.
- Each CDP command times out after 120s by default (`DOM2MCP_CDP_TIMEOUT_MS`), longer than the bridge's default 60s approval timeout, so `<AgentGuard />` approvals are not cut off.
- Closes the headless browser and removes its temporary profile on `SIGINT` / `SIGTERM` / `SIGHUP`.
- Runtime: Node >= 18 with `playwright` / `playwright-core` installed in the project, or Node >= 22 (built-in `WebSocket`) for the zero-dependency Chrome/Edge CDP fallback.

---

## Security & Sanitization Guarantees

- **Tool Name Validation**: Enforces `/^[a-zA-Z0-9._-]{1,128}$/` eagerly at registration time.
- **ReDoS-Safe Schema Validation**: Caps regex `pattern` length (`<= 256`), enforces `additionalProperties: false` even when `properties` is omitted, and validates `exclusiveMinimum`, `exclusiveMaximum`, and tuple `prefixItems`.
- **Tokenized Key + Value-Level Secret Redaction**:
  - Redacts sensitive keys on tokenized words (`password`, `token`, `secret`, `authorization`, `auth`, `cookie`, `apiKey`, `privateKey`, `accessKey`, `jwt`, `sessionId`, `csrf`, `creditCard`, `cvv`, `ssn`, …) without mangling benign words like `"secretary"`, `"tokenizer"`, `"author"`, or `"maxTokens"`.
  - Redacts leaked string secrets in payloads and thrown `Error` messages: JWTs (`eyJ...`), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, and `-----BEGIN ... PRIVATE KEY-----` blocks.
- **Prompt-Injection Stripping & Tree Budgets**:
  - Best-effort (not a full HTML sanitizer — use DOMPurify before rendering output as HTML): strips invisible Unicode characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2060-\u206F`, `\uFEFF`, Unicode Tag blocks) **first**, so zero-width characters cannot hide payloads from the next steps; then strips HTML comments (`<!--...-->`), `<script>`, `<style>`, `<noscript>`, `<template>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<meta>`, `<base>`, inline `on*=` handlers, and `javascript:` / `vbscript:` / `data:text/html` URLs in HTML attributes, Markdown links, and Markdown reference definitions (entity-encoded schemes such as `javascript&colon;` included).
  - Enforces `maxOutputChars` (`8000`), `maxDepth` (`12`), `maxArrayLength` (`100`), `maxTotalChars` (`32000`), and circular reference breaking (`"[Circular]"`).

---

## Complete API Reference

### Core (`dom2mcp`)
- `createAgentBridge(options?)` / `getDefaultBridge()` — Scoped or SSR-safe singleton `AgentBridge` (`registerTool`, `unregisterTool`, `listTools`, `callTool`, `setContext`, `removeContext`, `getContext`, `approve`, `reject`, `getPendingApprovals`, `getAuditLog`, `clearAuditLog`, `mount`, `unmount`, `destroy`).
- `detectWebMcpSupport()` — Inspects `document.modelContext` and `navigator.modelContext`.
- `createVercelAITools(bridge?, { jsonSchema, include, exclude, signal, timeoutMs, throwOnError, rewriteNames, source })` — Vercel AI SDK tools record.
- `scanDeclarativeTools({ root, bridge, skipExisting, confirm, submitWithoutAutoSubmit })` — Registers `<form toolname>` forms; submits with `form.requestSubmit()` and returns `{ submitted, values, defaultPrevented?, reason? }` (`reason: "toolautosubmit_not_set" | "validation_failed"`).
- `toJsonSchema(schema?)` / `validateArgs(schema, input)` — Universal schema conversion & validation.
- `sanitizeAgentOutput(value, options?)` — Recursive sanitizer & secret redactor.
- `exportToolsForProvider(tools, format)` / `bridge.exportTools(format)` — MCP / OpenAI / Anthropic / Vercel AI tool schemas (MCP annotations include `idempotentHint`, `openWorldHint`, and `untrustedContentHint` when set). OpenAI & Anthropic names are rewritten to `^[a-zA-Z0-9_-]{1,64}$`; `createProviderToolNameMap(names)` returns the original → provider name map.

### React 18/19 (`dom2mcp/react`)
- `<AgentProvider bridge? options?>` / `useAgentBridge()` — `<StrictMode>`-safe bridge provider.
- `useAgentAction(options)` — Registers tool + emits `formProps`, `invoke`, `isRunning`, `lastResult`, `lastError`, `webMcpSupported`.
- `useAgentContext(key, value, description?)` — Syncs live React state to `get_page_context`.
- `<AgentGuard renderPrompt? approveLabel? rejectLabel?>` — Portaled accessible HITL dialog.
- `<AgentXRay defaultOpen? position? pulseDurationMs?>` — Portaled inspector HUD & `[data-agent-action]` pulse.

### CLI Binary (`dom2mcp`)
- `dom2mcp mcp <url>` — Starts stdio JSON-RPC 2.0 MCP server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`).
- `dom2mcp list <url> [--json]` — Prints registered tools & `get_page_context` entries.
- `--wait <ms>` (all commands) — Max wait for `window.__DOM2MCP__` after page load (default 5000).
- `dom2mcp call <url> <toolName> [argsJson]` — Invokes a live tool (`source: "mcp-cli"`) and prints JSON result.
- `dom2mcp --version` / `--help` — Prints version or usage help.

### Error Codes
`TOOL_NOT_FOUND`, `RATE_LIMIT_EXCEEDED`, `VALIDATION_ERROR`, `APPROVAL_REJECTED`, `APPROVAL_TIMEOUT`, `EXECUTION_TIMEOUT`, `EXECUTION_ERROR`, `ABORTED`, `BRIDGE_UNMOUNTED` (pending approval cancelled because the bridge was unmounted/destroyed), `BRIDGE_NOT_FOUND`.
