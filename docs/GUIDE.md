# dom2mcp Guide & Reference

Complete guide for **`dom2mcp` v3.0.0** — Chrome WebMCP (`document.modelContext`, legacy `navigator.modelContext` fallback), `waitForToolsUntil()`, declarative form auto-discovery, Vercel AI SDK adapter, local stdio MCP CLI bridge (`npx dom2mcp mcp`) with MCP Resources, and universal browser AI agent bridge with schema validation, human-in-the-loop approval guards, output sanitization, and Playwright helpers.

- **[Live Interactive Playground →](https://ytahirkose.github.io/dom2mcp/)**
- **[Changelog →](https://github.com/ytahirkose/dom2mcp/blob/main/CHANGELOG.md)**

---

## Why `dom2mcp`?

| Browser Agents Scraping Raw DOM | `dom2mcp` WebMCP + Universal Fallback Bridge |
| --- | --- |
| Fragile CSS/XPath selectors break on UI refactors | Typed contracts via Standard JSON Schema v1, Zod v3/v4, or JSON Schema |
| Burns context tokens parsing raw HTML trees | Concise tool specs + live read-only `get_page_context` |
| Breaks when `modelContext` is unavailable | Registers on `document.modelContext` / `navigator.modelContext` **and** `window.__DOM2MCP__` |
| Unchecked clicks & prompt-injection risks | Privilege-isolated facade, `<AgentGuard />` HITL modal, rate limits, and `sanitizeAgentOutput` |

---

## Chrome WebMCP & Universal Fallback

`dom2mcp` targets the WebMCP API that Chrome currently ships, keeps fallbacks for older builds, and works the same way in browsers without WebMCP (Safari, Firefox, Electron, Playwright, embedded AI sidebars) through `window.__DOM2MCP__`.

### What Chrome ships today, and what `dom2mcp` does with it

| Chrome WebMCP API | Status in Chrome | `dom2mcp` behaviour |
| --- | --- | --- |
| `document.modelContext` | Current entry point (`navigator.modelContext` deprecated in 150, removed in 152) | Checked first; `navigator.modelContext` is still used as a fallback for older builds |
| `registerTool(tool, { signal })` | Current; returns a Promise that rejects on duplicate names / invalid schemas | Called with an `AbortController` signal; rejections go to `onNativeError` |
| Unregistering | `unregisterTool()` removed in 148 — abort the signal instead | Aborts the signal; still calls `unregisterTool()` when a legacy build has it |
| `provideContext()` / `clearContext()` | Removed in 147 | Used only when `registerTool` is absent (legacy builds) |
| `execute(input, { signal })` | Current (153+) | The signal is forwarded to `callTool()`: agent cancellation aborts a pending approval and the handler's `ctx.signal` |
| `annotations` | `readOnlyHint`, `consequentialHint`, `untrustedContentHint` (149+), `debugging` (156+); WebMCP has no `destructiveHint` | All are emitted when set (`debugging: true` → `annotations.debugging`); `destructiveHint` is also sent for MCP-style consumers and ignored by Chrome |
| `outputSchema` | Optional (159+); agents expect results that match it | Emitted when the tool has one, and `execute()` then returns the (sanitized) value itself. Tools without an `outputSchema` return `{ content: [{ type: "text", text }] }` |
| `waitForToolsUntil(promise)` | 160+ | `bridge.waitUntilReady(promise)` forwards to it; `bridge.whenReady()` works everywhere |
| `client.requestUserInteraction()` | Legacy (no longer in the spec) | Used around `<AgentGuard />` approval only when the browser passes it; fails closed otherwise |

The spec draft (December 2026) has moved ahead of what Chrome ships: tools are registered on a new `window.toolManager` object, the boolean hints become `effectHint` / `outputTrustHint` / `audienceHint`, and `toolactivated` / `toolcancel` are gone. No browser implements this yet, so `dom2mcp` does not use it. Native registration is isolated in one module of the bridge; app code that calls `registerTool()` / `useAgentAction()` will not have to change.

### Tool hints

```ts
bridge.registerTool({
  name: "read_reviews",
  description: "Read the latest product reviews",
  readOnlyHint: true,          // WebMCP + MCP
  untrustedContentHint: true,  // WebMCP: result is user-generated content, treat as data
  idempotentHint: true,        // MCP export / CLI only
  openWorldHint: false,        // MCP export / CLI only
  handler: () => api.reviews(),
});
```

### Declarative attributes and duplicate names

Chrome registers a `<form toolname="..." tooldescription="...">` as a declarative tool by itself. `useAgentAction()` registers the same tool imperatively **and**, by default (`declarative: true`), puts those attributes on `formProps`, so in Chrome the second registration is rejected (`InvalidStateError`) and the agent sees the form-derived schema instead of your Zod schema, annotations and `outputSchema`. `dom2mcp` logs one `console.warn` per name when this happens. Pick one. Registering one name twice with `registerTool()` / `useAgentAction()` is different: the newest registration is the one agents get, and the earlier one comes back when it is unregistered; `invoke()` and `formProps` of each component always run their own handler.

```tsx
useAgentAction({ name: "submit_order", description: "...", declarative: "auto", handler });
// "auto": omit toolname/tooldescription while native registerTool exists (Chrome),
// keep them elsewhere (non-Chrome / DOM-reading agents). SSR + hydration keep them;
// the native tool is registered right after hydration drops them (no duplicate).
useAgentAction({ name: "submit_order", description: "...", declarative: false, handler });
// false: never emit them (only data-agent-action stays).
```

### Observing native failures

Chrome rejects `registerTool()` for duplicate names (for example when a declarative `<form toolname>` already registered the same name) or invalid schemas. The fallback registry keeps working either way; pass `onNativeError` to see why a tool is missing from the browser's list:

```ts
const bridge = createAgentBridge({
  onNativeError: (error, { operation, toolName }) =>
    console.warn(`[webmcp] ${operation} failed for ${toolName ?? "-"}`, error),
});
```

### Privilege-isolated `window.__DOM2MCP__` facade

- By default (`unsafeExposeDevtools: false`), `window.__DOM2MCP__` exposes **only** `{ version, listTools, callTool, getContext, listResources, readResource, whenReady, detectWebMcpSupport }`. Approval (`approve`, `reject`), `getPendingApprovals`, `getAuditLog`, and raw `bridge` controls are **never** exposed to page scripts unless explicitly opted in for local debugging.
- Multi-provider ownership protection prevents secondary `<AgentProvider>` mounts from clobbering an active `window.__DOM2MCP__` owner and hands off ownership cleanly on unmount.

---

## Vercel AI SDK

AI SDK v5+ only accepts Zod, Standard Schema, or `jsonSchema()`-wrapped schemas as `inputSchema`. Pass the `jsonSchema` helper so `dom2mcp` can wrap its JSON Schemas without depending on `ai`:

```ts
import { generateText, jsonSchema } from "ai";
import { createVercelAITools } from "dom2mcp";

const { text } = await generateText({
  model,
  tools: createVercelAITools(bridge, { jsonSchema, include: ["search_catalog", "cart.add"] }),
  prompt: "Add the cheapest 75% keyboard to my cart",
});
```

Every `execute()` goes through `bridge.callTool()` (validation, rate limits, `<AgentGuard />` approval, sanitization, audit log). Names such as `cart.add` are exposed as `cart_add`. Failed calls throw `[CODE] message` so the SDK reports a tool error; pass `throwOnError: false` to receive the raw `AgentCallResult` instead.

---

## Zod / Standard Schema / JSON Schema Examples

`toJsonSchema(schema)` and `validateArgs(schema, input)` support Standard JSON Schema v1 (`~standard.jsonSchema`), `.toJSONSchema()`, Zod v3/v4, Standard Schema v1 (`~standard.validate`), and plain JSON Schema objects — with zero bundle dependencies:

```tsx
import { z } from "zod"; // optional peer/app dependency
import { useAgentAction } from "dom2mcp/react";

const InvoiceSchema = z.object({
  customerEmail: z.string().email().describe("Customer billing email"),
  amountUsd: z.number().positive().describe("Invoice total in USD"),
  notes: z.string().max(200).optional(),
});

export function InvoiceForm() {
  const { formProps, isRunning, lastError } = useAgentAction<z.infer<typeof InvoiceSchema>>({
    name: "create_invoice",
    title: "Create Invoice",
    description: "Create a draft customer invoice",
    inputSchema: InvoiceSchema,
    maxCallsPerMinute: 10,
    handler: async (args) => api.createInvoice(args),
  });

  return (
    <form {...formProps}>
      <input name="customerEmail" type="email" required toolparamdescription="Customer email address" />
      <input name="amountUsd" type="number" required toolparamdescription="Invoice amount in USD" />
      <button type="submit" disabled={isRunning}>Create Invoice</button>
      {lastError && <p role="alert">{lastError}</p>}
    </form>
  );
}
```

`<form {...formProps}>` automatically calls `event.preventDefault()`, extracts and coerces `FormData`, emits declarative WebMCP attributes (`toolname`, `tooldescription`, `toolautosubmit`, `data-agent-action`; see `declarative` above), and integrates `event.agentInvoked` / `event.respondWith()`.

Zod schemas are validated with `safeParseAsync` when available, so async refinements (`.refine(async ...)`) and async transforms work. Define schemas at module scope: an inline schema is a new object on every render and is converted to JSON Schema each time.

`toolparamtitle` is a legacy attribute (Chrome removed it in 148). `scanDeclarativeTools` still copies it into the field's schema `title`; use `toolparamdescription` for text the agent should read.

---

## Human-in-the-Loop `<AgentGuard />` & shadcn/ui Block

Install the shadcn v4 registry block directly:

```bash
npx shadcn@latest add https://raw.githubusercontent.com/ytahirkose/dom2mcp/main/registry/agent-guard.json
```

Or customize `<AgentGuard />` using `renderPrompt` with shadcn/ui `AlertDialog`:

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
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export function ShadcnAgentGuard() {
  return (
    <AgentGuard
      renderPrompt={({ pending, formattedArgs, approve, reject }) => (
        <AlertDialog open onOpenChange={(open) => !open && reject("Dismissed")}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Approve agent action: {pending.toolName}?</AlertDialogTitle>
              <AlertDialogDescription>{pending.description}</AlertDialogDescription>
            </AlertDialogHeader>
            <pre className="rounded bg-muted p-3 text-xs overflow-auto">
              <code>{formattedArgs}</code>
            </pre>
            {pending.argsAltered && (
              <p className="text-xs">
                Shortened or redacted for display. The tool receives the full arguments.
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel onClick={() => reject("User cancelled")}>Reject</AlertDialogCancel>
              <AlertDialogAction onClick={approve}>Approve</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    />
  );
}
```

`<AgentGuard />` portals to `document.body` (SSR-safe), uses React `useId()`, and opens a native modal `<dialog>`: it stays usable above an application dialog that is already open, the page behind it is inert, focus starts on Reject and returns on close, and `Escape` rejects. Queued requests are shown one at a time; a prompt that directly follows another one ignores clicks for half a second, so a double click cannot answer two requests (with `renderPrompt`, `approve()` does this). With `renderPrompt`, keyboard handling (including `Escape`) is left to your custom prompt.

> **Not a security boundary:** `<AgentGuard />` is a UX confirmation step. An agent able to drive the DOM (click, dispatch events, run page scripts) can click "Approve" itself. Enforce authorization for sensitive operations server-side.

---

## Playwright Integration (`dom2mcp/playwright`)

Discover and invoke `dom2mcp` actions from Playwright without brittle DOM selectors:

```ts
import { test, expect } from "@playwright/test";
import { getPageTools, callPageTool, getPageContext, detectPageWebMcpSupport } from "dom2mcp/playwright";

test("checkout flow via dom2mcp", async ({ page }) => {
  await page.goto("http://localhost:3000");

  const support = await detectPageWebMcpSupport(page);
  const tools = await getPageTools(page);
  expect(tools.some((t) => t.name === "add_to_cart")).toBe(true);

  const res = await callPageTool(page, "add_to_cart", { sku: "kb_75", qty: 1 });
  expect(res.ok).toBe(true);

  const ctx = await getPageContext(page);
  expect(ctx.cart).toBeDefined();
});
```

---

## Local Stdio MCP CLI Bridge (`npx dom2mcp`)

Bridge any live web app exposing `window.__DOM2MCP__` directly to Claude Code, Cursor, Codex, or your terminal without custom glue code:

```bash
# 1. Register as a zero-dependency stdio JSON-RPC 2.0 MCP server in Claude Code
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000

# 2. List all registered page tools & live page context from terminal
npx dom2mcp list http://localhost:3000
npx dom2mcp list http://localhost:3000 --json

# 3. Call a tool directly on the live page (recorded with source: "mcp-cli")
npx dom2mcp call http://localhost:3000 add_to_cart '{"sku":"kb_75"}'
```

How `dom2mcp mcp <url>` works:
- Connects lazily on the first `tools/list` or `tools/call` using project-installed `playwright` / `playwright-core`, or launches an installed Chrome / Chromium / Edge itself, controlled over a private pipe (`--remote-debugging-pipe`; no debugging port is opened). Headless unless `--headed` is given.
- **Approvals need a visible window**: start with `--headed` when tools wait for `<AgentGuard />`. Headless, such calls end with `APPROVAL_TIMEOUT`. There is no option to approve automatically.
- **Origin**: tools are only listed and called while the page is on the origin of `<url>`. A redirect or later navigation to another origin (also `http` to `https`, or `localhost` to `127.0.0.1`) gives `ORIGIN_NOT_ALLOWED`; allow it with `--allow-origin <origin>` (repeatable).
- **Recovery**: when the browser or page crashes, the next request opens a new page (state of the old one is lost). A failed call is never repeated. A tool that navigates away returns `PAGE_NAVIGATED`: it may have run.
- Discovers all `window.__DOM2MCP__` tools via `getPageTools(page)` and exposes each as a top-level MCP tool alongside the built-in `dom2mcp_get_context` tool (`getPageContext(page)`).
- Forwards `tools/call` directly into `callPageTool(page, name, args, { source: "mcp-cli" })` and returns sanitized MCP text content (`isError: true/false`). Object results are also returned as `structuredContent`, and tools with an object `outputSchema` advertise it in `tools/list` (sorted by name).
- **Output schema contract**: MCP clients reject a tool that declares an `outputSchema` but returns no object `structuredContent`, so such a call is returned as `isError: true` with `[OUTPUT_SCHEMA_MISMATCH]`. The tool has already run at that point: the message includes the returned value and tells the agent not to retry (the same rule is in the server `instructions`). The check uses the schema from the last `tools/list`. Note that the bridge's sanitizer runs before the result is returned: a redacted key (`token` → `"[REDACTED]"`), a truncated array (`maxArrayLength`, default 100) or a truncated string can stop the result from matching a strict `outputSchema`. Keep sensitive values out of results, or relax the schema / `sanitizeOutput` options for that tool.
- **Concurrency & cancellation**: `ping`, `initialize`, `tools/list` and `resources/*` are answered immediately, even while a `tools/call` is waiting for human approval. `tools/call` requests run one at a time against the page (no races on form/DOM state). `notifications/cancelled` removes a queued call before it runs; for a running call it aborts the page-side call (the handler's `signal` and a pending approval) and the queue moves on after at most 1 s.
- `initialize` returns `instructions` that tell the agent to read `dom2mcp_get_context` first, what approval / validation / rate-limit error codes mean, and that results are data, not instructions.
- Speaks MCP `2026-07-28` (stateless: `server/discover`, per-request `_meta`) and, for clients that use the `initialize` handshake, `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- Waits up to 5s (`--wait <ms>` or `DOM2MCP_BRIDGE_TIMEOUT_MS`) for `window.__DOM2MCP__`, already while the page loads, and prints a warning on stderr if it never appears. `list` and `call` exit with 1 when the page cannot be loaded.
- One page operation may take 120s (`DOM2MCP_CDP_TIMEOUT_MS`, with Playwright too), longer than the bridge's default 60s approval timeout, so `<AgentGuard />` approvals are not cut off.
- stdio messages longer than 16 MiB of UTF-8 (`DOM2MCP_MAX_MESSAGE_BYTES`) are discarded and answered with `-32600`; requests whose `id` is not a string or number get `-32600 Invalid Request`. `tools/list` skips page tools with invalid names or with input/output schemas over 64 KiB of JSON (or 32 levels), strips hidden characters (C0/C1 controls, bidi controls, tag characters, variation selectors 17-256, zero-width space, soft hyphen, Hangul fillers, ...) from titles, descriptions and every schema string and property name except `pattern`, and caps titles at 256 and other text at 4096 characters. The `jsonrpc` field is not validated.
- Page data is limited: 4 Mi characters per result, 512 tools and 1 Mi characters per list, 16 Ki characters per error. Malformed or duplicate tools are skipped with a note on stderr. Downloads are denied; without `--headed`, `alert` / `confirm` / `prompt` are dismissed.
- Closes the browser and removes its temporary profile on `SIGINT` / `SIGTERM` / `SIGHUP`. When stdin closes, queued calls are dropped and a running one gets 1.5 s; for scripts use `list` or `call`.
- The browser runs with its sandbox. Where that cannot start (some containers, root), pass `--no-sandbox`, and only for pages you trust.
- Runtime: Node >= 22.12. Uses `playwright` / `playwright-core` when the project has it, otherwise an installed Chrome/Edge directly.

---

## Security & Sanitization Guarantees

- **Tool Name Validation**: Enforces `/^[a-zA-Z0-9._-]{1,128}$/` eagerly at registration time.
- **ReDoS guard for schema patterns**: JSON Schema `pattern`s run against agent-controlled input. `validateArgs` compiles them without flags (1.6.0 semantics) unless they use `\p{...}`, `\P{...}` or `\u{...}` or are valid only with `u` (then with `u`; a `\p{...}` pattern that is invalid with `u` is an invalid pattern, never literal text), rejects patterns longer than 256 characters, and (since 1.7.0) analyses each pattern's position automaton before running it. Rejected for every input with `VALIDATION_ERROR: schema pattern rejected (ReDoS guard: ...)`: exponential ambiguity (`(a+)+`, `(a*)*`, `(a|a)*`, `(\w|\d)*`, `(a?b|b)*`, `(a|a){2,}`), finite ambiguity above about 1024 paths (`(a+){2,100}`, `(a|a){1,100}`, `(a{1,10}){1,10}`, `(a|a){10}(a|a){10}(a|a){8}`, `(a|a|a|a|a|a|a|a){10}`, `a{0,3}` repeated 14 times), and patterns too complex to analyse within 1M counted steps (deterministic; about 10-50 ms, for example `(?:[a-z]?){300}`). Super-linear patterns run only on strings up to a safe length: quadratic 5,000 characters divided by the square root of their finite ambiguity (unanchored `\w+x`, `\d+$`, `^[^\s@]+@[^\s@]+\.[^\s@]+$`: 3,535), cubic 100 (`^\S+@\S+\.\S+$`, `^a*a*a*b$`), O(n^4) 39, O(n^5) 21. The work exponent is the length of the longest chain of loops that one input can traverse in several ways, +1 for an unanchored pattern whose loops can fail, and lookarounds re-run inside a loop or after a variable-length part add their own cost (`^(?:(?!.*password.*=).)*$` is cubic; `^(?:(?!foo).)*$` and `^(?=.*[A-Z])(?=.*\d).{8,}$` stay linear). Accepted: unambiguous patterns, including delimited repeats (`(\d+\.){3}\d+`, full IPv6, `[a-z0-9]+(-[a-z0-9]+)*`, `^(?:\s*\w+\s*,){0,49}\s*\w+\s*$`), Zod's `email`, `html5Email`, `hostname` and `domain`, `(a|ab)+`, `(foo|far)+`, and backreferences (modelled as an optional copy of the group: `^(.)\1+$`, validator.js MAC addresses). `\p{...}` is analysed exactly (2.0.0) and `(?i:...)` as case-insensitive; `(?s:...)` (`.` matches line terminators) and `(?m:...)` (`^` is a line start, not an anchor) are followed exactly (1.7.1). Regex modifiers need engine support (Chrome 125+, Node 23+): on engines without them, for example Node 22, a pattern using them is invalid and fails with `invalid schema regex pattern` on every call. Patterns derived from HTML `pattern` attributes by `scanDeclarativeTools` are compiled with `u` (per code point, as browsers do with `v`; 1.7.1). Outside production builds (`NODE_ENV !== "production"`), registering a tool with a JSON Schema pattern that is rejected, or length-limited while the string has no `maxLength` within that limit, logs one `console.warn` per tool + property (Zod / Standard Schema regexes are run by those libraries and not checked). This is an analysis of the pattern, not a proof of safety or a time limit: set `maxLength` on patterned strings. Bounded repeats such as `.{0,200}` count towards the length limits, and a call is refused once its patterns together exceed a work and time budget (2.0.0).
- **JSON Schema keywords**: `validateArgs` enforces the 2020-12 validation keywords, including `not`, `if`/`then`/`else`, `contains`, `propertyNames`, `min`/`maxProperties`, `dependentRequired`, `dependentSchemas` and local references. Broken local references and an empty `anyOf` / `oneOf` refuse every input. Not enforced: `format`, `unevaluatedProperties` / `unevaluatedItems`, `$dynamicRef` and remote `$ref`s; the last three log a warning at registration. String lengths count code points, as the specification says. Also enforces `additionalProperties: false` even when `properties` is omitted, and validates `exclusiveMinimum`, `exclusiveMaximum`, and tuple `prefixItems`.
- **Tokenized Key + Value-Level Secret Redaction**:
  - Redacts sensitive keys on tokenized words (`password`, `token`, `secret`, `authorization`, `auth`, `cookie`, `apiKey`, `privateKey`, `accessKey`, `jwt`, `sessionId`, `csrf`, `creditCard`, `cvv`, `ssn`, and since 1.7.1 `pwd`, `apiKeys`, `accessTokens`, `refreshTokens`, `authTokens`, …) without mangling benign words like `"secretary"`, `"tokenizer"`, `"author"`, or `"maxTokens"`.
  - Since 2.0.0 also joined and acronym names (`DBPassword`, `CSRFToken`, `accesstoken`); metadata such as `token_count` or `nextPageToken`, booleans and `null` are kept.
  - Redacts leaked string secrets in payloads and thrown `Error` messages: JWTs (`eyJ...`), `Authorization: Basic ...` headers whose value decodes to `user:password` (1.7.1), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...` / `ASIA...`, `glpat-...`, `npm_...`, `whsec_...`, `xapp-...`, database URLs, and `-----BEGIN ... PRIVATE KEY-----` blocks.
- **Prompt-Injection Stripping & Tree Budgets**:
  - Best-effort (not a full HTML sanitizer — use DOMPurify before rendering output as HTML): strips invisible Unicode characters (`\u200B-\u200F`, `\u202A-\u202E`, `\u2060-\u206F`, `\uFEFF`, Unicode Tag blocks) **first**, so zero-width characters cannot hide payloads from the next steps; then strips HTML comments (`<!--...-->`), `<script>`, `<style>`, `<noscript>`, `<template>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<meta>`, `<base>`, inline `on*=` handlers, and `javascript:` / `vbscript:` / `data:text/html` URLs in HTML attributes, Markdown links, and Markdown reference definitions (entity-encoded schemes such as `javascript&colon;` included). Since 1.7.1 start tags are read the way the browser's tokenizer reads them; `<` and `>` inside a tag (except the opening `<`) are written as `&lt;` / `&gt;`; from a tag that is never closed (no `>`, or an unclosed quote) every later `<` that could start markup is escaped; attribute scrubbing runs after Markdown blocking and secret redaction, a custom `redactedPlaceholder` is scrubbed too, truncation never leaves half a tag, and object keys and `RegExp` sources are scrubbed like values. SVG `to`/`from`/`by`/`values`, Markdown autolinks, backslash-escaped schemes and reference definitions inside block quotes or list items are also checked; the destination after every `](` and `]:` is checked on its own; a trailing bare `<` is escaped.
  - Enforces `maxOutputChars` (`8000`), `maxDepth` (`12`), `maxArrayLength` (`100`), `maxTotalChars` (`32000`), and circular reference breaking (`"[Circular]"`).

---

## Complete API Reference

### Core (`dom2mcp`)
- `createAgentBridge(options?)` / `getDefaultBridge()` — Scoped or SSR-safe singleton `AgentBridge` (`registerTool`, `unregisterTool`, `listTools`, `callTool`, `setContext`, `removeContext`, `getContext`, `approve`, `reject`, `getPendingApprovals`, `getAuditLog`, `clearAuditLog`, `mount`, `unmount`, `destroy`).
- `detectWebMcpSupport()` — Inspects `document.modelContext` and `navigator.modelContext`.
- `createVercelAITools(bridge?, { jsonSchema, include, exclude, signal, timeoutMs, throwOnError, rewriteNames, source })` — Vercel AI SDK tools record.
- `scanDeclarativeTools({ root, bridge, skipExisting, confirm, submitWithoutAutoSubmit, observe, emitActivityEvents })` — Registers `<form toolname>` forms; submits with `form.requestSubmit()` and returns `{ submitted, values, defaultPrevented?, reason? }` (`reason: "toolautosubmit_not_set" | "validation_failed" | "submit_disabled"`). HTML `pattern` is exported anchored (`^(?:pattern)$`) like browsers apply it; patterns invalid under the `v` flag or longer than 256 characters once anchored are not exported (the browser still checks them on submit). `root` may be a `ShadowRoot`. `observe: true` keeps tracking added/removed/changed forms (one re-scan per microtask batch; a change during a running call of that form is applied after the call); `emitActivityEvents: true` adds fallback-only `data-tool-form-active` / `data-tool-submit-active` attributes and `toolactivated` / `toolcancel` events on `window` (never when native WebMCP exists).
- `toJsonSchema(schema?)` / `validateArgs(schema, input)` — Universal schema conversion & validation.
- `sanitizeAgentOutput(value, options?)` — Recursive sanitizer & secret redactor.
- `exportToolsForProvider(tools, format)` / `bridge.exportTools(format)` — MCP / OpenAI / Anthropic / Vercel AI tool schemas (MCP annotations include `idempotentHint`, `openWorldHint`, and `untrustedContentHint` when set). OpenAI & Anthropic names are rewritten to `^[a-zA-Z0-9_-]{1,64}$`; `createProviderToolNameMap(names)` returns the original → provider name map.

### React 18/19 (`dom2mcp/react`)
- `<AgentProvider bridge? options?>` / `useAgentBridge()` — `<StrictMode>`-safe bridge provider.
- `useAgentAction(options)` — Registers tool + emits `formProps`, `invoke`, `isRunning`, `lastResult`, `lastError`, `webMcpSupported`. `declarative: true | false | "auto"` controls the declarative form attributes (default `true`).
- `useAgentContext(key, value, description?)` — Syncs live React state to `get_page_context`.
- `<AgentGuard renderPrompt? approveLabel? rejectLabel?>` — Portaled accessible HITL dialog.
- `<AgentXRay defaultOpen? position? pulseDurationMs?>` — Portaled inspector HUD & `[data-agent-action]` pulse.

### CLI Binary (`dom2mcp`)
- `dom2mcp mcp <url>` — Starts stdio JSON-RPC 2.0 MCP server (`initialize` with `instructions`, `notifications/initialized`, `notifications/cancelled`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/read`).
- `dom2mcp list <url> [--json]` — Prints registered tools & `get_page_context` entries.
- `--wait <ms>` (all commands) — Max wait for `window.__DOM2MCP__` after page load (default 5000).
- `dom2mcp call <url> <toolName> [argsJson]` — Invokes a live tool (`source: "mcp-cli"`) and prints JSON result.
- `dom2mcp --version` / `--help` — Prints version or usage help.

### Error Codes
`TOOL_NOT_FOUND`, `RATE_LIMIT_EXCEEDED`, `VALIDATION_ERROR`, `APPROVAL_REJECTED`, `APPROVAL_TIMEOUT`, `EXECUTION_TIMEOUT`, `EXECUTION_ERROR`, `ABORTED`, `TOOL_UNREGISTERED` (the tool was unregistered while the call waited for validation or approval), `BRIDGE_UNMOUNTED` (pending approval cancelled because the bridge was unmounted/destroyed), `BRIDGE_NOT_FOUND`.
