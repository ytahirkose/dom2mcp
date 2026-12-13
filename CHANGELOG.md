# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-13

### Fixed
- **Disabled actions still work for humans**: with `useAgentAction({ enabled: false })`, submitting the form (or calling `invoke`) now runs the handler directly instead of failing with `TOOL_NOT_FOUND`. Agents still cannot see or call the tool.
- **Zod v4 duck-typed arrays** (`toJsonSchema`): array item schemas are now read from `def.element` (v4) or `def.type` only when it is a schema object (v3). Previously v4 arrays produced a wrong `items` schema because `def.type` is the string `"array"`. The same guard now applies to `ZodRecord`, wrappers, and defaults. Added structural support for `int`, `bigint`, `date`, `set`, `catch`, `readonly`, `nonoptional`, `prefault`, `lazy`, `intersection`, v3 `ZodBranded`, string `length`, `multipleOf`, and array `min`/`max`/`length` checks.
- **Schema-less tools**: tools without `inputSchema` are now advertised as `{ type: "object", properties: {}, additionalProperties: true }`, matching the runtime behaviour (any arguments accepted). Previously they were advertised with `additionalProperties: false`.
- **Timeouts now cancel handlers**: tool handlers receive a combined `ctx.signal` that aborts on the caller's signal **or** on `timeoutMs` expiry (previously only the caller's signal, and `undefined` when none was passed).
- **Rate limiting** (`maxCallsPerMinute`) only consumes quota for calls whose arguments pass validation. Calls that then wait for human approval still count, even if rejected or timed out, so agents cannot flood users with approval prompts.
- **Context tool re-registration**: `get_page_context` is restored on the next `setContext()` after a manual `unregisterTool()`. Previously a stale internal flag prevented re-registration.
- **`<AgentGuard />` Escape handling**: Escape only rejects while focus is inside the built-in dialog. With `renderPrompt`, no global key listener is installed and the custom prompt handles its own keys. Previously any Escape key press anywhere on the page rejected the pending approval.
- **`useAgentAction` with `enabled: false`** no longer emits `toolname` / `tooldescription` / `toolautosubmit` / `data-agent-action` in `formProps`.
- **CLI**:
  - The per-command CDP timeout is now 120s (`DOM2MCP_CDP_TIMEOUT_MS`), longer than the default 60s approval timeout. Previously it was a fixed 30s.
  - `window.__DOM2MCP__` discovery now waits 5s by default (previously 1.5s). The wait is configurable with `--wait <ms>` or `DOM2MCP_BRIDGE_TIMEOUT_MS`, and the CLI warns on stderr when the bridge is not found.
  - `SIGINT` / `SIGTERM` / `SIGHUP` close the headless browser and remove the temporary Chrome profile. The profile is removed only after the browser process exits.
  - The CDP fallback now checks for a global `WebSocket` (Node >= 22) before looking for a browser, and its error message names the running Node version.
  - `initialize` replies with the latest supported protocol version (`2025-06-18`) when the client requests an unsupported version, instead of the oldest one.
- **Package exports**: `exports` now uses per-condition types (`import` → `.d.ts`, `require` → `.d.cts`) for `.`, `./react`, and `./playwright`.
- **Docs**: all version references now say 1.2.0 (GUIDE, AGENTS, llms.txt, llms-full.txt, skills, demo esm.sh fallback, SECURITY). `BRIDGE_UNMOUNTED` is now documented in the error-code lists.

### Added
- `createProviderToolNameMap(names)`: maps dom2mcp tool names to names that OpenAI and Anthropic accept.
- `useAgentAction({ declarative: false })`: omits the declarative WebMCP form attributes, so the browser does not also register the `<form>` as a tool under the same name.
- The JSON Schema validator now enforces `minItems`, `maxItems`, `uniqueItems`, and `multipleOf`.

### Security
- **Sanitizer** (`stripHtmlTags`) now also removes `<iframe>`, `<frame>`, `<frameset>`, `<object>`, `<embed>`, `<applet>`, `<link>`, `<meta>`, and `<base>`. It also removes inline `on*=` event-handler attributes and neutralizes `javascript:`, `vbscript:`, and `data:text/html` URLs in attributes and Markdown links. Tag stripping repeats until the output stops changing, so nested or split tags cannot reassemble. This is still best-effort, not a full HTML sanitizer, and the README now says so.
- **Key redaction** now covers `auth`, `jwt`, `bearer`, `passwd`, `privateKey`, `accessKey`, `signingKey`, `encryptionKey`, `sessionId`, `sessionToken`, `sessionKey`, `sid`, `csrf`, `xsrf`, `cvv`, and `cvc`. Matching is word-based, so `author`, `authority`, and `side` are not redacted.
- Docs now state that `<AgentGuard />` is not a security boundary against agents that can drive the DOM.

### Changed (behaviour)
- **OpenAI / Anthropic exports** rewrite tool names that don't match `^[a-zA-Z0-9_-]{1,64}$`. For example, `cart.add` becomes `cart_add`. A deterministic 8-character hash suffix is added on collisions or truncation. MCP exports keep the original names.
- `UseAgentActionFormProps` attributes are now optional (`Partial<FormToolAttributes>`).
- Values under keys such as `auth`, `jwt`, or `sessionId` are now redacted.
- CI now runs the build before the tests, so the built-CLI test (`40b`) runs in CI instead of being silently skipped.

## [1.2.0] - 2026-12-07

### Added
- **Multi-Provider Tool Schema Export (`src/core/export.ts`)**: Added `exportToolsForProvider(tools, format)` and `bridge.exportTools(format)` supporting `'mcp'`, `'openai'`, and `'anthropic'` formats along with `ToolExportFormat`, `McpExportedTool`, `OpenAiExportedTool`, and `AnthropicExportedTool` types.
- **Batch Tool Execution (`bridge.callToolsBatch`)**: Added `AgentBatchCallItem`, `AgentBatchOptions`, and `bridge.callToolsBatch(calls, options?)` supporting sequential (`stopOnError`) and `parallel: true` execution with every call routed through `callTool()` validation, HITL approval, sanitization, and audit logging.
- **Structured Audit Log Filtering (`AuditLogFilter`)**: Updated `bridge.getAuditLog(filter?)` to filter by `toolName`, `status`, `source`, `since`, and `limit` while returning `this.snapshot.auditLog` unchanged when `filter` is omitted to preserve referential stability.

### Security
- **Expanded Secret Redaction (`sanitizeAgentOutput`)**: Added value-level redaction in `redactStringSecrets` for Stripe keys (`sk_live_...`, `sk_test_...`, `rk_live_...`, `rk_test_...`), Slack tokens (`xoxb-...`, `xoxp-...`, `xoxa-...`, `xoxr-...`, `xoxs-...`), Google API keys (`AIza...`), and URL basic-auth credentials (`https://user:pass@host` -> `https://[REDACTED]@host` preserving protocol and host).

## [1.1.0] - 2026-12-05

### Added
- **Zero-Dependency Local Stdio MCP CLI Bridge (`npx dom2mcp`)**:
  - Added `src/cli.ts` compiled to `dist/cli.cjs` (`#!/usr/bin/env node`) and registered `"bin": { "dom2mcp": "dist/cli.cjs" }`.
  - Added `dom2mcp mcp <url>` starting a zero-dependency stdio JSON-RPC 2.0 MCP server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) that connects lazily via Playwright or local Chrome/Edge CDP (`fetch` + native Node `WebSocket`), exposes every `window.__DOM2MCP__` tool at top level plus built-in `dom2mcp_get_context`, and forwards `tools/call` into `callPageTool(page, name, args, { source: "mcp-cli" })`.
  - Added `dom2mcp list <url> [--json]`, `dom2mcp call <url> <toolName> [argsJson]`, `-v`/`--version`, `-h`/`--help`, and symlink-safe `isDirectExecution()` via `fs.realpathSync`.
  - Exported pure testable CLI/MCP server primitives (`runCli`, `handleMcpMessage`, `createDom2McpServer`, `parseCliArgs`) and added `"mcp-cli"` to `AgentCallSource`.
- **Interactive Demo MCP Bridge & Wire Trace (`demo/index.html`)**: Added a **Local MCP Bridge (`npx dom2mcp mcp`)** integration card (`claude mcp add dom2mcp -- npx -y dom2mcp mcp http://localhost:3000`) and a **Live MCP JSON-RPC 2.0 Wire Trace** panel updating in real time as simulated agent actions execute.

## [1.0.0] - 2026-12-05

### Added
- **Documentation & Live Playground**: Added comprehensive [`docs/GUIDE.md`](https://github.com/ytahirkose/dom2mcp/blob/main/docs/GUIDE.md), slimmed `README.md`, and upgraded `demo/index.html` to a live `<script type="module">` wired directly to the real `dom2mcp` runtime (`createAgentBridge`, `sanitizeAgentOutput`, `detectWebMcpSupport`) with `https://esm.sh/dom2mcp@1.0.0` + inline fallback and `padding-bottom: 120px` clearance for `<AgentXRay />`.
- **Dynamic Build Version (`tsup.config.ts`)**: Reads version directly from `package.json` (`1.0.0`) with matching `homepage` (`https://ytahirkose.github.io/dom2mcp/`).

### Fixed
- **Critical Playground Script Termination Bug (`demo/index.html`)**: Escaped literal `</script>` inside the untrusted mock review payload (`\x3Cscript>...\x3C/script>`) so HTML parsing never terminates `<script type="module">` early, restoring all 5 simulated agent buttons, `<AgentGuard />` interception, sanitizer demo, bypass proof, and `<AgentXRay />` audit log.

## [0.2.0] - 2026-12-05

### Security
- **Privilege Isolation on `window.__DOM2MCP__`**: Removed `approve`, `reject`, `getPendingApprovals`, `getAuditLog`, and raw `bridge` from the default `window.__DOM2MCP__` global facade. `window.__DOM2MCP__` now exposes only `{ version, listTools, callTool, getContext, detectWebMcpSupport }` unless `unsafeExposeDevtools: true` is explicitly opted in.
- **Value-Level Secret Redaction & Error Sanitization**: `sanitizeAgentOutput` now redacts leaked JWT (`eyJ...`), `Bearer ...`, `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, and `-----BEGIN ... PRIVATE KEY-----` values, strips HTML comments (`<!--...-->`), `<noscript>`, and `<template>` blocks, avoids false positives on words like `"secretary"` and `"tokenizer"` via tokenized word matching, enforces `maxDepth`, `maxArrayLength`, and `maxTotalChars` budgets, and sanitizes thrown `err.message` strings before returning errors or writing audit logs.
- **ReDoS & Schema Enforcement**: Capped `schema.pattern` regex length at 256 characters and fixed `additionalProperties: false` enforcement when `properties` is omitted.
- **Consumer-Focused `AGENTS.md`**: Removed local machine path and maintainer-only build notes from `AGENTS.md`.

### Added
- **Playwright Entrypoint (`dom2mcp/playwright`)**: Exported `getPageTools(page)`, `callPageTool(page, name, args, options?)`, `getPageContext(page)`, and `detectPageWebMcpSupport(page)`.
- **Strict React JSX Augmentations (`src/react/jsx.d.ts`)**: Augmented `FormHTMLAttributes` (`toolname`, `tooldescription`, `toolautosubmit`) and `InputHTMLAttributes` / `SelectHTMLAttributes` / `TextareaHTMLAttributes` (`toolparamdescription`, `toolparamtitle`) via `dom2mcp/react`.
- **shadcn/ui Registry Block & Interactive Demo**: Added `registry/agent-guard.json` (shadcn v4 custom registry block) and standalone `demo/index.html` storefront + browser AI agent playground.
- **LLM Documentation**: Expanded `llms.txt` and added `llms-full.txt`, plus package exports for `./playwright`, `./llms.txt`, and `./package.json`.

### Changed
- **Chrome WebMCP 2026 Alignment**: Checks `document.modelContext` first before falling back to `navigator.modelContext` (adding `namespace` to `WebMcpSupportInfo`), adds `AbortController` `signal` unregistration, wraps native async calls safely, supports `provideContext({ tools })` / `clearContext()` fallback, passes `client?.requestUserInteraction?.(...)` around `requestHumanApproval`, validates tool names against `/^[a-zA-Z0-9._-]{1,128}$/`, and supports `title`, `outputSchema`, `destructiveHint`, and `consequentialHint`.
- **React 18/19 `<StrictMode>` & Compiler Compliance**: Added `AgentBridge.mount()` / `unmount()` for `<AgentProvider>` remount survival and multi-provider `window.__DOM2MCP__` ownership safety; moved ref mutations out of render in `useAgentAction` and `useAgentContext`; added `formProps.onSubmit` (`preventDefault()`, `FormData`, `toolautosubmit`, and WebMCP `event.agentInvoked` / `event.respondWith`); updated `isRunning` / `lastResult` / `lastError` reactively on external WebMCP/`window.__DOM2MCP__` invocations; used granular `useSyncExternalStore` selector for `webMcpSupported`; serialized dynamic schemas in `useEffect` deps.
- **Universal Schema Engine**: Checks Standard JSON Schema v1 (`~standard.jsonSchema.input`) and `.toJSONSchema()` first; adds Zod conversion for `ZodUnion`/`ZodDiscriminatedUnion`, `ZodRecord`, `ZodTuple` (`prefixItems`), `ZodEffects`/`ZodPipe`/`ZodTransform`, `ZodNativeEnum`, Zod v4 `catchall: never`, and exclusive bounds (`exclusiveMinimum`/`exclusiveMaximum`).
- **Accessible Portal UI & Target Pulse**: Portaled `<AgentGuard />` and `<AgentXRay />` to `document.body` (SSR-safe), added `useId()` + focus capture/Tab focus trap/focus restore to `<AgentGuard />`, and added `[data-agent-action="<name>"]` visual highlight pulse to `<AgentXRay />`.

## [0.1.0] - 2026-12-04

### Added
- Initial release of `dom2mcp` core bridge, schema adapter, output sanitizer, HITL gate, audit log, and React bindings.
