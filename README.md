# dom2mcp

Expose your React or web app actions to Chrome WebMCP (`document.modelContext`), coding agents via stdio MCP (`npx dom2mcp mcp`), and browser agents (`window.__DOM2MCP__`). Zero runtime dependencies, ESM-only (`dom2mcp` v3.0, Node `>=22.12`).

[![npm](https://img.shields.io/npm/v/dom2mcp.svg)](https://www.npmjs.com/package/dom2mcp)
[![CI](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml)
[![Demo](https://img.shields.io/badge/demo-live-0EA5E9.svg)](https://ytahirkose.github.io/dom2mcp/)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](https://github.com/ytahirkose/dom2mcp/blob/main/LICENSE)

[Demo](https://ytahirkose.github.io/dom2mcp/) · [Guide](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md) · [Security](https://github.com/ytahirkose/dom2mcp/blob/main/SECURITY.md) · [Glama MCP](https://glama.ai/mcp/servers/ytahirkose/dom2mcp) · [Changelog](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)

## Install

```bash
npm install dom2mcp
# Connect Claude Code to any live web app over stdio MCP:
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000
```

## Quick Start

```tsx
import { AgentGuard, AgentProvider, useAgentAction } from "dom2mcp/react";

function CheckoutButton() {
  const { formProps, isRunning } = useAgentAction({
    name: "submit_order",
    description: "Place the current shopping cart order",
    destructive: true,
    declarative: "auto",
    handler: async () => api.checkout(),
  });
  return (
    <form {...formProps}>
      <button type="submit" disabled={isRunning}>Place Order</button>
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

## Vercel AI SDK & Declarative Forms

```ts
import { generateText, jsonSchema } from "ai";
import { createAgentBridge, createVercelAITools, scanDeclarativeTools } from "dom2mcp";

const bridge = createAgentBridge();
const stop = scanDeclarativeTools({ bridge, observe: true });
bridge.waitUntilReady(loadRouteTools());
await bridge.whenReady();

const { text } = await generateText({
  model,
  tools: createVercelAITools(bridge, { jsonSchema }),
  prompt: "Search for tactile keyboards under $160",
});
stop();
```

## Core API

- `dom2mcp`: `createAgentBridge`, `detectWebMcpSupport`, `scanDeclarativeTools`, `createVercelAITools`, `exportToolsForProvider`, `sanitizeAgentOutput`.
- `dom2mcp/react`: `<AgentProvider>`, `useAgentAction`, `useAgentContext`, `<AgentGuard />`, `<AgentXRay />`.
- `dom2mcp/playwright`: `getPageTools`, `callPageTool`, `getPageContext`, `listPageResources`, `readPageResource`, `waitForPageReady`.
- CLI (`npx dom2mcp`): `mcp <url>`, `list <url>`, `call <url> <toolName>` (add `--headed` when human approval is needed, `--allow-origin` for extra origins).

## Security

`<AgentGuard />` is a UX confirmation step, not a security boundary; enforce authorization on your server. `sanitizeAgentOutput` redacts common secrets and strips active HTML patterns for LLM context (use DOMPurify before rendering HTML), and `validateArgs` runs a static ReDoS check on schema `pattern`s. Details and limits: [SECURITY.md](https://github.com/ytahirkose/dom2mcp/blob/main/SECURITY.md).

## When to use

If you only need native Chrome WebMCP registration, Chrome Labs' `use-webmcp-tool` is smaller. Use `@playwright/mcp` when driving sites you do not control. Pick `dom2mcp` when you want typed validation, approval UI, output sanitization, non-Chrome fallbacks, declarative HTML form discovery, and one tool registry shared with MCP and Vercel AI SDK.

## Docs

- [Full Guide](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md) · [Changelog](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md) · [SECURITY.md](https://github.com/ytahirkose/dom2mcp/blob/main/SECURITY.md)
- [AGENTS.md](https://github.com/ytahirkose/dom2mcp/blob/main/AGENTS.md) · [llms.txt](https://github.com/ytahirkose/dom2mcp/blob/main/llms.txt) · [llms-full.txt](https://github.com/ytahirkose/dom2mcp/blob/main/llms-full.txt)

MIT © [Yasar Tahir Kose](https://github.com/ytahirkose)
