# Using dom2mcp: rules for coding agents

These rules are for agents that add `dom2mcp` v3.0.4 to an app, or connect to an app with `npx dom2mcp`.

## Rules

1. Expose narrow business actions such as `add_to_cart` or `void_invoices`. Never expose generic tools such as `click_selector` or `run_js`.
2. Set `destructive: true` or `confirm: "always"` on every tool that deletes, pays, sends or changes permissions, and mount `<AgentGuard />` inside `<AgentProvider>`. Without it these calls time out.
3. Check permissions on the server. An agent that can click in the page can approve its own request.
4. Give every tool with arguments an `inputSchema`. For JSON Schema, set `additionalProperties: false`. Tool names must match `/^[a-zA-Z0-9._-]{1,128}$/`.
5. Keep output sanitizing on. Set `untrustedContentHint: true` on tools that return text from other people, such as reviews or emails.
6. Never set `unsafeExposeDevtools: true` in production. It lets page scripts approve calls and read the audit log.
7. In Next.js, modules that import `dom2mcp/react` need `"use client"`.

## React

```tsx
import type { ReactNode } from "react";
import { AgentGuard, AgentProvider, useAgentAction, useAgentContext } from "dom2mcp/react";

export function InvoiceActions({
  selectedIds,
  voidInvoices,
}: {
  selectedIds: string[];
  voidInvoices: (ids: string[]) => Promise<void>;
}) {
  useAgentContext("selectedInvoiceIds", selectedIds, "Currently selected invoices");

  const { invoke, isRunning, lastError } = useAgentAction<{ invoiceIds: string[] }>({
    name: "void_invoices",
    description: "Void the given draft invoices",
    destructive: true,
    maxCallsPerMinute: 5,
    inputSchema: {
      type: "object",
      required: ["invoiceIds"],
      additionalProperties: false,
      properties: {
        invoiceIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      },
    },
    handler: ({ invoiceIds }) => voidInvoices(invoiceIds),
  });

  return (
    <>
      <button
        type="button"
        disabled={isRunning || selectedIds.length === 0}
        onClick={() => void invoke({ invoiceIds: selectedIds })}
      >
        {isRunning ? "Voiding..." : "Void selected"}
      </button>
      {lastError && <p role="alert">{lastError}</p>}
    </>
  );
}

export function Root({ children }: { children: ReactNode }) {
  return (
    <AgentProvider>
      {children}
      <AgentGuard />
    </AgentProvider>
  );
}
```

If the arguments are form fields, spread `formProps` onto the `<form>` instead of calling `invoke`. Every property of the schema then needs a field with the same `name`.

## Terminal and MCP

```bash
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000 --headed

npx dom2mcp list http://localhost:3000 --json
npx dom2mcp call http://localhost:3000 search_catalog '{"query":"keyboard"}'
```

`--headed` shows the browser, which a person needs in order to approve calls.

## Playwright

```ts
import { expect, test } from "@playwright/test";
import { callPageTool, getPageTools, waitForPageReady } from "dom2mcp/playwright";

test("search", async ({ page }) => {
  await page.goto("http://localhost:3000");
  await waitForPageReady(page);
  expect((await getPageTools(page)).map((tool) => tool.name)).toContain("search_catalog");
  const result = await callPageTool(page, "search_catalog", { query: "keyboard" });
  expect(result.ok).toBe(true);
});
```

## Common mistakes

- **A form that Chrome registers twice.** Chrome registers `<form toolname>` by itself. Pass `declarative: "auto"` to `useAgentAction` when you spread `formProps`.
- **AI SDK tools without `jsonSchema`.** Use `createVercelAITools(bridge, { jsonSchema })` with `jsonSchema` from `ai`. The SDK rejects plain JSON Schema objects.
- **Results that do not match the `outputSchema`.** The CLI reports `[OUTPUT_SCHEMA_MISMATCH]` although the tool ran. The sanitizer redacts secrets and cuts arrays to 100 items, which can cause this.
- **Slow regular expressions.** Patterns such as `(a+)+` are refused, and quadratic ones are refused for long strings. Write unambiguous patterns and set `maxLength`.
- **Zod schemas created during render.** Define them at module level.
- **Tools that load later.** Call `bridge.waitUntilReady(promise)`, so that agents wait for them.

The [guide](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md) has the full reference.
