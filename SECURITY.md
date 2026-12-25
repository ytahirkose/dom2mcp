# Security Policy

## Supported versions

Only the latest minor release (`3.x`) receives active security fixes.

| Version | Supported |
| :--- | :--- |
| `3.0.x` | Yes |
| `< 3.0` | Upgrade to the latest `3.x` |

## Threat model

`dom2mcp` stands between a web app and an AI agent. It assumes that:

- your own app code is trusted,
- the agent is not: it may send bad arguments or follow instructions that it found in some text,
- tool results may contain text from other people.

For the CLI, the page itself is not trusted either.

### What it does

- Arguments are validated before a handler runs. The handler gets exactly the values that were validated and shown to the user.
- Tools marked `destructive` or `confirm: "always"` wait for approval. An unknown policy counts as `"always"`. If the browser offers its own confirmation (`client.requestUserInteraction` in old Chrome versions), only a strict `true` approves.
- Page scripts can list and call tools through `window.__DOM2MCP__`, but cannot approve calls or read the audit log. `unsafeExposeDevtools: true` removes this separation.
- Common secrets, active HTML and invisible characters are removed from results, errors and context.
- Regular expressions in JSON Schemas are analysed, and slow ones are refused. Checking a value against a schema stops after 2 seconds.

### What it does not do

- **Approval is not authorization.** An agent that can click in the page can click "Approve". Check permissions on your server.
- **Redaction is not complete.** It knows common key formats and field names. Do not return data that the agent must not have.
- **Output is not safe HTML.** Use a sanitizer such as DOMPurify before you render it.
- **Prompt injection is still possible.** Instructions in plain words pass through. Mark such tools with `untrustedContentHint: true`.
- **The regular expression check is an estimate.** Backreferences and `(?i:...)` are approximated, and Zod or other libraries run their own expressions unchecked. Set `maxLength` on patterned strings. A quadratic pattern at the 5,000 character limit took 10 to 80 ms on a desktop; phones are slower.
- **User-generated HTML can declare tools.** `scanDeclarativeTools()` registers every `<form toolname>` under `root`, and Chrome does the same by itself. Pass a `root` without user content, or remove unknown attributes.

### The CLI

- Connect `npx dom2mcp mcp <url>` only to apps you trust, such as `localhost` or your staging site.
- It has no network listener. It controls the browser through Playwright or a private pipe, not a debugging port.
- It uses the page only on the origin of `<url>` and those you add with `--allow-origin`. Downloads are denied.
- The browser sandbox stays on unless you pass `--no-sandbox`. The Dockerfile passes it, because Chromium's sandbox usually cannot start in a container.
- Names, descriptions and schemas of tools come from the page. The CLI removes hidden characters and limits their size, but MCP clients should still treat them as untrusted text.
- A user name and password in `<url>` are left out of messages. They are still visible in your shell history and process list.

The package collects no data and makes no network requests of its own. It has no install scripts and does not use `eval`.

## Reporting a vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately through GitHub private vulnerability reporting (**Security → Report a vulnerability** at https://github.com/ytahirkose/dom2mcp/security/advisories/new) or by email to **ytahirkose@gmail.com**, with:
- A minimal reproduction or proof-of-concept
- Affected version (`dom2mcp@x.y.z`) and browser/Node environment
- Any suggested remediation or patch

This project has one maintainer. Expect a first answer within a week. We agree on a disclosure date with you before a fix is published.

## Release integrity

Releases are built from this repository. The preferred release path is npm trusted publishing from GitHub Actions (`.github/workflows/release.yml`), which attaches a provenance attestation; check it with `npm audit signatures` or on the package page on npmjs.com. See [RELEASING.md](RELEASING.md). `dom2mcp` has no runtime dependencies.
