# dom2mcp

Turn any React or web app into a Chrome WebMCP (`document.modelContext`, with legacy `navigator.modelContext` fallback), local stdio MCP server (`npx dom2mcp mcp`), and universal browser AI agent interface in 1 line — zero runtime dependencies.

[![npm version](https://img.shields.io/npm/v/dom2mcp?color=2563eb&label=npm)](https://www.npmjs.com/package/dom2mcp)
[![CI](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-live-0EA5E9.svg)](https://ytahirkose.github.io/dom2mcp/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-16a34a)](https://github.com/ytahirkose/dom2mcp/blob/main/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](https://github.com/ytahirkose/dom2mcp/blob/main/tsconfig.json)
[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/ytahirkose/dom2mcp/blob/main/LICENSE)

**[Live Demo →](https://ytahirkose.github.io/dom2mcp/)** · **[Full Guide & MCP CLI Docs →](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)**

## Install

```bash
npm install dom2mcp
# Connect Claude Code directly to any live web app via stdio MCP:
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000
```

## Quick Start

```tsx
import { AgentProvider, AgentGuard, useAgentAction } from "dom2mcp/react";

function CheckoutButton() {
  const { formProps, isRunning } = useAgentAction({
    name: "submit_order",
    description: "Place the current shopping cart order",
    destructive: true, // Pauses at <AgentGuard /> for human confirmation
    declarative: "auto", // In Chrome, avoid a duplicate declarative <form toolname> registration
    handler: async () => api.checkout(),
  });
  return <form {...formProps}><button type="submit" disabled={isRunning}>Place Order</button></form>;
}

export function App() {
  return <AgentProvider><CheckoutButton /><AgentGuard /></AgentProvider>;
}
```

---

## Highlights

- **Local Stdio MCP Bridge CLI (`npx dom2mcp`)**: Connect Claude Code / Cursor / Codex via `dom2mcp mcp <url>` (Playwright or zero-dep Chrome/Edge CDP), inspect tools with `dom2mcp list <url>`, or invoke tools via `dom2mcp call <url> <toolName>`.
- **Chrome WebMCP (current API) + Universal Fallback**: Registers with `document.modelContext.registerTool(tool, { signal })` (unregisters by aborting the signal), forwards the agent's `execute(input, { signal })` cancellation to your handler, supports `waitForToolsUntil()`, `outputSchema` (the agent gets the raw value) and the `readOnlyHint` / `consequentialHint` / `untrustedContentHint` / `debugging` annotations, and keeps legacy fallbacks (`navigator.modelContext`, `unregisterTool`, `provideContext`) for older builds. Everything is also exposed on `window.__DOM2MCP__` (with `whenReady()`) for non-WebMCP agents. Native registration failures can be observed with `onNativeError`.
- **Declarative HTML Form Auto-Discovery (`scanDeclarativeTools`)**: Discovers `<form toolname="..." tooldescription="...">` (`[toolparamdescription]`, `toolautosubmit`, `input`/`textarea`/`select`, checkbox/radio groups), derives strict JSON Schemas (HTML `pattern` anchored like the browser applies it), populates React controlled inputs via native setters, and honors `toolautosubmit` (real `form.requestSubmit()`, so plain HTML forms without JavaScript submit too) / approval guards across all browsers. Opt in to `observe: true` for SPA forms that appear later, and `emitActivityEvents: true` for fallback `toolactivated` / `toolcancel` events.
- **Privilege-Isolated Facade**: `window.__DOM2MCP__` exposes only `{ version, listTools, callTool, getContext, listResources, readResource, whenReady, detectWebMcpSupport }` — `approve`/`reject`/audit logs stay private, and context/resource outputs are sanitized.
- **Universal Schema & Forms**: Validates Standard JSON Schema v1, Zod v3/v4 (including async refinements), and JSON Schema (with a ReDoS guard for `pattern`); `<form {...formProps}>` handles `preventDefault()`, `FormData`, and WebMCP `event.agentInvoked`.
- **HITL Guard & Sanitizer**: Portaled `<AgentGuard />` focus-trapped confirmation modal, `<AgentXRay />` inspector, and `sanitizeAgentOutput` redacting JWT/`Bearer`/`sk-`/Stripe/Slack/Google API keys and URL basic-auth credentials (including DB/socket schemes), plus best-effort removal of active HTML (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<meta>`, `on*=` handlers including slash-separated `<svg/onload=...>`, `javascript:`/`&#106;avascript:`/`vbscript:`/`data:text/html` URLs in HTML attributes and Markdown links / reference definitions, including zero-width-character and entity obfuscation).
- **Vercel AI SDK, MCP Resources & Multi-Provider Exports**: Export tools via `bridge.exportTools('mcp' | 'openai' | 'anthropic' | 'vercel-ai')`, bind directly to Vercel AI SDK with `createVercelAITools(bridge, { jsonSchema })`, expose page context as MCP Resources (`resources/list`, `resources/read`), run batches with `bridge.callToolsBatch()`, and query logs with `bridge.getAuditLog(filter)`.

---

## Comparison

| Capability | `dom2mcp` v3.0 | Raw `document.modelContext` | `use-webmcp-tool` (Chrome Labs) | `@playwright/mcp` |
| --- | --- | --- | --- | --- |
| Works without native WebMCP | Yes (`window.__DOM2MCP__`, CLI, `scanDeclarativeTools`) | No | No (no-op when unsupported) | Yes (Playwright browser) |
| Semantic app tools & schemas (no DOM scraping) | Yes (Zod v3/v4, Standard Schema, JSON Schema) | JSON Schema only | JSON Schema | Accessibility tree / selectors |
| Runtime argument validation | Yes (before your handler runs) | No | No | N/A |
| Human approval UI (`<AgentGuard />`), rate limits, audit log | Built-in | No | No | No |
| Output sanitizer (secrets, active HTML, invisible Unicode) | Built-in | No | No | No |
| Vercel AI SDK / OpenAI / Anthropic / MCP export | Built-in | Manual | No | MCP server only |
| Local stdio MCP server for coding agents | Yes (`npx dom2mcp mcp <url>`) | No | No | Yes |
| Runtime dependencies | `0` | `0` (browser API) | 1 (types-only `webmcp-types`) | Node + Playwright |

Use the official hook when you only need native WebMCP registration in Chrome. Use `dom2mcp` when you also need validation, approval, sanitization, non-Chrome agents, or AI SDK / MCP reuse of the same tools.

Related packages: [`@w3c/webmcp-polyfill`](https://github.com/w3c-oss/webmcp-polyfill) provides `document.modelContext` where the browser has none (`dom2mcp` registers into it like into Chrome's); the MCP-B packages (`@mcp-b/global`, `@mcp-b/webmcp-local-relay`) bridge WebMCP tools to desktop MCP clients through a browser extension / local relay; [`auto-webmcp`](https://www.npmjs.com/package/auto-webmcp) turns HTML forms into tools (compare `scanDeclarativeTools({ observe: true })`); [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) can list and run WebMCP tools in Chrome (experimental flag), including tools registered by `dom2mcp`.

---

## Vercel AI SDK & Declarative Form Recipes

```ts
import { generateText, jsonSchema } from "ai";
import { createAgentBridge, createVercelAITools, scanDeclarativeTools } from "dom2mcp";

const bridge = createAgentBridge();
// Auto-discover plain HTML / non-Chrome declarative WebMCP forms:
const stopScanning = scanDeclarativeTools({ bridge });

// Wait for async SPA route tools before running an agent:
bridge.waitUntilReady(loadRouteTools());
await bridge.whenReady();

// Hand registered tools straight to Vercel AI SDK (routed through validation, guard & audit log).
// Pass `jsonSchema` from "ai": AI SDK v5+ does not accept raw JSON Schema objects.
const { text } = await generateText({
  model,
  tools: createVercelAITools(bridge, { jsonSchema }),
  prompt: "Search for tactile keyboards under $160",
});

stopScanning();
```

Mark tools that return user-generated or third-party content so the agent treats the result as data, not instructions:

```ts
bridge.registerTool({
  name: "read_reviews",
  description: "Read the latest product reviews",
  readOnlyHint: true,
  untrustedContentHint: true, // WebMCP annotation + MCP export
  handler: () => api.reviews(),
});
```

---

## API Overview

| Export / Command | Target | Purpose |
| --- | --- | --- |
| `<AgentProvider>`, `useAgentAction`, `useAgentContext` | `dom2mcp/react` | Register tools, forms (`toolname`/`tooldescription`), and live page context |
| `<AgentGuard />`, `<AgentXRay />` | `dom2mcp/react` | Accessible HITL approval dialog and live audit log / target-pulse HUD |
| `createAgentBridge`, `detectWebMcpSupport`, `scanDeclarativeTools`, `createVercelAITools`, `sanitizeAgentOutput`, `exportToolsForProvider` | `dom2mcp` | Framework-agnostic WebMCP + fallback bridge, declarative form scanner, Vercel AI SDK adapter, multi-provider schema export, and secret redactor / best-effort HTML scrubber |
| `getPageTools`, `callPageTool`, `getPageContext`, `listPageResources`, `readPageResource`, `waitForPageReady` | `dom2mcp/playwright` | Zero-selector Playwright test & browser automation helpers |
| `dom2mcp mcp <url>` / `list` / `call` | CLI binary | Zero-dep stdio JSON-RPC 2.0 MCP bridge (tools + `resources/list` + `resources/read`) over Playwright or Chrome CDP |

---

## Security Notes

- **`<AgentGuard />` is a UX confirmation step, not a security boundary.** An agent that can drive the DOM (click buttons, dispatch events, run page scripts) can also click "Approve". Enforce authorization for sensitive actions on your server.
- **`sanitizeAgentOutput` is not a full HTML sanitizer.** It strips common active-content tags, inline event handlers, and script URLs (decoding entities only to detect obfuscated schemes) for LLM-bound text, but it does not parse HTML. Use a dedicated sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
- **OpenAI / Anthropic exports** require tool names matching `^[a-zA-Z0-9_-]{1,64}$`; names such as `cart.add` are rewritten (`cart_add`, with a hash suffix on collisions or truncation). Use `createProviderToolNameMap(names)` to map provider tool calls back to the original names.
- **Schema `pattern`s run against agent input.** `validateArgs` rejects ReDoS-prone patterns with `VALIDATION_ERROR` (since 1.7.0 by analysing the pattern's automaton): exponential ones such as `(a+)+`, `(a|a)*`, `(\w|\d)+`, `(a+){2,100}` or `(a|a){10}(a|a){10}(a|a){8}` always; super-linear ones only for strings longer than their safe length (quadratic such as unanchored `\w+x`: 5,000 characters; cubic such as `^\S+@\S+\.\S+$` or `^(?:(?!.*a.*b).)*$`: 100). Delimited repeats such as `(\d+\.){3}\d+`, backreference patterns and the Zod / validator.js / ajv-formats regexes pass. The guard is an analysis, not a proof or a time limit: give patterned strings a `maxLength`, and see [SECURITY.md](./SECURITY.md) for its limits.
- **Rate limits** (`maxCallsPerMinute`) count only calls whose arguments pass validation; calls that then await (or fail) human approval still count, so an agent cannot flood the user with prompts.
- **ES modules only** (since 3.0). `require()` works in Node >= 22.12; tools that compile everything to CommonJS (Jest without ESM support) have to transpile the package.
- **CLI:** needs Node >= 22.12 and Chrome/Edge or a project-installed Playwright. Start it with `--headed` when tools need human approval; nobody can approve in a headless browser. The page must stay on the origin of `<url>`; allow others with `--allow-origin <origin>`. Use `--wait <ms>` if your app mounts `window.__DOM2MCP__` late, and `--no-sandbox` only in containers where the browser cannot start otherwise. Details in the [guide](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md).

---

## Documentation

- **[Full Guide (Local MCP CLI, WebMCP Spec, Zod Recipes, shadcn Block) →](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)**
- **[Live Storefront + Browser Agent & MCP Wire Trace Demo →](https://ytahirkose.github.io/dom2mcp/)**
- **[Changelog →](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)**
- **[AI Coding Agent Rules (`AGENTS.md`) →](https://github.com/ytahirkose/dom2mcp/blob/main/AGENTS.md)**
- **[AI Agent Context (`llms.txt`) →](https://github.com/ytahirkose/dom2mcp/blob/main/llms.txt)**

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
