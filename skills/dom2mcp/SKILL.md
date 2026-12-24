---
name: dom2mcp
description: Safely expose React and web app actions/forms to Chrome WebMCP (document.modelContext, legacy navigator.modelContext) and non-Chrome browser AI agents with schema validation, Playwright helpers, and human approval guards.
---

# `dom2mcp` Integration Skill (v2.0.1)

Use this skill when making a React, TypeScript, or vanilla web application controllable by browser AI agents or connecting an MCP client directly via `npx dom2mcp mcp <url>`.

## Step 1: Choose the Entrypoint

- **React 18/19 app**: Import from `dom2mcp/react` (`AgentProvider`, `useAgentAction`, `useAgentContext`, `AgentGuard`, `AgentXRay`).
- **Vanilla JS/TS, declarative HTML forms, or Vercel AI SDK**: Import from `dom2mcp` (`createAgentBridge`, `getDefaultBridge`, `detectWebMcpSupport`, `scanDeclarativeTools`, `createVercelAITools`, `exportToolsForProvider`).
- **Playwright / Browser E2E Runners**: Import from `dom2mcp/playwright` (`getPageTools`, `callPageTool`, `getPageContext`, `listPageResources`, `readPageResource`, `waitForPageReady`).
- **Terminal / Claude Code MCP Bridge**: Run `npx dom2mcp mcp <url>` (supports tools + MCP `resources/list` & `resources/read`), `npx dom2mcp list <url> [--json]`, or `npx dom2mcp call <url> <toolName> [argsJson]`.

## Step 2: Wrap the Root with `<AgentProvider>` and `<AgentGuard />`

Always mount `<AgentGuard />` inside `<AgentProvider>` so any `destructive: true` or `confirm: "always"` tool can request human approval. `<AgentProvider>` uses `mount()`/`unmount()` and is `<StrictMode>`-safe.

```tsx
import { AgentProvider, AgentGuard, AgentXRay } from "dom2mcp/react";

export function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <AgentProvider>
      {children}
      <AgentGuard />
      {process.env.NODE_ENV === "development" && <AgentXRay />}
    </AgentProvider>
  );
}
```

## Step 3: Expose Actions with `useAgentAction`

1. Choose a `name` matching `/^[a-zA-Z0-9._-]{1,128}$/` (prefer `snake_case`) and write a clear `description` (plus optional `title` and `outputSchema`).
2. Define a strict `inputSchema` (JSON Schema with `additionalProperties: false`, Zod v3/v4 schema, Standard Schema v1, or Standard JSON Schema v1).
3. Mark mutations that delete data, transfer funds, or change permissions with `destructive: true` (or `confirm: "always"`).
4. Set `readOnlyHint: true` and `confirm: "never"` for pure read queries.
5. Set `maxCallsPerMinute` on expensive or external-side-effect actions.
6. Spread `formProps` onto `<form {...formProps}>` — it emits `toolname`, `tooldescription`, `toolautosubmit?`, `data-agent-action`, and wires `onSubmit` (`preventDefault()`, `FormData`, and WebMCP `event.agentInvoked` / `event.respondWith()`). Pass `declarative: "auto"` so Chrome does not register the same form a second time as a declarative tool.
7. If you set `outputSchema`, return a plain object that matches it (no secrets: sanitizer redaction changes the shape).

```tsx
type Ticket = { title: string; priority: "low" | "medium" | "high" };

const { formProps, invoke, isRunning, lastError } = useAgentAction<Ticket>({
  name: "create_ticket",
  title: "Create Support Ticket",
  description: "Create a support ticket with title and priority",
  confirm: "destructive",
  destructive: false,
  maxCallsPerMinute: 10,
  declarative: "auto",
  inputSchema: {
    type: "object",
    required: ["title", "priority"],
    additionalProperties: false,
    properties: {
      title: { type: "string", minLength: 3, maxLength: 120 },
      priority: { type: "string", enum: ["low", "medium", "high"] }
    }
  },
  handler: async ({ title, priority }) => api.createTicket({ title, priority })
});
```

## Step 4: Expose Live Read-Only State with `useAgentContext`

Use `useAgentContext(key, value, description)` for non-sensitive UI state (active filters, cart summary, current route) so agents can call `get_page_context` or read MCP resource `dom2mcp://context/<encoded-key>` instead of scraping the DOM. Never put raw passwords, tokens, or secrets into `useAgentContext`.

## Step 5: Declarative Forms, Readiness & Vercel AI SDK

- Call `const cleanup = scanDeclarativeTools({ bridge })` to polyfill `<form toolname="..." tooldescription="...">` (`[toolparamdescription]`, `toolautosubmit`) across all browsers and frameworks. Add `observe: true` when forms mount later (SPA routes, dialogs).
- Call `bridge.waitUntilReady(promise)` during async SPA tool registration (forwards to Chrome 160+ `modelContext.waitForToolsUntil?.(promise)`), and `await bridge.whenReady()` (or `waitForPageReady(page)`) before listing/calling tools.
- Pass `createVercelAITools(bridge, { jsonSchema })` (`import { jsonSchema } from "ai"`) into Vercel AI SDK `generateText` / `streamText` so every execution stays protected by validation, `<AgentGuard />`, sanitization, and audit logging. AI SDK v5+ rejects raw JSON Schema objects, so `jsonSchema` is required there.
- Set `untrustedContentHint: true` on tools returning user-generated or third-party content.

## Step 6: Anti-Patterns to Avoid

- Do NOT expose generic `click_element` or `execute_script` tools.
- Do NOT enable `unsafeExposeDevtools: true` in production (`window.__DOM2MCP__` must remain an unprivileged facade).
- Do NOT omit `inputSchema` on parameterized tools.
- Do NOT set `confirm: "never"` on destructive operations.
- Do NOT omit `<AgentGuard />` when registering `destructive: true` or `confirm: "always"` tools.
- Do NOT pass `sanitize: false` unless explicitly required for trusted internal payloads.
