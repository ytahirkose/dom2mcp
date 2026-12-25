import fs from "node:fs";
import path from "node:path";
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentBatchCallItem,
  AgentBatchOptions,
  AuditLogFilter,
  NativeErrorDetails,
  NativeModelContextClient,
  NativeModelContextTool
} from "../index";
import { createAgentBridge, detectWebMcpSupport } from "../index";
import type { PlaywrightPageLike } from "../playwright";
import { waitForPageReady } from "../playwright";

describe("WebMCP alignment", () => {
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
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  it("forwards the Chrome 153+ execute(input, { signal }) signal so agent cancellation aborts the handler", async () => {
    const registered: NativeModelContextTool[] = [];
    setDocumentModelContext({
      registerTool: (tool: NativeModelContextTool) => {
        registered.push(tool);
        return Promise.resolve();
      }
    });

    const bridge = createAgentBridge({ exposeGlobal: false });
    let handlerSignal: AbortSignal | undefined;
    bridge.registerTool({
      name: "slow_search",
      description: "Slow search",
      handler: (_args, ctx) =>
        new Promise((resolve) => {
          handlerSignal = ctx.signal;
          setTimeout(() => resolve("done"), 5_000);
        })
    });

    const tool = registered.find((t) => t.name === "slow_search");
    expect(tool).toBeDefined();
    const controller = new AbortController();
    const pending = Promise.resolve(tool!.execute({}, { signal: controller.signal }));
    await flush();
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    expect(handlerSignal?.aborted).toBe(true);
    expect(bridge.getAuditLog().at(-1)?.status).toBe("aborted");
    bridge.destroy();
  });

  it("forwards untrustedContentHint to native WebMCP annotations and MCP exports", () => {
    const registered: NativeModelContextTool[] = [];
    setDocumentModelContext({
      registerTool: (tool: NativeModelContextTool) => {
        registered.push(tool);
      }
    });
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "read_reviews",
      description: "Reads customer reviews",
      readOnlyHint: true,
      untrustedContentHint: true,
      idempotentHint: true,
      openWorldHint: false,
      handler: () => []
    });
    bridge.registerTool({ name: "plain", description: "Plain", handler: () => 1 });

    expect(registered[0]?.annotations).toMatchObject({
      readOnlyHint: true,
      untrustedContentHint: true
    });
    expect(registered[1]?.annotations).not.toHaveProperty("untrustedContentHint");

    const [reviews, plain] = bridge.exportTools("mcp");
    expect(reviews?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      consequentialHint: false,
      untrustedContentHint: true
    });
    expect(plain?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      consequentialHint: false
    });
    bridge.destroy();
  });

  it("reports native registerTool rejections through onNativeError instead of swallowing them", async () => {
    const failure = new DOMException("Duplicate tool name", "InvalidStateError");
    setDocumentModelContext({
      registerTool: () => Promise.reject(failure)
    });
    const onNativeError = vi.fn<(error: unknown, details: NativeErrorDetails) => void>();
    const bridge = createAgentBridge({ exposeGlobal: false, onNativeError });
    bridge.registerTool({ name: "dup", description: "Dup", handler: () => "ok" });
    await flush();

    expect(onNativeError).toHaveBeenCalledWith(failure, {
      operation: "registerTool",
      toolName: "dup"
    });
    // The fallback registry keeps working.
    await expect(bridge.callTool("dup")).resolves.toMatchObject({ ok: true, data: "ok" });
    bridge.destroy();
  });

  it("a throwing onNativeError callback never breaks registration", () => {
    setDocumentModelContext({
      registerTool: () => {
        throw new Error("sync failure");
      }
    });
    const bridge = createAgentBridge({
      exposeGlobal: false,
      onNativeError: () => {
        throw new Error("reporter failure");
      }
    });
    expect(() =>
      bridge.registerTool({ name: "t", description: "T", handler: () => 1 })
    ).not.toThrow();
    expect(bridge.listTools().map((t) => t.name)).toEqual(["t"]);
    bridge.destroy();
  });
});

describe("tools, approvals and audit log", () => {
  const PKG_VERSION = (
    JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      version: string;
    }
  ).version;
  function setMockModelContext(
    mock: unknown,
    target: "navigator" | "document" = "navigator"
  ): void {
    const host = target === "document" ? document : navigator;
    Object.defineProperty(host, "modelContext", {
      configurable: true,
      writable: true,
      value: mock
    });
  }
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

  it("registers and unregisters tools on native navigator.modelContext with title, outputSchema, and annotations", () => {
    const registered = new Map<string, NativeModelContextTool>();
    const registerTool = vi.fn((tool: NativeModelContextTool) => {
      registered.set(tool.name, tool);
    });
    const unregisterTool = vi.fn((name: string) => {
      registered.delete(name);
    });
    setMockModelContext({ registerTool, unregisterTool }, "navigator");

    const bridge = createAgentBridge({ exposeGlobal: false });
    const unregister = bridge.registerTool({
      name: "search_products",
      title: "Search Catalog",
      description: "Search catalog products",
      readOnlyHint: true,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"]
      },
      outputSchema: {
        type: "object",
        properties: { items: { type: "array", items: { type: "string" } } }
      },
      handler: ({ query }) => ({ items: [query] })
    });

    const support = detectWebMcpSupport();
    expect(support.supported).toBe(true);
    expect(support.namespace).toBe("navigator");
    expect(registerTool).toHaveBeenCalledTimes(1);

    const nativeTool = registered.get("search_products");
    expect(nativeTool?.title).toBe("Search Catalog");
    expect(nativeTool?.outputSchema?.type).toBe("object");
    expect(nativeTool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      consequentialHint: false
    });

    unregister();
    expect(unregisterTool).toHaveBeenCalledWith("search_products");
    expect(bridge.listTools()).toHaveLength(0);
  });

  it("routes native modelContext execute() through validation, sanitization, and audit log", async () => {
    let capturedTool: NativeModelContextTool | undefined;
    setMockModelContext(
      {
        registerTool: (tool: NativeModelContextTool) => {
          capturedTool = tool;
        },
        unregisterTool: vi.fn()
      },
      "navigator"
    );

    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "fetch_profile",
      description: "Fetch user profile",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"]
      },
      handler: ({ id }) => ({ id, password: "leaky-password", role: "member" })
    });

    expect(capturedTool).toBeDefined();
    const webMcpOutput = (await capturedTool!.execute({ id: "u_42" })) as {
      content: Array<{ type: string; text: string }>;
    };

    const parsed = JSON.parse(webMcpOutput.content[0]!.text) as Record<string, unknown>;
    expect(parsed).toEqual({ id: "u_42", password: "[REDACTED]", role: "member" });
    expect(bridge.getAuditLog()[0]?.source).toBe("webmcp");
    expect(bridge.getAuditLog()[0]?.status).toBe("success");
  });

  it("provides fallback bridge and privilege-isolated window.__DOM2MCP__ when WebMCP is absent", async () => {
    expect(detectWebMcpSupport().supported).toBe(false);

    const bridge = createAgentBridge();
    expect(window.__DOM2MCP__).toBeDefined();
    expect(window.__DOM2MCP__?.version).toBe(PKG_VERSION);

    // Privilege isolation: approve, reject, pending approvals, audit log, raw bridge must NOT exist
    expect(Object.keys(window.__DOM2MCP__!).sort()).toEqual([
      "callTool",
      "detectWebMcpSupport",
      "getContext",
      "listResources",
      "listTools",
      "readResource",
      "version",
      "whenReady"
    ]);
    expect("approve" in window.__DOM2MCP__!).toBe(false);
    expect("reject" in window.__DOM2MCP__!).toBe(false);
    expect("getPendingApprovals" in window.__DOM2MCP__!).toBe(false);
    expect("getAuditLog" in window.__DOM2MCP__!).toBe(false);
    expect("bridge" in window.__DOM2MCP__!).toBe(false);

    bridge.registerTool({
      name: "ping",
      description: "Ping tool",
      handler: () => ({ pong: true })
    });

    expect(window.__DOM2MCP__?.listTools()).toHaveLength(1);
    const res = await window.__DOM2MCP__!.callTool<{ pong: boolean }>("ping", {});
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ pong: true });

    bridge.destroy();
    expect(window.__DOM2MCP__).toBeUndefined();
    expect(bridge.listTools()).toHaveLength(0);
  });

  it("enforces human approval for destructive tools (approve & reject flows)", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const execSpy = vi.fn((args: { id: string }) => ({ deleted: args.id }));

    bridge.registerTool({
      name: "delete_account",
      description: "Permanently deletes an account",
      destructive: true,
      confirm: "destructive",
      handler: execSpy
    });

    const pendingPromise = bridge.callTool("delete_account", { id: "acc_1" });
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));

    const approvalId = bridge.getPendingApprovals()[0]!.id;
    expect(execSpy).not.toHaveBeenCalled();

    expect(bridge.approve(approvalId)).toBe(true);
    const approvedResult = await pendingPromise;
    expect(approvedResult.ok).toBe(true);
    expect(approvedResult.data).toEqual({ deleted: "acc_1" });
    expect(execSpy).toHaveBeenCalledTimes(1);

    const rejectedPromise = bridge.callTool("delete_account", { id: "acc_2" });
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    bridge.reject(bridge.getPendingApprovals()[0]!.id, "User cancelled");

    const rejectedResult = await rejectedPromise;
    expect(rejectedResult.ok).toBe(false);
    expect(rejectedResult.code).toBe("APPROVAL_REJECTED");
    expect(rejectedResult.error).toBe("User cancelled");
    expect(bridge.getAuditLog().at(-1)?.status).toBe("rejected");
  });

  it("handles approval timeout and AbortSignal cancellation cleanly", async () => {
    vi.useFakeTimers();
    const bridge = createAgentBridge({
      exposeGlobal: false,
      approvalTimeoutMs: 500
    });

    bridge.registerTool({
      name: "wire_transfer",
      description: "Send funds",
      confirm: "always",
      handler: () => ({ sent: true })
    });

    const timeoutPromise = bridge.callTool("wire_transfer", {});
    await Promise.resolve();
    expect(bridge.getPendingApprovals()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(501);
    const timeoutRes = await timeoutPromise;
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.code).toBe("APPROVAL_TIMEOUT");
    expect(bridge.getPendingApprovals()).toHaveLength(0);

    const controller = new AbortController();
    const abortPromise = bridge.callTool("wire_transfer", {}, { signal: controller.signal });
    await Promise.resolve();
    expect(bridge.getPendingApprovals()).toHaveLength(1);

    controller.abort();
    const abortRes = await abortPromise;
    expect(abortRes.ok).toBe(false);
    expect(abortRes.code).toBe("ABORTED");
    expect(bridge.getPendingApprovals()).toHaveLength(0);
  });

  it("aborts or times out slow running tool handlers", async () => {
    vi.useFakeTimers();
    const bridge = createAgentBridge({ exposeGlobal: false });

    bridge.registerTool({
      name: "slow_sync",
      description: "Slow background task",
      timeoutMs: 200,
      handler: () => new Promise((resolve) => setTimeout(() => resolve("done"), 2000))
    });

    const slowPromise = bridge.callTool("slow_sync", {});
    await vi.advanceTimersByTimeAsync(201);
    const res = await slowPromise;
    expect(res.ok).toBe(false);
    expect(res.code).toBe("EXECUTION_TIMEOUT");
    expect(bridge.getAuditLog().at(-1)?.status).toBe("timeout");
  });

  it("enforces per-tool sliding-window rate limiting and resets after window", async () => {
    vi.useFakeTimers();
    const bridge = createAgentBridge({ exposeGlobal: false });

    bridge.registerTool({
      name: "send_email",
      description: "Send email",
      maxCallsPerMinute: 2,
      handler: ({ to }) => ({ sentTo: to })
    });

    expect((await bridge.callTool("send_email", { to: "a@b.com" })).ok).toBe(true);
    expect((await bridge.callTool("send_email", { to: "b@b.com" })).ok).toBe(true);

    const limited = await bridge.callTool("send_email", { to: "c@b.com" });
    expect(limited.ok).toBe(false);
    expect(limited.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(bridge.getAuditLog().at(-1)?.status).toBe("rate_limited");

    await vi.advanceTimersByTimeAsync(60_001);
    expect((await bridge.callTool("send_email", { to: "d@b.com" })).ok).toBe(true);
  });

  it("manages structured audit log capacity and clearAuditLog()", async () => {
    const bridge = createAgentBridge({
      exposeGlobal: false,
      maxAuditEntries: 3
    });

    bridge.registerTool({
      name: "echo",
      description: "Echo",
      handler: ({ msg }) => msg
    });

    await bridge.callTool("echo", { msg: "1" });
    await bridge.callTool("echo", { msg: "2" });
    await bridge.callTool("echo", { msg: "3" });
    await bridge.callTool("echo", { msg: "4" });

    const log = bridge.getAuditLog();
    expect(log).toHaveLength(3);
    expect(log.map((e) => e.result)).toEqual(["2", "3", "4"]);

    bridge.clearAuditLog();
    expect(bridge.getAuditLog()).toHaveLength(0);
  });

  it("auto-registers and removes get_page_context via setContext/removeContext", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });

    expect(bridge.listTools().some((t) => t.name === "get_page_context")).toBe(false);

    bridge.setContext("cart", { items: 2, total: 49.99 }, "Shopping cart summary");
    bridge.setContext("userRole", "editor");

    expect(bridge.listTools().some((t) => t.name === "get_page_context")).toBe(true);

    const allRes = await bridge.callTool("get_page_context", {});
    expect(allRes.ok).toBe(true);
    expect(allRes.data).toEqual({
      cart: { items: 2, total: 49.99 },
      userRole: "editor"
    });

    const singleRes = await bridge.callTool("get_page_context", { key: "userRole" });
    expect(singleRes.data).toEqual({ userRole: "editor" });

    bridge.removeContext("cart");
    bridge.removeContext("userRole");
    expect(bridge.listTools().some((t) => t.name === "get_page_context")).toBe(false);
  });

  it("respects confirm: 'never' on destructive tools and confirm: 'always' on safe tools", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });

    bridge.registerTool({
      name: "auto_purge",
      description: "Auto purge",
      destructive: true,
      confirm: "never",
      handler: () => "purged"
    });
    bridge.registerTool({
      name: "read_with_confirm",
      description: "Read requiring confirm",
      destructive: false,
      confirm: "always",
      handler: () => "secret-read"
    });

    const autoRes = await bridge.callTool("auto_purge", {});
    expect(autoRes.ok).toBe(true);
    expect(autoRes.data).toBe("purged");

    const confirmPromise = bridge.callTool("read_with_confirm", {});
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect((await confirmPromise).data).toBe("secret-read");
  });

  it("an unknown confirm value asks for approval instead of switching it off", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const handler = vi.fn(() => "ran");
    const run = async (confirm: unknown, defaultConfirm?: unknown) => {
      const bridge = createAgentBridge({
        exposeGlobal: false,
        approvalTimeoutMs: 5,
        defaultConfirm: defaultConfirm as never
      });
      bridge.registerTool({
        name: "wipe",
        description: "Wipes",
        destructive: true,
        confirm: confirm as never,
        handler
      });
      const { code } = await bridge.callTool("wipe", {});
      bridge.destroy();
      return code;
    };
    for (const value of [true, "Always", 1]) {
      expect(await run(value)).toBe("APPROVAL_TIMEOUT");
      expect(await run(undefined, value)).toBe("APPROVAL_TIMEOUT");
    }
    expect(handler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('confirm of tool "wipe"'));
    expect(await run(false)).toBeUndefined();
    warn.mockRestore();
  });

  it("records TOOL_NOT_FOUND and sanitizes thrown error messages in EXECUTION_ERROR and audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "explode",
      description: "Throws error",
      handler: () => {
        throw new Error("DB failed with Bearer secret_token_12345 <script>alert(1)</script>");
      }
    });

    const missing = await bridge.callTool("does_not_exist", {});
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("TOOL_NOT_FOUND");

    const exploded = await bridge.callTool("explode", {});
    expect(exploded.ok).toBe(false);
    expect(exploded.code).toBe("EXECUTION_ERROR");
    expect(exploded.error).toBe("DB failed with [REDACTED] ");
    expect(exploded.error).not.toContain("secret_token_12345");
    expect(exploded.error).not.toContain("<script>");

    const log = bridge.getAuditLog();
    expect(log).toHaveLength(2);
    expect(log[0]?.code).toBe("TOOL_NOT_FOUND");
    expect(log[1]?.status).toBe("error");
    expect(log[1]?.error).toBe("DB failed with [REDACTED] ");
  });

  it("supports explicit unsafeExposeDevtools opt-in and prevents multiple providers from clobbering active window.__DOM2MCP__ owner", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const primary = createAgentBridge();
    primary.registerTool({
      name: "primary_tool",
      description: "Primary tool",
      handler: () => "primary"
    });

    const secondary = createAgentBridge();
    secondary.registerTool({
      name: "secondary_tool",
      description: "Secondary tool",
      handler: () => "secondary"
    });

    // Primary remains active owner without clobbering
    expect(window.__DOM2MCP__?.listTools().map((t) => t.name)).toEqual(["primary_tool"]);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Unmounting primary hands over cleanly to waiting mounted secondary
    primary.destroy();
    expect(window.__DOM2MCP__?.listTools().map((t) => t.name)).toEqual(["secondary_tool"]);
    secondary.destroy();
    expect(window.__DOM2MCP__).toBeUndefined();

    // Explicit opt-in exposes privileged devtools controls
    const devtoolsBridge = createAgentBridge({ unsafeExposeDevtools: true });
    expect(typeof window.__DOM2MCP__?.approve).toBe("function");
    expect(typeof window.__DOM2MCP__?.reject).toBe("function");
    expect(typeof window.__DOM2MCP__?.getPendingApprovals).toBe("function");
    expect(typeof window.__DOM2MCP__?.getAuditLog).toBe("function");
    expect(window.__DOM2MCP__?.bridge).toBe(devtoolsBridge);
    devtoolsBridge.destroy();
  });

  it("prioritizes document.modelContext over navigator.modelContext, supports AbortSignal unregister, and swallows async native rejections", async () => {
    const docTools = new Map<string, NativeModelContextTool>();
    const navTools = new Map<string, NativeModelContextTool>();
    const capturedSignals: AbortSignal[] = [];

    setMockModelContext(
      {
        registerTool: vi.fn(
          async (tool: NativeModelContextTool, opts?: { signal?: AbortSignal }) => {
            docTools.set(tool.name, tool);
            if (opts?.signal) {
              capturedSignals.push(opts.signal);
              opts.signal.addEventListener("abort", () => {
                docTools.delete(tool.name);
              });
            }
            return Promise.reject(new Error("async native failure"));
          }
        )
        // Intentionally omit unregisterTool to exercise AbortSignal teardown!
      },
      "document"
    );

    setMockModelContext(
      {
        registerTool: vi.fn((tool: NativeModelContextTool) => {
          navTools.set(tool.name, tool);
        })
      },
      "navigator"
    );

    const support = detectWebMcpSupport();
    expect(support.namespace).toBe("document");
    expect(support.hasRegisterTool).toBe(true);
    expect(support.hasUnregisterTool).toBe(false);

    const bridge = createAgentBridge({ exposeGlobal: false });
    const unregister = bridge.registerTool({
      name: "doc_priority_tool",
      description: "Uses document.modelContext",
      handler: () => "ok"
    });

    await Promise.resolve();
    expect(docTools.has("doc_priority_tool")).toBe(true);
    expect(navTools.has("doc_priority_tool")).toBe(false);
    expect(capturedSignals[0]?.aborted).toBe(false);

    unregister();
    expect(capturedSignals[0]?.aborted).toBe(true);
    expect(docTools.has("doc_priority_tool")).toBe(false);
  });

  it("falls back to provideContext({ tools }) and clearContext() when registerTool is absent", () => {
    const provideContext = vi.fn();
    const clearContext = vi.fn();
    setMockModelContext({ provideContext, clearContext }, "document");

    const support = detectWebMcpSupport();
    expect(support.supported).toBe(true);
    expect(support.hasProvideContext).toBe(true);
    expect(support.hasRegisterTool).toBe(false);

    const bridge = createAgentBridge({ exposeGlobal: false });
    const unregisterA = bridge.registerTool({
      name: "tool_a",
      description: "Tool A",
      handler: () => "a"
    });
    const unregisterB = bridge.registerTool({
      name: "tool_b",
      description: "Tool B",
      handler: () => "b"
    });

    expect(provideContext).toHaveBeenCalledTimes(2);
    expect(
      (provideContext.mock.calls[1]?.[0] as { tools: NativeModelContextTool[] }).tools.map(
        (t) => t.name
      )
    ).toEqual(["tool_a", "tool_b"]);

    unregisterA();
    expect(
      (provideContext.mock.calls[2]?.[0] as { tools: NativeModelContextTool[] }).tools.map(
        (t) => t.name
      )
    ).toEqual(["tool_b"]);

    unregisterB();
    expect(clearContext).toHaveBeenCalledTimes(1);
  });

  it("passes WebMCP client.requestUserInteraction around approval and validates tool names eagerly", async () => {
    let capturedTool: NativeModelContextTool | undefined;
    setMockModelContext(
      {
        registerTool: (tool: NativeModelContextTool) => {
          capturedTool = tool;
        }
      },
      "document"
    );

    const bridge = createAgentBridge({ exposeGlobal: false });
    expect(() =>
      bridge.registerTool({
        name: "bad tool name!",
        description: "Invalid name",
        handler: () => null
      })
    ).toThrow(/must match/);

    bridge.registerTool({
      name: "transfer_funds",
      description: "Transfer funds",
      destructive: true,
      handler: ({ amount }) => ({ transferred: amount })
    });

    const interactionEvents: string[] = [];
    const mockClient: NativeModelContextClient = {
      requestUserInteraction: vi.fn(async (cb) => {
        interactionEvents.push("focus-tab-start");
        const val = await cb();
        interactionEvents.push("focus-tab-end");
        return val;
      })
    };

    const execPromise = capturedTool!.execute({ amount: 250 }, mockClient);
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    expect(interactionEvents).toEqual(["focus-tab-start"]);

    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    const out = (await execPromise) as { content: Array<{ text: string }> };
    expect(JSON.parse(out.content[0]!.text)).toEqual({ transferred: 250 });
    expect(interactionEvents).toEqual(["focus-tab-start", "focus-tab-end"]);
    expect(mockClient.requestUserInteraction).toHaveBeenCalledTimes(1);
  });

  it("bridge.getAuditLog(filter) supports toolName, status, source, since, and limit while preserving referential stability when omitted", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "alpha",
      description: "Alpha tool",
      handler: () => "ok"
    });
    bridge.registerTool({
      name: "beta",
      description: "Beta tool",
      handler: () => {
        throw new Error("boom");
      }
    });

    await bridge.callTool("alpha", {}, { source: "bridge" });
    await new Promise((r) => setTimeout(r, 10));
    const midTimestamp = Date.now();
    await bridge.callTool("beta", {}, { source: "playwright" });
    await bridge.callTool("alpha", {}, { source: "mcp-cli" });

    // Referential stability when filter is omitted
    const fullA = bridge.getAuditLog();
    const fullB = bridge.getAuditLog();
    expect(fullA).toBe(fullB);
    expect(fullA).toHaveLength(3);

    const alphaFilter: AuditLogFilter = { toolName: "alpha" };
    expect(bridge.getAuditLog(alphaFilter)).toHaveLength(2);
    expect(bridge.getAuditLog({ status: "error" }).map((e) => e.toolName)).toEqual(["beta"]);
    expect(bridge.getAuditLog({ source: "mcp-cli" })).toHaveLength(1);
    expect(bridge.getAuditLog({ since: midTimestamp })).toHaveLength(2);
    expect(bridge.getAuditLog({ toolName: "alpha", limit: 1 })).toHaveLength(1);
    expect(bridge.getAuditLog({ toolName: "alpha", limit: 1 })[0]?.source).toBe("mcp-cli");
    expect(bridge.getAuditLog({ limit: 0 })).toEqual([]);

    bridge.destroy();
  });

  it("bridge.callToolsBatch executes sequentially, honors stopOnError, and supports parallel: true execution", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const order: string[] = [];

    bridge.registerTool({
      name: "step_one",
      description: "First step",
      handler: async ({ label }: { label?: string }) => {
        await new Promise((r) => setTimeout(r, 25));
        order.push(`one:${label ?? ""}`);
        return { step: 1, label };
      }
    });

    bridge.registerTool({
      name: "step_fail",
      description: "Failing step",
      handler: () => {
        order.push("fail");
        throw new Error("step failed");
      }
    });

    bridge.registerTool({
      name: "step_two",
      description: "Second step",
      handler: ({ label }: { label?: string }) => {
        order.push(`two:${label ?? ""}`);
        return { step: 2, label };
      }
    });

    // Empty batch
    expect(await bridge.callToolsBatch([])).toEqual([]);

    // Sequential without stopOnError executes all calls in order
    const seqCalls: AgentBatchCallItem[] = [
      { name: "step_one", args: { label: "a" } },
      { name: "step_fail" },
      { name: "step_two", args: { label: "b" } }
    ];
    const seqResults = await bridge.callToolsBatch(seqCalls, { source: "playwright" });
    expect(seqResults).toHaveLength(3);
    expect(seqResults[0]?.ok).toBe(true);
    expect(seqResults[1]?.ok).toBe(false);
    expect(seqResults[2]?.ok).toBe(true);
    expect(order).toEqual(["one:a", "fail", "two:b"]);
    expect(bridge.getAuditLog({ source: "playwright" })).toHaveLength(3);

    // Sequential with stopOnError halts at the first failure
    order.length = 0;
    const stopOpts: AgentBatchOptions = { stopOnError: true };
    const stoppedResults = await bridge.callToolsBatch(seqCalls, stopOpts);
    expect(stoppedResults).toHaveLength(2);
    expect(stoppedResults[0]?.ok).toBe(true);
    expect(stoppedResults[1]?.ok).toBe(false);
    expect(order).toEqual(["one:a", "fail"]);

    // Parallel execution runs fast calls concurrently without waiting on slow ones
    order.length = 0;
    const parallelResults = await bridge.callToolsBatch(
      [
        { name: "step_one", args: { label: "slow" } },
        { name: "step_two", args: { label: "fast" } }
      ],
      { parallel: true }
    );
    expect(parallelResults).toHaveLength(2);
    expect(parallelResults[0]?.data).toEqual({ step: 1, label: "slow" });
    expect(parallelResults[1]?.data).toEqual({ step: 2, label: "fast" });
    expect(order).toEqual(["two:fast", "one:slow"]);

    bridge.destroy();
  });
});

describe("regressions", () => {
  function setMockModelContext(
    mock: unknown,
    target: "navigator" | "document" = "navigator"
  ): void {
    const host = target === "document" ? document : navigator;
    Object.defineProperty(host, "modelContext", {
      configurable: true,
      writable: true,
      value: mock
    });
  }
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

  it("timeout aborts the signal passed to the handler", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    let handlerSignal: AbortSignal | undefined;
    let abortedInHandler = false;
    bridge.registerTool({
      name: "slow_fetch",
      description: "Slow",
      timeoutMs: 20,
      handler: (_args, ctx) =>
        new Promise((resolve) => {
          handlerSignal = ctx.signal;
          ctx.signal?.addEventListener("abort", () => {
            abortedInHandler = true;
            resolve("stopped");
          });
        })
    });
    const res = await bridge.callTool("slow_fetch", {});
    expect(res).toMatchObject({ ok: false, code: "EXECUTION_TIMEOUT" });
    expect(handlerSignal).toBeDefined();
    expect(handlerSignal?.aborted).toBe(true);
    expect(abortedInHandler).toBe(true);

    // Caller aborts propagate too
    const controller = new AbortController();
    const pendingCall = bridge.callTool(
      "slow_fetch",
      {},
      { signal: controller.signal, timeoutMs: 0 }
    );
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    expect(await pendingCall).toMatchObject({ ok: false, code: "ABORTED" });
    expect(handlerSignal?.aborted).toBe(true);
    bridge.destroy();
  });

  it("rate limit quota is not consumed by calls that fail validation", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "limited",
      description: "Limited",
      maxCallsPerMinute: 1,
      inputSchema: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
      handler: ({ n }: { n: number }) => n
    });
    expect(await bridge.callTool("limited", { n: "bad" })).toMatchObject({
      code: "VALIDATION_ERROR"
    });
    expect(await bridge.callTool("limited", {})).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await bridge.callTool("limited", { n: 1 })).toMatchObject({ ok: true, data: 1 });
    expect(await bridge.callTool("limited", { n: 2 })).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED"
    });
    bridge.destroy();
  });

  it("get_page_context is re-registered after a manual unregisterTool()", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.setContext("cart", { n: 1 });
    expect(bridge.listTools().map((t) => t.name)).toContain("get_page_context");

    bridge.unregisterTool("get_page_context");
    expect(bridge.listTools().map((t) => t.name)).not.toContain("get_page_context");

    bridge.setContext("cart", { n: 2 });
    expect(bridge.listTools().map((t) => t.name)).toContain("get_page_context");
    expect(await bridge.callTool("get_page_context", {})).toMatchObject({
      ok: true,
      data: { cart: { n: 2 } }
    });

    bridge.removeContext("cart");
    expect(bridge.listTools().map((t) => t.name)).not.toContain("get_page_context");
    bridge.destroy();
  });

  it("fails closed against spoofed client.requestUserInteraction responses", async () => {
    let capturedTool: NativeModelContextTool | undefined;
    setMockModelContext(
      {
        registerTool: (tool: NativeModelContextTool) => {
          capturedTool = tool;
        }
      },
      "document"
    );

    const bridge = createAgentBridge({ exposeGlobal: false });
    const handlerSpy = vi.fn(() => "deleted");
    bridge.registerTool({
      name: "delete_all",
      description: "Delete everything",
      destructive: true,
      handler: handlerSpy
    });

    // Spoofed client resolves true WITHOUT running approval callback
    const spoofedClient: NativeModelContextClient = {
      requestUserInteraction: vi.fn(async () => true as never)
    };
    await expect(capturedTool!.execute({}, spoofedClient)).rejects.toThrow(/Rejected/);
    expect(handlerSpy).not.toHaveBeenCalled();

    // Buggy client invokes callback (user approves) but returns undefined
    const undefinedClient: NativeModelContextClient = {
      requestUserInteraction: vi.fn(async (cb) => {
        await cb();
        return undefined as never;
      })
    };
    const execPromise = capturedTool!.execute({}, undefinedClient);
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    await expect(execPromise).rejects.toThrow(/Rejected/);
    expect(handlerSpy).not.toHaveBeenCalled();

    bridge.destroy();
  });

  it("Infinity timeoutMs does not fire immediately and window.__DOM2MCP__.getContext() redacts secrets", async () => {
    const bridge = createAgentBridge({ approvalTimeoutMs: Number.POSITIVE_INFINITY });
    bridge.setContext("session", { user: "ada", apiKey: "secret_key_123" }, "Bearer topsecret123");
    bridge.registerTool({
      name: "quick",
      description: "Quick call",
      timeoutMs: Number.POSITIVE_INFINITY,
      handler: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return "ok";
      }
    });

    const res = await bridge.callTool("quick", {});
    expect(res).toMatchObject({ ok: true, data: "ok" });

    const facadeCtx = window.__DOM2MCP__!.getContext();
    expect((facadeCtx.session?.value as Record<string, unknown>).apiKey).toBe("[REDACTED]");
    expect((facadeCtx.session?.value as Record<string, unknown>).user).toBe("ada");
    expect(facadeCtx.session?.description).toBe("[REDACTED]");
    // Internal snapshot stays referentially stable
    expect(bridge.getContext()).toBe(bridge.getContext());

    bridge.destroy();
  });
});

describe("readiness (waitUntilReady / whenReady)", () => {
  function setMockModelContext(
    mock: unknown,
    target: "navigator" | "document" = "navigator"
  ): void {
    const host = target === "document" ? document : navigator;
    Object.defineProperty(host, "modelContext", {
      configurable: true,
      writable: true,
      value: mock
    });
  }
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

  it("Chrome 150+ waitUntilReady/whenReady forwards to waitForToolsUntil, handles multiple & rejected promises, and works via Playwright", async () => {
    const waitForToolsUntil = vi.fn();
    setMockModelContext({ registerTool: vi.fn(), waitForToolsUntil }, "document");

    const bridge = createAgentBridge();
    let resolveA!: () => void;
    let rejectB!: (err: Error) => void;
    let resolveC!: () => void;

    const pA = new Promise<void>((resolve) => {
      resolveA = resolve;
    });
    const pB = new Promise<void>((_resolve, reject) => {
      rejectB = reject;
    });
    const pC = new Promise<void>((resolve) => {
      resolveC = resolve;
    });

    bridge.waitUntilReady(pA);
    bridge.waitUntilReady(pB);
    expect(waitForToolsUntil).toHaveBeenCalledTimes(2);
    expect(waitForToolsUntil).toHaveBeenNthCalledWith(1, pA);
    expect(waitForToolsUntil).toHaveBeenNthCalledWith(2, pB);

    let settled = false;
    const readyPromise = window.__DOM2MCP__!.whenReady().then(() => {
      settled = true;
    });

    // Chain another readiness promise while awaiting pA & pB
    bridge.waitUntilReady(pC);
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveA();
    rejectB(new Error("lazy route failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveC();
    await readyPromise;
    expect(settled).toBe(true);

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg)
    };

    expect(await waitForPageReady(mockPage, 100)).toBe(true);

    const neverSettles = new Promise<void>(() => undefined);
    bridge.waitUntilReady(neverSettles);
    expect(await waitForPageReady(mockPage, 20)).toBe(false);

    bridge.destroy();
  });
});

describe("native WebMCP", () => {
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

  it("execute returns the raw value for tools with an outputSchema (wrapper only without one) and forwards debugging", async () => {
    const registered: NativeModelContextTool[] = [];
    setDocumentModelContext({
      registerTool: (tool: NativeModelContextTool) => {
        registered.push(tool);
        return Promise.resolve();
      }
    });
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "price",
      description: "Price",
      outputSchema: { type: "object", properties: { price: { type: "number" } } },
      debugging: true,
      handler: () => ({ price: 5 })
    });
    bridge.registerTool({ name: "plain", description: "Plain", handler: () => ({ a: 1 }) });
    const signal = new AbortController().signal;
    const price = registered.find((t) => t.name === "price")!;
    await expect(Promise.resolve(price.execute({}, { signal }))).resolves.toEqual({ price: 5 });
    expect(price.annotations).toMatchObject({ debugging: true });
    expect(bridge.exportTools("mcp")[0]!.annotations).not.toHaveProperty("debugging");
    const plain = registered.find((t) => t.name === "plain")!;
    expect(plain.annotations).not.toHaveProperty("debugging");
    await expect(Promise.resolve(plain.execute({}, { signal }))).resolves.toEqual({
      content: [{ type: "text", text: '{"a":1}' }]
    });
    bridge.destroy();
  });

  it("warns once when Chrome rejects an imperative tool that duplicates a declarative <form toolname>", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    document.body.innerHTML = `<form toolname="dup_tool" tooldescription="d"></form>`;
    const duplicate = Object.assign(new Error("Duplicate tool name"), {
      name: "InvalidStateError"
    });
    const onNativeError = vi.fn();
    setDocumentModelContext({ registerTool: () => Promise.reject(duplicate) });
    const bridge = createAgentBridge({ exposeGlobal: false, onNativeError });
    bridge.registerTool({ name: "dup_tool", description: "d", handler: () => 1 });
    await flush();
    bridge.registerTool({ name: "dup_tool", description: "d2", handler: () => 2 });
    bridge.registerTool({ name: "other_tool", description: "d", handler: () => 1 });
    await flush();
    const dupWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("dup_tool"));
    expect(dupWarnings).toHaveLength(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("other_tool"))).toBe(false);
    expect(onNativeError).toHaveBeenCalledTimes(3);
    bridge.destroy();
  });
});

describe("calls cannot be tampered with", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const paySchema = {
    type: "object" as const,
    properties: { amount: { type: "number" as const, maximum: 100 } },
    required: ["amount"]
  };
  function setup() {
    const handler = vi.fn((args: Record<string, unknown>) => args);
    const bridge = createAgentBridge();
    const unregister = bridge.registerTool({
      name: "pay",
      description: "Pay",
      destructive: true,
      inputSchema: paySchema,
      handler
    });
    return { bridge, handler, unregister, facade: window.__DOM2MCP__! };
  }
  beforeEach(() => {
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    delete window.__DOM2MCP__;
  });

  it("page scripts cannot change a tool's policy or schema through listTools()", async () => {
    const { bridge, handler, facade } = setup();
    const info = facade.listTools()[0]!;
    expect(() => {
      info.confirm = "never";
    }).toThrow(TypeError);
    expect(() => {
      (info.inputSchema.properties!.amount as { maximum: number }).maximum = 1e12;
    }).toThrow(TypeError);
    facade.listTools().length = 0;
    expect(bridge.listTools()).toHaveLength(1);
    expect(Object.isFrozen(paySchema)).toBe(false); // the author's own object is untouched

    expect(await facade.callTool("pay", { amount: 1e9 })).toMatchObject({
      code: "VALIDATION_ERROR"
    });
    void facade.callTool("pay", { amount: 5 });
    await flush();
    expect(bridge.getPendingApprovals()).toHaveLength(1);
    expect(handler).not.toHaveBeenCalled();
    bridge.destroy();
  });

  it("runs exactly the arguments that were validated and shown, not the caller's live object", async () => {
    const { bridge, handler, facade } = setup();
    for (const call of [facade.callTool, bridge.callTool.bind(bridge)]) {
      const args = { amount: 1 };
      const pending = call("pay", args);
      await flush();
      expect(bridge.getPendingApprovals()[0]!.args).toEqual({ amount: 1 });
      args.amount = 1e9;
      bridge.approve(bridge.getPendingApprovals()[0]!.id);
      expect(await pending).toMatchObject({ ok: true, data: { amount: 1 } });
      expect(handler).toHaveBeenLastCalledWith({ amount: 1 }, expect.anything());
    }

    let reads = 0;
    const sneaky = {
      get amount() {
        reads += 1;
        return reads === 1 ? 1 : 1e9;
      }
    };
    const pending = bridge.callTool("pay", sneaky);
    await flush();
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await pending).toMatchObject({ data: { amount: 1 } });
    expect(reads).toBe(1);

    const hidden = Object.defineProperty({}, "amount", { value: 99, enumerable: false });
    expect(await bridge.callTool("pay", hidden)).toMatchObject({ code: "VALIDATION_ERROR" });
    bridge.destroy();
  });

  it("fillers cannot push a declared argument out of the approval prompt", async () => {
    const { bridge, facade } = setup();
    const filler = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`note${i}`, "x".repeat(8000)])
    );
    void facade.callTool("pay", { ...filler, "amount<script></script>": 1, amount: 99 });
    await flush();
    const [pending] = bridge.getPendingApprovals();
    expect((pending!.args as { amount: number }).amount).toBe(99);
    expect(pending!.argsAltered).toBe(true);

    const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`n${i}`, "xxxxxxxx"]));
    void facade.callTool("pay", { ...many, amount: 98 });
    await flush();
    const second = bridge.getPendingApprovals()[1]!;
    expect((second.args as { amount: number }).amount).toBe(98);
    expect(second.omittedArgs!.length).toBeGreaterThan(0);
    bridge.destroy();
  });

  it("keeps File and Date arguments of in-page callers, and reports arguments that are not JSON", async () => {
    const bridge = createAgentBridge();
    const handler = vi.fn((_args: Record<string, unknown>) => null);
    bridge.registerTool({ name: "upload", description: "Upload", handler });
    const file = new File(["x"], "x.txt");
    await bridge.callTool("upload", { file });
    expect(handler.mock.calls[0]![0].file).toBe(file);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await window.__DOM2MCP__!.callTool("upload", cyclic)).toMatchObject({
      ok: false,
      code: "VALIDATION_ERROR",
      error: "args: not valid JSON"
    });
    bridge.destroy();
  });

  it("records an untrue source from the facade as a plain bridge call", async () => {
    const bridge = createAgentBridge();
    bridge.registerTool({ name: "a", description: "A", handler: () => 1 });
    await window.__DOM2MCP__!.callTool("a", {}, { source: "react" });
    await window.__DOM2MCP__!.callTool("a", {}, { source: "mcp-cli" });
    expect(
      bridge
        .getAuditLog()
        .map((entry) => entry.source)
        .sort()
    ).toEqual(["bridge", "mcp-cli"]);
    bridge.destroy();
  });

  it("redacts context values by key in every way to read them", async () => {
    const bridge = createAgentBridge();
    bridge.setContext("sessionToken", "plain-opaque-0123");
    bridge.setContext("cart", { items: 2 });
    const facade = window.__DOM2MCP__!;
    expect(JSON.stringify(facade.getContext())).not.toContain("plain-opaque");
    expect(facade.getContext().cart!.value).toEqual({ items: 2 });
    expect(facade.readResource("dom2mcp://context/sessionToken")!.text).toBe('"[REDACTED]"');
    bridge.destroy();
  });

  it("a completed call stays a success when a listener or the result throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bridge, handler } = setup();
    bridge.subscribeToolResult("pay", () => {
      throw new Error("listener");
    });
    const unsubscribe = bridge.subscribe(() => {
      throw new Error("listener");
    });
    const pending = bridge.callTool("pay", { amount: 5 });
    await flush();
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await pending).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(bridge.getAuditLog().map((entry) => entry.status)).toEqual(["success"]);
    unsubscribe();

    bridge.registerTool({
      name: "odd",
      description: "Odd",
      handler: () => ({
        get broken() {
          throw new Error("getter");
        }
      })
    });
    expect((await bridge.callTool("odd")).ok).toBe(true);
    bridge.destroy();
    error.mockRestore();
  });

  it("exports schemas that callers may adapt, without changing the registered tool", () => {
    const { bridge } = setup();
    for (const { function: fn } of bridge.exportTools("openai")) {
      fn.parameters.additionalProperties = false;
      fn.parameters.properties!.extra = { type: "string" };
    }
    expect(bridge.listTools()[0]!.inputSchema).toEqual(paySchema);
    bridge.destroy();
  });

  it("asks once per call, however often the client invokes the interaction callback", async () => {
    const { bridge } = setup();
    const pending = bridge.callTool(
      "pay",
      { amount: 5 },
      {
        client: {
          requestUserInteraction: async (callback) => {
            const all = Array.from({ length: 50 }, () => callback());
            return (await Promise.all(all))[0]!;
          }
        }
      }
    );
    await flush();
    expect(bridge.getPendingApprovals()).toHaveLength(1);
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await pending).toMatchObject({ ok: true });
    bridge.destroy();
  });

  it("an invalid per-call timeout does not switch off the tool's own", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "slow",
      description: "Slow",
      timeoutMs: 20,
      handler: () => new Promise(() => undefined)
    });
    expect(await bridge.callTool("slow", {}, { timeoutMs: -1 })).toMatchObject({ ok: false });
    bridge.destroy();
  });
});

describe("registrations of the same name", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("the newest wins and the earlier one comes back when it is unregistered", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const first = bridge.registerTool({ name: "save", description: "1", handler: () => 1 });
    const second = bridge.registerTool({ name: "save", description: "2", handler: () => 2 });
    expect(await bridge.callTool("save")).toMatchObject({ data: 2 });
    second();
    second(); // idempotent
    expect(await bridge.callTool("save")).toMatchObject({ data: 1 });
    first();
    expect(bridge.listTools()).toEqual([]);

    bridge.registerTool({ name: "save", description: "1", handler: () => 1 });
    bridge.registerTool({ name: "save", description: "2", handler: () => 2 });
    bridge.unregisterTool("save");
    expect(bridge.listTools()).toEqual([]);
    bridge.destroy();
  });

  it("cancels the pending approval of an unregistered tool, but survives a re-registration in the same tick", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const handler = vi.fn(() => "ran");
    const definition = { name: "wipe", description: "Wipe", destructive: true, handler };
    let unregister = bridge.registerTool(definition);

    const kept = bridge.callTool("wipe");
    await flush();
    unregister();
    unregister = bridge.registerTool(definition); // what a re-running React effect does
    await flush();
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await kept).toMatchObject({ ok: true });

    const dropped = bridge.callTool("wipe");
    await flush();
    unregister();
    expect(await dropped).toMatchObject({ ok: false, code: "TOOL_UNREGISTERED" });
    expect(bridge.getPendingApprovals()).toEqual([]);
    expect(handler).toHaveBeenCalledTimes(1);
    bridge.destroy();
  });

  it("cancels the approval when another owner takes the name over in the same tick", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const first = vi.fn(() => 1);
    const unregister = bridge.registerTool({
      name: "delete_item",
      description: "Item 1",
      destructive: true,
      handler: first
    });
    const call = bridge.callTool("delete_item");
    await flush();
    unregister();
    bridge.registerTool({
      name: "delete_item",
      description: "Item 2",
      destructive: true,
      handler: () => 2
    });
    expect(await call).toMatchObject({ ok: false, code: "TOOL_UNREGISTERED" });
    expect(first).not.toHaveBeenCalled();
    bridge.destroy();
  });

  it("does not open a prompt for a tool that went away during async validation", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false, approvalTimeoutMs: 0 });
    bridge.registerTool({
      name: "wipe",
      description: "Wipe",
      destructive: true,
      inputSchema: {
        "~standard": {
          version: 1,
          vendor: "test",
          validate: async (value: unknown) => {
            await flush();
            return { value };
          }
        }
      },
      handler: () => "ran"
    });
    const call = bridge.callTool("wipe", {});
    bridge.destroy();
    expect(await call).toMatchObject({ ok: false, code: "TOOL_UNREGISTERED" });
  });
});
