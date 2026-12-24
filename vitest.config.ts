import { readFileSync } from "node:fs";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

export default defineConfig({
  // Same version injection as tsdown.config.ts, so tests never hardcode a version.
  define: {
    __DOM2MCP_VERSION__: JSON.stringify(pkg.version)
  },
  test: {
    // The seeded fuzz tests take several seconds on shared CI runners.
    testTimeout: 60_000,
    // happy-dom for logic; `*.browser.test.*` run in real Chrome, because they depend on what only
    // a browser has: its HTML parser, form rules, text selection, clipboard and layout.
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "happy-dom",
          include: ["src/__tests__/**/*.test.{ts,tsx}"],
          exclude: ["**/*.browser.test.*"]
        }
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["src/__tests__/**/*.browser.test.{ts,tsx}"],
          browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            // The installed Chrome, also on GitHub's runners: nothing to download.
            provider: playwright({ launchOptions: { channel: "chrome" } }),
            instances: [{ browser: "chromium" }]
          }
        }
      }
    ]
  }
});
