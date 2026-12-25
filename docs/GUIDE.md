# dom2mcp guide

This guide covers `dom2mcp` v3.0.4. For a first example see the [README](https://github.com/ytahirkose/dom2mcp#readme), or try the [live demo](https://ytahirkose.github.io/dom2mcp/).

- [Chrome WebMCP and the fallback](#chrome-webmcp-and-the-fallback)
- [Vercel AI SDK](#vercel-ai-sdk)
- [Schemas and forms](#schemas-and-forms)
- [Approvals](#approvals)
- [Playwright](#playwright)
- [MCP server and CLI](#mcp-server-and-cli)
- [Security](#security)
- [API reference](#api-reference)

---

## Chrome WebMCP and the fallback

Where the browser has WebMCP, `dom2mcp` registers your tools there. It also puts them on `window.__DOM2MCP__`, so agents can reach them in Safari, Firefox, Electron or a Playwright page too.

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

The spec draft (December 2026) has moved ahead of what Chrome ships: tools are registered on a new `window.toolManager` object, the boolean hints become `effectHint` / `outputTrustHint` / `audienceHint`, and `toolactivated` / `toolcancel` are gone. Chromium has an early version of it behind a flag. Chrome still ships `document.modelContext`, so that is what `dom2mcp` uses. Native registration is isolated in one module of the bridge; app code that calls `registerTool()` / `useAgentAction()` will not have to change.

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

Chrome registers every `<form toolname="..." tooldescription="...">` as a tool by itself. By default `useAgentAction()` puts these attributes on `formProps` and also registers the tool from JavaScript. Chrome then rejects the second registration with `InvalidStateError`, and the agent sees the schema derived from the form instead of yours. `dom2mcp` logs one warning per name when this happens. Choose one of the two:

```tsx
import { useAgentAction } from "dom2mcp/react";

useAgentAction({ name: "submit_order", description: "...", declarative: "auto", handler });
// "auto": omit toolname/tooldescription while native registerTool exists (Chrome),
// keep them elsewhere (non-Chrome / DOM-reading agents). SSR + hydration keep them;
// the native tool is registered right after hydration drops them (no duplicate).
useAgentAction({ name: "submit_order", description: "...", declarative: false, handler });
// false: never emit them (only data-agent-action stays).
```

Registering one name twice with `registerTool()` or `useAgentAction()` is allowed. Agents get the newest registration, and the earlier one comes back when the newest is removed. `invoke()` and `formProps` of a component always run that component's own handler.

### Observing native failures

Chrome rejects `registerTool()` for duplicate names (for example when a declarative `<form toolname>` already registered the same name) or invalid schemas. The fallback registry keeps working either way; pass `onNativeError` to see why a tool is missing from the browser's list:

```ts
import { createAgentBridge } from "dom2mcp";

const bridge = createAgentBridge({
  onNativeError: (error, { operation, toolName }) =>
    console.warn(`[webmcp] ${operation} failed for ${toolName ?? "-"}`, error),
});
```

### What `window.__DOM2MCP__` exposes

By default the object has only `version`, `listTools`, `callTool`, `getContext`, `listResources`, `readResource`, `whenReady` and `detectWebMcpSupport`. Approving calls and reading the audit log is possible only from your own code, through the bridge. `unsafeExposeDevtools: true` adds those functions for local debugging; do not use it in production.

When several bridges are mounted, the first one keeps `window.__DOM2MCP__`. It passes to the next when the first is unmounted.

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

## Schemas and forms

`inputSchema` and `outputSchema` accept a JSON Schema object, a Zod 3 or 4 schema, or any Standard Schema (Valibot, ArkType and others). A Standard Schema that cannot be converted to JSON Schema, such as a plain Valibot schema, still validates the arguments, but the agent sees only "an object". Give such a tool a clear description.

```tsx
import { z } from "zod";
import { useAgentAction } from "dom2mcp/react";

const InvoiceSchema = z.object({
  customerEmail: z.email().describe("Customer billing email"),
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

Submitting the form does not reload the page. The values are read from the form, converted to the types in the schema, and passed to your handler. When an agent submitted the form through WebMCP, the result goes back to it.

Zod schemas are validated with `safeParseAsync` when available, so async refinements (`.refine(async ...)`) and async transforms work. Define schemas at module scope: an inline schema is a new object on every render and is converted to JSON Schema each time.

`toolparamtitle` is a legacy attribute (Chrome removed it in 148). `scanDeclarativeTools` still copies it into the field's schema `title`; use `toolparamdescription` for text the agent should read.

---

## Approvals

Each tool has a `confirm` policy:

| `confirm` | Asks the user |
| --- | --- |
| `"destructive"` (default) | when the tool has `destructive: true` |
| `"always"` | every time |
| `"never"` | never |

`defaultConfirm` on the bridge changes the default. An unknown value, which only plain JavaScript can pass, is treated as `"always"` and logged. A request that nobody answers ends with `APPROVAL_TIMEOUT` after 60 seconds (`approvalTimeoutMs`).

`<AgentGuard />` shows the requests. For shadcn/ui there is a ready-made block:

```bash
npx shadcn@latest add https://raw.githubusercontent.com/ytahirkose/dom2mcp/main/registry/agent-guard.json
```

Or draw the dialog yourself with `renderPrompt`:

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

The built-in dialog is a native modal `<dialog>`. The page behind it cannot be used, focus starts on Reject, and `Escape` rejects. Requests are shown one at a time. When one dialog directly follows another, clicks are ignored for half a second so that a double click cannot answer both; `approve()` in `renderPrompt` does the same. With `renderPrompt`, keyboard handling is up to your component.

> **This is not a security boundary.** An agent that can click or run scripts in the page can approve its own request. Check permissions on your server.

---

## Playwright

`dom2mcp/playwright` lists and calls the tools of a page:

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

## MCP server and CLI

`npx dom2mcp` opens your app in a browser and connects its tools to an MCP client or your terminal:

```bash
# Add it to Claude Code
claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000

# List the tools and context of the page
npx dom2mcp list http://localhost:3000
npx dom2mcp list http://localhost:3000 --json

# Call one tool
npx dom2mcp call http://localhost:3000 add_to_cart '{"sku":"kb_75"}'
```

The options below work with all three commands.

| Option | Meaning |
| --- | --- |
| `--headed` | Show the browser window. Needed when a tool waits for approval. |
| `--allow-origin <origin>` | Also use the page after it moved to this origin. Repeatable. |
| `--wait <ms>` | How long to wait for `window.__DOM2MCP__` after the page has loaded (default 5000). |
| `--no-sandbox` | Turn the browser sandbox off. Only for containers where it cannot start, and pages you trust. |

| Environment variable | Default |
| --- | --- |
| `DOM2MCP_BROWSER_PATH`, `CHROME_PATH` | Browser to start when Playwright is not installed |
| `DOM2MCP_BRIDGE_TIMEOUT_MS` | Same as `--wait` |
| `DOM2MCP_CDP_TIMEOUT_MS` | 120000: limit for one page operation, approval included |
| `DOM2MCP_MAX_MESSAGE_BYTES` | 16777216: largest JSON-RPC message |

### Browser and page

- The page is opened on the first request that needs it. The CLI uses `playwright` or `playwright-core` from your project, otherwise an installed Chrome, Chromium or Edge. It controls that browser through a private pipe, not a debugging port.
- Tools are listed and called only while the page is on the origin of `<url>`. After a redirect elsewhere, also from `http` to `https` or from `localhost` to `127.0.0.1`, you get `ORIGIN_NOT_ALLOWED`.
- If the page or browser crashes, the next request opens a new one. A failed call is never repeated.
- Downloads are denied. Without `--headed`, `alert`, `confirm` and `prompt` are dismissed.
- A user name and password in `<url>` are used for HTTP authentication and left out of messages and logs.

### Protocol

- The server speaks MCP `2026-07-28` and, for clients that start with `initialize`, `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- Besides your tools there is `dom2mcp_get_context`, which returns the page context. Each context entry is also a resource at `dom2mcp://context/<key>`. An unknown resource is error `-32602`, or `-32002` for clients that use `initialize`.
- `tools/call` requests run one at a time. Everything else is answered at once, also while a call waits for approval.
- `notifications/cancelled` removes a queued call, or aborts a running one: the approval request closes and the handler's `signal` fires.
- When the client closes stdin, a running call gets 1.5 seconds to finish and queued ones are dropped. For scripts, use `list` or `call`.

### Results

Every result is returned as text. Objects, and all results of a tool with an `outputSchema`, are also returned as `structuredContent`.

If a result does not match the tool's `outputSchema`, the client gets an error with `[OUTPUT_SCHEMA_MISMATCH]` and the returned value. The tool has already run then, so it must not be called again. The sanitizer can cause this when it redacts a key or shortens a list, so keep secrets and very long lists out of such results.

Only clients on `2026-07-28` can use an `outputSchema` that is not an object. For older clients it is left out.

### Limits

| | |
| --- | --- |
| Result | 4 Mi characters |
| Tool list | 512 tools, 1 Mi characters |
| Schema | 64 Ki characters, 32 levels |
| Title / other text | 256 / 4096 characters |
| Error message | 16 Ki characters |
| Checking one result against its schema | 2 seconds |

Tools with invalid names or oversized schemas are skipped with a note on stderr. Hidden characters are removed from names, descriptions and schemas.

---

## Security

The [security policy](https://github.com/ytahirkose/dom2mcp/blob/main/SECURITY.md) describes the threat model. This section describes the checks.

### Validation

`validateArgs` runs before every handler. For JSON Schema it enforces the 2020-12 validation keywords, with these exceptions: `format`, `unevaluatedProperties`, `unevaluatedItems`, `$dynamicRef` and remote `$ref`s are not checked. The last four log a warning at registration. A broken local `$ref` refuses every input. A check that takes longer than 2 seconds is stopped and refused.

### Regular expressions in schemas

A `pattern` runs against text that the agent chooses, so a slow one could freeze the page. `dom2mcp` analyses each `pattern` before it runs it:

| Pattern | What happens |
| --- | --- |
| Exponential, such as `(a+)+` or `(a\|a)*` | Always refused |
| Many ways to match, such as `(a+){2,100}` | Always refused above about 1024 paths |
| Longer than 256 characters, or too complex to analyse | Always refused |
| Quadratic, such as `\w+x` or `\d+$` | Up to 5,000 characters, less when also ambiguous |
| Cubic, such as `^\S+@\S+\.\S+$` | Up to 100 characters |
| Unambiguous, such as `(\d+\.){3}\d+` | No limit |

The error is `schema pattern rejected (ReDoS guard: ...)`. Outside production, registering a tool with such a pattern logs a warning. Set `maxLength` on every string with a `pattern`; the analysis is an estimate, not a proof. Zod and other schema libraries run their own expressions, which are not analysed.

Patterns compile without flags unless they need `u`, for example for `\p{L}`. Modifiers such as `(?i:...)` need Chrome 125 or Node 23.

### Redaction

`sanitizeAgentOutput` is applied to results, errors, the audit log and the page context.

- Values of keys that name a secret are replaced: `password`, `token`, `apiKey`, `authorization`, `cookie`, `creditCard`, `ssn` and similar, also inside longer names such as `DBPassword`. Names such as `tokenizer`, `maxTokens` or `nextPageToken` are kept. Add your own with `redactKeys`.
- Secrets inside text are replaced: JWTs, `Bearer` and `Basic` credentials, private keys, passwords in URLs, and keys of OpenAI, Anthropic, GitHub, GitLab, npm, Hugging Face, AWS, Google, DigitalOcean, Supabase, SendGrid, Stripe and Slack.

Other providers' keys are not recognised unless the name of the field gives them away.

### Markup and hidden text

Invisible Unicode characters are removed first, so they cannot split a tag. Then these are removed or blocked: HTML comments, `<script>`, `<style>`, `<iframe>` and similar elements, `on*` attributes, and `javascript:`, `vbscript:` and `data:text/html` URLs in HTML and Markdown.

This reduces what a model can be tricked with. It does not make text safe to render: use DOMPurify for that. It also cannot detect instructions written in plain words. Set `untrustedContentHint: true` on tools that return text from other people.

### Size limits

| Option | Default |
| --- | --- |
| `maxOutputChars` (one string) | 8000 |
| `maxTotalChars` (whole result) | 32000 |
| `maxArrayLength` | 100 |
| `maxDepth` | 12 |

### Content Security Policy

The package does not use `eval`, and the CLI also works on pages whose policy forbids it or requires Trusted Types.

---

## API reference

### `dom2mcp`

- `createAgentBridge(options?)` creates a bridge. `getDefaultBridge()` returns the shared one.
  - Tools: `registerTool`, `unregisterTool`, `listTools`, `callTool`, `callToolsBatch`, `exportTools`
  - Context: `setContext`, `removeContext`, `getContext`, `listResources`, `readResource`
  - Approvals and log: `getPendingApprovals`, `approve`, `reject`, `getAuditLog`, `clearAuditLog`
  - Lifecycle: `waitUntilReady`, `whenReady`, `mount`, `unmount`, `destroy`
- `scanDeclarativeTools(options?)` registers `<form toolname>` elements as tools and returns a cleanup function.
  - `root`: where to look, `document` by default. It can be a `ShadowRoot`.
  - `observe: true`: follow forms that are added, changed or removed later.
  - `skipExisting` (default `true`): leave tools with the same name alone.
  - `confirm`: approval policy for these tools.
  - `submitWithoutAutoSubmit: true`: submit forms that lack `toolautosubmit`. Without it such a form is only filled in.
  - `emitActivityEvents: true`: in browsers without WebMCP, dispatch `toolactivated` and `toolcancel` on `window` and set `data-tool-form-active` / `data-tool-submit-active`. Chrome dispatches its own events on `document.modelContext`.
  - A call returns `{ submitted, values, defaultPrevented?, reason? }`. `reason` is `"toolautosubmit_not_set"`, `"validation_failed"` or `"submit_disabled"`.
- `createVercelAITools(bridge?, options?)` returns tools for the AI SDK. Options: `jsonSchema`, `include`, `exclude`, `signal`, `timeoutMs`, `throwOnError`, `rewriteNames`, `source`.
- `exportToolsForProvider(tools, format)` returns definitions for `"mcp"`, `"openai"`, `"anthropic"` or `"vercel-ai"`. OpenAI and Anthropic do not allow dots, so `cart.add` becomes `cart_add`; `createProviderToolNameMap(names)` returns the mapping.
- `toJsonSchema(schema)` and `validateArgs(schema, input)` are the schema functions used by the bridge.
- `sanitizeAgentOutput(value, options?)` is the sanitizer used by the bridge.
- `detectWebMcpSupport()` reports which WebMCP API the browser has.

### `dom2mcp/react`

- `<AgentProvider bridge? options?>` and `useAgentBridge()`
- `useAgentAction(options)` registers a tool while the component is mounted. It returns `formProps`, `invoke`, `isRunning`, `lastResult`, `lastError` and `webMcpSupported`.
- `useAgentContext(key, value, description?)` shares a value with agents.
- `<AgentGuard renderPrompt? approveLabel? rejectLabel?>`
- `<AgentXRay defaultOpen? position? pulseDurationMs?>`

### `dom2mcp/playwright`

`getPageTools`, `callPageTool`, `getPageContext`, `listPageResources`, `readPageResource`, `waitForPageReady`, `detectPageWebMcpSupport`

### Error codes

| Code | Meaning |
| --- | --- |
| `TOOL_NOT_FOUND` | No tool with this name |
| `VALIDATION_ERROR` | The arguments do not match the schema |
| `RATE_LIMIT_EXCEEDED` | More than `maxCallsPerMinute` calls |
| `APPROVAL_REJECTED` | The user said no |
| `APPROVAL_TIMEOUT` | Nobody answered the request |
| `EXECUTION_ERROR` | The handler threw |
| `EXECUTION_TIMEOUT` | The handler took longer than `timeoutMs` |
| `ABORTED` | The caller cancelled |
| `TOOL_UNREGISTERED` | The tool went away while the call was waiting |
| `BRIDGE_UNMOUNTED` | The bridge went away while the call was waiting |
| `BRIDGE_NOT_FOUND` | The page has no bridge (Playwright helpers) |

The CLI adds these:

| Code | Meaning |
| --- | --- |
| `ORIGIN_NOT_ALLOWED` | The page is on another origin. Nothing ran. |
| `PAGE_NAVIGATED` | The page changed during the call. The tool may have run. |
| `PAGE_TIMEOUT` | The page did not answer in time. The tool may have run. |
| `RESULT_TOO_LARGE` | The result is over 4 Mi characters |
| `BROWSER_CLOSED` | The browser was closed or crashed |
| `OUTPUT_SCHEMA_MISMATCH` | The tool ran, but its result does not match its `outputSchema` |
