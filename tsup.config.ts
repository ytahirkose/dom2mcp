import { readFile, writeFile } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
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
  clean: true,
  define: {
    __DOM2MCP_VERSION__: JSON.stringify("0.2.0")
  },
  async onSuccess() {
    for (const file of ["dist/react.js", "dist/react.cjs"]) {
      const content = await readFile(file, "utf8");
      if (!content.startsWith('"use client"')) {
        await writeFile(file, `"use client";\n${content}`, "utf8");
      }
    }
  }
});
