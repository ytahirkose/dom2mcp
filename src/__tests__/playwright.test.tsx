import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentBridge } from "../index";
import type { PlaywrightPageLike } from "../playwright";
import { callPageTool, detectPageWebMcpSupport, getPageContext, getPageTools } from "../playwright";

describe("page helpers", () => {
  function clearMockModelContext(): void {
    for (const host of [document, navigator]) {
      try {
        delete (host as unknown as Record<string, unknown>).modelContext;
      } catch {
        Object.defineProperty(host, "modelContext", {
          configurable: true,
          writable: true,
          value: undefined
        });
      }
    }
  }
  beforeEach(() => {
    clearMockModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearMockModelContext();
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("dom2mcp/playwright helpers discover and execute tools across a Playwright-compatible page", async () => {
    const bridge = createAgentBridge();
    bridge.setContext("currency", "USD");
    bridge.registerTool({
      name: "add_item",
      description: "Add item to basket",
      inputSchema: {
        type: "object",
        required: ["sku"],
        properties: { sku: { type: "string" } }
      },
      handler: ({ sku }) => ({ added: sku })
    });

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg
      ): Promise<R> => {
        return (fn as (a?: Arg) => R | Promise<R>)(arg);
      }
    };

    const tools = await getPageTools(mockPage);
    expect(tools.some((t) => t.name === "add_item")).toBe(true);

    const ctx = await getPageContext(mockPage);
    expect(ctx.currency?.value).toBe("USD");

    const support = await detectPageWebMcpSupport(mockPage);
    expect(support?.environment).toBe("browser");

    const res = await callPageTool<{ added: string }>(mockPage, "add_item", { sku: "kb_75" });
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ added: "kb_75" });
    expect(bridge.getAuditLog().at(-1)?.source).toBe("playwright");

    bridge.destroy();
    expect(await getPageTools(mockPage)).toEqual([]);
    const missingBridgeRes = await callPageTool(mockPage, "add_item", { sku: "kb_75" });
    expect(missingBridgeRes.ok).toBe(false);
    expect(missingBridgeRes.code).toBe("BRIDGE_NOT_FOUND");
  });

  it("getPageContext is an object even when the page returns nothing", async () => {
    (window as unknown as Record<string, unknown>).__DOM2MCP__ = { getContext: () => undefined };
    const page = { evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) };
    expect(await getPageContext(page as unknown as PlaywrightPageLike)).toEqual({});
  });
});
