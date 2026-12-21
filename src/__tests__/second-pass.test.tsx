import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createDom2McpServer, handleMcpMessage } from "../cli";
import {
  createAgentBridge,
  validateArgs,
  type NativeModelContextTool
} from "../index";
import type { PlaywrightPageLike } from "../playwright";

function setDocumentModelContext(mock: unknown): void {
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    writable: true,
    value: mock
  });
}

function clearModelContext(): void {
  for (const host of [document, navigator]) {
    delete (host as unknown as Record<string, unknown>).modelContext;
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("v1.6.0 second review pass", () => {
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  afterEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  describe("schema validation", () => {
    it("B1. supports Zod async refinements via safeParseAsync", async () => {
      const schema = z.object({
        sku: z.string().refine(async (v) => v.startsWith("kb_"), { message: "unknown sku" })
      });
      await expect(validateArgs(schema, { sku: "kb_75" })).resolves.toEqual({
        success: true,
        data: { sku: "kb_75" }
      });
      const bad = await validateArgs(schema, { sku: "x" });
      expect(bad).toEqual({ success: false, error: "args.sku: unknown sku" });

      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({ name: "a", description: "a", inputSchema: schema, handler: (args) => args });
      await expect(bridge.callTool("a", { sku: "kb_1" })).resolves.toMatchObject({ ok: true });
      bridge.destroy();
    });

    it("B8. rejects overlapping alternation under unbounded quantifiers (ReDoS) and stays fast", async () => {
      const unsafe = [
        "^(a|a)*$",
        "^(a|ab)+$",
        "^(\\w|\\d)*$",
        "^(a?b|b)*$",
        "^((a|a)b)*$",
        "^(x|.)+$",
        "^(?:a|a){2,}$",
        "^(|a)*$"
      ];
      for (const pattern of unsafe) {
        const started = Date.now();
        const res = await validateArgs(
          { type: "object", properties: { v: { type: "string", pattern } } },
          { v: `${"a".repeat(30)}!` }
        );
        expect(res, pattern).toEqual({
          success: false,
          error: expect.stringContaining("schema pattern rejected")
        });
        expect(Date.now() - started, pattern).toBeLessThan(200);
      }

      const safe: Array<[string, string]> = [
        ["^(foo|bar)+$", "foobarfoo"],
        ["^([a-z0-9]|-)+$", "my-slug-1"],
        ["^(\\d|x)+$", "12x3"],
        ["^(a|b)*c$", "ababc"],
        ["^\\d{5}$", "12345"]
      ];
      for (const [pattern, value] of safe) {
        await expect(
          validateArgs({ type: "object", properties: { v: { type: "string", pattern } } }, { v: value }),
          pattern
        ).resolves.toMatchObject({ success: true });
      }
    });
  });
});
