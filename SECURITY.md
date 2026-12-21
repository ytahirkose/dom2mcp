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
- **Schema patterns (ReDoS):** JSON Schema `pattern`s run against agent-controlled input in the page's main thread. `validateArgs` rejects patterns longer than 256 characters, nested unbounded quantifiers, and unbounded-quantified groups with overlapping alternatives (`(a|a)*`, `(a|ab)+`, `(\w|\d)*`). The check is a heuristic: keep patterns simple and anchored.
- **Local MCP CLI (`npx dom2mcp mcp <url>`):** Only connect the local MCP stdio bridge to trusted development origins (`http://localhost:*` or vetted staging URLs) over a local DevTools/Playwright session. Never expose remote Chrome DevTools (`--remote-debugging-port`) on a public network interface.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately via **ytahirkose@gmail.com** with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

We aim to acknowledge reports within **48 hours** and coordinate disclosure before publishing a fix.
