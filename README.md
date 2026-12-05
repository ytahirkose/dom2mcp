# dom2mcp

**Turn any React or web app into a Chrome WebMCP (`document.modelContext` / `navigator.modelContext`) + universal browser AI agent interface in 1 line — with `<form {...formProps}>` working out of the box, zero runtime dependencies, schema validation, and human-in-the-loop safety.**

[![npm version](https://img.shields.io/npm/v/dom2mcp?color=2563eb&label=npm)](https://www.npmjs.com/package/dom2mcp)
[![Live Demo](https://img.shields.io/badge/demo-live-0EA5E9.svg)](https://ytahirkose.github.io/dom2mcp/)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-16a34a)](./package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](./tsconfig.json)
[![React](https://img.shields.io/badge/React-18%20%7C%2019-087ea4)](./src/react/index.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**[Try the Live Interactive Demo →](https://ytahirkose.github.io/dom2mcp/)**

---

## 5-Line Quick Start (React 18/19)

```tsx
import { AgentProvider, AgentGuard, useAgentAction } from "dom2mcp/react";

function CheckoutButton() {
  const { formProps, isRunning } = useAgentAction({
    name: "submit_order",
    description: "Place the current shopping cart order",
    destructive: true, // Pauses at <AgentGuard /> for human approval
    handler: async () => api.checkout()
  });

  // Automatically prevents full-page reload, extracts FormData, and handles WebMCP agentInvoked!
  return (
    <form {...formProps}>
      <button type="submit" disabled={isRunning}>
        {isRunning ? "Placing Order..." : "Place Order"}
      </button>
    </form>
  );
}

export function App() {
  return (
    <AgentProvider>
      <CheckoutButton />
      <AgentGuard />
    </AgentProvider>
  );
}
```

`<form {...formProps}>` works out of the box for **both** human users clicking `<button type="submit">` (no unintended page reload!) and Chrome WebMCP declarative form agents (`toolname`, `tooldescription`, `toolautosubmit`, `event.agentInvoked` / `event.respondWith()`), with full TypeScript JSX support via `dom2mcp/react`.

---

## Why `dom2mcp`?

| Browser Agents Scraping Raw DOM | `dom2mcp` WebMCP + Universal Fallback Bridge |
| --- | --- |
| Fragile CSS/XPath selectors break on UI refactors | Typed contracts via Standard JSON Schema v1, Zod v3/v4, or JSON Schema |
| Burns context tokens parsing raw HTML trees | Concise tool specs + live read-only `get_page_context` |
| Breaks when `modelContext` is unavailable | Registers on `document.modelContext` / `navigator.modelContext` **and** `window.__DOM2MCP__` |
| Unchecked clicks & prompt-injection risks | Privilege-isolated facade, `<AgentGuard />` HITL modal, rate limits, and `sanitizeAgentOutput` |

---

## Installation

```bash
npm install dom2mcp
```

Zero runtime dependencies. `react` and `react-dom` (`>=18.0.0`) are optional peer dependencies only required when importing `dom2mcp/react`.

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
   - By default (`unsafeExposeDevtools: false`), `window.__DOM2MCP__` exposes **only** `{ version, listTools, callTool, getContext, detectWebMcpSupport }`. Approval (`approve`, `reject`), audit logs, and raw `bridge` controls are **never** exposed to page scripts unless explicitly opted in for local debugging.
   - Multi-provider ownership protection prevents secondary `<AgentProvider>` mounts from silently clobbering an active `window.__DOM2MCP__` owner.

---

## Entrypoints & API Reference

### 1. Core Engine (`dom2mcp`)

| Export | Purpose |
| --- | --- |
| `createAgentBridge(options?)` | Creates a scoped `AgentBridge` instance |
| `getDefaultBridge()` | Returns the lazy SSR-safe singleton `AgentBridge` |
| `detectWebMcpSupport()` | Inspects `document.modelContext` and `navigator.modelContext` capabilities |
| `toJsonSchema(schema?)` | Converts Standard JSON Schema v1, `.toJSONSchema()`, Zod v3/v4, or JSON Schema |
| `validateArgs(schema, input)` | Validates inputs via Zod `.safeParse()`, Standard Schema `~standard.validate`, or JSON Schema |
| `sanitizeAgentOutput(value, opts?)` | Redacts keys & secret tokens, strips injection HTML/Unicode, enforces depth/array/tree budgets |

### 2. React 18/19 Bindings (`dom2mcp/react`)

| Export | Purpose |
| --- | --- |
| `<AgentProvider bridge? options?>` | Scopes an `AgentBridge` via `mount()`/`unmount()` (100% `<StrictMode>` safe) |
| `useAgentBridge()` | Accesses the nearest `AgentBridge` (or `getDefaultBridge()`) |
| `useAgentAction(options)` | React 19-safe hook updating `isRunning`/`lastResult`/`lastError` on React, WebMCP, and `window.__DOM2MCP__` calls |
| `useAgentContext(key, value, desc?)` | Syncs live React state into `get_page_context` and removes it on unmount |
| `<AgentGuard renderPrompt? approveLabel? rejectLabel?>` | Portaled `role="alertdialog"` with `useId()`, Tab focus trap, focus restoration, and Escape-to-reject |
| `<AgentXRay defaultOpen? position? pulseDurationMs?>` | Portaled dev HUD with live audit log and `[data-agent-action]` target highlight pulse |

Importing `dom2mcp/react` also augments React JSX types for declarative WebMCP attributes (`toolname`, `tooldescription`, `toolautosubmit`, `toolparamdescription`, `toolparamtitle`).

### 3. Playwright Runner Bridge (`dom2mcp/playwright`)

Discover and execute `dom2mcp` actions directly from Playwright, Cursor, or Claude Code browser suites without fragile DOM selectors:

```ts
import { test, expect } from "@playwright/test";
import { getPageTools, callPageTool, getPageContext } from "dom2mcp/playwright";

test("checkout flow via dom2mcp", async ({ page }) => {
  await page.goto("http://localhost:3000");

  const tools = await getPageTools(page);
  expect(tools.some((t) => t.name === "add_to_cart")).toBe(true);

  const res = await callPageTool(page, "add_to_cart", { sku: "kb_75", qty: 1 });
  expect(res.ok).toBe(true);

  const ctx = await getPageContext(page);
  expect(ctx.cart).toBeDefined();
});
```

---

## Security & Sanitization Guarantees

`dom2mcp` treats every agent call as untrusted input and every returned payload or thrown error as a potential prompt-injection or secret-leak vector:

- **Tool Name Validation**: Enforces `/^[a-zA-Z0-9._-]{1,128}$/` eagerly at registration time.
- **ReDoS-Safe Schema Validation**: Caps regex `pattern` length (`<= 256`), enforces `additionalProperties: false` even when `properties` is omitted, and validates `exclusiveMinimum`, `exclusiveMaximum`, and tuple `prefixItems`.
- **Tokenized Key + Value-Level Secret Redaction**:
  - Redacts sensitive keys on tokenized words (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`) without mangling benign words like `"secretary"`, `"tokenizer"`, or `"maxTokens"`.
  - Redacts leaked string secrets in payloads and thrown `Error` messages: JWTs (`eyJ...`), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, and `-----BEGIN ... PRIVATE KEY-----` blocks.
- **Prompt-Injection Stripping & Tree Budgets**:
  - Strips HTML comments (`<!--...-->`), `<script>`, `<style>`, `<noscript>`, `<template>`, and invisible Unicode characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2060-\u206F`, `\uFEFF`, Unicode Tag blocks).
  - Enforces `maxOutputChars` (default `8000`), `maxDepth` (default `12`), `maxArrayLength` (default `100`), and `maxTotalChars` (default `32000`) across the entire payload tree.

---

## shadcn/ui Registry Block

Use the ready-to-install shadcn v4 registry block at [`registry/agent-guard.json`](./registry/agent-guard.json) or customize `<AgentGuard />` via `renderPrompt`:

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
  AlertDialogTitle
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

---

## Interactive Playground

Open [`demo/index.html`](./demo/index.html) in any browser to test a standalone Mini E-Commerce Storefront + Simulated Browser AI Agent featuring DOM target highlight pulsing, `<AgentGuard />` approval interception, prompt-injection & JWT sanitization, and the `<AgentXRay />` audit log.

---

## License

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
