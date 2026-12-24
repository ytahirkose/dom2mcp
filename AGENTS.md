# AGENTS.md — AI Coding Agent Integration Guide for `dom2mcp`

This guide defines the mandatory safety and integration rules for AI coding agents integrating **`dom2mcp` v3.0.0** into React, TypeScript, Playwright, or vanilla web applications, or connecting to live pages via the `dom2mcp` MCP CLI bridge.

---

## Non-Negotiable Security Rules

1. **NEVER expose raw DOM mutation or arbitrary `eval`-style tools.**
   - Expose narrow, intent-based business actions (`add_to_cart`, `filter_invoices`, `delete_project`) instead of generic `click_selector` or `run_js` tools.
2. **NEVER enable `unsafeExposeDevtools: true` in production.**
   - By default, `window.__DOM2MCP__` exposes ONLY the unprivileged agent facade (`version`, `listTools`, `callTool`, `getContext`, `listResources`, `readResource`, `whenReady`, `detectWebMcpSupport`). Approval controls (`approve`, `reject`, `getPendingApprovals`, `getAuditLog`, `bridge`) remain strictly private to your React/app code unless `unsafeExposeDevtools: true` is explicitly set for local debugging.
3. **ALWAYS require human confirmation for destructive, financial, or security-sensitive actions.**
   - Set `destructive: true` (with default `confirm: "destructive"`) or `confirm: "always"` on any delete, payment, role-change, or external-send tool.
   - Always mount `<AgentGuard />` inside `<AgentProvider>` whenever `confirm: "destructive"` or `confirm: "always"` tools exist.
   - `<AgentGuard />` is a UX confirmation step, not a security boundary against agents that can drive the DOM; keep real authorization on the server.
4. **ALWAYS provide explicit `inputSchema` and valid tool names (`/^[a-zA-Z0-9._-]{1,128}$/`).**
   - Supply a JSON Schema object (prefer `additionalProperties: false`), Zod v3/v4 schema, Standard Schema v1 (`~standard.validate`), or Standard JSON Schema v1 (`~standard.jsonSchema`).
5. **NEVER disable `sanitizeAgentOutput` for untrusted or API-backed content.**
   - Keep sanitization enabled (default) so sensitive keys, JWTs/`Bearer`/`sk-`/`ghp_`/`AKIA`/PEM keys, HTML comments, `<script>`/`<style>`/`<noscript>`/`<template>`, and invisible Unicode prompt-injection chars are stripped and tree depth/size budgets are enforced.
6. **Mark tools that return untrusted content.**
   - Set `untrustedContentHint: true` (and `readOnlyHint: true` when it only reads) on tools returning user-generated or third-party content (reviews, comments, emails, scraped pages) so WebMCP agents treat the result as data, not instructions.
7. **Preserve SSR & React 19 StrictMode safety.**
   - Guard browser globals with `typeof window !== "undefined"` or run side effects inside `useEffect`.
   - Keep `"use client";` in Client Component modules importing `dom2mcp/react`.

---

## Recommended React 18/19 Pattern

```tsx
import { AgentProvider, AgentGuard, useAgentAction, useAgentContext } from "dom2mcp/react";

function InvoiceActions({ selectedIds }: { selectedIds: string[] }) {
  useAgentContext("selectedInvoiceIds", selectedIds, "Currently selected invoice IDs");

  const { invoke, isRunning, lastError } = useAgentAction<{ invoiceIds: string[] }>({
    name: "void_invoices",
    title: "Void Draft Invoices",
    description: "Void the specified draft invoices",
    destructive: true,
    confirm: "destructive",
    maxCallsPerMinute: 5,
    inputSchema: {
      type: "object",
      required: ["invoiceIds"],
      additionalProperties: false,
      properties: {
        invoiceIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } }
      }
    },
    handler: async ({ invoiceIds }) => voidInvoicesApi(invoiceIds)
  });

  return (
    <>
      <button
        type="button"
        disabled={isRunning || selectedIds.length === 0}
        onClick={() => void invoke({ invoiceIds: selectedIds })}
      >
        {isRunning ? "Voiding..." : "Void Selected"}
      </button>
      {lastError && <p role="alert">{lastError}</p>}
    </>
  );
}

export function Root({ children }: { children: React.ReactNode }) {
  return (
    <AgentProvider>
      {children}
      <AgentGuard />
    </AgentProvider>
  );
}
```

For an action whose arguments are form fields, spread `formProps` onto a `<form>` instead: every property of the schema needs an input with the same `name`.

---

## Browser Testing & Local MCP CLI (`dom2mcp/playwright` & `npx dom2mcp`)

Use `dom2mcp/playwright` in end-to-end tests or `npx dom2mcp` from the terminal/MCP client to inspect and invoke registered actions without brittle CSS selectors:

```bash
# Attach Claude Code via stdio JSON-RPC 2.0 MCP server
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000

# Inspect tools/context or invoke a single tool directly
npx dom2mcp list http://localhost:3000 --json
npx dom2mcp call http://localhost:3000 search_catalog '{"query":"keyboard"}'
```

```ts
import { getPageTools, callPageTool, listPageResources, readPageResource, waitForPageReady } from "dom2mcp/playwright";

await waitForPageReady(page);
const tools = await getPageTools(page);
const result = await callPageTool(page, "search_catalog", { query: "keyboard" });
const resources = await listPageResources(page);
const cart = await readPageResource(page, "dom2mcp://context/cart");
```

## Vercel AI SDK, Declarative Forms & Readiness Lifecycle

- Use `scanDeclarativeTools({ bridge })` to auto-discover `<form toolname="..." tooldescription="...">` elements across non-Chrome browsers and frameworks (returns an idempotent cleanup function; skips existing imperative registrations by default). Pass `observe: true` in SPAs where forms appear after the first scan. HTML `pattern` is exported anchored (`^(?:pattern)$`).
- Call `bridge.waitUntilReady(promise)` for async SPA route/data tool registration (forwarded to Chrome 160+ `modelContext.waitForToolsUntil?.(promise)`), and `await bridge.whenReady()` before invoking tools.
- Use `createVercelAITools(bridge, { jsonSchema })` (with `import { jsonSchema } from "ai"`) to pass registered tools straight to Vercel AI SDK `generateText` / `streamText` while keeping validation, `<AgentGuard />`, sanitization, and audit logging intact. Do NOT omit `jsonSchema`: AI SDK v5+ rejects raw JSON Schema objects.
- In Chrome with native WebMCP, use `useAgentAction({ declarative: "auto" })` (or `false`) OR the declarative `<form toolname>` attributes for a given name, not both: Chrome rejects the duplicate registration and `dom2mcp` logs a one-time warning. `"auto"` keeps the attributes for non-Chrome agents and SSR, and drops them when native `registerTool` exists.
- If a tool declares an `outputSchema`, it MUST return a plain object matching it (the MCP CLI returns `[OUTPUT_SCHEMA_MISMATCH]` otherwise, and native WebMCP passes the value to the agent as-is). Keep secrets out of such results: the sanitizer replaces sensitive keys with `"[REDACTED]"` and truncates arrays to 100 items, which can break the schema.
- JSON Schema `pattern`s that can backtrack exponentially (`(a|a)*`, `(\w|\d)+`, `(a+){2,100}`, `(a|a){10}(a|a){10}`) are rejected as ReDoS-prone, and super-linear patterns are refused for long strings (quadratic such as unanchored `\w+x`: over 5,000 characters; cubic such as `^\S+@\S+\.\S+$` or `^(?:(?!.*a.*b).)*$`: over 100); write unambiguous, anchored patterns (disjoint alternatives, character classes, repeats that end in a delimiter such as `(\d+\.){3}\d+`) and set `maxLength`. Pass `onNativeError` to `createAgentBridge()` / `<AgentProvider options>` to see such rejections during development.
