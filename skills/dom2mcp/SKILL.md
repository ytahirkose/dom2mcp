---
name: dom2mcp
description: Exposes the actions of a React or web app as tools for AI agents (Chrome WebMCP, MCP clients, Vercel AI SDK) with the dom2mcp package. Use when adding agent tools, WebMCP support or an approval dialog to a web app, when connecting an MCP client to a running web app with `npx dom2mcp mcp <url>`, or when calling such tools from Playwright.
---

# Add agent tools to a web app with dom2mcp (v3.0.4)

## 1. Pick the import

| Situation | Import |
| --- | --- |
| React 18 or 19 | `dom2mcp/react` |
| No React, HTML forms, AI SDK | `dom2mcp` |
| Playwright tests | `dom2mcp/playwright` |
| MCP client or terminal | `npx dom2mcp mcp <url>`, `list <url>`, `call <url> <tool> [json]` |

## 2. Mount the provider and the approval dialog

```tsx
import type { ReactNode } from "react";
import { AgentGuard, AgentProvider } from "dom2mcp/react";

export function AgentTools({ children }: { children: ReactNode }) {
  return (
    <AgentProvider>
      {children}
      <AgentGuard />
    </AgentProvider>
  );
}
```

Without `<AgentGuard />`, tools that need approval time out. In Next.js this file needs `"use client"`.

## 3. Register an action

```tsx
import { useAgentAction } from "dom2mcp/react";

type Ticket = { title: string; priority: "low" | "high" };

export function NewTicket({ createTicket }: { createTicket: (ticket: Ticket) => Promise<{ id: string }> }) {
  const { formProps, isRunning, lastError } = useAgentAction<Ticket>({
    name: "create_ticket",
    description: "Create a support ticket",
    declarative: "auto",
    inputSchema: {
      type: "object",
      required: ["title", "priority"],
      additionalProperties: false,
      properties: {
        title: { type: "string", minLength: 3, maxLength: 120 },
        priority: { type: "string", enum: ["low", "high"] },
      },
    },
    handler: (ticket) => createTicket(ticket),
  });

  return (
    <form {...formProps}>
      <input name="title" />
      <select name="priority">
        <option>low</option>
        <option>high</option>
      </select>
      <button type="submit" disabled={isRunning}>Create</button>
      {lastError && <p role="alert">{lastError}</p>}
    </form>
  );
}
```

- `name` must match `/^[a-zA-Z0-9._-]{1,128}$/`.
- Every property of the schema needs a form field with the same `name`. For actions without a form, call `invoke(args)` from a button instead.
- `declarative: "auto"` stops Chrome from registering the form a second time.
- Set `destructive: true` on anything that deletes, pays or sends. Set `readOnlyHint: true` on tools that only read.
- Set `untrustedContentHint: true` when the result contains text written by other people.
- With an `outputSchema`, the result must match it. Leave out secrets, because redaction changes the result.

## 4. Share read-only state

`useAgentContext("route", pathname, "Current route")` makes a value readable for agents. Never put secrets in it.

## 5. Other sources of tools

- `scanDeclarativeTools({ bridge, observe: true })` registers `<form toolname="..." tooldescription="...">` elements.
- `bridge.waitUntilReady(promise)` tells agents that tools are still being loaded. `await bridge.whenReady()` waits for them.
- `createVercelAITools(bridge, { jsonSchema })` returns tools for `generateText` and `streamText`. Import `jsonSchema` from `ai`; without it the AI SDK rejects the schemas.

## 6. Check the result

Start the app, then run `npx dom2mcp list http://localhost:3000`. It prints every tool the page registered.

## Do not

- expose generic tools such as `click_element` or `run_script`
- set `confirm: "never"` on a destructive tool
- set `unsafeExposeDevtools: true` in production
- rely on the approval dialog for permissions; check them on the server
