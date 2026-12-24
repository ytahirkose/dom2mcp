import { readFileSync } from "node:fs";
import { defineConfig } from "tsdown";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

const define = { __DOM2MCP_VERSION__: JSON.stringify(pkg.version) };

export default defineConfig([
  {
    name: "library",
    // One build for the three entry points, so `dom2mcp` and `dom2mcp/react` share one copy of the
    // core (and one default bridge).
    entry: {
      index: "src/index.ts",
      react: "src/react/index.ts",
      playwright: "src/playwright.ts"
    },
    format: "esm",
    platform: "neutral",
    target: "es2022",
    fixedExtension: false,
    tsconfig: "tsconfig.build.json",
    dts: true,
    // Not published ("files" in package.json) and not referenced from the code.
    sourcemap: "hidden",
    minify: {
      codegen: true,
      // React DevTools shows the names of components.
      compress: { keepNames: { function: true, class: false } },
      mangle: { keepNames: { function: true, class: false } }
    },
    clean: true,
    define,
    deps: { neverBundle: ["react", "react-dom", "react/jsx-runtime"] },
    outputOptions: {
      // Only the React entry is a client module; `dom2mcp` itself also runs on the server.
      banner: (chunk) => (chunk.isEntry && chunk.name === "react" ? '"use client";' : "")
    }
  },
  {
    name: "cli",
    entry: { cli: "src/cli/index.ts" },
    format: "esm",
    platform: "node",
    target: "node22",
    fixedExtension: false,
    dts: false,
    sourcemap: "hidden",
    minify: true,
    clean: false,
    define,
    outputOptions: { codeSplitting: false }
  }
]);
