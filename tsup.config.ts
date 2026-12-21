import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { defineConfig } from "tsup";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
) as { version: string };

const define = {
  __DOM2MCP_VERSION__: JSON.stringify(pkg.version)
};

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      react: "src/react/index.ts",
      playwright: "src/playwright.ts"
    },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    external: ["react", "react-dom"],
    minify: false,
    treeshake: true,
    // Share one copy of the core between `dom2mcp` and `dom2mcp/react` in BOTH
    // formats. Without CJS splitting, `dom2mcp/react` (CJS) bundled its own
    // AgentBridge/getDefaultBridge, so `require("dom2mcp")` and
    // `require("dom2mcp/react")` saw different default bridges.
    splitting: true,
    clean: true,
    define,
    async onSuccess() {
      for (const file of ["dist/react.js", "dist/react.cjs"]) {
        const content = await readFile(file, "utf8");
        if (!content.startsWith('"use client"')) {
          await writeFile(file, `"use client";\n${content}`, "utf8");
        }
      }
    }
  },
  {
    entry: {
      cli: "src/cli.ts"
    },
    format: ["cjs"],
    dts: false,
    sourcemap: true,
    minify: false,
    treeshake: true,
    clean: false,
    target: "node18",
    platform: "node",
    define,
    banner: {
      js: "#!/usr/bin/env node"
    }
  }
]);
