import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cleanup, render } from "@testing-library/react";
import { AgentProvider, useAgentAction } from "../react";
import { createDom2McpServer, handleMcpMessage } from "../cli";
import {
  createAgentBridge,
  scanDeclarativeTools,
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
    cleanup();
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
        "^(\\w|\\d)*$",
        "^(a?b|b)*$",
        "^((a|a)b)*$",
        "^(x|.)+$",
        "^(?:a|a){2,}$"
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
        ["^\\d{5}$", "12345"],
        // Unambiguous (1.7.0 guard): rejected by the 1.6.0 heuristic, safe to run.
        ["^(a|ab)+$", "aab"],
        ["^(|a)*$", "aa"]
      ];
      for (const [pattern, value] of safe) {
        await expect(
          validateArgs({ type: "object", properties: { v: { type: "string", pattern } } }, { v: value }),
          pattern
        ).resolves.toMatchObject({ success: true });
      }
    });
  });

  describe("declarative forms", () => {
    it("B6. exports HTML pattern anchored like the browser applies it and rejects partial matches", async () => {
      document.body.innerHTML = `
        <form toolname="zip" tooldescription="Zip" toolautosubmit>
          <input name="zip" pattern="\\d{5}" required />
          <input name="bad" pattern="(" />
          <button type="submit">Go</button>
        </form>`;
      const onSubmit = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", onSubmit);
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      const props = bridge.listTools()[0]!.inputSchema.properties!;
      expect(props.zip!.pattern).toBe("^(?:\\d{5})$");
      expect(props.bad).not.toHaveProperty("pattern");

      const res = await bridge.callTool("zip", { zip: "abc12345x" });
      expect(res).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });
      expect(onSubmit).not.toHaveBeenCalled();
      await expect(bridge.callTool("zip", { zip: "12345" })).resolves.toMatchObject({
        ok: true,
        data: { submitted: true }
      });
      stop();
      bridge.destroy();
    });

    it("B7. reports the real submit even when an ancestor capture listener stops propagation, and respondWith works for capture handlers", async () => {
      document.body.innerHTML = `
        <div id="root">
          <form toolname="t2" tooldescription="d" toolautosubmit><input name="a" /><button type="submit">Go</button></form>
        </div>`;
      const handled = vi.fn();
      document.getElementById("root")!.addEventListener(
        "submit",
        (event) => {
          handled((event as Event & { agentInvoked?: boolean }).agentInvoked);
          event.preventDefault();
          event.stopPropagation();
        },
        { capture: true }
      );
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      const res = await bridge.callTool("t2", { a: "x" });
      expect(handled).toHaveBeenCalledWith(true);
      expect(res).toMatchObject({ ok: true, data: { submitted: true, defaultPrevented: true } });
      stop();

      // document-level capture handler answering through respondWith
      document.body.innerHTML = `<form toolname="t3" tooldescription="d" toolautosubmit><button type="submit">Go</button></form>`;
      const onDocSubmit = (event: Event) => {
        event.preventDefault();
        (event as Event & { respondWith?: (v: unknown) => void }).respondWith?.(
          Promise.resolve({ answer: 42 })
        );
      };
      document.addEventListener("submit", onDocSubmit, { capture: true });
      const stop2 = scanDeclarativeTools({ bridge, root: document });
      await expect(bridge.callTool("t3", {})).resolves.toMatchObject({
        ok: true,
        data: { answer: 42 }
      });
      document.removeEventListener("submit", onDocSubmit, { capture: true });
      stop2();
      bridge.destroy();
    });

    it("F1. observe: tracks added/removed/renamed forms with one re-scan per microtask batch and disconnects on cleanup", async () => {
      const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const register = vi.spyOn(bridge, "registerTool");
      const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
      expect(bridge.listTools()).toHaveLength(0);

      // Many synchronous mutations -> a single re-scan
      for (let i = 0; i < 20; i += 1) {
        const form = document.createElement("form");
        form.setAttribute("toolname", `f${i}`);
        form.setAttribute("tooldescription", `Form ${i}`);
        form.innerHTML = `<input name="q" />`;
        document.body.appendChild(form);
      }
      const listSpy = vi.spyOn(bridge, "listTools");
      await flush();
      expect(listSpy).toHaveBeenCalledTimes(1); // one takenNames snapshot = one re-scan
      expect(register).toHaveBeenCalledTimes(20);
      expect(bridge.listTools()).toHaveLength(20);

      // Rename, change controls, remove
      const forms = Array.from(document.querySelectorAll("form"));
      forms[0]!.setAttribute("toolname", "renamed");
      forms[1]!.insertAdjacentHTML("beforeend", `<input name="extra" required />`);
      forms[2]!.remove();
      await flush();
      const names = bridge.listTools().map((t) => t.name);
      expect(names).toContain("renamed");
      expect(names).not.toContain("f0");
      expect(names).not.toContain("f2");
      expect(bridge.listTools().find((t) => t.name === "f1")!.inputSchema.required).toEqual(["extra"]);

      stop();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(bridge.listTools()).toHaveLength(0);
      // No re-scan after cleanup
      document.body.appendChild(Object.assign(document.createElement("form"), {}));
      document.querySelector("form")!.setAttribute("toolname", "late");
      await flush();
      expect(bridge.listTools()).toHaveLength(0);
      bridge.destroy();
    });

    it("F2. emitActivityEvents: fallback-only toolactivated/toolcancel + data attributes, never with native WebMCP", async () => {
      document.body.innerHTML = `<form toolname="draft" tooldescription="Draft"><input name="q" /><button type="submit">Go</button></form>`;
      const form = document.querySelector("form")!;
      const events: string[] = [];
      const onActivated = (e: Event) => events.push(`activated:${(e as Event & { toolName?: string }).toolName}`);
      const onCancel = (e: Event) => events.push(`cancel:${(e as Event & { toolName?: string }).toolName}`);
      window.addEventListener("toolactivated", onActivated);
      window.addEventListener("toolcancel", onCancel);
      const addSpy = vi.spyOn(window, "addEventListener");
      const removeSpy = vi.spyOn(window, "removeEventListener");

      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      let stop = scanDeclarativeTools({ bridge, root: document, emitActivityEvents: true });
      await bridge.callTool("draft", { q: "hi" });
      expect(events).toEqual(["activated:draft"]);
      expect(form.hasAttribute("data-tool-form-active")).toBe(true);
      expect(form.querySelector("button")!.hasAttribute("data-tool-submit-active")).toBe(true);
      form.reset();
      expect(events).toEqual(["activated:draft", "cancel:draft"]);
      expect(form.hasAttribute("data-tool-form-active")).toBe(false);
      expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);

      // Cleanup while active removes the listeners and attributes
      await bridge.callTool("draft", { q: "again" });
      stop();
      expect(form.hasAttribute("data-tool-form-active")).toBe(false);
      expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);

      // Native WebMCP present -> nothing emitted
      events.length = 0;
      setDocumentModelContext({ registerTool: () => Promise.resolve() });
      stop = scanDeclarativeTools({ bridge, root: document, emitActivityEvents: true });
      await bridge.callTool("draft", { q: "x" });
      expect(events).toEqual([]);
      expect(form.hasAttribute("data-tool-form-active")).toBe(false);

      // Default: off
      clearModelContext();
      stop();
      stop = scanDeclarativeTools({ bridge, root: document });
      await bridge.callTool("draft", { q: "x" });
      expect(events).toEqual([]);
      stop();
      window.removeEventListener("toolactivated", onActivated);
      window.removeEventListener("toolcancel", onCancel);
      bridge.destroy();
    });
  });

  describe("native WebMCP", () => {
    it("B2. execute returns the raw value for tools with an outputSchema (wrapper only without one) and forwards debugging", async () => {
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

    it("B9. warns once when Chrome rejects an imperative tool that duplicates a declarative <form toolname>", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      document.body.innerHTML = `<form toolname="dup_tool" tooldescription="d"></form>`;
      const duplicate = Object.assign(new Error("Duplicate tool name"), { name: "InvalidStateError" });
      const onNativeError = vi.fn();
      setDocumentModelContext({ registerTool: () => Promise.reject(duplicate) });
      const bridge = createAgentBridge({ exposeGlobal: false, onNativeError });
      bridge.registerTool({ name: "dup_tool", description: "d", handler: () => 1 });
      bridge.registerTool({ name: "dup_tool", description: "d2", handler: () => 2 });
      bridge.registerTool({ name: "other_tool", description: "d", handler: () => 1 });
      await flush();
      const dupWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("dup_tool"));
      expect(dupWarnings).toHaveLength(1);
      expect(warn.mock.calls.some((c) => String(c[0]).includes("other_tool"))).toBe(false);
      expect(onNativeError).toHaveBeenCalledTimes(3);
      bridge.destroy();
    });

    it("F5. useAgentAction({ declarative: \"auto\" }) drops toolname/tooldescription only when native registerTool exists", async () => {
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

    it("F5b. declarative \"auto\" after SSR hydration drops the attributes and registers the native tool only after that", async () => {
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
      const names = (registerTool.mock.calls as unknown as Array<[{ name: string }]>).map((c) => c[0].name);
      expect(names.filter((n) => n === "ssr_form").length).toBe(1);
      expect(attrsAtRegistration).toEqual([false]);
      await act(async () => root!.unmount());
      bridge.destroy();
    });
  });

  describe("MCP export & CLI", () => {
    function fakePage(
      tools: unknown[],
      call: (name: string, args: unknown) => Promise<unknown> | unknown
    ): PlaywrightPageLike {
      return {
        evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
          const prev = window.__DOM2MCP__;
          window.__DOM2MCP__ = {
            version: "test",
            listTools: () => tools as never,
            callTool: (async (name: string, args: unknown) => call(name, args)) as never,
            getContext: () => ({}),
            listResources: () => [],
            readResource: () => null,
            whenReady: async () => undefined,
            detectWebMcpSupport: () => ({}) as never
          };
          try {
            return await fn(arg);
          } finally {
            window.__DOM2MCP__ = prev;
          }
        }
      } as PlaywrightPageLike;
    }

    const baseTool = {
      inputSchema: { type: "object", properties: {} },
      confirm: "never",
      destructive: false,
      readOnlyHint: true,
      consequentialHint: false
    };

    it("B4. exportTools('mcp') drops non-object outputSchemas", () => {
      const bridge = createAgentBridge({ exposeGlobal: false });
      bridge.registerTool({ name: "s", description: "s", outputSchema: { type: "string" }, handler: () => "x" });
      bridge.registerTool({ name: "o", description: "o", outputSchema: { type: "object" }, handler: () => ({}) });
      const [o, str] = [...bridge.exportTools("mcp")].sort((a, b) => a.name.localeCompare(b.name));
      expect(o).toHaveProperty("outputSchema", { type: "object" });
      expect(str).not.toHaveProperty("outputSchema");
      bridge.destroy();
    });

    it("B3/F4. returns isError for outputSchema mismatches, sends instructions, and sorts tools/list", async () => {
      const tools = [
        { ...baseTool, name: "zeta", description: "z", outputSchema: { type: "object" } },
        { ...baseTool, name: "alpha", description: "a" }
      ];
      const page = fakePage(tools, (name) =>
        name === "zeta"
          ? { ok: true, data: [1, 2], auditId: "a", durationMs: 1 }
          : { ok: true, data: "plain", auditId: "a", durationMs: 1 }
      );
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, { page });
      expect((init?.result as { instructions: string }).instructions).toMatch(/dom2mcp_get_context/);

      const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { page });
      expect((list?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
        "alpha",
        "dom2mcp_get_context",
        "zeta"
      ]);

      const bad = await handleMcpMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "zeta", arguments: {} } },
        { page }
      );
      expect(bad?.result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("[OUTPUT_SCHEMA_MISMATCH]") }]
      });
      expect(bad?.result).not.toHaveProperty("structuredContent");
      expect(stderr).toHaveBeenCalled();

      const ok = await handleMcpMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "alpha", arguments: {} } },
        { page }
      );
      expect(ok?.result).toMatchObject({ isError: false, content: [{ text: "plain" }] });
    });

    it("B5. answers ping while a tools/call is pending, serializes calls, and honors notifications/cancelled", async () => {
      const started: string[] = [];
      const releases = new Map<string, () => void>();
      const tools = [
        { ...baseTool, name: "slow", description: "slow" },
        { ...baseTool, name: "queued", description: "queued" },
        { ...baseTool, name: "third", description: "third" }
      ];
      let concurrent = 0;
      let maxConcurrent = 0;
      const page = fakePage(tools, async (name) => {
        started.push(name);
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise<void>((resolve) => releases.set(name, resolve));
        concurrent -= 1;
        return { ok: true, data: { name }, auditId: "a", durationMs: 1 };
      });
      const server = createDom2McpServer({ page });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const lines: Array<{ id: unknown; result?: Record<string, unknown> }> = [];
      stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          lines.push(JSON.parse(line) as { id: unknown; result?: Record<string, unknown> });
        }
      });
      server.startStdio(stdin, stdout);
      const send = (msg: unknown) => stdin.write(`${JSON.stringify(msg)}\n`);

      send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "queued", arguments: {} } });
      send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "third", arguments: {} } });
      send({ jsonrpc: "2.0", id: "p", method: "ping" });
      send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
      await flush();
      await flush();

      expect(lines.map((l) => l.id)).toEqual(["p"]); // ping answered while "slow" is pending
      expect(started).toEqual(["slow"]);

      // Cancel the running call: its response is dropped
      send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
      await flush();
      releases.get("slow")!();
      await flush();
      await flush();
      expect(started).toEqual(["slow", "third"]); // cancelled queued call never executed
      releases.get("third")!();
      await flush();
      await flush();

      expect(lines.map((l) => l.id)).toEqual(["p", 3]);
      expect(lines[1]!.result).toMatchObject({ structuredContent: { name: "third" } });
      expect(maxConcurrent).toBe(1);
      stdin.end();
      await server.close();
    });
  });
});
