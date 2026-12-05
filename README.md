# dom2mcp

Turn any React or web app into a Chrome WebMCP (`document.modelContext` / `navigator.modelContext`) + universal browser AI agent interface in 1 line — zero runtime dependencies.

[![npm version](https://img.shields.io/npm/v/dom2mcp?color=2563eb&label=npm)](https://www.npmjs.com/package/dom2mcp)
[![Live Demo](https://img.shields.io/badge/demo-live-0EA5E9.svg)](https://ytahirkose.github.io/dom2mcp/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-16a34a)](https://github.com/ytahirkose/dom2mcp/blob/main/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](https://github.com/ytahirkose/dom2mcp/blob/main/tsconfig.json)
[![MIT License](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/ytahirkose/dom2mcp/blob/main/LICENSE)

**[Live Demo →](https://ytahirkose.github.io/dom2mcp/)** · **[Full Guide & Recipes →](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)**

## Install

```bash
npm install dom2mcp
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

- **Chrome WebMCP 2026 + Universal Fallback**: Registers on `document.modelContext` / `navigator.modelContext` (`AbortController`, `provideContext`, `client.requestUserInteraction`) and `window.__DOM2MCP__`.
- **Privilege-Isolated Facade**: `window.__DOM2MCP__` exposes only `{ version, listTools, callTool, getContext, detectWebMcpSupport }` — `approve`/`reject`/audit logs stay private.
- **Universal Schema & Forms**: Validates Standard JSON Schema v1, Zod v3/v4, and JSON Schema; `<form {...formProps}>` handles `preventDefault()`, `FormData`, and WebMCP `event.agentInvoked`.
- **HITL Guard & Sanitizer**: Portaled `<AgentGuard />` focus-trapped confirmation modal, `<AgentXRay />` inspector, and `sanitizeAgentOutput` stripping JWT/`Bearer`/`sk-`/HTML injections.
- **React 18/19 `<StrictMode>` & Playwright**: Granular `useSyncExternalStore` selectors, SSR safety, and `dom2mcp/playwright` helpers (`getPageTools`, `callPageTool`, `getPageContext`).

---

## API Overview

| Export | Package | Purpose |
| --- | --- | --- |
| `<AgentProvider>`, `useAgentAction`, `useAgentContext` | `dom2mcp/react` | Register tools, forms (`toolname`/`tooldescription`), and live page context |
| `<AgentGuard />`, `<AgentXRay />` | `dom2mcp/react` | Accessible HITL approval dialog and live audit log / target-pulse HUD |
| `createAgentBridge`, `detectWebMcpSupport` | `dom2mcp` | Framework-agnostic WebMCP + fallback bridge (`useSyncExternalStore`) |
| `toJsonSchema`, `validateArgs`, `sanitizeAgentOutput` | `dom2mcp` | Zod/Standard Schema adapter and prompt-injection/secret redactor |
| `getPageTools`, `callPageTool`, `getPageContext` | `dom2mcp/playwright` | Zero-selector Playwright test & browser automation helpers |

---

## Documentation

- **[Full Guide (WebMCP Spec, Zod Recipes, shadcn Block, Playwright) →](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)**
- **[Live Storefront + Browser Agent Playground →](https://ytahirkose.github.io/dom2mcp/)**
- **[Changelog →](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)**
- **[AI Agent Context (`llms.txt`) →](https://github.com/ytahirkose/dom2mcp/blob/main/llms.txt)**

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
