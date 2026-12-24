import { readFileSync } from "node:fs";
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
    environment: "jsdom",
    // The seeded fuzz tests take several seconds on shared CI runners.
    testTimeout: 60_000
  }
});
