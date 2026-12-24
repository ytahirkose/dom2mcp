# Security Policy

## Supported Versions

Only the latest minor release (`3.x`) receives active security fixes.

| Version | Supported |
| :--- | :--- |
| `3.0.x` | Yes |
| `< 3.0` | Upgrade to the latest `3.x` |

## Security Boundaries & Hardening Guidance

Because `dom2mcp` bridges browser DOM state to AI agents and local coding tools, integrators should respect these security boundaries:

- **Human-in-the-Loop (`<AgentGuard />`):** Wrap destructive or state-mutating tools (`destructive: true` / `confirm: "always"`) with `<AgentGuard />`. Keep approval state isolated outside `window.__DOM2MCP__` so scripts or agents cannot self-approve mutations; on legacy Chrome builds that still pass `client.requestUserInteraction` (removed from the spec), approval fails closed unless the callback runs and resolves strictly to `true`. Note that `<AgentGuard />` is a UX confirmation step, not a security boundary against agents that can drive the DOM — enforce real authorization on the server.
- **PII & Secret Sanitization (`sanitizeAgentOutput`):** Built-in redaction masks common tokens (Bearer, JWT, AWS, Stripe, Slack, Google API keys, URL basic-auth credentials, passwords) and strips common active HTML (`<script>`, `<iframe>`, `<object>`, `<embed>`, `on*=` including slash-separated handlers, `javascript:`/`&#106;avascript:` URLs) before returning results, errors, `window.__DOM2MCP__.getContext()`, or MCP Resources to agents, but applications remain responsible for scoping queries and avoiding sensitive secrets in exposed `useAgentContext` state. Use a dedicated HTML sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
- **Schema patterns (ReDoS):** JSON Schema `pattern`s run against agent-controlled input in the page's main thread. `validateArgs` rejects patterns longer than 256 characters and analyses each pattern's automaton (since 1.7.0). Exponential ambiguity (`(a|a)*`, `(a+)+`, `(a*)*`) and finite ambiguity above about 1024 paths (`(a+){2,100}`, `(a|a){10}(a|a){10}(a|a){8}`, `(a|a|a|a|a|a|a|a){10}`) are rejected for every input. Every super-linear pattern runs only on strings up to a safe length: quadratic 5,000 characters (less when ambiguous), cubic 100, O(n^4) 39, with lookarounds that are re-run in a loop counted into the exponent (`^(?:(?!.*a.*b).)*$` is cubic). Patterns compile without flags (1.6.0 behaviour) unless they use `\p{...}`/`\u{...}` or are valid only with `u`. Limits:
  - It is an analysis of the pattern, not a time limit on the regex engine. The exponential check is exact only for the regular part; the finite-ambiguity score is an estimate (weighted diamond chain plus a greedy simulation of one worst input); backreferences (optional copy of the group), and `(?i:...)` are approximated; `\p{...}`, `(?s:...)` and `(?m:...)` are followed exactly. Regex modifiers such as `(?i:...)` need an engine that supports them (Chrome 125+, Node 23+); elsewhere (for example Node 22) such a pattern is invalid and every call fails with `VALIDATION_ERROR: invalid schema regex pattern`. The length gates are the defence in depth: they leave one degree of headroom (cubic patterns at 100 characters would still take about 100 ms if they were really O(n^4)), but an analysis error of more than that, or an exponential case the estimate misses, would not be caught.
  - Quadratic patterns at their 5,000-character limit take about 10-80 ms on a desktop (measured); expect 3-10x more on phones.
  - The analysis itself costs up to about 50 ms and tens of MB of memory the first time a pattern is validated (1M counted steps, deterministic; verdicts are cached for 256 patterns). Patterns beyond that budget are rejected as "too complex to analyse", which includes some harmless ones with large repeat counts (`(?:[a-z]?){300}`).
  - Zod and Standard Schema validators run their own regexes and are not checked. Give every patterned string a `maxLength` anyway.
- **Declarative forms:** `scanDeclarativeTools()` registers every `<form toolname tooldescription>` under `root`, and its `tooldescription` / `toolparamdescription` / label text reaches the agent as tool metadata. If a page renders user-generated HTML, pass a `root` that excludes it (Chrome's native declarative WebMCP has the same exposure), or strip unknown attributes with your HTML sanitizer.
- **Local MCP CLI (`npx dom2mcp mcp <url>`):** Only connect the local MCP stdio bridge to trusted development origins (`http://localhost:*` or vetted staging URLs). The browser is controlled over a private pipe or by Playwright, so other local processes cannot attach through a debugging port. Tools are refused when the page is on another origin than `<url>` (`--allow-origin` adds one), downloads are denied, and the browser sandbox stays on unless you pass `--no-sandbox`. The stdio server has no network listener; it discards JSON-RPC messages larger than 16 MiB of UTF-8 (`DOM2MCP_MAX_MESSAGE_BYTES`) and rejects ids that are not strings or numbers. Tool names, descriptions and annotations come from the page: `tools/list` drops invalid names, strips hidden characters (bidi controls, tag characters, variation selectors 17-256, zero-width space, soft hyphen, Hangul fillers, ...) from titles, descriptions and every schema string and property name, caps their length, and skips tools with schemas over 64 KiB, but MCP clients should still treat tool metadata as untrusted, like tool results. The `jsonrpc` field of requests is not validated.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately through GitHub private vulnerability reporting (**Security → Report a vulnerability** at https://github.com/ytahirkose/dom2mcp/security/advisories/new) or by email to **ytahirkose@gmail.com**, with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

We aim to acknowledge reports within **48 hours** and coordinate disclosure before publishing a fix.

## Release integrity

Releases are built from this repository. The preferred release path is npm trusted publishing from GitHub Actions (`.github/workflows/release.yml`), which attaches a provenance attestation; check it with `npm audit signatures` or on the package page on npmjs.com. See [RELEASING.md](RELEASING.md). `dom2mcp` has no runtime dependencies.
