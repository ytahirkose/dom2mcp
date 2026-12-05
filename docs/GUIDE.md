# dom2mcp Guide & Reference

Complete guide for **`dom2mcp` v1.1.0** — Chrome WebMCP (`document.modelContext` / `navigator.modelContext`), local stdio MCP CLI bridge (`npx dom2mcp mcp`), and universal browser AI agent bridge with schema validation, human-in-the-loop approval guards, output sanitization, and Playwright helpers.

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

## Chrome WebMCP 2026 & Universal Fallback

`dom2mcp` aligns with Chrome WebMCP 2026 while working seamlessly across Safari, Firefox, Electron, Playwright, and embedded AI sidebars:

1. **Namespace Resolution (`document.modelContext` -> `navigator.modelContext`)**
   - Checks `document.modelContext` first and falls back to `navigator.modelContext`, reporting `namespace: "document" | "navigator" | null` via `detectWebMcpSupport()`.
2. **Lifecycle & Cancellation**
   - Uses `AbortController` (`registerTool(tool, { signal })`) alongside `unregisterTool(name)`, wraps native calls with `Promise.resolve(...).catch(() => {})`, and falls back to `provideContext({ tools })` / `clearContext()` when `registerTool` is absent.
3. **Native Tab Focus & Confirmation (`client.requestUserInteraction`)**
   - Wraps human confirmation prompts inside Chrome WebMCP's `client?.requestUserInteraction?.(...)` so native agents focus the tab cleanly during `<AgentGuard />` approval.
4. **Privilege-Isolated `window.__DOM2MCP__` Facade**
   - By default (`unsafeExposeDevtools: false`), `window.__DOM2MCP__` exposes **only** `{ version, listTools, callTool, getContext, detectWebMcpSupport }`. Approval (`approve`, `reject`), `getPendingApprovals`, `getAuditLog`, and raw `bridge` controls are **never** exposed to page scripts unless explicitly opted in for local debugging.
   - Multi-provider ownership protection prevents secondary `<AgentProvider>` mounts from clobbering an active `window.__DOM2MCP__` owner and hands off ownership cleanly on unmount.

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

`<AgentGuard />` portals to `document.body` (SSR-safe), uses React `useId()`, traps `Tab`/`Shift+Tab` focus, restores focus on close, and rejects on `Escape`.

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
- Forwards `tools/call` directly into `callPageTool(page, name, args, { source: "mcp-cli" })` and returns sanitized MCP text content (`isError: true/false`).

---

## Security & Sanitization Guarantees

- **Tool Name Validation**: Enforces `/^[a-zA-Z0-9._-]{1,128}$/` eagerly at registration time.
- **ReDoS-Safe Schema Validation**: Caps regex `pattern` length (`<= 256`), enforces `additionalProperties: false` even when `properties` is omitted, and validates `exclusiveMinimum`, `exclusiveMaximum`, and tuple `prefixItems`.
- **Tokenized Key + Value-Level Secret Redaction**:
  - Redacts sensitive keys on tokenized words (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`) without mangling benign words like `"secretary"`, `"tokenizer"`, or `"maxTokens"`.
  - Redacts leaked string secrets in payloads and thrown `Error` messages: JWTs (`eyJ...`), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, and `-----BEGIN ... PRIVATE KEY-----` blocks.
- **Prompt-Injection Stripping & Tree Budgets**:
  - Strips HTML comments (`<!--...-->`), `<script>`, `<style>`, `<noscript>`, `<template>`, and invisible Unicode characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2060-\u206F`, `\uFEFF`, Unicode Tag blocks).
  - Enforces `maxOutputChars` (`8000`), `maxDepth` (`12`), `maxArrayLength` (`100`), `maxTotalChars` (`32000`), and circular reference breaking (`"[Circular]"`).

---

## Complete API Reference

### Core (`dom2mcp`)
- `createAgentBridge(options?)` / `getDefaultBridge()` — Scoped or SSR-safe singleton `AgentBridge` (`registerTool`, `unregisterTool`, `listTools`, `callTool`, `setContext`, `removeContext`, `getContext`, `approve`, `reject`, `getPendingApprovals`, `getAuditLog`, `clearAuditLog`, `mount`, `unmount`, `destroy`).
- `detectWebMcpSupport()` — Inspects `document.modelContext` and `navigator.modelContext`.
- `toJsonSchema(schema?)` / `validateArgs(schema, input)` — Universal schema conversion & validation.
- `sanitizeAgentOutput(value, options?)` — Recursive sanitizer & secret redactor.

### React 18/19 (`dom2mcp/react`)
- `<AgentProvider bridge? options?>` / `useAgentBridge()` — `<StrictMode>`-safe bridge provider.
- `useAgentAction(options)` — Registers tool + emits `formProps`, `invoke`, `isRunning`, `lastResult`, `lastError`, `webMcpSupported`.
- `useAgentContext(key, value, description?)` — Syncs live React state to `get_page_context`.
- `<AgentGuard renderPrompt? approveLabel? rejectLabel?>` — Portaled accessible HITL dialog.
- `<AgentXRay defaultOpen? position? pulseDurationMs?>` — Portaled inspector HUD & `[data-agent-action]` pulse.

### CLI Binary (`dom2mcp`)
- `dom2mcp mcp <url>` — Starts stdio JSON-RPC 2.0 MCP server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`).
- `dom2mcp list <url> [--json]` — Prints registered tools & `get_page_context` entries.
- `dom2mcp call <url> <toolName> [argsJson]` — Invokes a live tool (`source: "mcp-cli"`) and prints JSON result.
- `dom2mcp --version` / `--help` — Prints version or usage help.

### Error Codes
`TOOL_NOT_FOUND`, `RATE_LIMIT_EXCEEDED`, `VALIDATION_ERROR`, `APPROVAL_REJECTED`, `APPROVAL_TIMEOUT`, `EXECUTION_TIMEOUT`, `EXECUTION_ERROR`, `ABORTED`, `BRIDGE_NOT_FOUND`.
