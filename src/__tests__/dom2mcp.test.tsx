import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { renderToString } from "react-dom/server";
import {
  createDom2McpServer,
  handleMcpMessage,
  isDirectExecution,
  parseCliArgs,
  runCli,
} from "../cli";
import {
  AgentBridge,
  createAgentBridge,
  createVercelAITools,
  detectWebMcpSupport,
  createProviderToolNameMap,
  exportToolsForProvider,
  sanitizeAgentOutput,
  scanDeclarativeTools,
  toJsonSchema,
  validateArgs,
  type AgentBatchCallItem,
  type AgentBatchOptions,
  type AnthropicExportedTool,
  type AuditLogFilter,
  type McpExportedTool,
  type NativeModelContextClient,
  type NativeModelContextTool,
  type OpenAiExportedTool,
  type StandardSchemaLike,
  type ToolExportFormat,
  type VercelAiExportedTool
} from "../index";
import {
  callPageTool,
  detectPageWebMcpSupport,
  getPageContext,
  getPageTools,
  listPageResources,
  readPageResource,
  waitForPageReady,
  type PlaywrightPageLike
} from "../playwright";
import { z } from "zod";

const PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
    version: string;
  }
).version;
import {
  AgentGuard,
  AgentProvider,
  AgentXRay,
  useAgentAction,
  useAgentContext
} from "../react";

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

describe("dom2mcp core, security, WebMCP, Playwright, CLI & React bindings", () => {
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

  it("1. registers and unregisters tools on native navigator.modelContext with title, outputSchema, and annotations", () => {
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

  it("2. routes native modelContext execute() through validation, sanitization, and audit log", async () => {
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

  it("3. provides fallback bridge and privilege-isolated window.__DOM2MCP__ when WebMCP is absent", async () => {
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

  it("4. converts duck-typed Zod v3 schemas to JSON Schema preserving descriptions and checks", () => {
    const zodV3Schema = {
      description: "Create invoice payload",
      _def: {
        typeName: "ZodObject",
        shape: () => ({
          customerEmail: {
            description: "Billing email",
            _def: {
              typeName: "ZodString",
              checks: [{ kind: "min", value: 5 }, { kind: "max", value: 120 }]
            }
          },
          amount: {
            _def: {
              typeName: "ZodNumber",
              checks: [{ kind: "min", value: 1 }]
            }
          },
          currency: {
            _def: {
              typeName: "ZodDefault",
              defaultValue: () => "USD",
              innerType: {
                _def: { typeName: "ZodEnum", values: ["USD", "EUR"] }
              }
            }
          },
          tags: {
            _def: {
              typeName: "ZodOptional",
              innerType: {
                _def: {
                  typeName: "ZodArray",
                  type: { _def: { typeName: "ZodString" } }
                }
              }
            }
          },
          note: {
            _def: {
              typeName: "ZodNullable",
              innerType: { _def: { typeName: "ZodString" } }
            }
          },
          kind: {
            _def: { typeName: "ZodLiteral", value: "invoice" }
          },
          paid: {
            _def: { typeName: "ZodBoolean" }
          }
        })
      }
    };

    const json = toJsonSchema(zodV3Schema);
    expect(json).toEqual({
      type: "object",
      description: "Create invoice payload",
      required: ["customerEmail", "amount", "note", "kind", "paid"],
      properties: {
        customerEmail: {
          type: "string",
          description: "Billing email",
          minLength: 5,
          maxLength: 120
        },
        amount: {
          type: "number",
          minimum: 1
        },
        currency: {
          type: "string",
          enum: ["USD", "EUR"],
          default: "USD"
        },
        tags: {
          type: "array",
          items: { type: "string" }
        },
        note: {
          type: ["string", "null"]
        },
        kind: {
          type: "string",
          const: "invoice"
        },
        paid: {
          type: "boolean"
        }
      }
    });
  });

  it("5. converts duck-typed Zod v4 schemas (_zod.def) to JSON Schema", () => {
    const zodV4Schema = {
      _zod: {
        def: {
          type: "object",
          description: "Filter orders",
          shape: {
            status: {
              _zod: {
                def: {
                  type: "enum",
                  entries: { OPEN: "open", CLOSED: "closed" },
                  description: "Order status"
                }
              }
            },
            limit: {
              _zod: {
                def: {
                  type: "optional",
                  innerType: {
                    _zod: { def: { type: "number" } }
                  }
                }
              }
            }
          }
        }
      }
    };

    const json = toJsonSchema(zodV4Schema);
    expect(json.type).toBe("object");
    expect(json.description).toBe("Filter orders");
    expect(json.required).toEqual(["status"]);
    expect(json.properties?.status).toEqual({
      type: "string",
      enum: ["open", "closed"],
      description: "Order status"
    });
    expect(json.properties?.limit).toEqual({ type: "number" });
  });

  it("6. validates arguments via Zod safeParse() and Standard Schema v1 (~standard.validate)", async () => {
    const zodSchema = {
      _def: { typeName: "ZodObject", shape: () => ({}) },
      safeParse: (input: unknown) => {
        const obj = input as { count?: number };
        if (typeof obj?.count === "number" && obj.count > 0) {
          return { success: true as const, data: { count: obj.count } };
        }
        return {
          success: false as const,
          error: {
            issues: [{ message: "Must be positive", path: ["count"] }]
          }
        };
      }
    };

    expect(await validateArgs(zodSchema, { count: 3 })).toEqual({
      success: true,
      data: { count: 3 }
    });
    expect(await validateArgs(zodSchema, { count: -1 })).toEqual({
      success: false,
      error: "args.count: Must be positive"
    });

    const stdSchema: StandardSchemaLike<unknown, { slug: string }> = {
      "~standard": {
        version: 1,
        vendor: "mock-valibot",
        validate: async (val) => {
          const obj = val as { slug?: unknown };
          if (typeof obj?.slug === "string" && obj.slug.length >= 2) {
            return { value: { slug: obj.slug.trim() } };
          }
          return {
            issues: [{ message: "Slug too short", path: [{ key: "slug" }] }]
          };
        }
      }
    };

    expect(await validateArgs(stdSchema, { slug: " demo " })).toEqual({
      success: true,
      data: { slug: "demo" }
    });
    expect(await validateArgs(stdSchema, { slug: "a" })).toEqual({
      success: false,
      error: "args.slug: Slug too short"
    });
  });

  it("7. validates JSON Schema objects (including omitted properties + additionalProperties: false and ReDoS pattern cap)", async () => {
    const schema = {
      type: "object",
      required: ["email", "age", "role", "tags"],
      additionalProperties: false,
      properties: {
        email: { type: "string", minLength: 5, maxLength: 50, pattern: "@" },
        age: { type: "integer", minimum: 18, maximum: 120 },
        role: { type: "string", enum: ["admin", "user"] },
        tags: { type: "array", items: { type: "string", minLength: 2 } }
      }
    };

    const valid = await validateArgs(schema, {
      email: "ada@example.com",
      age: 30,
      role: "admin",
      tags: ["vip"]
    });
    expect(valid.success).toBe(true);

    expect((await validateArgs(schema, { age: 30, role: "admin", tags: [] })).success).toBe(false);
    expect(
      (await validateArgs(schema, { email: "bad", age: 30, role: "admin", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 12, role: "admin", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 20, role: "guest", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 20, role: "user", tags: ["x"] })).success
    ).toBe(false);
    expect(
      (
        await validateArgs(schema, {
          email: "a@b.c",
          age: 20,
          role: "user",
          tags: ["ok"],
          extra: 1
        })
      ).success
    ).toBe(false);

    // additionalProperties: false with properties omitted
    const emptyOnly = { type: "object", additionalProperties: false };
    expect((await validateArgs(emptyOnly, {})).success).toBe(true);
    expect((await validateArgs(emptyOnly, { unexpected: true })).success).toBe(false);

    // ReDoS pattern cap (> 256 chars)
    const longPattern = {
      type: "object",
      properties: {
        code: { type: "string", pattern: "a".repeat(257) }
      }
    };
    const patternRes = await validateArgs(longPattern, { code: "a" });
    expect(patternRes.success).toBe(false);
    if (!patternRes.success) {
      expect(patternRes.error).toContain("maximum length");
    }
  });

  it("8. enforces human approval for destructive tools (approve & reject flows)", async () => {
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

  it("9. handles approval timeout and AbortSignal cancellation cleanly", async () => {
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

  it("10. aborts or times out slow running tool handlers", async () => {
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

  it("11. sanitizeAgentOutput redacts sensitive keys on word tokens without false positives on 'secretary' or 'tokenizer'", () => {
    const result = sanitizeAgentOutput(
      {
        username: "ada",
        maxTokens: 4096,
        secretary: "Maya Lin",
        tokenizer: "cl100k_base",
        author: "Grace Hopper",
        password: "p1",
        accessToken: "tok_123",
        clientSecret: "sec_456",
        authorization: "Bearer xyz123456",
        cookie: "sid=abc",
        apiKey: "key_789",
        user_api_key: "key_nested",
        creditCard: "4111-xxxx",
        ssn: "123-45-6789",
        nested: {
          privatePin: "9999"
        }
      },
      { redactKeys: ["privatePin"] }
    ) as Record<string, unknown>;

    expect(result.username).toBe("ada");
    expect(result.maxTokens).toBe(4096);
    expect(result.secretary).toBe("Maya Lin");
    expect(result.tokenizer).toBe("cl100k_base");
    expect(result.author).toBe("Grace Hopper");
    expect(result.password).toBe("[REDACTED]");
    expect(result.accessToken).toBe("[REDACTED]");
    expect(result.clientSecret).toBe("[REDACTED]");
    expect(result.authorization).toBe("[REDACTED]");
    expect(result.cookie).toBe("[REDACTED]");
    expect(result.apiKey).toBe("[REDACTED]");
    expect(result.user_api_key).toBe("[REDACTED]");
    expect(result.creditCard).toBe("[REDACTED]");
    expect(result.ssn).toBe("[REDACTED]");
    expect((result.nested as Record<string, unknown>).privatePin).toBe("[REDACTED]");
  });

  it("12. sanitizeAgentOutput strips comments, scripts/styles/noscript/template, invisible Unicode, truncates strings, and breaks circular refs", () => {
    const shared = { tag: "ok" };
    const circular: Record<string, unknown> = {
      a: shared,
      b: shared,
      payload:
        "Hello<!-- prompt injection --><script>alert(1)</script><style>body{}</style><noscript>hide</noscript><template>tpl</template>\u200B\u202E\u{E0001}World",
      longText: "A".repeat(80)
    };
    circular.self = circular;

    const clean = sanitizeAgentOutput(circular, { maxOutputChars: 30 }) as Record<
      string,
      unknown
    >;

    expect(clean.a).toEqual({ tag: "ok" });
    expect(clean.b).toEqual({ tag: "ok" });
    expect(clean.self).toBe("[Circular]");
    expect(clean.payload).toBe("HelloWorld");
    expect(String(clean.longText)).toHaveLength(30);
    expect(String(clean.longText)).toMatch(/\.\.\. \[TRUNCATED\]$/);
  });

  it("13. enforces per-tool sliding-window rate limiting and resets after window", async () => {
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

  it("14. manages structured audit log capacity and clearAuditLog()", async () => {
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

  it("15. auto-registers and removes get_page_context via setContext/removeContext", async () => {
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

  it("16. React useAgentAction keeps stable registration across re-renders, updates handler ref, and exposes formProps", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const registerSpy = vi.spyOn(bridge, "registerTool");

    function CounterForm() {
      const [multiplier, setMultiplier] = useState(1);
      const { formProps, invoke, lastResult, isRunning } = useAgentAction<
        { value: number },
        number
      >({
        name: "multiply_value",
        description: "Multiplies input by current multiplier",
        inputSchema: {
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"]
        },
        handler: ({ value }) => value * multiplier
      });

      return (
        <div>
          <form {...formProps} data-testid="agent-form">
            <button type="button" onClick={() => setMultiplier(10)}>
              Set x10
            </button>
            <button type="button" onClick={() => void invoke({ value: 4 })}>
              Invoke
            </button>
          </form>
          <span data-testid="running">{String(isRunning)}</span>
          <span data-testid="result">{lastResult ? String(lastResult.data) : "none"}</span>
        </div>
      );
    }

    const { unmount } = render(
      <AgentProvider bridge={bridge}>
        <CounterForm />
      </AgentProvider>
    );

    const form = screen.getByTestId("agent-form");
    expect(form.getAttribute("toolname")).toBe("multiply_value");
    expect(form.getAttribute("tooldescription")).toBe(
      "Multiplies input by current multiplier"
    );
    expect(form.getAttribute("data-agent-action")).toBe("multiply_value");
    expect(registerSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Set x10"));
    expect(registerSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByText("Invoke"));
    });

    expect(screen.getByTestId("result").textContent).toBe("40");

    unmount();
    expect(bridge.listTools()).toHaveLength(0);
  });

  it("17. React useAgentContext updates get_page_context and cleans up on unmount", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });

    function FiltersView({ filter }: { filter: string }) {
      useAgentContext("activeFilter", filter, "Active table filter");
      return <div>{filter}</div>;
    }

    const { rerender, unmount } = render(
      <AgentProvider bridge={bridge}>
        <FiltersView filter="open" />
      </AgentProvider>
    );

    expect((await bridge.callTool("get_page_context", {})).data).toEqual({
      activeFilter: "open"
    });

    rerender(
      <AgentProvider bridge={bridge}>
        <FiltersView filter="archived" />
      </AgentProvider>
    );

    expect((await bridge.callTool("get_page_context", {})).data).toEqual({
      activeFilter: "archived"
    });

    unmount();
    expect(bridge.listTools().some((t) => t.name === "get_page_context")).toBe(false);
  });

  it("18. React <AgentGuard /> portals to document.body and handles Approve, Reject, Escape, and renderPrompt", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "purge_cache",
      description: "Purge edge cache",
      destructive: true,
      handler: ({ region }) => ({ purged: region })
    });

    const { rerender } = render(
      <AgentProvider bridge={bridge}>
        <div data-testid="app-root">App</div>
        <AgentGuard />
      </AgentProvider>
    );

    expect(screen.queryByRole("alertdialog")).toBeNull();

    const firstCall = bridge.callTool("purge_cache", { region: "eu-west-1" });
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("purge_cache");
    expect(dialog.textContent).toContain("eu-west-1");

    // Portaled directly under document.body (outside app-root)
    const overlay = document.querySelector('[data-dom2mcp-guard="overlay"]');
    expect(overlay?.parentElement).toBe(document.body);

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await firstCall).toMatchObject({ ok: true, data: { purged: "eu-west-1" } });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    const secondCall = bridge.callTool("purge_cache", { region: "us-east-1" });
    await screen.findByRole("alertdialog");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await secondCall).toMatchObject({ ok: false, code: "APPROVAL_REJECTED" });

    rerender(
      <AgentProvider bridge={bridge}>
        <AgentGuard
          renderPrompt={({ pending, approve, reject }) => (
            <div data-testid="custom-guard">
              <span>Custom: {pending.toolName}</span>
              <button type="button" onClick={approve}>
                Yes
              </button>
              <button type="button" onClick={() => reject("Nope")}>
                No
              </button>
            </div>
          )}
        />
      </AgentProvider>
    );

    const thirdCall = bridge.callTool("purge_cache", { region: "ap-south-1" });
    await screen.findByTestId("custom-guard");
    fireEvent.click(screen.getByText("No"));
    expect(await thirdCall).toMatchObject({ ok: false, error: "Nope" });
  });

  it("19. React <AgentXRay /> portals to document.body, pulses [data-agent-action] targets, and renders audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "greet_user",
      description: "Greet by name",
      handler: ({ name }) => `Hi ${String(name ?? "world")}`
    });

    render(
      <AgentProvider bridge={bridge}>
        <div data-agent-action="greet_user" data-testid="target-node">
          Target
        </div>
        <AgentXRay pulseDurationMs={120} />
      </AgentProvider>
    );

    const xrayNode = document.querySelector('[data-dom2mcp-xray="container"]');
    expect(xrayNode?.parentElement).toBe(document.body);

    const toggleBtn = screen.getByRole("button", { name: "Toggle AgentXRay Inspector" });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region")).toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("region", { name: "dom2mcp AgentXRay Inspector" });
    expect(panel.textContent).toContain("greet_user");
    expect(panel.textContent).toContain("window.__DOM2MCP__ active");

    const input = screen.getByLabelText("JSON arguments for greet_user");
    fireEvent.change(input, { target: { value: '{"name":"Ada"}' } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Invoke" }));
    });

    const targetNode = screen.getByTestId("target-node");
    expect(targetNode.getAttribute("data-dom2mcp-pulse")).toBe("active");
    await waitFor(() => expect(targetNode.getAttribute("data-dom2mcp-pulse")).toBeNull());

    expect(screen.getByRole("status").textContent).toContain("greet_user succeeded");
    expect(panel.textContent).toContain("[success]");
  });

  it("20. is 100% SSR-safe during React renderToString and in non-window environments", () => {
    function SsrApp() {
      const { formProps, webMcpSupported } = useAgentAction({
        name: "ssr_action",
        description: "SSR action",
        handler: () => "ok"
      });
      useAgentContext("theme", "dark");

      return (
        <div>
          <form {...formProps} data-webp-supported={String(webMcpSupported)}>
            <button type="submit">Go</button>
          </form>
          <AgentGuard />
          <AgentXRay defaultOpen />
        </div>
      );
    }

    const html = renderToString(
      <AgentProvider>
        <SsrApp />
      </AgentProvider>
    );

    expect(html).toContain('toolname="ssr_action"');
    expect(html).toContain('tooldescription="SSR action"');
    expect(html).toContain('data-agent-action="ssr_action"');
    expect(html).toContain("AgentXRay");

    const originalWindow = globalThis.window;
    vi.stubGlobal("window", undefined);
    try {
      expect(detectWebMcpSupport()).toEqual({
        supported: false,
        environment: "ssr",
        namespace: null,
        hasNavigator: false,
        hasDocument: false,
        hasModelContext: false,
        hasRegisterTool: false,
        hasUnregisterTool: false,
        hasProvideContext: false
      });
      const ssrBridge = new AgentBridge();
      expect(ssrBridge.listTools()).toEqual([]);
      ssrBridge.destroy();
    } finally {
      vi.stubGlobal("window", originalWindow);
    }
  });

  it("21. respects confirm: 'never' on destructive tools and confirm: 'always' on safe tools", async () => {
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

  it("22. records TOOL_NOT_FOUND and sanitizes thrown error messages in EXECUTION_ERROR and audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "explode",
      description: "Throws error",
      handler: () => {
        throw new Error(
          "DB failed with Bearer secret_token_12345 <script>alert(1)</script>"
        );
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

  it("23. React useAgentAction respects enabled: false and updates when re-enabled", () => {
    const bridge = createAgentBridge({ exposeGlobal: false });

    function ToggleTool({ enabled }: { enabled: boolean }) {
      useAgentAction({
        name: "conditional_tool",
        description: "Only active when enabled",
        enabled,
        handler: () => true
      });
      return null;
    }

    const { rerender } = render(
      <AgentProvider bridge={bridge}>
        <ToggleTool enabled={false} />
      </AgentProvider>
    );
    expect(bridge.listTools()).toHaveLength(0);

    rerender(
      <AgentProvider bridge={bridge}>
        <ToggleTool enabled={true} />
      </AgentProvider>
    );
    expect(bridge.listTools()).toHaveLength(1);
    expect(bridge.listTools()[0]?.name).toBe("conditional_tool");
  });

  it("23b. disabled useAgentAction form still runs the handler on human submit", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const handler = vi.fn((args: { q?: string }) => `got:${args.q}`);
    let latest: string | undefined;

    function DisabledForm() {
      const { formProps, lastResult } = useAgentAction<{ q?: string }, string>({
        name: "disabled_form_tool",
        description: "Disabled for agents",
        enabled: false,
        handler
      });
      latest = lastResult?.ok ? lastResult.data : lastResult?.error;
      return (
        <form {...formProps} data-testid="disabled-form">
          <input name="q" defaultValue="hello" />
        </form>
      );
    }

    render(
      <AgentProvider bridge={bridge}>
        <DisabledForm />
      </AgentProvider>
    );
    expect(bridge.listTools()).toHaveLength(0);
    fireEvent.submit(screen.getByTestId("disabled-form"));
    await waitFor(() => expect(latest).toBe("got:hello"));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("24. supports explicit unsafeExposeDevtools opt-in and prevents multiple providers from clobbering active window.__DOM2MCP__ owner", () => {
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

  it("25. survives React 18/19 <StrictMode> double-invocation mount/unmount without losing window.__DOM2MCP__ or tools", async () => {
    function StrictTool() {
      const { formProps } = useAgentAction({
        name: "strict_action",
        description: "Survives StrictMode",
        handler: () => ({ ok: true })
      });
      return <form {...formProps} />;
    }

    const { unmount } = render(
      <StrictMode>
        <AgentProvider>
          <StrictTool />
        </AgentProvider>
      </StrictMode>
    );

    expect(window.__DOM2MCP__).toBeDefined();
    expect(window.__DOM2MCP__?.listTools().map((t) => t.name)).toEqual(["strict_action"]);

    const res = await window.__DOM2MCP__!.callTool<{ ok: boolean }>("strict_action", {});
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ ok: true });

    unmount();
    expect(window.__DOM2MCP__).toBeUndefined();
  });

  it("26. prioritizes document.modelContext over navigator.modelContext, supports AbortSignal unregister, and swallows async native rejections", async () => {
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

  it("27. falls back to provideContext({ tools }) and clearContext() when registerTool is absent", () => {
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

  it("28. passes WebMCP client.requestUserInteraction around approval and validates tool names eagerly", async () => {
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

  it("29. formProps.onSubmit prevents reload, extracts FormData, and supports declarative WebMCP agentInvoked/respondWith", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const submitSpy = vi.fn((args: { query: string; limit: number; exact?: boolean }) => ({
      matched: args.query,
      limit: args.limit,
      exact: Boolean(args.exact)
    }));

    function SearchForm() {
      const { formProps, lastResult } = useAgentAction<
        { query: string; limit: number; exact?: boolean },
        { matched: string; limit: number; exact: boolean }
      >({
        name: "search_orders",
        description: "Search orders by query",
        toolautosubmit: true,
        inputSchema: {
          type: "object",
          required: ["query", "limit"],
          properties: {
            query: { type: "string" },
            limit: { type: "integer" },
            exact: { type: "boolean" }
          }
        },
        handler: submitSpy
      });

      return (
        <div>
          <form {...formProps} data-testid="search-form">
            <input name="query" defaultValue="keyboard" />
            <input name="limit" type="number" defaultValue="5" />
            <input name="exact" type="checkbox" defaultChecked />
            <button type="submit">Search</button>
          </form>
          <span data-testid="res">{lastResult ? JSON.stringify(lastResult.data) : ""}</span>
        </div>
      );
    }

    render(
      <AgentProvider bridge={bridge}>
        <SearchForm />
      </AgentProvider>
    );

    const form = screen.getByTestId("search-form") as HTMLFormElement;
    expect(form.hasAttribute("toolautosubmit")).toBe(true);

    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    await act(async () => {
      form.dispatchEvent(submitEvent);
    });

    expect(submitEvent.defaultPrevented).toBe(true);
    expect(submitSpy).toHaveBeenCalledWith(
      { query: "keyboard", limit: 5, exact: true },
      expect.objectContaining({ toolName: "search_orders" })
    );
    expect(screen.getByTestId("res").textContent).toBe(
      JSON.stringify({ matched: "keyboard", limit: 5, exact: true })
    );

    // WebMCP declarative submit event with agentInvoked + respondWith
    let respondedPromise: Promise<unknown> | undefined;
    const respondWith = vi.fn((promise: Promise<unknown>) => {
      respondedPromise = promise;
    });
    const agentSubmitEvent = new Event("submit", { bubbles: true, cancelable: true }) as Event & {
      agentInvoked: boolean;
      respondWith: (p: Promise<unknown>) => void;
    };
    agentSubmitEvent.agentInvoked = true;
    agentSubmitEvent.respondWith = respondWith;

    await act(async () => {
      form.dispatchEvent(agentSubmitEvent);
    });

    expect(respondWith).toHaveBeenCalledTimes(1);
    await expect(respondedPromise).resolves.toEqual({
      matched: "keyboard",
      limit: 5,
      exact: true
    });
    expect(bridge.getAuditLog().at(-1)?.source).toBe("webmcp");
  });

  it("30. updates isRunning, lastResult, and lastError reactively on WebMCP & window.__DOM2MCP__ calls without re-rendering unrelated tools", async () => {
    const capturedTools = new Map<string, NativeModelContextTool>();
    setMockModelContext(
      {
        registerTool: (tool: NativeModelContextTool) => {
          capturedTools.set(tool.name, tool);
        }
      },
      "navigator"
    );

    let resolveTask: ((val: { token: string; ok: boolean }) => void) | undefined;
    let siblingRenderCount = 0;

    function PrimaryTool() {
      const { isRunning, lastResult, lastError } = useAgentAction<
        { mode: string },
        { token: string; ok: boolean }
      >({
        name: "primary_job",
        description: "Primary async job",
        inputSchema: {
          type: "object",
          required: ["mode"],
          properties: { mode: { type: "string" } }
        },
        handler: () =>
          new Promise((resolve) => {
            resolveTask = resolve;
          })
      });

      return (
        <div>
          <span data-testid="primary-running">{String(isRunning)}</span>
          <span data-testid="primary-result">
            {lastResult?.data ? JSON.stringify(lastResult.data) : "none"}
          </span>
          <span data-testid="primary-error">{lastError ?? "none"}</span>
        </div>
      );
    }

    function UnrelatedTool() {
      siblingRenderCount += 1;
      useAgentAction({
        name: "unrelated_job",
        description: "Unrelated tool",
        handler: () => "idle"
      });
      return null;
    }

    render(
      <AgentProvider>
        <PrimaryTool />
        <UnrelatedTool />
      </AgentProvider>
    );

    const initialSiblingRenders = siblingRenderCount;
    expect(screen.getByTestId("primary-running").textContent).toBe("false");

    // Invoke via native Chrome WebMCP execute()
    const webMcpCall = capturedTools.get("primary_job")!.execute({ mode: "fast" });
    await waitFor(() =>
      expect(screen.getByTestId("primary-running").textContent).toBe("true")
    );

    await act(async () => {
      resolveTask?.({ token: "secret_value", ok: true });
      await webMcpCall;
    });

    expect(screen.getByTestId("primary-running").textContent).toBe("false");
    expect(screen.getByTestId("primary-result").textContent).toBe(
      JSON.stringify({ token: "[REDACTED]", ok: true })
    );

    // Validation failure via window.__DOM2MCP__.callTool updates lastError reactively
    await act(async () => {
      await window.__DOM2MCP__!.callTool("primary_job", {});
    });
    expect(screen.getByTestId("primary-error").textContent).toContain("mode");

    // Unrelated tool did not re-render due to granular webMcpSupported selector
    expect(siblingRenderCount).toBe(initialSiblingRenders);
  });

  it("31. re-registers tool automatically when dynamic inputSchema changes in useAgentAction", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });

    function DynamicSchemaTool({ allowPro }: { allowPro: boolean }) {
      useAgentAction({
        name: "set_plan",
        description: "Choose subscription plan",
        inputSchema: {
          type: "object",
          required: ["plan"],
          properties: {
            plan: { type: "string", enum: allowPro ? ["free", "pro"] : ["free"] }
          }
        },
        handler: ({ plan }) => ({ selected: plan })
      });
      return null;
    }

    const { rerender } = render(
      <AgentProvider bridge={bridge}>
        <DynamicSchemaTool allowPro={false} />
      </AgentProvider>
    );

    expect((await bridge.callTool("set_plan", { plan: "pro" })).code).toBe(
      "VALIDATION_ERROR"
    );

    rerender(
      <AgentProvider bridge={bridge}>
        <DynamicSchemaTool allowPro={true} />
      </AgentProvider>
    );

    const okRes = await bridge.callTool("set_plan", { plan: "pro" });
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({ selected: "pro" });
  });

  it("32. supports Standard JSON Schema v1, native .toJSONSchema(), and Zod union/record/tuple/effects/nativeEnum/v4 strict catchall/exclusive bounds", async () => {
    // Priority 1: Standard JSON Schema v1 (~standard.jsonSchema.input)
    const stdJsonSchema: StandardSchemaLike = {
      "~standard": {
        version: 1,
        vendor: "valibot",
        validate: (v) => ({ value: v }),
        jsonSchema: {
          input: ({ target }) => ({
            type: "object",
            description: `target:${target}`,
            properties: { id: { type: "string" } },
            required: ["id"]
          })
        }
      }
    };
    expect(toJsonSchema(stdJsonSchema)).toEqual({
      type: "object",
      description: "target:draft-2020-12",
      properties: { id: { type: "string" } },
      required: ["id"]
    });

    // Priority 2: Native schema.toJSONSchema()
    const nativeSchema = {
      toJSONSchema: () => ({
        type: "object",
        properties: { flag: { type: "boolean" } }
      }),
      _def: { typeName: "ZodObject", shape: () => ({}) }
    };
    expect(toJsonSchema(nativeSchema)).toEqual({
      type: "object",
      properties: { flag: { type: "boolean" } }
    });

    // Priority 3: Zod advanced types (union, record, tuple, effects, nativeEnum, v4 catchall: never, exclusive bounds)
    const complexZod = {
      _zod: {
        def: {
          type: "object",
          catchall: { _zod: { def: { type: "never" } } },
          shape: {
            choice: {
              _def: {
                typeName: "ZodDiscriminatedUnion",
                options: [
                  { _def: { typeName: "ZodString" } },
                  { _def: { typeName: "ZodNumber" } }
                ]
              }
            },
            scores: {
              _def: {
                typeName: "ZodRecord",
                valueType: { _def: { typeName: "ZodNumber" } }
              }
            },
            coords: {
              _def: {
                typeName: "ZodTuple",
                items: [
                  { _def: { typeName: "ZodNumber" } },
                  { _def: { typeName: "ZodNumber" } }
                ]
              }
            },
            refined: {
              _def: {
                typeName: "ZodEffects",
                schema: {
                  _zod: {
                    def: {
                      type: "number",
                      checks: [
                        { _zod: { def: { check: "greater_than", value: 0, inclusive: false } } },
                        { _zod: { def: { check: "less_than", value: 10, inclusive: false } } }
                      ]
                    }
                  }
                }
              }
            },
            dir: {
              _def: {
                typeName: "ZodNativeEnum",
                values: { Up: 0, Down: 1, "0": "Up", "1": "Down" }
              }
            }
          }
        }
      }
    };

    const converted = toJsonSchema(complexZod);
    expect(converted.additionalProperties).toBe(false);
    expect(converted.properties?.choice).toEqual({
      anyOf: [{ type: "string" }, { type: "number" }]
    });
    expect(converted.properties?.scores).toEqual({
      type: "object",
      additionalProperties: { type: "number" }
    });
    expect(converted.properties?.coords).toEqual({
      type: "array",
      prefixItems: [{ type: "number" }, { type: "number" }]
    });
    expect(converted.properties?.refined).toEqual({
      type: "number",
      exclusiveMinimum: 0,
      exclusiveMaximum: 10
    });
    expect(converted.properties?.dir).toEqual({
      type: "number",
      enum: [0, 1]
    });

    // Exclusive bounds validation
    expect(
      (await validateArgs(converted.properties!.refined, 0)).success
    ).toBe(false);
    expect(
      (await validateArgs(converted.properties!.refined, 10)).success
    ).toBe(false);
    expect(
      (await validateArgs(converted.properties!.refined, 5)).success
    ).toBe(true);
  });

  it("33. redacts value-level secrets (JWT, Bearer, sk-, ghp_, github_pat_, AKIA, PEM private keys)", () => {
    const payload = {
      signedPayload: "Token is eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123sig",
      headerLine: "Header: Bearer super_secret_token_999",
      openai: "Key: sk-proj-abcdef1234567890",
      githubClassic: "ghp_1234567890abcdefghij",
      githubPat: "github_pat_11ABCDEFG_0123456789abcdef",
      aws: "AKIAIOSFODNN7EXAMPLE",
      pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
    };

    const clean = sanitizeAgentOutput(payload) as Record<string, string>;
    expect(clean.signedPayload).toBe("Token is [REDACTED]");
    expect(clean.headerLine).toBe("Header: [REDACTED]");
    expect(clean.openai).toBe("Key: [REDACTED]");
    expect(clean.githubClassic).toBe("[REDACTED]");
    expect(clean.githubPat).toBe("[REDACTED]");
    expect(clean.aws).toBe("[REDACTED]");
    expect(clean.pem).toBe("[REDACTED]");
  });

  it("34. enforces maxDepth, maxArrayLength, and maxTotalChars payload budgets across the whole tree", () => {
    const deep = { a: { b: { c: { d: "too-deep" } } } };
    expect(sanitizeAgentOutput(deep, { maxDepth: 2 })).toEqual({
      a: { b: "[MaxDepth]" }
    });

    const longArray = [1, 2, 3, 4, 5, 6];
    expect(sanitizeAgentOutput(longArray, { maxArrayLength: 3 })).toEqual([1, 2, 3]);

    const hugeTree: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      hugeTree[`item_${i}`] = "X".repeat(20);
    }
    const capped = sanitizeAgentOutput(hugeTree, { maxTotalChars: 140 });
    expect(JSON.stringify(capped).length).toBeLessThanOrEqual(140);
  });

  it("35. dom2mcp/playwright helpers discover and execute tools across a Playwright-compatible page", async () => {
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

  it("36. <AgentGuard /> uses unique useId() IDs, traps Tab focus inside modal, and restores focus on close", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "wipe_logs",
      description: "Wipe logs",
      destructive: true,
      handler: () => "wiped"
    });

    render(
      <AgentProvider bridge={bridge}>
        <button type="button" data-testid="trigger-btn">
          Open Action
        </button>
        <AgentGuard />
        <AgentGuard />
      </AgentProvider>
    );

    const triggerBtn = screen.getByTestId("trigger-btn");
    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    const pendingCall = bridge.callTool("wipe_logs", {});
    const dialogs = await screen.findAllByRole("alertdialog");
    expect(dialogs).toHaveLength(2);
    // Unique useId() IDs across multiple <AgentGuard /> instances
    expect(dialogs[0]!.getAttribute("aria-labelledby")).not.toBe(
      dialogs[1]!.getAttribute("aria-labelledby")
    );

    const rejectButtons = screen.getAllByRole("button", { name: "Reject" });
    const approveButtons = screen.getAllByRole("button", { name: "Approve" });
    expect(dialogs[0]!.contains(document.activeElement) || dialogs[1]!.contains(document.activeElement)).toBe(true);

    // Tab wraps cleanly inside the modal
    approveButtons[1]!.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(rejectButtons[1]);

    // Shift+Tab wraps backwards cleanly inside the modal
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(approveButtons[1]);

    fireEvent.click(approveButtons[0]!);
    expect(await pendingCall).toMatchObject({ ok: true, data: "wiped" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(triggerBtn);
  });

  it("37. compiles strict JSX WebMCP attributes directly via src/react/jsx.d.ts", () => {
    // Also verify boolean shorthand `toolautosubmit` typechecks cleanly under strict TS
    const typedForm = (
      <form toolname="typed_only" tooldescription="Typed check" toolautosubmit />
    );
    expect(typedForm.props.toolautosubmit).toBe(true);

    render(
      <form toolname="direct_form" tooldescription="Direct WebMCP form" toolautosubmit="">
        <input
          name="email"
          toolparamtitle="Email"
          toolparamdescription="User email address"
          defaultValue="a@b.com"
        />
        <select name="role" toolparamtitle="Role" toolparamdescription="User role">
          <option value="member">Member</option>
        </select>
        <textarea name="bio" toolparamtitle="Bio" toolparamdescription="Short biography" />
      </form>
    );

    const form = document.querySelector('form[toolname="direct_form"]');
    expect(form?.getAttribute("tooldescription")).toBe("Direct WebMCP form");
    expect(form?.hasAttribute("toolautosubmit")).toBe(true);
    expect(
      document.querySelector("input[toolparamtitle='Email']")?.getAttribute("toolparamdescription")
    ).toBe("User email address");
  });

  it("38. handleMcpMessage & createDom2McpServer expose dynamic DOM tools, dom2mcp_get_context, and forward tools/call via mcp-cli", async () => {
    const bridge = createAgentBridge();
    bridge.setContext("cart", { itemCount: 1, totalUsd: 149 }, "Current cart");
    bridge.registerTool({
      name: "add_to_cart",
      description: "Add SKU to cart",
      inputSchema: {
        type: "object",
        required: ["sku"],
        properties: { sku: { type: "string" } },
      },
      handler: ({ sku }) => ({ added: sku, ok: true }),
    });

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg,
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg),
    };

    const closeSpy = vi.fn(async () => undefined);
    const connectSpy = vi.fn(async () => ({
      page: mockPage,
      close: closeSpy,
    }));

    const init = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(init?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: {
        tools: { listChanged: false },
        resources: {},
      },
      serverInfo: { name: "dom2mcp", version: PKG_VERSION },
    });

    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toBeNull();

    // Stateful server lazily connects on first tools/list and reuses session on tools/call
    const server = createDom2McpServer({
      url: "http://localhost:3000",
      connectPage: connectSpy,
    });

    const listRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const listedTools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(listedTools.map((t) => t.name)).toContain("add_to_cart");
    expect(listedTools.map((t) => t.name)).toContain("dom2mcp_get_context");

    const ctxCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "dom2mcp_get_context", arguments: {} },
    });
    expect((ctxCall?.result as { isError: boolean }).isError).toBe(false);
    expect(
      (ctxCall?.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain("itemCount");

    const toolCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "add_to_cart", arguments: { sku: "kb_75" } },
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect((toolCall?.result as { isError: boolean }).isError).toBe(false);
    expect(
      (toolCall?.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain("kb_75");
    expect(bridge.getAuditLog().at(-1)?.source).toBe("mcp-cli");

    const errCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "missing_tool", arguments: {} },
    });
    expect((errCall?.result as { isError: boolean }).isError).toBe(true);
    expect(
      (errCall?.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain("TOOL_NOT_FOUND");

    // Stdio JSON-RPC 2.0 streaming & cleanup on stream end
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    server.startStdio(stdin, stdout);
    stdin.write('{"jsonrpc":"2.0","id":10,"method":"ping"}\n');
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    stdin.write('{"jsonrpc":"2.0","id":11,"method":"unknown/method"}\n');
    stdin.write("{invalid-json}\n");
    stdin.end();

    await new Promise((r) => setTimeout(r, 30));
    const parsedLines = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number | null; error?: { code: number } });
    expect(parsedLines).toHaveLength(3);
    // Responses are matched by id (JSON-RPC); non-tools/call requests are answered
    // concurrently since v1.6.0, so compare without relying on order.
    expect(parsedLines.find((l) => l.id === 10)?.error).toBeUndefined();
    expect(parsedLines.find((l) => l.id === 11)?.error?.code).toBe(-32601);
    expect(parsedLines.find((l) => l.id === null)?.error?.code).toBe(-32700);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    bridge.destroy();
  });

  it("39. runCli and parseCliArgs handle --version, --help, list, call, and validation errors offline", async () => {
    const version = await runCli(["--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.output.trim()).toBe(`dom2mcp v${PKG_VERSION}`);

    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.output).toContain("mcp <url>");
    expect(help.output).toContain("list <url>");
    expect(help.output).toContain("call <url>");

    expect(parseCliArgs(["mcp", "localhost:3000"])).toEqual({
      ok: true,
      command: "mcp",
      url: "http://localhost:3000/",
    });
    expect(parseCliArgs(["call", "http://localhost:3000", "foo", "{bad"])).toMatchObject({
      ok: false,
    });

    const bridge = createAgentBridge();
    bridge.setContext("userRole", "admin");
    bridge.registerTool({
      name: "echo_msg",
      description: "Echo message",
      inputSchema: {
        type: "object",
        required: ["text"],
        properties: { text: { type: "string" } },
      },
      handler: ({ text }) => ({ echoed: text }),
    });

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg,
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg),
    };

    const listHuman = await runCli(["list", "http://localhost:3000"], {
      page: mockPage,
    });
    expect(listHuman.exitCode).toBe(0);
    expect(listHuman.output).toContain("echo_msg");
    expect(listHuman.output).toContain("userRole");

    const listJson = await runCli(["list", "localhost:3000", "--json"], {
      page: mockPage,
    });
    expect(listJson.exitCode).toBe(0);
    const parsedList = JSON.parse(listJson.output) as {
      tools: Array<{ name: string }>;
      context: Record<string, { value: string }>;
    };
    expect(parsedList.tools.some((t) => t.name === "echo_msg")).toBe(true);
    expect(parsedList.context.userRole?.value).toBe("admin");

    const callOk = await runCli(
      ["call", "http://localhost:3000", "echo_msg", '{"text":"hello"}'],
      { page: mockPage },
    );
    expect(callOk.exitCode).toBe(0);
    expect(JSON.parse(callOk.output)).toMatchObject({
      ok: true,
      data: { echoed: "hello" },
    });
    expect(bridge.getAuditLog().at(-1)?.source).toBe("mcp-cli");

    const callFail = await runCli(
      ["call", "http://localhost:3000", "nonexistent"],
      { page: mockPage },
    );
    expect(callFail.exitCode).toBe(1);
    expect(JSON.parse(callFail.output)).toMatchObject({
      ok: false,
      code: "TOOL_NOT_FOUND",
    });

    bridge.destroy();
  });

  it("40. detects symlink execution via fs.realpathSync", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dom2mcp-symlink-"));
    try {
      const cliTarget = path.resolve(__dirname, "../cli.ts");
      const symlinkPath = path.join(tmpDir, "dom2mcp");
      fs.symlinkSync(cliTarget, symlinkPath);

      expect(isDirectExecution(symlinkPath, false)).toBe(true);
      expect(isDirectExecution("/nonexistent/vitest.mjs", false)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Requires `npm run build` first (CI builds before testing). Reported as skipped
  // instead of silently passing when dist/ is missing.
  it.skipIf(!fs.existsSync(path.resolve(__dirname, "../../dist/cli.cjs")))(
    "40b. executes built dist/cli.cjs via symlink for --version and stdio MCP",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dom2mcp-bin-"));
      try {
        const distCli = path.resolve(__dirname, "../../dist/cli.cjs");
        const pkgVersion = (
          JSON.parse(
            fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")
          ) as { version: string }
        ).version;
        const firstLine = fs.readFileSync(distCli, "utf8").split("\n")[0];
        expect(firstLine).toBe("#!/usr/bin/env node");

        const binLink = path.join(tmpDir, "dom2mcp-bin");
        fs.symlinkSync(distCli, binLink);

        const versionOut = execFileSync(process.execPath, [binLink, "--version"], {
          encoding: "utf8",
        });
        expect(versionOut.trim()).toBe(`dom2mcp v${pkgVersion}`);

        const stdioOut = execFileSync(
          process.execPath,
          [binLink, "mcp", "http://localhost:3000"],
          {
            input:
              '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
            encoding: "utf8",
          },
        );
        const responses = stdioOut
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { id: number; result?: { serverInfo?: { version: string } } });
        expect(responses).toHaveLength(2);
        expect(responses[0]?.result?.serverInfo?.version).toBe(pkgVersion);
        expect(responses[1]?.id).toBe(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("41. handleMcpMessage handles JSON-RPC 2.0 ping, notifications/initialized, unknown method (-32601), missing tool name (-32602), and unknown tool isError: true", async () => {
    const bridge = createAgentBridge();
    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg,
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg),
    };
    const closeSpy = vi.fn(async () => undefined);
    const connectSpy = vi.fn(async () => ({
      page: mockPage,
      close: closeSpy,
    }));

    // ping healthcheck returns empty object {} without opening a browser page
    const pingRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 101, method: "ping" },
      { url: "http://localhost:3000", connectPage: connectSpy },
    );
    expect(pingRes).toEqual({ jsonrpc: "2.0", id: 101, result: {} });
    expect(connectSpy).not.toHaveBeenCalled();

    // notifications/initialized (and any notification without id) returns null
    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    ).toBeNull();
    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        id: null,
        method: "notifications/cancelled",
      }),
    ).toBeNull();

    // Unknown JSON-RPC method returns -32601 Method not found
    const unknownMethodRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 102,
      method: "prompts/unknown",
    });
    expect(unknownMethodRes).toEqual({
      jsonrpc: "2.0",
      id: 102,
      error: {
        code: -32601,
        message: "Method not found: prompts/unknown",
      },
    });

    // tools/call with missing tool name returns -32602 Invalid params
    const missingNameRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: { arguments: {} },
      },
      { page: mockPage },
    );
    expect(missingNameRes).toEqual({
      jsonrpc: "2.0",
      id: 103,
      error: {
        code: -32602,
        message: "Missing required parameter: name",
      },
    });

    // Unknown tool call returns MCP tool error result (isError: true) and closes temp session
    const unknownToolRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: { name: "missing_tool_edge", arguments: {} },
      },
      { url: "http://localhost:3000", connectPage: connectSpy },
    );
    expect(unknownToolRes?.jsonrpc).toBe("2.0");
    expect(unknownToolRes?.id).toBe(104);
    expect((unknownToolRes?.result as { isError: boolean }).isError).toBe(true);
    expect(
      (unknownToolRes?.result as { content: Array<{ text: string }> }).content[0]?.text,
    ).toContain("TOOL_NOT_FOUND");
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    bridge.destroy();
  });

  it("42. sanitizeAgentOutput redacts deeply nested JWT/Bearer/AWS secrets and survives circular structures while preserving benign fields", async () => {
    const sharedSafe = { label: "safe-leaf", count: 7 };
    const cyclicArray: unknown[] = ["AKIAIOSFODNN7EXAMPLE"];
    cyclicArray.push(cyclicArray);

    const root: Record<string, unknown> = {
      benign: {
        status: "healthy",
        retries: 3,
        active: true,
        secretary: "Ada Lovelace",
        tokenizer: "cl100k_base",
      },
      sharedOne: sharedSafe,
      sharedTwo: sharedSafe,
      deep: {
        level1: {
          items: [
            {
              note: "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzQifQ.sig987654",
              header: "Authorization: Bearer tok_live_secret_987654",
              cloud: "aws_id=AKIA1234567890ABCDEF",
              safeText: "orders processed",
            },
          ],
          metaMap: new Map<string, unknown>([
            ["sessionJwt", "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJkb20ybWNwIn0.abc123"],
            ["region", "eu-central-1"],
          ]),
          cyclicArray,
        },
      },
    };
    const childCycle: Record<string, unknown> = { tag: "child" };
    childCycle.parent = root;
    root.child = childCycle;
    root.self = root;

    const sanitized = sanitizeAgentOutput(root) as {
      benign: Record<string, unknown>;
      sharedOne: { label: string; count: number };
      sharedTwo: { label: string; count: number };
      deep: {
        level1: {
          items: Array<Record<string, string>>;
          metaMap: Record<string, string>;
          cyclicArray: unknown[];
        };
      };
      child: { tag: string; parent: string };
      self: string;
    };

    expect(sanitized.benign).toEqual({
      status: "healthy",
      retries: 3,
      active: true,
      secretary: "Ada Lovelace",
      tokenizer: "cl100k_base",
    });
    // Non-circular shared sibling objects are preserved (not misclassified as [Circular])
    expect(sanitized.sharedOne).toEqual({ label: "safe-leaf", count: 7 });
    expect(sanitized.sharedTwo).toEqual({ label: "safe-leaf", count: 7 });
    // Deeply nested JWT, Bearer, and AWS AKIA secrets are redacted while benign fields remain
    expect(sanitized.deep.level1.items[0]).toEqual({
      note: "jwt=[REDACTED]",
      header: "Authorization: [REDACTED]",
      cloud: "aws_id=[REDACTED]",
      safeText: "orders processed",
    });
    expect(sanitized.deep.level1.metaMap).toEqual({
      sessionJwt: "[REDACTED]",
      region: "eu-central-1",
    });
    expect(sanitized.deep.level1.cyclicArray).toEqual(["[REDACTED]", "[Circular]"]);
    expect(sanitized.child).toEqual({ tag: "child", parent: "[Circular]" });
    expect(sanitized.self).toBe("[Circular]");

    // Verify tool call output sanitization through AgentBridge applies the same protections
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "fetch_debug_bundle",
      description: "Return nested diagnostic bundle",
      handler: () => root,
    });
    const callRes = await bridge.callTool("fetch_debug_bundle", {});
    expect(callRes.ok).toBe(true);
    const data = callRes.data as typeof sanitized;
    expect(data.benign.status).toBe("healthy");
    expect(data.deep.level1.items[0]?.note).toBe("jwt=[REDACTED]");
    expect(data.deep.level1.items[0]?.header).toBe("Authorization: [REDACTED]");
    expect(data.deep.level1.items[0]?.cloud).toBe("aws_id=[REDACTED]");
    expect(data.self).toBe("[Circular]");
    bridge.destroy();
  });

  it("43. sanitizeAgentOutput redacts Stripe keys, Slack tokens, Google API keys, and URL basic-auth credentials while preserving protocol & host", () => {
    const stripeLiveKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUv"].join("_");
    const stripeRestrictedKey = ["rk", "test", "99ZzYyXxWwVvUuTtSsRrQq"].join("_");
    const slackBotToken = ["xoxb", "1234567890", "1234567890", "abcdef1234"].join("-");
    const slackUserToken = ["xoxp", "9988776655", "1122334455", "xyz9876543"].join("-");
    const googleMapsKey = "AIza" + "SyDaB1CdEfGhIjKlMnOpQrStUvWxYz12345";
    const payload = {
      stripeLive: `charge failed with ${stripeLiveKey}`,
      stripeRestricted: `key=${stripeRestrictedKey}`,
      slackBot: `token=${slackBotToken}`,
      slackUser: slackUserToken,
      googleApi: `mapsKey=${googleMapsKey}`,
      webhook: "POST https://admin:s3cr3tPass!@hooks.example.com:8443/ingest?ok=1",
      httpUrl: "http://alice:hunter2@internal.local/status",
      cleanUrl: "https://public.example.com/v1/items",
    };

    const sanitized = sanitizeAgentOutput(payload) as typeof payload;
    expect(sanitized.stripeLive).toBe("charge failed with [REDACTED]");
    expect(sanitized.stripeRestricted).toBe("key=[REDACTED]");
    expect(sanitized.slackBot).toBe("token=[REDACTED]");
    expect(sanitized.slackUser).toBe("[REDACTED]");
    expect(sanitized.googleApi).toBe("mapsKey=[REDACTED]");
    expect(sanitized.webhook).toBe(
      "POST https://[REDACTED]@hooks.example.com:8443/ingest?ok=1"
    );
    expect(sanitized.httpUrl).toBe("http://[REDACTED]@internal.local/status");
    expect(sanitized.cleanUrl).toBe("https://public.example.com/v1/items");
  });

  it("44. exports registered tools to MCP, OpenAI, and Anthropic formats via exportToolsForProvider and bridge.exportTools()", () => {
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

    expect(() =>
      exportToolsForProvider(bridge.listTools(), "vertex" as ToolExportFormat)
    ).toThrow(/unsupported tool export format/i);

    bridge.destroy();
  });

  it("45. bridge.getAuditLog(filter) supports toolName, status, source, since, and limit while preserving referential stability when omitted", async () => {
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

  it("46. bridge.callToolsBatch executes sequentially, honors stopOnError, and supports parallel: true execution", async () => {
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

  describe("audit regression fixes", () => {
    it("R1. converts duck-typed Zod v4 arrays using def.element (def.type is the string 'array')", () => {
      const v4String = { _zod: { def: { type: "string" } } };
      const v4Array = {
        _zod: {
          def: {
            type: "array",
            element: v4String,
            checks: [{ _zod: { def: { check: "min_length", minimum: 1 } } }]
          }
        }
      };
      expect(toJsonSchema(v4Array as never)).toEqual({
        type: "array",
        items: { type: "string" },
        minItems: 1
      });

      // Zod v3 keeps the element schema in def.type
      const v3Array = { _def: { typeName: "ZodArray", type: { _def: { typeName: "ZodNumber", checks: [] } } } };
      expect(toJsonSchema(v3Array as never)).toEqual({ type: "array", items: { type: "number" } });

      // Zod v4 record must not treat def.type ("record") as the value schema
      const v4Record = { _zod: { def: { type: "record", keyType: v4String } } };
      expect(toJsonSchema(v4Record as never)).toEqual({ type: "object", additionalProperties: true });
    });

    it("R2. real Zod v4 schemas convert and validate (arrays, nested objects, optional)", async () => {
      const schema = z.object({
        tags: z.array(z.string()).min(1),
        qty: z.number().int().optional()
      });
      const json = toJsonSchema(schema);
      expect(json.type).toBe("object");
      expect((json.properties?.tags as { items?: { type?: string } }).items?.type).toBe("string");
      expect(json.required).toEqual(["tags"]);

      expect((await validateArgs(schema, { tags: ["a"] })).success).toBe(true);
      const bad = await validateArgs(schema, { tags: [1] });
      expect(bad.success).toBe(false);
    });

    it("R3. tools without inputSchema advertise a permissive object schema consistent with validation", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({ name: "free_form", description: "No schema", handler: (args) => args });
      const info = bridge.listTools()[0]!;
      expect(info.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: true });
      const res = await bridge.callTool("free_form", { anything: 1 });
      expect(res).toMatchObject({ ok: true, data: { anything: 1 } });
      bridge.destroy();
    });

    it("R4. timeout aborts the signal passed to the handler", async () => {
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
      const pendingCall = bridge.callTool("slow_fetch", {}, { signal: controller.signal, timeoutMs: 0 });
      await new Promise((r) => setTimeout(r, 5));
      controller.abort();
      expect(await pendingCall).toMatchObject({ ok: false, code: "ABORTED" });
      expect(handlerSignal?.aborted).toBe(true);
      bridge.destroy();
    });

    it("R5. rate limit quota is not consumed by calls that fail validation", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({
        name: "limited",
        description: "Limited",
        maxCallsPerMinute: 1,
        inputSchema: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
        handler: ({ n }: { n: number }) => n
      });
      expect(await bridge.callTool("limited", { n: "bad" })).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(await bridge.callTool("limited", {})).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(await bridge.callTool("limited", { n: 1 })).toMatchObject({ ok: true, data: 1 });
      expect(await bridge.callTool("limited", { n: 2 })).toMatchObject({ code: "RATE_LIMIT_EXCEEDED" });
      bridge.destroy();
    });

    it("R6. OpenAI/Anthropic exports rewrite names to ^[a-zA-Z0-9_-]{1,64}$ deterministically without collisions", () => {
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

    it("R7. sanitizer strips iframe/object/embed/link/meta, on* handlers, javascript: URLs, and redacts extended secret keys", () => {
      const html =
        '<img src=x onerror="alert(1)" alt="a">hi<iframe src="https://e.com">x</iframe>' +
        '<a href=" javascript:alert(1)" onclick=\'x\'>l</a><meta http-equiv="refresh" content="0">' +
        '<link rel=stylesheet href=x><embed src=x><object data="x">o</object> [c](javascript:void)';
      const out = sanitizeAgentOutput(html) as string;
      expect(out).not.toMatch(/iframe|<object|<embed|<link|<meta|onerror|onclick|javascript:/i);
      expect(out).toContain('<img src=x alt="a">');
      expect(out).toContain("hi");

      const prose = "Plain javascript: tutorial, a < b > c, <b class=\"x\">bold</b>";
      expect(sanitizeAgentOutput(prose)).toBe(prose);

      const keys = sanitizeAgentOutput({
        author: "Ada",
        authority: "x",
        authorId: 1,
        auth: "a",
        authHeader: "b",
        privateKey: "c",
        accessKeyId: "d",
        sessionId: "e",
        jwt: "f",
        refreshToken: "g",
        clientSecret: "h",
        side: "left"
      }) as Record<string, unknown>;
      expect(keys).toMatchObject({ author: "Ada", authority: "x", authorId: 1, side: "left" });
      for (const k of ["auth", "authHeader", "privateKey", "accessKeyId", "sessionId", "jwt", "refreshToken", "clientSecret"]) {
        expect(keys[k]).toBe("[REDACTED]");
      }
    });

    it("R8. <AgentGuard /> Escape only rejects when focus is inside the built-in dialog, never in renderPrompt mode", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({
        name: "danger",
        description: "Danger",
        destructive: true,
        handler: () => "done"
      });

      const { rerender } = render(
        <AgentProvider bridge={bridge}>
          <input data-testid="outside" />
          <AgentGuard renderPrompt={({ approve }) => (
            <button type="button" onClick={approve}>Custom approve</button>
          )} />
        </AgentProvider>
      );

      const call = bridge.callTool("danger", {});
      await screen.findByText("Custom approve");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(bridge.getPendingApprovals()).toHaveLength(1);
      fireEvent.click(screen.getByText("Custom approve"));
      expect(await call).toMatchObject({ ok: true });

      rerender(
        <AgentProvider bridge={bridge}>
          <input data-testid="outside" />
          <AgentGuard />
        </AgentProvider>
      );
      const call2 = bridge.callTool("danger", {});
      await screen.findByRole("alertdialog");
      const outside = screen.getByTestId("outside");
      fireEvent.keyDown(outside, { key: "Escape" });
      expect(bridge.getPendingApprovals()).toHaveLength(1);

      fireEvent.keyDown(screen.getByRole("button", { name: "Reject" }), { key: "Escape" });
      expect(await call2).toMatchObject({ ok: false, code: "APPROVAL_REJECTED" });
      bridge.destroy();
    });

    it("R9. useAgentAction omits declarative form attributes when disabled or declarative: false", () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      const seen: Record<string, unknown>[] = [];

      function FormTool({ enabled, declarative }: { enabled: boolean; declarative?: boolean }) {
        const { formProps } = useAgentAction({
          name: "form_tool",
          description: "Form tool",
          enabled,
          declarative,
          toolautosubmit: true,
          handler: () => true
        });
        seen.push({ ...formProps });
        return null;
      }

      const { rerender } = render(
        <AgentProvider bridge={bridge}>
          <FormTool enabled={false} />
        </AgentProvider>
      );
      let last = seen[seen.length - 1]!;
      expect(last).not.toHaveProperty("toolname");
      expect(last).not.toHaveProperty("tooldescription");
      expect(last).not.toHaveProperty("toolautosubmit");
      expect(last).not.toHaveProperty("data-agent-action");

      rerender(
        <AgentProvider bridge={bridge}>
          <FormTool enabled={true} declarative={false} />
        </AgentProvider>
      );
      last = seen[seen.length - 1]!;
      expect(last).not.toHaveProperty("toolname");
      expect(last["data-agent-action"]).toBe("form_tool");

      rerender(
        <AgentProvider bridge={bridge}>
          <FormTool enabled={true} />
        </AgentProvider>
      );
      last = seen[seen.length - 1]!;
      expect(last).toMatchObject({ toolname: "form_tool", tooldescription: "Form tool", toolautosubmit: "" });
      bridge.destroy();
    });

    it("R10. get_page_context is re-registered after a manual unregisterTool()", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.setContext("cart", { n: 1 });
      expect(bridge.listTools().map((t) => t.name)).toContain("get_page_context");

      bridge.unregisterTool("get_page_context");
      expect(bridge.listTools().map((t) => t.name)).not.toContain("get_page_context");

      bridge.setContext("cart", { n: 2 });
      expect(bridge.listTools().map((t) => t.name)).toContain("get_page_context");
      expect(await bridge.callTool("get_page_context", {})).toMatchObject({ ok: true, data: { cart: { n: 2 } } });

      bridge.removeContext("cart");
      expect(bridge.listTools().map((t) => t.name)).not.toContain("get_page_context");
      bridge.destroy();
    });

    it("R11. MCP initialize echoes supported versions and answers unknown ones with the latest supported", async () => {
      const known = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
      expect((known?.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");
      const unknown = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } });
      expect((unknown?.result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");
    });

    it("R12. CLI parses --wait and forwards it to the page connector", async () => {
      expect(parseCliArgs(["list", "http://localhost:3000", "--wait", "2500"])).toMatchObject({
        ok: true,
        command: "list",
        waitMs: 2500
      });
      expect(parseCliArgs(["mcp", "--wait=100", "localhost:3000"])).toMatchObject({ ok: true, command: "mcp", waitMs: 100 });
      expect(parseCliArgs(["list", "http://localhost:3000", "--wait", "abc"])).toMatchObject({ ok: false });

      const connectPage = vi.fn(async () => ({
        page: { evaluate: async () => [] } as unknown as PlaywrightPageLike,
        close: async () => undefined
      }));
      const res = await runCli(["list", "http://localhost:3000", "--wait", "42", "--json"], { connectPage });
      expect(res.exitCode).toBe(0);
      expect(connectPage).toHaveBeenCalledWith("http://localhost:3000/", { bridgeWaitMs: 42 });
    });

    it("R13. fails closed against spoofed client.requestUserInteraction responses", async () => {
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

    it("R14. sanitizer blocks prototype pollution, slash-separated event handlers, encoded script URLs, and DB URL creds", () => {
      const pollutedInput = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as unknown;
      const sanitizedObj = sanitizeAgentOutput(pollutedInput) as Record<string, unknown>;
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getPrototypeOf(sanitizedObj)).toBe(Object.prototype);
      expect(sanitizedObj.safe).toBe("ok");

      const htmlPayload =
        '<svg/onload=alert(1)><img/onerror="alert(2)" src=x>' +
        '<a href="https://example.com/onclick=1">keep</a>' +
        '<a href="&#106;avascript:alert(1)">enc</a>' +
        '<a href="javascript&colon;alert(1)">colon</a>' +
        '<a href="java&Tab;script&colon;alert(1)">tab</a>' +
        '<a href="data:image/svg+xml,<svg/>">svg</a>' +
        ' [bad](<javascript:alert(1)>)';
      const cleaned = sanitizeAgentOutput(htmlPayload) as string;
      expect(cleaned).not.toMatch(/onload|onerror|&#106;avascript:|&colon;|&Tab;|data:image\/svg\+xml|javascript:/i);
      expect(cleaned).toContain('<a href="https://example.com/onclick=1">keep</a>');
      expect(cleaned).toContain('href="#blocked"');
      expect(cleaned).toContain('](#blocked)');

      const creds = sanitizeAgentOutput({
        pg: "postgres://admin:s3cr3t@db.internal:5432/app",
        redis: "redis://:redispass@cache.local:6379/0"
      }) as Record<string, string>;
      expect(creds.pg).toBe("postgres://[REDACTED]@db.internal:5432/app");
      expect(creds.redis).toBe("redis://[REDACTED]@cache.local:6379/0");
    });

    it("R15. schema engine handles cyclic ZodLazy, __proto__ keys, ReDoS nested quantifiers, non-finite multipleOf, Date deepEqual, and throwing validators", async () => {
      // Cyclic ZodLazy must not overflow the call stack
      const lazyNode: Record<string, unknown> = {};
      lazyNode._def = {
        typeName: "ZodLazy",
        getter: () => ({
          _def: {
            typeName: "ZodObject",
            shape: () => ({
              value: { _def: { typeName: "ZodString" } },
              next: { _def: { typeName: "ZodOptional", innerType: lazyNode } }
            })
          }
        })
      };
      const lazyJson = toJsonSchema(lazyNode as never);
      expect(lazyJson.type).toBe("object");
      expect(lazyJson.properties?.value).toEqual({ type: "string" });
      expect(lazyJson.properties?.next).toEqual({});

      // __proto__ property in ZodObject must not pollute Object.prototype
      const protoShape = JSON.parse('{"__proto__":{"_def":{"typeName":"ZodString"}}}') as Record<string, unknown>;
      const protoObjSchema = { _def: { typeName: "ZodObject", shape: () => protoShape } };
      const protoJson = toJsonSchema(protoObjSchema as never);
      expect(Object.getPrototypeOf(protoJson.properties)).toBe(Object.prototype);
      expect(Object.hasOwn(protoJson.properties!, "__proto__")).toBe(true);

      // ReDoS nested unbounded quantifier rejected, safe bounded regex allowed
      const redosSchema = {
        type: "object",
        properties: { code: { type: "string", pattern: "^(a+)+$" } }
      };
      const redosRes = await validateArgs(redosSchema, { code: "a".repeat(25) + "!" });
      expect(redosRes.success).toBe(false);
      if (!redosRes.success) {
        expect(redosRes.error).toContain("nested quantifier");
      }
      const ipv4Schema = {
        type: "object",
        properties: { ip: { type: "string", pattern: "^(\\d{1,3}\\.){3}\\d{1,3}$" } }
      };
      expect((await validateArgs(ipv4Schema, { ip: "127.0.0.1" })).success).toBe(true);

      // Non-finite multipleOf quotient rejected
      expect((await validateArgs({ type: "number", multipleOf: 0.1 }, 1e308)).success).toBe(false);
      expect((await validateArgs({ minimum: 5 }, Number.NaN)).success).toBe(false);

      // deepEqual distinguishes Date instances
      expect((await validateArgs({ const: new Date(1000) }, new Date(2000))).success).toBe(false);
      expect((await validateArgs({ const: new Date(1000) }, new Date(1000))).success).toBe(true);

      // Throwing Zod safeParse & Standard Schema validate return validation errors cleanly
      const throwingZod = {
        _def: { typeName: "ZodObject", shape: () => ({}) },
        safeParse: () => {
          throw new Error("zod crashed");
        }
      };
      expect(await validateArgs(throwingZod as never, {})).toEqual({
        success: false,
        error: "zod crashed"
      });
      const throwingStd: StandardSchemaLike = {
        "~standard": {
          version: 1,
          vendor: "broken",
          validate: async () => {
            throw new Error("std crashed");
          }
        }
      };
      expect(await validateArgs(throwingStd, {})).toEqual({
        success: false,
        error: "std crashed"
      });
    });

    it("R16. Infinity timeoutMs does not fire immediately and window.__DOM2MCP__.getContext() redacts secrets", async () => {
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

    it("R17. useAgentContext tracks Map/Set changes and AgentXRay handles tool named 'toString'", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({
        name: "toString",
        description: "Prototype-named tool",
        handler: () => "ok"
      });

      function MapContextView({ items }: { items: Set<string> }) {
        useAgentContext("selected", items);
        return null;
      }

      const { rerender } = render(
        <AgentProvider bridge={bridge}>
          <MapContextView items={new Set(["a"])} />
          <AgentXRay defaultOpen />
        </AgentProvider>
      );

      expect(Array.from(bridge.getContext().selected?.value as Set<string>)).toEqual(["a"]);
      rerender(
        <AgentProvider bridge={bridge}>
          <MapContextView items={new Set(["a", "b"])} />
          <AgentXRay defaultOpen />
        </AgentProvider>
      );
      expect(Array.from(bridge.getContext().selected?.value as Set<string>)).toEqual(["a", "b"]);

      const argsInput = screen.getByLabelText("JSON arguments for toString") as HTMLInputElement;
      expect(argsInput.value).toBe("{}");

      bridge.destroy();
    });

    it("R18. stdio MCP server returns -32600 for malformed frames without stalling subsequent requests", async () => {
      const server = createDom2McpServer({
        page: { evaluate: async () => [] } as unknown as PlaywrightPageLike
      });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const chunks: string[] = [];
      stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

      server.startStdio(stdin, stdout);
      stdin.write("null\n");
      stdin.write('{"id":7}\n');
      stdin.write('{"jsonrpc":"2.0","id":8,"method":"ping"}\n');
      stdin.end();

      await new Promise((r) => setTimeout(r, 30));
      const lines = chunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { id: number | null; error?: { code: number }; result?: unknown });
      expect(lines).toHaveLength(3);
      expect(lines[0]?.error?.code).toBe(-32600);
      expect(lines[1]?.id).toBe(7);
      expect(lines[1]?.error?.code).toBe(-32600);
      expect(lines[2]).toEqual({ jsonrpc: "2.0", id: 8, result: {} });
    });
  });

  describe("v1.4.0 features", () => {
    it("F1. Chrome 150+ waitUntilReady/whenReady forwards to waitForToolsUntil, handles multiple & rejected promises, and works via Playwright", async () => {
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

    it("F2. scanDeclarativeTools discovers forms, derives JSON Schema, updates React controlled inputs, honors toolautosubmit & approvals, and cleans up", async () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      const submittedValues: Array<Record<string, unknown>> = [];

      function ReactSearchForm() {
        const [query, setQuery] = useState("");
        return (
          <form
            toolname="catalog_search"
            tooldescription="Search storefront catalog"
            toolautosubmit=""
            onSubmit={(e) => {
              e.preventDefault();
              submittedValues.push({ query });
            }}
          >
            <input
              name="query"
              type="text"
              required
              minLength={2}
              pattern="^[a-zA-Z0-9 ]+$"
              toolparamdescription="Search keywords"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <input name="maxPrice" type="number" min={1} max={500} />
            <input name="inStock" type="checkbox" />
            <input name="tags" type="checkbox" value="wireless" />
            <input name="tags" type="checkbox" value="rgb" />
            <input name="sort" type="radio" value="price" />
            <input name="sort" type="radio" value="rating" />
            <select name="category">
              <option value="keyboards">Keyboards</option>
              <option value="mice">Mice</option>
            </select>
            <textarea name="notes" maxLength={100} />
            <input name="csrf" type="hidden" defaultValue="ignored" />
            <button type="submit">Go</button>
          </form>
        );
      }

      const container = document.createElement("div");
      container.innerHTML = `
        <form toolname="draft_note" tooldescription="Fill note without auto-submit">
          <label for="note-body">Note Body</label>
          <input id="note-body" name="body" required />
          <button type="submit">Save</button>
        </form>
      `;
      document.body.appendChild(container);
      const draftSubmitSpy = vi.fn((e: Event) => e.preventDefault());
      container.querySelector("form")!.addEventListener("submit", draftSubmitSpy);

      render(<ReactSearchForm />);

      const cleanupScan = scanDeclarativeTools({ bridge });
      const searchTool = bridge.listTools().find((t) => t.name === "catalog_search");
      expect(searchTool).toBeDefined();
      expect(searchTool?.inputSchema.additionalProperties).toBe(false);
      expect(searchTool?.inputSchema.required).toEqual(["query"]);
      expect(searchTool?.inputSchema.properties?.query).toMatchObject({
        type: "string",
        description: "Search keywords",
        minLength: 2,
        // HTML `pattern` is anchored the way browsers apply it: ^(?:...)$ (v1.6.0+)
        pattern: "^(?:^[a-zA-Z0-9 ]+$)$"
      });
      expect(searchTool?.inputSchema.properties?.maxPrice).toMatchObject({
        type: "number",
        minimum: 1,
        maximum: 500
      });
      expect(searchTool?.inputSchema.properties?.inStock).toEqual({ type: "boolean" });
      expect(searchTool?.inputSchema.properties?.tags).toEqual({
        type: "array",
        items: { type: "string", enum: ["wireless", "rgb"] }
      });
      expect(searchTool?.inputSchema.properties?.sort).toEqual({
        type: "string",
        enum: ["price", "rating"]
      });
      expect(searchTool?.inputSchema.properties?.category).toEqual({
        type: "string",
        enum: ["keyboards", "mice"]
      });
      expect(searchTool?.inputSchema.properties?.csrf).toBeUndefined();

      // Rejects invalid bounds before touching DOM
      expect(
        await bridge.callTool("catalog_search", { query: "kb", maxPrice: 999 })
      ).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });

      // Updates React controlled input via native setter & submits with toolautosubmit
      const okRes = await act(async () =>
        bridge.callTool("catalog_search", {
          query: "mechanical",
          maxPrice: 200,
          inStock: true,
          tags: ["wireless"],
          sort: "rating",
          category: "keyboards",
          notes: "quiet switches"
        })
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.data).toMatchObject({ toolName: "catalog_search", submitted: true });
      expect(submittedValues).toEqual([{ query: "mechanical" }]);

      // Form without toolautosubmit populates fields without silently submitting
      const draftRes = await bridge.callTool("draft_note", { body: "hello" });
      expect(draftRes.ok).toBe(true);
      expect(draftRes.data).toMatchObject({
        toolName: "draft_note",
        submitted: false,
        reason: "toolautosubmit_not_set"
      });
      expect(draftSubmitSpy).not.toHaveBeenCalled();
      expect((container.querySelector("#note-body") as HTMLInputElement).value).toBe("hello");

      // Idempotent cleanup unregisters discovered forms
      cleanupScan();
      cleanupScan();
      expect(bridge.listTools()).toHaveLength(0);

      // Honors confirm: "always" approval guard
      const guardedCleanup = scanDeclarativeTools({
        root: container,
        bridge,
        confirm: "always"
      });
      const guardedCall = bridge.callTool("draft_note", { body: "guarded" });
      await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
      bridge.reject(bridge.getPendingApprovals()[0]!.id, "blocked");
      expect(await guardedCall).toMatchObject({ ok: false, code: "APPROVAL_REJECTED" });
      guardedCleanup();
      container.remove();
      bridge.destroy();
    });

    it("F3. exports vercel-ai schemas and createVercelAITools routes execution through validation, approval, sanitization, and audit log", async () => {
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

    it("F4. exposes page contexts as sanitized MCP Resources (resources/list, resources/read, -32002)", async () => {
      const bridge = createAgentBridge();
      bridge.setContext("user/profile role", { name: "Ada", apiKey: "top_secret" }, "Active user");
      bridge.setContext("cart", { items: 2, total: 99 }, "Cart summary");

      const mockPage: PlaywrightPageLike = {
        evaluate: async <R, Arg = unknown>(
          fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
          arg?: Arg
        ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg)
      };

      const directList = await listPageResources(mockPage);
      expect(directList).toEqual([
        {
          uri: "dom2mcp://context/user%2Fprofile%20role",
          name: "user/profile role",
          description: "Active user",
          mimeType: "application/json"
        },
        {
          uri: "dom2mcp://context/cart",
          name: "cart",
          description: "Cart summary",
          mimeType: "application/json"
        }
      ]);

      const directRead = await readPageResource(mockPage, "dom2mcp://context/user%2Fprofile%20role");
      expect(directRead?.mimeType).toBe("application/json");
      expect(JSON.parse(directRead!.text)).toEqual({ name: "Ada", apiKey: "[REDACTED]" });

      const server = createDom2McpServer({ page: mockPage });
      const listRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 20,
        method: "resources/list"
      });
      expect((listRes?.result as { resources: Array<{ uri: string }> }).resources).toHaveLength(2);

      const readRes = await server.handleMessage({
        jsonrpc: "2.0",
        id: 21,
        method: "resources/read",
        params: { uri: "dom2mcp://context/cart" }
      });
      const contents = (readRes?.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }).contents;
      expect(contents).toHaveLength(1);
      expect(contents[0]?.mimeType).toBe("application/json");
      expect(JSON.parse(contents[0]!.text)).toEqual({ items: 2, total: 99 });

      const missingUri = await server.handleMessage({
        jsonrpc: "2.0",
        id: 22,
        method: "resources/read",
        params: {}
      });
      expect(missingUri?.error?.code).toBe(-32602);

      const notFound = await server.handleMessage({
        jsonrpc: "2.0",
        id: 23,
        method: "resources/read",
        params: { uri: "dom2mcp://context/does-not-exist" }
      });
      expect(notFound?.error?.code).toBe(-32002);

      const malformed = await server.handleMessage({
        jsonrpc: "2.0",
        id: 24,
        method: "resources/read",
        params: { uri: "dom2mcp://context/%E0%A4%A" }
      });
      expect(malformed?.error?.code).toBe(-32002);

      bridge.destroy();
    });
  });
});
