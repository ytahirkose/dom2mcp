import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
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
});
