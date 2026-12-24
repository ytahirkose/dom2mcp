import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AnthropicExportedTool,
  JsonSchemaObject,
  McpExportedTool,
  OpenAiExportedTool,
  ToolExportFormat,
  VercelAiExportedTool
} from "../index";
import {
  createAgentBridge,
  createProviderToolNameMap,
  createVercelAITools,
  exportToolsForProvider
} from "../index";

describe("Vercel AI SDK adapter", () => {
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

  it("wraps inputSchema with the injected jsonSchema() helper (AI SDK v5+ rejects raw JSON Schema)", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "cart.add",
      description: "Add to cart",
      inputSchema: {
        type: "object",
        properties: { sku: { type: "string" } },
        required: ["sku"]
      },
      handler: (args: { sku: string }) => ({ added: args.sku })
    });

    const marker = Symbol("ai.schema");
    const jsonSchema = vi.fn((schema: JsonSchemaObject) => ({
      [marker]: true,
      jsonSchema: schema
    }));
    const tools = createVercelAITools(bridge, { jsonSchema });

    expect(Object.keys(tools)).toEqual(["cart_add"]);
    const tool = tools.cart_add!;
    expect(jsonSchema).toHaveBeenCalledTimes(1);
    expect(tool.inputSchema[marker]).toBe(true);
    expect(tool.inputSchema.jsonSchema.required).toEqual(["sku"]);
    await expect(tool.execute({ sku: "A1" })).resolves.toEqual({ added: "A1" });

    // Without the option the raw JSON Schema is kept (backward compatible).
    const raw = createVercelAITools(bridge);
    expect(raw.cart_add?.inputSchema.type).toBe("object");
    bridge.destroy();
  });
});

describe("provider formats", () => {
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

  it("exports registered tools to MCP, OpenAI, and Anthropic formats via exportToolsForProvider and bridge.exportTools()", () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "search_catalog",
      title: "Search Catalog",
      description: "Search products by query",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search term" }
        },
        required: ["query"]
      },
      outputSchema: {
        type: "object",
        properties: { total: { type: "number" } }
      },
      readOnlyHint: true,
      handler: () => ({ total: 0 })
    });

    const mcp = bridge.exportTools("mcp") satisfies McpExportedTool[];
    expect(mcp).toEqual([
      {
        name: "search_catalog",
        title: "Search Catalog",
        description: "Search products by query",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search term" }
          },
          required: ["query"]
        },
        outputSchema: {
          type: "object",
          properties: { total: { type: "number" } }
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          consequentialHint: false
        }
      }
    ]);

    const openai = bridge.exportTools("openai") satisfies OpenAiExportedTool[];
    expect(openai).toEqual([
      {
        type: "function",
        function: {
          name: "search_catalog",
          description: "Search products by query",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search term" }
            },
            required: ["query"]
          }
        }
      }
    ]);

    const anthropic = exportToolsForProvider(
      bridge.listTools(),
      "anthropic"
    ) satisfies AnthropicExportedTool[];
    expect(anthropic).toEqual([
      {
        name: "search_catalog",
        description: "Search products by query",
        input_schema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search term" }
          },
          required: ["query"]
        }
      }
    ]);

    expect(() => exportToolsForProvider(bridge.listTools(), "vertex" as ToolExportFormat)).toThrow(
      /unsupported tool export format/i
    );

    bridge.destroy();
  });
});

describe("regressions", () => {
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

  it("OpenAI/Anthropic exports rewrite names to ^[a-zA-Z0-9_-]{1,64}$ deterministically without collisions", () => {
    const longName = `ns.${"x".repeat(80)}`;
    const bridge = createAgentBridge({ exposeGlobal: false });
    for (const name of ["cart.add", "cart_add", "plain-name", longName]) {
      bridge.registerTool({ name, description: name, handler: () => null });
    }
    const openai = bridge.exportTools("openai").map((t) => t.function.name);
    const anthropic = bridge.exportTools("anthropic").map((t) => t.name);
    expect(openai).toEqual(anthropic);
    for (const n of openai) {
      expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }
    expect(new Set(openai).size).toBe(4);
    expect(openai).toContain("cart_add");
    expect(openai).toContain("plain-name");
    // Re-export is stable
    expect(bridge.exportTools("openai").map((t) => t.function.name)).toEqual(openai);
    // MCP keeps original names
    expect(bridge.exportTools("mcp").map((t) => t.name)).toContain("cart.add");

    const map = createProviderToolNameMap(["cart.add", "cart_add", longName]);
    expect(map.get("cart_add")).toBe("cart_add");
    expect(map.get("cart.add")).toMatch(/^cart_add_[0-9a-f]{8}$/);
    expect(map.get(longName)!.length).toBe(64);
    bridge.destroy();
  });
});

describe("Vercel AI SDK execution", () => {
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

  it("exports vercel-ai schemas and createVercelAITools routes execution through validation, approval, sanitization, and audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "cart.add",
      description: "Add SKU to cart",
      inputSchema: {
        type: "object",
        required: ["sku"],
        properties: { sku: { type: "string" } }
      },
      handler: ({ sku }: { sku: string }) => ({ sku, token: "secret_tok_999" })
    });
    bridge.registerTool({
      name: "delete_order",
      description: "Delete order",
      destructive: true,
      handler: () => "deleted"
    });

    const exported = bridge.exportTools("vercel-ai") satisfies VercelAiExportedTool[];
    expect(exported.map((t) => t.name)).toEqual(["cart_add", "delete_order"]);
    expect(exported[0]?.inputSchema).toMatchObject({ type: "object", required: ["sku"] });

    const aiTools = createVercelAITools(bridge, { source: "bridge" });
    expect(Object.keys(aiTools)).toEqual(["cart_add", "delete_order"]);

    // Valid execution rewrites cart_add -> cart.add and sanitizes output
    const result = await aiTools.cart_add!.execute({ sku: "kb_75" });
    expect(result).toEqual({ sku: "kb_75", token: "[REDACTED]" });
    expect(bridge.getAuditLog().at(-1)?.toolName).toBe("cart.add");

    // Validation error throws when throwOnError is default true
    await expect(aiTools.cart_add!.execute({})).rejects.toThrow(/VALIDATION_ERROR/);

    // Destructive tool pauses for human approval
    const delPromise = aiTools.delete_order!.execute({});
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await delPromise).toBe("deleted");

    // include + throwOnError: false returns raw AgentCallResult
    const subset = createVercelAITools(bridge, {
      include: ["cart.add"],
      throwOnError: false
    });
    expect(Object.keys(subset)).toEqual(["cart_add"]);
    expect(await subset.cart_add!.execute({})).toMatchObject({
      ok: false,
      code: "VALIDATION_ERROR"
    });

    // AbortSignal forwarding
    const controller = new AbortController();
    controller.abort();
    await expect(
      aiTools.cart_add!.execute({ sku: "x" }, { abortSignal: controller.signal })
    ).rejects.toThrow(/ABORTED/);

    bridge.destroy();
  });
});

describe("MCP export", () => {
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
    clearModelContext();
    delete window.__DOM2MCP__;
    cleanup();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("exportTools('mcp') drops non-object outputSchemas", () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "s",
      description: "s",
      outputSchema: { type: "string" },
      handler: () => "x"
    });
    bridge.registerTool({
      name: "o",
      description: "o",
      outputSchema: { type: "object" },
      handler: () => ({})
    });
    const [o, str] = [...bridge.exportTools("mcp")].sort((a, b) => a.name.localeCompare(b.name));
    expect(o).toHaveProperty("outputSchema", { type: "object" });
    expect(str).not.toHaveProperty("outputSchema");
    bridge.destroy();
  });
});
