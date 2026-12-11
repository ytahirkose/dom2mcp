# dom2mcp

Turn any React or web app into a Chrome WebMCP (`document.modelContext` / `navigator.modelContext`), local stdio MCP server (`npx dom2mcp mcp`), and universal browser AI agent interface in 1 line — zero runtime dependencies.

[![npm version](https://img.shields.io/npm/v/dom2mcp?color=2563eb&label=npm)](https://www.npmjs.com/package/dom2mcp)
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
- **Chrome WebMCP 2026 + Universal Fallback**: Registers on `document.modelContext` / `navigator.modelContext` (`AbortController`, `provideContext`, `client.requestUserInteraction`) and `window.__DOM2MCP__`.
- **Privilege-Isolated Facade**: `window.__DOM2MCP__` exposes only `{ version, listTools, callTool, getContext, detectWebMcpSupport }` — `approve`/`reject`/audit logs stay private.
- **Universal Schema & Forms**: Validates Standard JSON Schema v1, Zod v3/v4, and JSON Schema; `<form {...formProps}>` handles `preventDefault()`, `FormData`, and WebMCP `event.agentInvoked`.
- **HITL Guard & Sanitizer**: Portaled `<AgentGuard />` focus-trapped confirmation modal, `<AgentXRay />` inspector, and `sanitizeAgentOutput` redacting JWT/`Bearer`/`sk-`/Stripe/Slack/Google API keys and URL basic-auth credentials, plus best-effort removal of active HTML (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<meta>`, `on*=` handlers, `javascript:` URLs).
- **Multi-Provider Exports, Batch Execution & Filtered Audit Logs**: Export registered tools via `bridge.exportTools('mcp' | 'openai' | 'anthropic')` or `exportToolsForProvider()`, run sequential/parallel batches with `bridge.callToolsBatch()`, and query logs with `bridge.getAuditLog(filter)`.

---

## API Overview

| Export / Command | Target | Purpose |
| --- | --- | --- |
| `<AgentProvider>`, `useAgentAction`, `useAgentContext` | `dom2mcp/react` | Register tools, forms (`toolname`/`tooldescription`), and live page context |
| `<AgentGuard />`, `<AgentXRay />` | `dom2mcp/react` | Accessible HITL approval dialog and live audit log / target-pulse HUD |
| `createAgentBridge`, `detectWebMcpSupport`, `sanitizeAgentOutput`, `exportToolsForProvider` | `dom2mcp` | Framework-agnostic WebMCP + fallback bridge, multi-provider schema export, and secret redactor / best-effort HTML scrubber |
| `getPageTools`, `callPageTool`, `getPageContext` | `dom2mcp/playwright` | Zero-selector Playwright test & browser automation helpers |
| `dom2mcp mcp <url>` / `list` / `call` | CLI binary | Zero-dep stdio JSON-RPC 2.0 MCP bridge over Playwright or Chrome CDP |

---

## Security Notes

- **`<AgentGuard />` is a UX confirmation step, not a security boundary.** An agent that can drive the DOM (click buttons, dispatch events, run page scripts) can also click "Approve". Enforce authorization for sensitive actions on your server.
- **`sanitizeAgentOutput` is not a full HTML sanitizer.** It strips common active-content tags, inline event handlers, and script URLs for LLM-bound text, but does not decode entities or parse HTML. Use a dedicated sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
- **OpenAI / Anthropic exports** require tool names matching `^[a-zA-Z0-9_-]{1,64}$`; names such as `cart.add` are rewritten (`cart_add`, with a hash suffix on collisions or truncation). Use `createProviderToolNameMap(names)` to map provider tool calls back to the original names.
- **Rate limits** (`maxCallsPerMinute`) count only calls whose arguments pass validation; calls that then await (or fail) human approval still count, so an agent cannot flood the user with prompts.
- **CLI runtime:** the CDP fallback of `npx dom2mcp` needs Node >= 22 (built-in `WebSocket`); on Node 18/20 install `playwright` or `playwright-core` in the project. Use `--wait <ms>` (or `DOM2MCP_BRIDGE_TIMEOUT_MS`) if your app mounts `window.__DOM2MCP__` late, and `DOM2MCP_CDP_TIMEOUT_MS` (default 120000) for long approvals.

---

## Documentation

- **[Full Guide (Local MCP CLI, WebMCP Spec, Zod Recipes, shadcn Block) →](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)**
- **[Live Storefront + Browser Agent & MCP Wire Trace Demo →](https://ytahirkose.github.io/dom2mcp/)**
- **[Changelog →](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)**
- **[AI Agent Context (`llms.txt`) →](https://github.com/ytahirkose/dom2mcp/blob/main/llms.txt)**

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
