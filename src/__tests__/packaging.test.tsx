import fs from "node:fs";
import { createRequire } from "node:module";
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

  it.skipIf(!fs.existsSync(path.join(DIST, "react.cjs")))(
    "CJS dom2mcp and dom2mcp/react share one core module (single default bridge)",
    () => {
      const reactCjs = fs.readFileSync(path.join(DIST, "react.cjs"), "utf8");
      const indexCjs = fs.readFileSync(path.join(DIST, "index.cjs"), "utf8");
      expect(reactCjs).not.toMatch(/class AgentBridge\b/);
      expect(indexCjs).not.toMatch(/class AgentBridge\b/);
      const chunkOf = (src: string) => /require\(['"](\.\/[\w-]+\.cjs)['"]\)/.exec(src)?.[1];
      expect(chunkOf(reactCjs)).toBeDefined();
      expect(chunkOf(reactCjs)).toBe(chunkOf(indexCjs));

      const req = createRequire(path.join(DIST, "index.cjs"));
      const core = req("./index.cjs") as { getDefaultBridge: () => unknown };
      const chunk = req(chunkOf(reactCjs)!) as Record<string, unknown>;
      const sharedGetDefault = Object.values(chunk).find((v) => v === core.getDefaultBridge);
      expect(sharedGetDefault).toBe(core.getDefaultBridge);
      expect(reactCjs.startsWith('"use client";')).toBe(true);
    }
  );
});
