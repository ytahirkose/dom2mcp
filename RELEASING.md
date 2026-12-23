# Releasing dom2mcp

## Supported Node.js versions

`engines` declares Node >= 18 and is not narrowed within 1.x (that would be a breaking change).

| Node | Status (Dec 2026) | How it is tested |
| :--- | :--- | :--- |
| 26 | Active LTS (since 2026-10-28) | Full CI (typecheck, lint, build, tests, smoke) |
| 24 | Maintenance LTS (since 2026-10-20) | Full CI; used for the build and release |
| 22 | Maintenance LTS (EOL 2027-04-30) | Full CI |
| 20, 18 | End of life (2026-04-30, 2025-04-30) | Smoke test of the built package (`scripts/smoke.mjs`); Vitest 5 needs Node >= 22.12 |

The zero-dependency CDP fallback of the CLI needs Node >= 22 (built-in `WebSocket`).

## Checklist

1. Update `CHANGELOG.md` and bump the version in `package.json`, `package-lock.json`, `server.json` (both `version` fields) and the docs/demo pins. `npm run check-versions` lists every stale string.
2. `npm ci --ignore-scripts && npm run typecheck && npm run lint && npm run build && npm test && npm run smoke && npm run check-versions`.
3. `npm audit`, `npm audit signatures`, `npx publint`, `npx @arethetypeswrong/cli --pack . --ignore-rules no-resolution`, `npm pack --dry-run`.
4. Commit, tag `vX.Y.Z`, push the commit and the tag.
5. Publish (one of the two, not both):
   - **Preferred: trusted publishing.** Run the **Release to npm** workflow (`.github/workflows/release.yml`) from the Actions tab on the tag. A `build` job without OIDC permission checks that the tag is `v<package.json version>` and on `origin/main`, runs the full check suite and packs the tarball; a `publish` job in the `npm` environment (`id-token: write`, npm CLI >= 11.5.1, no `NPM_TOKEN`) publishes that tarball with `--ignore-scripts`, and npm attaches a provenance attestation automatically. If the version is already on npm the publish job is skipped. One-time setup on npmjs.com: package settings → *Trusted publishing* → GitHub Actions, repository `ytahirkose/dom2mcp`, workflow `release.yml`, environment `npm`; optionally add required reviewers to the `npm` environment on GitHub. After the first trusted publish, set *Publishing access* to "Require two-factor authentication and disallow tokens".
   - **Fallback: local publish** with `npm publish` (2FA). `prepublishOnly` runs the full check suite. Local publishes have no provenance.
6. MCP Registry: `server.json` (repository only) is published with `mcp-publisher publish` after the npm release. The registry checks that `package.json` `mcpName` equals `server.json` `name` and that `description` is at most 100 characters (`npm run check-versions` checks both).
