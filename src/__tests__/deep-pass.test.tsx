import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { handleMcpMessage } from "../cli";
import {
  createAgentBridge,
  createVercelAITools,
  sanitizeAgentOutput,
  scanDeclarativeTools,
  type JsonSchemaObject,
  type NativeErrorDetails,
  type NativeModelContextTool
} from "../index";
import type { PlaywrightPageLike } from "../playwright";
import type { ReactNode } from "react";
import { AgentProvider, useAgentAction } from "../react";
import type { AgentBridge } from "../index";

const DIST = path.resolve(__dirname, "../../dist");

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

describe("v1.5.0 deep review pass", () => {
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  afterEach(() => {
    cleanup();
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  describe("sanitizer bypasses", () => {
    it("S1. strips invisible Unicode before HTML scrubbing so zero-width splits cannot reassemble payloads", () => {
      const out = sanitizeAgentOutput(
        '<a href="java\u200Bscript:alert(1)">x</a> <scr\u200Bipt>alert(1)</scr\u200Bipt> <img o\u200Bnerror="x" src="a.png"> [y](java\u200Bscript:alert(2))'
      ) as string;
      expect(out).not.toMatch(/javascript:/i);
      expect(out).not.toMatch(/<script/i);
      expect(out).not.toMatch(/onerror/i);
      expect(out).toContain('href="#blocked"');
      expect(out).toContain("[y](#blocked)");
    });

    it("S2. blocks entity-encoded script schemes in Markdown inline links and reference definitions", () => {
      expect(sanitizeAgentOutput("[x](javascript&colon;alert(1))")).toBe("[x](#blocked)");
      expect(sanitizeAgentOutput("[x](java&#115;cript:alert(1))")).toBe("[x](#blocked)");
      expect(sanitizeAgentOutput("[ref]: javascript:alert(1)")).toBe("[ref]: #blocked");
      expect(sanitizeAgentOutput("[ref]: <javascript:alert(1)>")).toBe("[ref]: #blocked");
      expect(sanitizeAgentOutput("  [ref]:\n  vbscript:msgbox(1)")).toBe("  [ref]:\n  #blocked");
    });

    it("S3. replaces the whole Markdown destination (balanced parentheses) without leaving a stray ')'", () => {
      expect(sanitizeAgentOutput("[x](javascript:alert(1))")).toBe("[x](#blocked)");
      expect(sanitizeAgentOutput('![i](javascript:alert(1) "t")')).toBe('![i](#blocked "t")');
    });

    it("S4. leaves safe Markdown links untouched", () => {
      const safe =
        "see [docs](https://example.com/a_(b)) and [ok]: https://x.y and ![img](data:image/png;base64,AAA)";
      expect(sanitizeAgentOutput(safe)).toBe(safe);
    });
  });

  describe("WebMCP alignment", () => {
    it("W1. forwards the Chrome 153+ execute(input, { signal }) signal so agent cancellation aborts the handler", async () => {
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

    it("W2. forwards untrustedContentHint to native WebMCP annotations and MCP exports", () => {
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

    it("W3. reports native registerTool rejections through onNativeError instead of swallowing them", async () => {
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

    it("W4. a throwing onNativeError callback never breaks registration", () => {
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

  describe("Vercel AI SDK adapter", () => {
    it("V1. wraps inputSchema with the injected jsonSchema() helper (AI SDK v5+ rejects raw JSON Schema)", async () => {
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

  describe("React", () => {
    it("R1. a form control named __proto__ cannot replace the prototype of extracted form args", async () => {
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

  describe("declarative forms", () => {
    it("D1. submits plain HTML forms with requestSubmit() (real submit path) and decorates the real event", async () => {
      document.body.innerHTML = `
        <form toolname="newsletter" tooldescription="Subscribe" toolautosubmit action="/subscribe">
          <input name="email" type="email" />
          <button type="submit" id="go">Go</button>
        </form>`;
      const form = document.querySelector("form")!;
      const seen: Array<{ agentInvoked?: boolean; submitter?: unknown }> = [];
      form.addEventListener("submit", (event) => {
        seen.push({
          agentInvoked: (event as Event & { agentInvoked?: boolean }).agentInvoked,
          submitter: (event as SubmitEvent).submitter
        });
        event.preventDefault();
      });
      const requestSubmit = vi.spyOn(form, "requestSubmit");

      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      const result = await bridge.callTool("newsletter", { email: "a@b.co" });

      expect(requestSubmit).toHaveBeenCalledWith(document.getElementById("go"));
      expect(seen).toEqual([{ agentInvoked: true, submitter: document.getElementById("go") }]);
      expect(result).toMatchObject({
        ok: true,
        data: { submitted: true, defaultPrevented: true, values: { email: "a@b.co" } }
      });
      stop();
      bridge.destroy();
      document.body.innerHTML = "";
    });

    it("D2. reports validation_failed when constraint validation blocks the submit", async () => {
      document.body.innerHTML = `
        <form toolname="signup" tooldescription="Sign up" toolautosubmit>
          <input name="name" />
          <input name="code" pattern="[0-9]{4}" />
          <button type="submit">Go</button>
        </form>`;
      const onSubmit = vi.fn((e: Event) => e.preventDefault());
      document.querySelector("form")!.addEventListener("submit", onSubmit);
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });

      // The derived schema enforces the pattern, so bypass it by leaving the field
      // invalid through a value the browser rejects but the schema never sees.
      const input = document.querySelector<HTMLInputElement>('input[name="code"]')!;
      input.setCustomValidity("server says no");
      const result = await bridge.callTool("signup", { name: "Ada" });

      expect(onSubmit).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: true,
        data: { submitted: false, reason: "validation_failed", values: { name: "Ada" } }
      });
      stop();
      bridge.destroy();
      document.body.innerHTML = "";
    });
  });

  describe("MCP CLI", () => {
    function fakePage(tools: unknown[], callResult: unknown): PlaywrightPageLike {
      return {
        evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
          const prev = window.__DOM2MCP__;
          window.__DOM2MCP__ = {
            version: "test",
            listTools: () => tools as never,
            callTool: async () => callResult as never,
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

    it("C1. advertises MCP 2025-11-25, object outputSchema, extra annotations, and returns structuredContent", async () => {
      const tools = [
        {
          name: "get_order",
          title: "Get order",
          description: "Reads an order",
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "object", properties: { id: { type: "string" } } },
          confirm: "never",
          destructive: false,
          readOnlyHint: true,
          consequentialHint: false,
          idempotentHint: true
        },
        {
          name: "list_ids",
          description: "Lists ids",
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "array" },
          confirm: "never",
          destructive: false,
          readOnlyHint: true,
          consequentialHint: false
        }
      ];
      const page = fakePage(tools, { ok: true, data: { id: "o1" }, auditId: "a", durationMs: 1 });

      const init = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
        { page }
      );
      expect((init?.result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");

      const list = await handleMcpMessage(
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { page }
      );
      const listed = (list?.result as { tools: Array<Record<string, unknown>> }).tools.filter(
        (t) => t.name !== "dom2mcp_get_context"
      );
      expect(listed[0]).toMatchObject({
        name: "get_order",
        title: "Get order",
        outputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      });
      expect(listed[1]).not.toHaveProperty("outputSchema");

      const call = await handleMcpMessage(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_order", arguments: {} } },
        { page }
      );
      expect(call?.result).toMatchObject({
        isError: false,
        structuredContent: { id: "o1" }
      });

      const stringPage = fakePage(tools, { ok: true, data: "plain", auditId: "a", durationMs: 1 });
      const call2 = await handleMcpMessage(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_ids", arguments: {} } },
        { page: stringPage }
      );
      expect(call2?.result).not.toHaveProperty("structuredContent");
    });
  });

  describe("packaging", () => {
    it.skipIf(!fs.existsSync(path.join(DIST, "react.cjs")))(
      "P1. CJS dom2mcp and dom2mcp/react share one core module (single default bridge)",
      () => {
        const reactCjs = fs.readFileSync(path.join(DIST, "react.cjs"), "utf8");
        const indexCjs = fs.readFileSync(path.join(DIST, "index.cjs"), "utf8");
        expect(reactCjs).not.toMatch(/class AgentBridge\b/);
        expect(indexCjs).not.toMatch(/class AgentBridge\b/);
        const chunkOf = (src: string) => /require\(['"](\.\/chunk-[\w-]+\.cjs)['"]\)/.exec(src)?.[1];
        expect(chunkOf(reactCjs)).toBeDefined();
        expect(chunkOf(reactCjs)).toBe(chunkOf(indexCjs));

        const req = createRequire(path.join(DIST, "index.cjs"));
        const core = req("./index.cjs") as { getDefaultBridge: () => unknown };
        const chunk = req(chunkOf(reactCjs)!) as Record<string, unknown>;
        const sharedGetDefault = Object.values(chunk).find(
          (v) => v === core.getDefaultBridge
        );
        expect(sharedGetDefault).toBe(core.getDefaultBridge);
        expect(reactCjs.startsWith('"use client";')).toBe(true);
      }
    );
  });
});

function AgentProviderWrapper({
  bridge,
  children
}: {
  bridge: AgentBridge;
  children: ReactNode;
}) {
  return <AgentProvider bridge={bridge}>{children}</AgentProvider>;
}
