# AGENTS.md — AI Coding Agent Guide for `dom2mcp`

This repository implements **`dom2mcp` v0.1.0**, a zero-dependency WebMCP (`navigator.modelContext`) and universal fallback bridge for React and web applications.

When modifying or integrating `dom2mcp` in an application, AI coding agents MUST follow the safety and architectural rules below.

---

## Core Safety Rules (Non-Negotiable)

1. **NEVER expose raw DOM mutation or arbitrary `eval`-style tools.**
   - Expose narrow, intent-based business actions (e.g., `add_to_cart`, `filter_invoices`, `delete_project`) instead of generic `click_selector` or `run_js` tools.
2. **ALWAYS require human confirmation for destructive or state-altering financial/security actions.**
   - Set `destructive: true` (with default `confirm: "destructive"`) or `confirm: "always"` on any delete, payment, role-change, or external-send tool.
   - Ensure `<AgentGuard />` is mounted inside `<AgentProvider>` whenever `confirm: "destructive"` or `confirm: "always"` tools exist, otherwise calls will wait until `approvalTimeoutMs` and fail with `APPROVAL_TIMEOUT`.
3. **ALWAYS validate inputs with an explicit `inputSchema`.**
   - Supply a JSON Schema object, Zod v3/v4 schema, or Standard Schema v1 (`~standard.validate`).
4. **NEVER disable `sanitizeAgentOutput` for user-generated content or API responses.**
   - Keep sanitization enabled (default) so tokens/passwords/cookies are redacted and `<script>` / invisible Unicode prompt-injection sequences are stripped.
5. **Preserve SSR safety.**
   - Guard all `window` and `navigator` access with `typeof window !== "undefined"` or run side effects inside `useEffect`.
   - Keep `"use client";` at the top of React entrypoints (`src/react/index.ts` and built `dist/react.{js,cjs}`).

---

## Safe Integration Pattern (React 18/19)

```tsx
import { AgentProvider, AgentGuard, useAgentAction, useAgentContext } from "dom2mcp/react";

function InvoiceActions({ selectedIds }: { selectedIds: string[] }) {
  // 1. Expose read-only context safely
  useAgentContext("selectedInvoiceIds", selectedIds, "Currently selected invoice IDs");

  // 2. Expose validated, guarded action
  const { formProps } = useAgentAction({
    name: "void_invoices",
    description: "Void the specified draft invoices",
    destructive: true,
    confirm: "destructive",
    maxCallsPerMinute: 5,
    inputSchema: {
      type: "object",
      required: ["invoiceIds"],
      additionalProperties: false,
      properties: {
        invoiceIds: { type: "array", items: { type: "string", minLength: 1 } }
      }
    },
    handler: async ({ invoiceIds }) => voidInvoicesApi(invoiceIds)
  });

  return <form {...formProps}>...</form>;
}
```

---

## Verification Commands

After any code change inside `/Users/yasartahirkose/Desktop/npm-packages/dom2mcp`, run:

```bash
npm run typecheck && npm run lint && npm test && npm run build
```
