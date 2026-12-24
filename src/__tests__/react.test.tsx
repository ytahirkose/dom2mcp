import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { StrictMode, useEffect, useState } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { NativeModelContextTool } from "../index";
import { AgentBridge, createAgentBridge, detectWebMcpSupport } from "../index";
import { AgentGuard, AgentProvider, AgentXRay, useAgentAction, useAgentContext } from "../react";

describe("form submission", () => {
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  function AgentProviderWrapper({
    bridge,
    children
  }: {
    bridge: AgentBridge;
    children: ReactNode;
  }) {
    return <AgentProvider bridge={bridge}>{children}</AgentProvider>;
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

  it("a form control named __proto__ cannot replace the prototype of extracted form args", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const handler = vi.fn((args: Record<string, unknown>) => args);

    function Form() {
      const { formProps } = useAgentAction({
        name: "proto_form",
        description: "Proto form",
        handler
      });
      return (
        <form {...formProps} data-testid="proto-form">
          <input name="__proto__" defaultValue="a" />
          <input name="__proto__" defaultValue="b" />
          <input name="q" defaultValue="hello" />
        </form>
      );
    }

    const { getByTestId } = render(
      <AgentProviderWrapper bridge={bridge}>
        <Form />
      </AgentProviderWrapper>
    );
    fireEvent.submit(getByTestId("proto-form"));
    await waitFor(() => expect(handler).toHaveBeenCalled());
    const args = handler.mock.calls[0]![0];
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
    expect(Object.hasOwn(args, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(args, "__proto__")?.value).toEqual(["a", "b"]);
    expect(args.q).toBe("hello");
    bridge.destroy();
  });
});

describe("hooks and components", () => {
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

  it("React useAgentAction keeps stable registration across re-renders, updates handler ref, and exposes formProps", async () => {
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
    expect(form.getAttribute("tooldescription")).toBe("Multiplies input by current multiplier");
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

  it("React useAgentContext updates get_page_context and cleans up on unmount", async () => {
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

  it("React <AgentGuard /> portals to document.body and handles Approve, Reject, Escape, and renderPrompt", async () => {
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
    fireEvent.keyDown(screen.getByRole("button", { name: "Reject" }), { key: "Escape" });
    // A prompt right after another one ignores input for half a second.
    expect(bridge.getPendingApprovals()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 520));
    fireEvent.keyDown(screen.getByRole("button", { name: "Reject" }), { key: "Escape" });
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

  it("React <AgentXRay /> portals to document.body, pulses [data-agent-action] targets, and renders audit log", async () => {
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

  it("is 100% SSR-safe during React renderToString and in non-window environments", () => {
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

  it("React useAgentAction respects enabled: false and updates when re-enabled", () => {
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

  it("disabled useAgentAction form still runs the handler on human submit", async () => {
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

  it("survives React 18/19 <StrictMode> double-invocation mount/unmount without losing window.__DOM2MCP__ or tools", async () => {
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

  it("formProps.onSubmit prevents reload, extracts FormData, and supports declarative WebMCP agentInvoked/respondWith", async () => {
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

  it("updates isRunning, lastResult, and lastError reactively on WebMCP & window.__DOM2MCP__ calls without re-rendering unrelated tools", async () => {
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
    await waitFor(() => expect(screen.getByTestId("primary-running").textContent).toBe("true"));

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

  it("re-registers tool automatically when dynamic inputSchema changes in useAgentAction", async () => {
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

    expect((await bridge.callTool("set_plan", { plan: "pro" })).code).toBe("VALIDATION_ERROR");

    rerender(
      <AgentProvider bridge={bridge}>
        <DynamicSchemaTool allowPro={true} />
      </AgentProvider>
    );

    const okRes = await bridge.callTool("set_plan", { plan: "pro" });
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({ selected: "pro" });
  });

  it("<AgentGuard /> uses unique useId() IDs, traps Tab focus inside modal, and restores focus on close", async () => {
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
    expect(
      dialogs[0]!.contains(document.activeElement) || dialogs[1]!.contains(document.activeElement)
    ).toBe(true);

    // Tab wraps cleanly inside the modal
    approveButtons[1]!.focus();
    fireEvent.keyDown(approveButtons[1]!, { key: "Tab" });
    expect(document.activeElement).toBe(rejectButtons[1]);

    // Shift+Tab wraps backwards cleanly inside the modal
    fireEvent.keyDown(rejectButtons[1]!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(approveButtons[1]);

    fireEvent.click(approveButtons[0]!);
    expect(await pendingCall).toMatchObject({ ok: true, data: "wiped" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(triggerBtn);
  });

  it("compiles strict JSX WebMCP attributes directly via src/react/jsx.d.ts", () => {
    // React drops `toolautosubmit={true}` (unknown boolean attribute), so the types reject it.
    // @ts-expect-error boolean shorthand never reaches the DOM
    const shorthand = <form toolname="typed_only" tooldescription="Typed check" toolautosubmit />;
    expect(renderToString(shorthand)).not.toContain("toolautosubmit");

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

  it("<AgentGuard /> wraps long arguments instead of cutting them off", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({ name: "send", description: "d", confirm: "always", handler: () => 1 });
    render(
      <AgentProvider bridge={bridge}>
        <AgentGuard />
      </AgentProvider>
    );
    act(() => {
      void bridge.callTool("send", { text: "word ".repeat(40) });
    });
    const args = await waitFor(() => {
      const pre = document.querySelector<HTMLElement>("dialog pre");
      expect(pre).not.toBeNull();
      return pre!;
    });
    expect(args.style.whiteSpace).toBe("pre-wrap");
    expect(args.style.overflowWrap).toBe("anywhere");
    act(() => bridge.destroy());
  });

  it("<AgentGuard /> Escape only rejects when focus is inside the built-in dialog, never in renderPrompt mode", async () => {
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
        <AgentGuard
          renderPrompt={({ approve }) => (
            <button type="button" onClick={approve}>
              Custom approve
            </button>
          )}
        />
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

    await new Promise((resolve) => setTimeout(resolve, 520));
    fireEvent.keyDown(screen.getByRole("button", { name: "Reject" }), { key: "Escape" });
    expect(await call2).toMatchObject({ ok: false, code: "APPROVAL_REJECTED" });
    bridge.destroy();
  });

  it("useAgentAction omits declarative form attributes when disabled or declarative: false", () => {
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
    expect(last).toMatchObject({
      toolname: "form_tool",
      tooldescription: "Form tool",
      toolautosubmit: ""
    });
    bridge.destroy();
  });

  it("useAgentContext tracks Map/Set changes and AgentXRay handles tool named 'toString'", async () => {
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
});

describe("form arrays by schema shape", () => {
  function submit(
    schema: z.ZodTypeAny | Record<string, unknown>,
    children: React.ReactNode
  ): Promise<unknown> {
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const handler = vi.fn((args: unknown) => args);
    function Form() {
      const { formProps } = useAgentAction({
        name: "pick",
        description: "d",
        declarative: false,
        inputSchema: schema,
        handler
      });
      return (
        <form {...formProps} data-testid="f">
          {children}
        </form>
      );
    }
    const { getByTestId, unmount } = render(
      <AgentProvider bridge={bridge}>
        <Form />
      </AgentProvider>
    );
    fireEvent.submit(getByTestId("f"));
    return waitFor(() => expect(handler).toHaveBeenCalled()).then(() => {
      unmount();
      bridge.destroy();
      return handler.mock.calls[0]![0];
    });
  }
  const box = (name: string, value: string) => (
    <input key={value} type="checkbox" name={name} value={value} defaultChecked />
  );

  it("nullable, $ref'd and anyOf array schemas keep a single entry as an array", async () => {
    const Nums = z.array(z.number()).meta({ id: "Nums" });
    await expect(
      submit(
        z.object({ tags: z.array(z.string()).nullable(), nums: Nums, more: Nums.optional() }),
        [box("tags", "red"), box("nums", "2"), box("more", "3")]
      )
    ).resolves.toEqual({ tags: ["red"], nums: [2], more: [3] });
  });

  it("a property that also allows a scalar keeps one value as a scalar (as in 1.7.0)", async () => {
    await expect(
      submit(z.object({ v: z.union([z.string(), z.array(z.string())]) }), [box("v", "x")])
    ).resolves.toEqual({ v: "x" });
    await expect(
      submit(z.object({ v: z.union([z.string(), z.array(z.string())]) }), [
        box("v", "x"),
        box("v", "y")
      ])
    ).resolves.toEqual({ v: ["x", "y"] });
  });

  it("allOf and type:array combined with anyOf keep a single entry as an array", async () => {
    const arr = { type: "array", items: { type: "number" } };
    await expect(
      submit(
        {
          type: "object",
          properties: {
            a: { allOf: [arr] },
            b: {
              type: "array",
              items: { type: "number" },
              anyOf: [{ minItems: 1 }, { maxItems: 3 }]
            },
            c: { anyOf: [{ allOf: [{ $ref: "#/$defs/A" }] }, { type: "null" }] },
            d: { allOf: [{ type: ["string", "array"] }] }
          },
          $defs: { A: arr }
        },
        [box("a", "1"), box("b", "2"), box("c", "3"), box("d", "x")]
      )
    ).resolves.toEqual({ a: [1], b: [2], c: [3], d: "x" });
  });

  it("many shared or cyclic branches are classified once (no blow-up)", async () => {
    const branches = Array.from({ length: 60 }, () => ({ $ref: "#/$defs/U" }));
    const schema = {
      type: "object",
      properties: { v: { anyOf: branches }, w: { $ref: "#/$defs/Loop" } },
      $defs: {
        U: { anyOf: branches.concat([{ $ref: "#/$defs/A" }]) },
        A: { type: "array", items: { type: "string" } },
        Loop: { anyOf: [{ $ref: "#/$defs/Loop" }, { type: "array" }] }
      }
    };
    const start = performance.now();
    const args = await submit(schema, [box("v", "x"), box("w", "y")]);
    expect(performance.now() - start).toBeLessThan(1000);
    // U refers to itself, so it is not known to be array-only: 1.7.0 behaviour.
    expect(args).toEqual({ v: "x", w: "y" });
  });
});

describe("form array fields", () => {
  it("formProps keep array fields as arrays and coerce their items", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const handler = vi.fn((args: unknown) => args);
    function Form() {
      const { formProps } = useAgentAction({
        name: "pick",
        description: "d",
        declarative: false,
        inputSchema: z.object({
          tags: z.array(z.string()),
          qty: z.array(z.number()),
          note: z.string()
        }),
        handler
      });
      return (
        <form {...formProps} data-testid="f">
          <input type="checkbox" name="tags" value="red" defaultChecked />
          <input type="checkbox" name="tags" value="blue" />
          <select name="qty" multiple defaultValue={["2"]}>
            <option value="1">1</option>
            <option value="2">2</option>
          </select>
          <input name="note" defaultValue="hi" />
        </form>
      );
    }
    const { getByTestId, unmount } = render(
      <AgentProvider bridge={bridge}>
        <Form />
      </AgentProvider>
    );
    fireEvent.submit(getByTestId("f"));
    await waitFor(() => expect(handler).toHaveBeenCalled());
    expect(handler.mock.calls[0]![0]).toEqual({ tags: ["red"], qty: [2], note: "hi" });
    unmount();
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

  it('useAgentAction({ declarative: "auto" }) drops toolname/tooldescription only when native registerTool exists', async () => {
    function Form({ declarative }: { declarative: boolean | "auto" }) {
      const { formProps } = useAgentAction({
        name: "auto_form",
        description: "Auto form",
        declarative,
        handler: () => "ok"
      });
      return <form data-testid="f" {...formProps} />;
    }
    const noNative = createAgentBridge({ exposeGlobal: false });
    const { getByTestId, unmount } = render(
      <AgentProvider bridge={noNative}>
        <Form declarative="auto" />
      </AgentProvider>
    );
    expect(getByTestId("f").getAttribute("toolname")).toBe("auto_form");
    unmount();
    noNative.destroy();

    setDocumentModelContext({ registerTool: () => Promise.resolve() });
    const native = createAgentBridge({ exposeGlobal: false });
    const view = render(
      <AgentProvider bridge={native}>
        <Form declarative="auto" />
        <Form declarative={true} />
      </AgentProvider>
    );
    const forms = view.getAllByTestId("f");
    expect(forms[0]!.hasAttribute("toolname")).toBe(false);
    expect(forms[0]!.getAttribute("data-agent-action")).toBe("auto_form");
    expect(forms[1]!.getAttribute("toolname")).toBe("auto_form"); // default unchanged
    view.unmount();
    native.destroy();
  });

  it('declarative "auto" after SSR hydration drops the attributes and registers the native tool only after that', async () => {
    const { renderToString } = await import("react-dom/server");
    const { hydrateRoot } = await import("react-dom/client");
    const { act } = await import("react");
    function Form() {
      const { formProps } = useAgentAction({
        name: "ssr_form",
        description: "SSR form",
        declarative: "auto",
        handler: () => "ok"
      });
      return <form data-testid="ssr" {...formProps} />;
    }
    const ssrBridge = createAgentBridge({ exposeGlobal: false, autoMount: false });
    const html = renderToString(
      <AgentProvider bridge={ssrBridge}>
        <Form />
      </AgentProvider>
    );
    expect(html).toContain('toolname="ssr_form"');

    const container = document.createElement("div");
    // The tool must only be registered once the declarative attributes are gone,
    // otherwise Chrome rejects it as a duplicate of the <form toolname>.
    const attrsAtRegistration: boolean[] = [];
    const registerTool = vi.fn((tool: { name: string }) => {
      if (tool.name === "ssr_form") {
        attrsAtRegistration.push(container.querySelector("form")!.hasAttribute("toolname"));
      }
      return Promise.resolve();
    });
    setDocumentModelContext({ registerTool });
    container.innerHTML = html;
    document.body.appendChild(container);
    const bridge = createAgentBridge({ exposeGlobal: false });
    let root: { unmount: () => void } | undefined;
    await act(async () => {
      root = hydrateRoot(
        container,
        <AgentProvider bridge={bridge}>
          <Form />
        </AgentProvider>
      );
    });
    expect(container.querySelector("form")!.hasAttribute("toolname")).toBe(false);
    const names = (registerTool.mock.calls as unknown as Array<[{ name: string }]>).map(
      (c) => c[0].name
    );
    expect(names.filter((n) => n === "ssr_form").length).toBe(1);
    expect(attrsAtRegistration).toEqual([false]);
    await act(async () => root!.unmount());
    bridge.destroy();
  });
});

describe("useAgentContext", () => {
  it("publishes a selection that points into a list of the same value", async () => {
    const bridge = createAgentBridge();
    const users = [{ id: 1 }, { id: 2 }];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const View = ({ i }: { i: number }) => {
      useAgentContext("state", { users, selected: users[i], cyclic });
      return null;
    };
    const ui = (i: number) => (
      <AgentProvider bridge={bridge}>
        <View i={i} />
      </AgentProvider>
    );
    const { rerender } = render(ui(0));
    const read = async () => JSON.stringify(await bridge.callTool("get_page_context", {}));
    expect(await read()).toContain('"selected":{"id":1}');
    rerender(ui(1));
    expect(await read()).toContain('"selected":{"id":2}');
  });
});

describe("approval prompt", () => {
  it("says when the shown arguments differ from what the tool receives", async () => {
    const bridge = createAgentBridge();
    const received = vi.fn();
    bridge.registerTool({
      name: "wipe",
      description: "Delete",
      destructive: true,
      handler: (args: unknown) => {
        received(args);
        return "ok";
      }
    } as never);
    render(
      <AgentProvider bridge={bridge}>
        <AgentGuard />
      </AgentProvider>
    );
    const run = async (args: object) => {
      let done!: Promise<unknown>;
      await act(async () => {
        done = bridge.callTool("wipe", args);
        await new Promise((r) => setTimeout(r, 0));
      });
      const pending = bridge.getSnapshot().pendingApprovals[0]!;
      const note = screen.queryByText(/Shortened or redacted for display/);
      await act(async () => {
        bridge.approve(pending.id);
        await done;
      });
      return { altered: pending.argsAltered, note: note !== null };
    };
    const ids = Array.from({ length: 150 }, (_, i) => i);
    expect(await run({ ids })).toEqual({ altered: true, note: true });
    expect(received).toHaveBeenLastCalledWith({ ids });
    expect(await run({ id: 1 })).toEqual({ altered: undefined, note: false });
  });
});

describe("approval prompts", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  function setup(guard: ReactNode, extra?: ReactNode) {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const handler = vi.fn(() => "done");
    bridge.registerTool({ name: "danger", description: "Danger", destructive: true, handler });
    const view = render(
      <AgentProvider bridge={bridge}>
        {extra}
        {guard}
      </AgentProvider>
    );
    return { bridge, handler, view };
  }
  afterEach(cleanup);

  it("a double click on Approve does not answer the next queued request", async () => {
    const { bridge, handler } = setup(<AgentGuard />);
    const first = bridge.callTool("danger", { n: 1 });
    void bridge.callTool("danger", { n: 2 });
    await screen.findByRole("alertdialog");
    const approve = screen.getByRole("button", { name: "Approve" });
    await act(async () => {
      fireEvent.click(approve);
      await first;
    });
    const next = screen.getByRole("button", { name: "Approve" });
    expect(next).not.toBe(approve); // a new prompt, not the old button with new text
    fireEvent.click(next);
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(bridge.getPendingApprovals()).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reject" }));
    bridge.destroy();
  });

  it("a custom prompt is remounted per request and its approve() ignores the same double click", async () => {
    const { bridge, handler } = setup(
      <AgentGuard
        renderPrompt={({ approve }) => (
          <button type="button" onClick={approve}>
            Yes
          </button>
        )}
      />
    );
    const first = bridge.callTool("danger", { n: 1 });
    void bridge.callTool("danger", { n: 2 });
    const yes = await screen.findByText("Yes");
    await act(async () => {
      fireEvent.click(yes);
      await first;
    });
    expect(screen.getByText("Yes")).not.toBe(yes);
    fireEvent.click(screen.getByText("Yes"));
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
    bridge.destroy();
  });

  it("a custom prompt may approve from code right after another prompt", async () => {
    function AutoApprove({ approve }: { approve: () => void }) {
      useEffect(() => approve(), [approve]);
      return null;
    }
    const { bridge, handler } = setup(<AgentGuard renderPrompt={(p) => <AutoApprove {...p} />} />);
    await act(async () => {
      expect((await bridge.callTool("danger")).ok).toBe(true);
      expect((await bridge.callTool("danger")).ok).toBe(true);
    });
    expect(handler).toHaveBeenCalledTimes(2);
    bridge.destroy();
  });

  it("Escape stays inside the prompt, and the prompt works in StrictMode", async () => {
    const pageShortcut = vi.fn();
    document.addEventListener("keydown", pageShortcut);
    const { bridge } = setup(
      <StrictMode>
        <AgentGuard />
      </StrictMode>
    );
    const call = bridge.callTool("danger");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.localName).toBe("dialog");
    await flush();
    expect(bridge.getPendingApprovals()).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(await call).toMatchObject({ code: "APPROVAL_REJECTED" });
    expect(pageShortcut).not.toHaveBeenCalled();
    document.removeEventListener("keydown", pageShortcut);
    bridge.destroy();
  });

  it("returns focus after a custom prompt that uses autoFocus", async () => {
    const { bridge } = setup(
      <AgentGuard
        renderPrompt={({ approve }) => (
          // biome-ignore lint/a11y/noAutofocus: the case under test
          <button type="button" autoFocus onClick={approve}>
            Yes
          </button>
        )}
      />,
      <input data-testid="field" />
    );
    screen.getByTestId("field").focus();
    const call = bridge.callTool("danger");
    const yes = await screen.findByText("Yes");
    expect(document.activeElement).toBe(yes);
    await act(async () => {
      fireEvent.click(yes);
      await call;
    });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("field")));
    bridge.destroy();
  });

  it("describes the request to screen readers, including altered arguments", async () => {
    const { bridge } = setup(<AgentGuard />);
    void bridge.callTool("danger", { password: "x" });
    const dialog = await screen.findByRole("alertdialog");
    const ids = dialog.getAttribute("aria-describedby")!.split(" ");
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(document.getElementById(id)).not.toBeNull();
    bridge.destroy();
  });
});

describe("useAgentAction and useAgentContext edge cases", () => {
  afterEach(cleanup);

  function mount(node: ReactNode) {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const wrap = (children: ReactNode) => <AgentProvider bridge={bridge}>{children}</AgentProvider>;
    const view = render(wrap(node));
    return { bridge, rerender: (next: ReactNode) => view.rerender(wrap(next)) };
  }

  it("two components with one tool name each run their own handler", async () => {
    const calls: string[] = [];
    function Item({ id }: { id: string }) {
      const { invoke, lastResult } = useAgentAction({
        name: "remove_item",
        description: "Remove",
        handler: () => {
          calls.push(id);
          return id;
        }
      });
      return (
        <button type="button" data-testid={id} onClick={() => void invoke({})}>
          {String(lastResult?.data ?? "none")}
        </button>
      );
    }
    const { bridge, rerender } = mount([<Item key="a" id="a" />, <Item key="b" id="b" />]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("a"));
    });
    expect(calls).toEqual(["a"]);
    expect(screen.getByTestId("a").textContent).toBe("a");
    expect(screen.getByTestId("b").textContent).toBe("none");

    rerender([<Item key="a" id="a" />]); // the newer one unmounts
    await act(async () => {
      await bridge.callTool("remove_item");
    });
    expect(calls).toEqual(["a", "a"]);
    bridge.destroy();
  });

  it("form args: blank numbers are omitted, unchecked booleans are false, the submitter counts", async () => {
    const handler = vi.fn((args: unknown) => args);
    function Form() {
      const { formProps } = useAgentAction({
        name: "order",
        description: "Order",
        inputSchema: z.object({
          count: z.number().optional(),
          gift: z.boolean(),
          note: z.string(),
          mode: z.string()
        }),
        handler
      });
      return (
        <form {...formProps}>
          <input name="count" />
          <input name="gift" type="checkbox" />
          <input name="note" />
          <button type="submit" name="mode" value="draft">
            Save
          </button>
        </form>
      );
    }
    const { bridge } = mount(<Form />);
    await act(async () => {
      fireEvent.click(screen.getByText("Save"));
    });
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0]).toEqual({ gift: false, note: "", mode: "draft" });
    bridge.destroy();
  });

  it("form args: optional date, enum and email fields left blank are omitted", async () => {
    const handler = vi.fn((args: unknown) => args);
    function Form() {
      const { formProps, lastError } = useAgentAction({
        name: "book",
        description: "Book",
        inputSchema: z.object({
          day: z.iso.date().optional(),
          until: z.coerce.date().optional(),
          size: z.enum(["s", "l"]).optional(),
          mail: z.email().optional(),
          note: z.string().optional()
        }),
        handler
      });
      return (
        <form {...formProps}>
          <input name="day" type="date" />
          <input name="until" type="date" />
          <select name="size">
            <option value="">-</option>
          </select>
          <input name="mail" type="email" />
          <input name="note" />
          <button type="submit">Book</button>
          <output>{lastError}</output>
        </form>
      );
    }
    const { bridge } = mount(<Form />);
    await act(async () => {
      fireEvent.click(screen.getByText("Book"));
    });
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0]).toEqual({ note: "" });
    bridge.destroy();
  });

  it("validates with the latest schema closure", async () => {
    function Transfer({ balance }: { balance: number }) {
      useAgentAction({
        name: "transfer",
        description: "Transfer",
        inputSchema: z.object({ amount: z.number().refine((n) => n <= balance) }),
        handler: () => "ok"
      });
      return null;
    }
    const { bridge, rerender } = mount(<Transfer balance={10} />);
    expect((await bridge.callTool("transfer", { amount: 50 })).ok).toBe(false);
    rerender(<Transfer balance={100} />);
    await act(async () => {
      expect((await bridge.callTool("transfer", { amount: 50 })).ok).toBe(true);
    });
    bridge.destroy();
  });

  it("unmounting one component keeps a context key another one has taken over", () => {
    function Ctx({ value }: { value: string }) {
      useAgentContext("page", value);
      return null;
    }
    const { bridge, rerender } = mount([<Ctx key="1" value="old" />, <Ctx key="2" value="new" />]);
    rerender([null, <Ctx key="2" value="new" />]);
    expect(bridge.getContext().page!.value).toBe("new");
    bridge.destroy();
  });
});
