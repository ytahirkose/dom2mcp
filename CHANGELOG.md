# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
