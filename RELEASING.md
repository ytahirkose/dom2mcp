# Releasing dom2mcp

`.github/workflows/release.yml` publishes a pushed `vX.Y.Z` tag with **npm trusted publishing** (OIDC): no npm token is stored anywhere, and npm attaches a provenance attestation.

## One-time setup (maintainer)

1. Tell npm which workflow may publish (npm >= 11.10, asks for 2FA), or do the same on npmjs.com under *Settings → Trusted publishing*:

   ```bash
   npm trust github dom2mcp --repo ytahirkose/dom2mcp --file release.yml --env npm --allow-publish
   ```
2. GitHub → Settings → Environments → `npm`: add yourself as required reviewer to approve every release.
3. After the first release with a provenance badge, set *Publishing access* on npmjs.com to "Require two-factor authentication and disallow tokens".

## Each release

1. Add the `CHANGELOG.md` section and bump the version (`npm version X.Y.Z --no-git-tag-version`). `npm run check-versions` lists every other file that still has the old one.
2. `npm run verify` runs every check. The browser tests need an installed Chrome.
3. Push to `main` and wait for CI.
4. `git tag vX.Y.Z && git push origin vX.Y.Z`. The `build` job checks that the tag matches `package.json` and is on `main`, runs all checks without any publish permission and packs the tarball; the `publish` job only publishes that file. A version with a suffix (`X.Y.Z-rc.1`) goes to the `next` tag. The demo loads the new version from esm.sh, so it works once this job is done.
5. MCP Registry: publish `server.json` with `mcp-publisher publish` after the npm release.

`npm publish` from a laptop still works (same checks), but such a version has no provenance.

## Supported Node.js versions

`engines` declares Node >= 22.12: the lines that still get security fixes. Narrowing it is a breaking change (major version). The library entry points are browser code; Node matters for the CLI, SSR and Playwright.

| Node | Status (Dec 2026) | How it is tested |
| :--- | :--- | :--- |
| 26 | Active LTS (since 2026-10-28) | Full CI (typecheck, lint, build, tests, smoke) |
| 24 | Maintenance LTS (since 2026-10-20) | Full CI; used for the build and release |
| 22 | Maintenance LTS (EOL 2027-04-30) | Full CI |
| 20, 18 | End of life (2026-04-30, 2025-04-30) | Not supported since 2.0.0 |
