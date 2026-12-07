# Security Policy

## Supported Versions

Only the latest minor release (`1.x`) receives active security fixes.

| Version | Supported |
| :--- | :--- |
| `1.1.x` | Yes |
| `< 1.1` | Upgrade to latest `1.x` |

## Security Boundaries & Hardening Guidance

Because `dom2mcp` bridges browser DOM state to AI agents and local coding tools, integrators should respect these security boundaries:

- **Human-in-the-Loop (`<AgentGuard />`):** Wrap destructive or state-mutating tools (`requireApproval: true`) with `<AgentGuard />`. Keep approval state isolated outside `window.__DOM2MCP__` so scripts or agents cannot self-approve mutations.
- **PII & Secret Sanitization (`sanitizeAgentOutput`):** Built-in redaction masks common tokens (Bearer, JWT, AWS keys, emails, passwords) before returning results to agents, but applications remain responsible for scoping queries and avoiding sensitive secrets in exposed `useAgentContext` state.
- **Local MCP CLI (`npx dom2mcp mcp <url>`):** Only connect the local MCP stdio bridge to trusted development origins (`http://localhost:*` or vetted staging URLs) over a local DevTools/Playwright session. Never expose remote Chrome DevTools (`--remote-debugging-port`) on a public network interface.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately via **ytahirkose@gmail.com** with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

We aim to acknowledge reports within **48 hours** and coordinate disclosure before publishing a fix.
