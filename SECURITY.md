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
- **Schema patterns (ReDoS):** JSON Schema `pattern`s run against agent-controlled input in the page's main thread. `validateArgs` rejects patterns longer than 256 characters, nested unbounded quantifiers, unbounded-quantified groups with overlapping alternatives (`(a|a)*`, `(a|ab)+`, `(\w|\d)*`), and (since 1.6.1) groups with a variable-length body or overlapping alternatives under a large bounded repeat (`(a+){2,100}`, `(a|a){1,100}`, `(a{1,10}){1,10}`, `(a{1,2})+`). The check is a heuristic: adjacent quantifiers outside a repeated group (`a*a*b`, `.*.*=`) are not detected and cost time polynomial in the input length. Keep patterns simple and anchored, and give every patterned string a `maxLength`.
- **Declarative forms:** `scanDeclarativeTools()` registers every `<form toolname tooldescription>` under `root`, and its `tooldescription` / `toolparamdescription` / label text reaches the agent as tool metadata. If a page renders user-generated HTML, pass a `root` that excludes it (Chrome's native declarative WebMCP has the same exposure), or strip unknown attributes with your HTML sanitizer.
- **Local MCP CLI (`npx dom2mcp mcp <url>`):** Only connect the local MCP stdio bridge to trusted development origins (`http://localhost:*` or vetted staging URLs) over a local DevTools/Playwright session. Never expose remote Chrome DevTools (`--remote-debugging-port`) on a public network interface. The stdio server has no network listener; it discards JSON-RPC messages larger than 16 MiB (`DOM2MCP_MAX_MESSAGE_BYTES`) and rejects ids that are not strings or numbers. Tool names, descriptions and annotations come from the page: MCP clients should treat them as untrusted, like tool results.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately through GitHub private vulnerability reporting (**Security → Report a vulnerability** at https://github.com/ytahirkose/dom2mcp/security/advisories/new) or by email to **ytahirkose@gmail.com**, with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

We aim to acknowledge reports within **48 hours** and coordinate disclosure before publishing a fix.

## Release integrity

Releases are built from this repository. The preferred release path is npm trusted publishing from GitHub Actions (`.github/workflows/release.yml`), which attaches a provenance attestation; check it with `npm audit signatures` or on the package page on npmjs.com. See [RELEASING.md](RELEASING.md). `dom2mcp` has no runtime dependencies.
