import fs from "node:fs";
import path from "node:path";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("packaging", () => {
  const DIST = path.resolve(__dirname, "../../dist");
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  it.skipIf(!fs.existsSync(path.join(DIST, "react.js")))(
    "dom2mcp and dom2mcp/react share one core module (single default bridge)",
    () => {
      const reactJs = fs.readFileSync(path.join(DIST, "react.js"), "utf8");
      const indexJs = fs.readFileSync(path.join(DIST, "index.js"), "utf8");
      const chunkOf = (src: string) =>
        /from\s*["'](\.\/default-bridge-[\w-]+\.js)["']/.exec(src)?.[1];
      expect(chunkOf(reactJs)).toBeDefined();
      expect(chunkOf(reactJs)).toBe(chunkOf(indexJs));
      expect(reactJs.startsWith('"use client";')).toBe(true);
    }
  );

  it.skipIf(!fs.existsSync(path.join(DIST, "index.js")))("dist has no CommonJS files", () => {
    expect(fs.readdirSync(DIST).filter((file) => /\.c(js|ts)/.test(file))).toEqual([]);
  });
});
