# dom2mcp

**Turn any React or web app into a Chrome WebMCP (`navigator.modelContext`) + universal AI agent interface in 1 line — 0.4s structured tool calls instead of 18s fragile DOM scraping.**

[![npm version](https://img.shields.io/npm/v/dom2mcp?color=2563eb&label=npm)](https://www.npmjs.com/package/dom2mcp)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-16a34a)](./package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](./tsconfig.json)
[![React](https://img.shields.io/badge/React-18%20%7C%2019-087ea4)](./src/react/index.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

---

## 5-Line Quick Start (React 18/19)

```tsx
import { AgentProvider, AgentGuard, useAgentAction } from "dom2mcp/react";

function CheckoutButton() {
  const { formProps } = useAgentAction({
    name: "submit_order",
    description: "Place the current shopping cart order",
    destructive: true, // Automatically pauses at <AgentGuard /> for human approval!
    handler: async () => api.checkout()
  });

  return <form {...formProps}><button type="submit">Place Order</button></form>;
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

---

## Why `dom2mcp`?

| Browser Agents Scraping Raw DOM (~18s) | `dom2mcp` WebMCP + Fallback Bridge (~0.4s) |
| --- | --- |
| Fragile CSS/XPath selectors break on every UI tweak | Typed JSON Schema / Zod / Standard Schema contracts |
| Burns thousands of tokens parsing HTML trees | Concise tool definitions + live `get_page_context` |
| Only works via slow headless screenshot/DOM loops | Registers natively on Chrome `navigator.modelContext` **and** `window.__DOM2MCP__` |
| No permission boundary on destructive clicks | Built-in HITL `<AgentGuard />`, rate limits, sanitization, and audit log |

---

## Installation

```bash
npm install dom2mcp
```

Zero runtime dependencies. `react` and `react-dom` (`>=18.0.0`) are optional peer dependencies only required when importing `dom2mcp/react`.

---

## API Reference

### Core Engine (`dom2mcp`)

| Export | Purpose |
| --- | --- |
| `createAgentBridge(options?)` | Creates a scoped `AgentBridge` instance |
| `getDefaultBridge()` | Returns the lazy SSR-safe singleton `AgentBridge` |
| `detectWebMcpSupport()` | Inspects `navigator.modelContext` (`registerTool`, `unregisterTool`, `provideContext`) |
| `toJsonSchema(schema?)` | Converts JSON Schema, duck-typed Zod v3/v4, or Standard Schema v1 to JSON Schema |
| `validateArgs(schema, input)` | Validates args via Zod `.safeParse()`, Standard Schema `~standard.validate`, or JSON Schema |
| `sanitizeAgentOutput(value, opts?)` | Redacts secrets, strips `<script>`/`<style>` & invisible Unicode, caps length, breaks circular refs |

#### `AgentBridge` Methods

| Method | Description |
| --- | --- |
| `registerTool(definition)` | Registers tool on `navigator.modelContext` + fallback registry; returns `unregister()` |
| `unregisterTool(name)` | Unregisters tool from native WebMCP and fallback registry |
| `listTools()` | Lists registered tool metadata and JSON schemas (handler-free) |
| `callTool(name, args?, opts?)` | Runs rate limit -> schema validation -> HITL approval -> timeout/abort -> sanitize -> audit |
| `approve(id)` / `reject(id, reason?)` | Resolves or denies a queued `PendingApproval` |
| `getPendingApprovals()` | Returns pending human confirmations |
| `setContext(key, val, desc?)` / `removeContext(key)` | Publishes live read-only state via auto-registered `get_page_context` tool |
| `getAuditLog()` / `clearAuditLog()` | Reads or clears structured execution audit records |
| `getFormAttributes(name, description)` | Returns `{ toolname, tooldescription, "data-agent-action" }` for `<form>` elements |
| `subscribe(listener)` / `getSnapshot()` | React `useSyncExternalStore`-compatible reactive state |
| `destroy()` | Unregisters all tools, rejects pending approvals, and detaches `window.__DOM2MCP__` |

### React 18/19 Bindings (`dom2mcp/react`)

| Export | Purpose |
| --- | --- |
| `<AgentProvider bridge? options?>` | Scopes an `AgentBridge` to the React tree (auto-cleans up owned bridge on unmount) |
| `useAgentBridge()` | Accesses the active `AgentBridge` (falls back to `getDefaultBridge()`) |
| `useAgentAction(options)` | Registers a tool on mount, keeps `handler` in a stable ref, returns `{ formProps, invoke, isRunning, lastResult, lastError, webMcpSupported }` |
| `useAgentContext(key, value, description?)` | Syncs live React state into `get_page_context` and removes it on unmount |
| `<AgentGuard renderPrompt? approveLabel? rejectLabel?>` | Accessible `role="alertdialog"` approval modal with Escape-to-reject and custom UI escape hatch |
| `<AgentXRay defaultOpen? position?>` | Toggleable floating dev HUD showing WebMCP status, tools, quick-invoke tester, and audit log |

---

## Security & Human-in-the-Loop (HITL)

`dom2mcp` treats every AI invocation as untrusted input and every returned payload as a potential prompt-injection or secret-leak vector:

1. **Approval Gates (`confirm: "never" | "destructive" | "always"`)**
   - Default policy is `"destructive"`: tools marked `destructive: true` pause in a pending queue until approved by a human via `<AgentGuard />` (or `bridge.approve(id)`), rejected, aborted via `AbortSignal`, or timed out (`approvalTimeoutMs`, default `60000`ms).
2. **Zero-Dependency Schema Validation**
   - Pass plain JSON Schema, Zod v3/v4 schemas (duck-typed without bundling `zod`), or Standard Schema v1 (`~standard.validate`). Invalid arguments fail fast with `VALIDATION_ERROR` before reaching your handler or approval modal.
3. **Output Sanitization (`sanitizeAgentOutput`)**
   - Automatically redacts sensitive keys (`password`, `token`, `secret`, `authorization`, `cookie`, `apiKey`, `creditCard`, `ssn`, plus custom `redactKeys`).
   - Strips `<script>` / `<style>` tags and invisible zero-width or directional Unicode prompt-injection characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2060-\u206F`, `\uFEFF`, Unicode Tag blocks).
   - Caps oversized strings (`maxOutputChars`, default `8000`) and breaks circular references safely.
4. **Sliding-Window Rate Limiting & Audit Log**
   - Per-tool `maxCallsPerMinute` prevents runaway agent loops, while every attempt (`success`, `rejected`, `rate_limited`, `validation_error`, `timeout`, `aborted`, `error`) is recorded in `getAuditLog()`.

---

## Non-Chrome Bridge Recipe (Safari, Firefox, Electron, Embedded AI Panels)

In browsers without `navigator.modelContext`, `dom2mcp` automatically exposes `window.__DOM2MCP__` (configurable via `exposeGlobal: false`). Any browser extension, Playwright runner, or embedded AI copilot sidebar can discover and invoke tools identically:

```ts
// Inside an embedded AI sidebar, DevTools script, or Playwright page.evaluate():
const mcp = window.__DOM2MCP__;
if (mcp) {
  const tools = mcp.listTools();
  const result = await mcp.callTool("search_catalog", { query: "mechanical keyboard" });
  console.log(result.ok ? result.data : result.error);
}
```

---

## Customizing `<AgentGuard />` with shadcn/ui

Use the `renderPrompt` escape hatch to plug in your design system's `AlertDialog`:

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
              <AlertDialogTitle>
                Approve agent action: {pending.toolName}?
              </AlertDialogTitle>
              <AlertDialogDescription>{pending.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <pre className="rounded bg-muted p-3 text-xs overflow-auto">
              <code>{formattedArgs}</code>
            </pre>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => reject("User cancelled")}>
                Reject
              </AlertDialogCancel>
              <AlertDialogAction onClick={approve}>
                Approve
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    />
  );
}
```

---

## License

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
