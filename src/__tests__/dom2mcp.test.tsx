import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { useState } from "react";
import {
  AgentBridge,
  createAgentBridge,
  detectWebMcpSupport,
  sanitizeAgentOutput,
  toJsonSchema,
  validateArgs,
  type NativeModelContextTool,
  type StandardSchemaLike
} from "../index";
import {
  AgentGuard,
  AgentProvider,
  AgentXRay,
  useAgentAction,
  useAgentContext
} from "../react";

function setMockModelContext(mock: unknown): void {
  Object.defineProperty(navigator, "modelContext", {
    configurable: true,
    writable: true,
    value: mock
  });
}

function clearMockModelContext(): void {
  try {
    delete (navigator as unknown as Record<string, unknown>).modelContext;
  } catch {
    setMockModelContext(undefined);
  }
}

describe("dom2mcp core & React bindings", () => {
  beforeEach(() => {
    clearMockModelContext();
    delete window.__DOM2MCP__;
  });

  afterEach(() => {
    cleanup();
    clearMockModelContext();
    delete window.__DOM2MCP__;
    vi.useRealTimers();
  });

  it("1. registers and unregisters tools on native navigator.modelContext", () => {
    const registered = new Map<string, NativeModelContextTool>();
    const registerTool = vi.fn((tool: NativeModelContextTool) => {
      registered.set(tool.name, tool);
    });
    const unregisterTool = vi.fn((name: string) => {
      registered.delete(name);
    });
    setMockModelContext({ registerTool, unregisterTool });

    const bridge = createAgentBridge({ exposeGlobal: false });
    const unregister = bridge.registerTool({
      name: "search_products",
      description: "Search catalog products",
      readOnlyHint: true,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"]
      },
      handler: ({ query }) => ({ items: [query] })
    });

    expect(detectWebMcpSupport().supported).toBe(true);
    expect(registerTool).toHaveBeenCalledTimes(1);
    expect(registered.get("search_products")?.annotations?.readOnlyHint).toBe(true);

    unregister();
    expect(unregisterTool).toHaveBeenCalledWith("search_products");
    expect(bridge.listTools()).toHaveLength(0);
  });

  it("2. routes native navigator.modelContext execute() through validation, sanitization, and audit log", async () => {
    let capturedTool: NativeModelContextTool | undefined;
    setMockModelContext({
      registerTool: (tool: NativeModelContextTool) => {
        capturedTool = tool;
      },
      unregisterTool: vi.fn()
    });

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

  it("3. provides full fallback bridge and window.__DOM2MCP__ when WebMCP is absent", async () => {
    expect(detectWebMcpSupport().supported).toBe(false);

    const bridge = createAgentBridge();
    expect(window.__DOM2MCP__).toBeDefined();
    expect(window.__DOM2MCP__?.version).toBe("0.1.0");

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

  it("7. validates JSON Schema objects (required, types, bounds, enum, pattern, additionalProperties)", async () => {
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

  it("11. sanitizeAgentOutput redacts sensitive keys without mangling benign keys", () => {
    const result = sanitizeAgentOutput(
      {
        username: "ada",
        maxTokens: 4096,
        password: "p1",
        accessToken: "tok_123",
        clientSecret: "sec_456",
        authorization: "Bearer xyz",
        cookie: "sid=abc",
        apiKey: "key_789",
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
    expect(result.password).toBe("[REDACTED]");
    expect(result.accessToken).toBe("[REDACTED]");
    expect(result.clientSecret).toBe("[REDACTED]");
    expect(result.authorization).toBe("[REDACTED]");
    expect(result.cookie).toBe("[REDACTED]");
    expect(result.apiKey).toBe("[REDACTED]");
    expect(result.creditCard).toBe("[REDACTED]");
    expect(result.ssn).toBe("[REDACTED]");
    expect((result.nested as Record<string, unknown>).privatePin).toBe("[REDACTED]");
  });

  it("12. sanitizeAgentOutput strips scripts/styles, invisible Unicode, truncates strings, and breaks circular refs", () => {
    const shared = { tag: "ok" };
    const circular: Record<string, unknown> = {
      a: shared,
      b: shared,
      payload:
        "Hello<script>alert(1)</script><style>body{}</style>\u200B\u202E\u{E0001}World",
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

  it("18. React <AgentGuard /> renders accessible modal and handles Approve, Reject, Escape, and renderPrompt", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "purge_cache",
      description: "Purge edge cache",
      destructive: true,
      handler: ({ region }) => ({ purged: region })
    });

    const { rerender } = render(
      <AgentProvider bridge={bridge}>
        <AgentGuard />
      </AgentProvider>
    );

    expect(screen.queryByRole("alertdialog")).toBeNull();

    const firstCall = bridge.callTool("purge_cache", { region: "eu-west-1" });
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("purge_cache");
    expect(dialog.textContent).toContain("eu-west-1");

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

  it("19. React <AgentXRay /> toggles HUD, lists tools, runs quick invoke, and renders audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "greet_user",
      description: "Greet by name",
      handler: ({ name }) => `Hi ${String(name ?? "world")}`
    });

    render(
      <AgentProvider bridge={bridge}>
        <AgentXRay />
      </AgentProvider>
    );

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
        hasNavigator: false,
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

  it("22. records TOOL_NOT_FOUND and EXECUTION_ERROR cleanly in audit log", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "explode",
      description: "Throws error",
      handler: () => {
        throw new Error("boom");
      }
    });

    const missing = await bridge.callTool("does_not_exist", {});
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("TOOL_NOT_FOUND");

    const exploded = await bridge.callTool("explode", {});
    expect(exploded.ok).toBe(false);
    expect(exploded.code).toBe("EXECUTION_ERROR");
    expect(exploded.error).toBe("boom");

    const log = bridge.getAuditLog();
    expect(log).toHaveLength(2);
    expect(log[0]?.code).toBe("TOOL_NOT_FOUND");
    expect(log[1]?.status).toBe("error");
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
});
