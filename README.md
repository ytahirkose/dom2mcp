# dom2mcp

AI agents usually operate a web app by reading its DOM and clicking, and that breaks when the UI changes. With dom2mcp your app registers its actions as tools with a schema, and agents call those instead.

[![npm](https://img.shields.io/npm/v/dom2mcp.svg)](https://www.npmjs.com/package/dom2mcp)
[![CI](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ytahirkose/dom2mcp/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-yellow.svg)](https://github.com/ytahirkose/dom2mcp/blob/main/LICENSE)

[Live demo](https://ytahirkose.github.io/dom2mcp/)

You register a tool once. It is then available to:

- Chrome's built-in agent API, [WebMCP](https://developer.chrome.com/docs/ai/webmcp) (`document.modelContext`, an origin trial)
- Claude Code, Cursor and other MCP clients, through `npx dom2mcp mcp <url>`
- the Vercel AI SDK, OpenAI and Anthropic tool formats
- Playwright tests and other scripts in the page, through `window.__DOM2MCP__`

## Install

```bash
npm install dom2mcp
```

The current version is v3.0. It has no runtime dependencies and is ESM only. The CLI needs Node 22.12 or later, the React bindings need React 18 or later.

## Example

```tsx
import { useState } from "react";
import { AgentGuard, AgentProvider, useAgentAction } from "dom2mcp/react";

function Cart() {
  const [items, setItems] = useState(["Keyboard", "Mouse"]);

  const { invoke, isRunning } = useAgentAction({
    name: "empty_cart",
    description: "Remove every item from the shopping cart",
    destructive: true, // asks the user first
    handler: () => {
      setItems([]);
      return { removed: items.length };
    },
  });

  return (
    <button type="button" disabled={isRunning} onClick={() => invoke()}>
      Empty cart ({items.length})
    </button>
  );
}

export function App() {
  return (
    <AgentProvider>
      <Cart />
      <AgentGuard />
    </AgentProvider>
  );
}
```

`<AgentGuard />` is the approval dialog. It opens whenever a `destructive` tool is called.

## Connect Claude Code

Start your app, then add it as an MCP server:

```bash
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000 --headed
```

The server opens the page in its own browser window, so you can answer approval dialogs there. Without `--headed` the browser is invisible and tools that need approval time out.

You can also try your tools from the terminal:

```bash
npx dom2mcp list http://localhost:3000
npx dom2mcp call http://localhost:3000 empty_cart --headed
```

## Without React

```ts
import { createAgentBridge } from "dom2mcp";

const bridge = createAgentBridge();

bridge.registerTool({
  name: "search_products",
  description: "Search the catalog by name",
  readOnlyHint: true,
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", maxLength: 100 } },
    required: ["query"],
    additionalProperties: false,
  },
  handler: async ({ query }) => {
    const response = await fetch(`/api/products?q=${encodeURIComponent(String(query))}`);
    return response.json();
  },
});
```

`inputSchema` can be a JSON Schema, a Zod schema, or any [Standard Schema](https://standardschema.dev) such as Valibot or ArkType. Arguments are checked before your handler runs.

If your app has HTML forms with WebMCP attributes (`<form toolname="..." tooldescription="...">`), `scanDeclarativeTools({ bridge })` registers those as tools.

## Vercel AI SDK

This uses the `bridge` from the example above. In React, get it with `useAgentBridge()`.

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { generateText, jsonSchema } from "ai";
import { createVercelAITools } from "dom2mcp";

const { text } = await generateText({
  model: anthropic("claude-sonnet-5-6"),
  tools: createVercelAITools(bridge, { jsonSchema }),
  prompt: "Find a tactile keyboard under $160",
});
```

## Also included

- Tool results have common secrets, scripts and invisible characters removed before an agent sees them.
- Each tool can have a rate limit (`maxCallsPerMinute`) and a timeout (`timeoutMs`).
- `bridge.getAuditLog()` returns every call with its arguments and result.
- `useAgentContext()` shares read-only state, such as the current route, with agents.
- `<AgentXRay />` shows the registered tools and recent calls during development.
- `dom2mcp/playwright` has helpers to list and call tools in tests.

## Limits

- The approval dialog is not a security boundary. An agent that can click in the page can also click "Approve", so check permissions on your server.
- Redaction finds common secret formats, not all of them. Do not return data that the agent must not see.
- Sanitized output is meant for a model. Use DOMPurify before you render it as HTML.
- WebMCP is still a draft and changes often. The [guide](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md) lists what works in which Chrome version.

If you only want WebMCP tools in Chrome, [`use-webmcp-tool`](https://www.npmjs.com/package/use-webmcp-tool) is smaller. For sites you do not control, use [`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp).

## Documentation

- [Guide and API reference](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md)
- [Security policy and threat model](https://github.com/ytahirkose/dom2mcp/blob/main/SECURITY.md)
- [Changelog](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)
- For coding agents: [AGENTS.md](https://github.com/ytahirkose/dom2mcp/blob/main/AGENTS.md), [llms.txt](https://github.com/ytahirkose/dom2mcp/blob/main/llms.txt)

MIT © [Yaşar Tahir Köse](https://github.com/ytahirkose)
