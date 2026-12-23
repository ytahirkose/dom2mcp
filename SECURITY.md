# Security Policy

## Supported Versions

Only the latest minor release (`1.x`) receives active security fixes.

| Version | Supported |
| :--- | :--- |
| `1.6.x` | Yes |
| `< 1.6` | Upgrade to latest `1.x` |

## Security Boundaries & Hardening Guidance

Because `dom2mcp` bridges browser DOM state to AI agents and local coding tools, integrators should respect these security boundaries:

- **Human-in-the-Loop (`<AgentGuard />`):** Wrap destructive or state-mutating tools (`destructive: true` / `confirm: "always"`) with `<AgentGuard />`. Keep approval state isolated outside `window.__DOM2MCP__` so scripts or agents cannot self-approve mutations; on legacy Chrome builds that still pass `client.requestUserInteraction` (removed from the spec), approval fails closed unless the callback runs and resolves strictly to `true`. Note that `<AgentGuard />` is a UX confirmation step, not a security boundary against agents that can drive the DOM — enforce real authorization on the server.
- **PII & Secret Sanitization (`sanitizeAgentOutput`):** Built-in redaction masks common tokens (Bearer, JWT, AWS, Stripe, Slack, Google API keys, URL basic-auth credentials, passwords) and strips common active HTML (`<script>`, `<iframe>`, `<object>`, `<embed>`, `on*=` including slash-separated handlers, `javascript:`/`&#106;avascript:` URLs) before returning results, errors, `window.__DOM2MCP__.getContext()`, or MCP Resources to agents, but applications remain responsible for scoping queries and avoiding sensitive secrets in exposed `useAgentContext` state. Use a dedicated HTML sanitizer (e.g. DOMPurify) before rendering tool output as HTML.
- **Schema patterns (ReDoS):** JSON Schema `pattern`s run against agent-controlled input in the page's main thread. `validateArgs` compiles them with the `u` flag (falling back to no flag for Annex B-only syntax), rejects patterns longer than 256 characters, and analyses each pattern's automaton (since 1.6.1): exponential ambiguity (`(a|a)*`, `(a+)+`, `(a*)*`) and large finite ambiguity from bounded repeats and sequences (`(a+){2,100}`, `(a|a){10}(a|a){10}(a|a){8}`, `a{0,3}` repeated) are rejected for every input; polynomial backtracking above O(n^2) (`a*a*a*b`, `^\S+@\S+\.\S+$`) runs only on strings up to a computed safe length (cubic: 215 characters). Limits: this is an analysis of the pattern, not a time limit on the regex engine. Quadratic patterns are accepted for any length (a 100,000-character value against `^(a+){2}b$` takes seconds), the finite-ambiguity check is an estimate, and lookarounds, backreferences and `\p{...}` are approximated. Give every patterned string a `maxLength` and prefer patterns whose repeated parts end in a delimiter (`(\d+\.){3}\d+`) or use disjoint character classes. Zod and Standard Schema validators run their own regexes and are not checked.
- **Declarative forms:** `scanDeclarativeTools()` registers every `<form toolname tooldescription>` under `root`, and its `tooldescription` / `toolparamdescription` / label text reaches the agent as tool metadata. If a page renders user-generated HTML, pass a `root` that excludes it (Chrome's native declarative WebMCP has the same exposure), or strip unknown attributes with your HTML sanitizer.
- **Local MCP CLI (`npx dom2mcp mcp <url>`):** Only connect the local MCP stdio bridge to trusted development origins (`http://localhost:*` or vetted staging URLs) over a local DevTools/Playwright session. Never expose remote Chrome DevTools (`--remote-debugging-port`) on a public network interface. The stdio server has no network listener; it discards JSON-RPC messages larger than 16 MiB of UTF-8 (`DOM2MCP_MAX_MESSAGE_BYTES`) and rejects ids that are not strings or numbers. Tool names, descriptions and annotations come from the page: `tools/list` drops invalid names and strips hidden characters (bidi controls, tag characters, zero-width space) and caps the text length, but MCP clients should still treat tool metadata as untrusted, like tool results. The `jsonrpc` field of requests is not validated.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately through GitHub private vulnerability reporting (**Security → Report a vulnerability** at https://github.com/ytahirkose/dom2mcp/security/advisories/new) or by email to **ytahirkose@gmail.com**, with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

We aim to acknowledge reports within **48 hours** and coordinate disclosure before publishing a fix.

## Release integrity

Releases are built from this repository. The preferred release path is npm trusted publishing from GitHub Actions (`.github/workflows/release.yml`), which attaches a provenance attestation; check it with `npm audit signatures` or on the package page on npmjs.com. See [RELEASING.md](RELEASING.md). `dom2mcp` has no runtime dependencies.
