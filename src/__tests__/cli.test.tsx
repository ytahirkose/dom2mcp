import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { runInThisContext } from "node:vm";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDom2McpServer,
  handleMcpMessage,
  isDirectExecution,
  parseCliArgs,
  runCli
} from "../cli";
import { CdpClient } from "../cli/browser/cdp-client";
import { PageError } from "../cli/browser/errors";
import { findBrowserExecutable } from "../cli/browser/executable";
import type { GuardedPage } from "../cli/browser/guarded-page";
import { createGuardedPage, MAX_PAGE_RESULT_LENGTH } from "../cli/browser/guarded-page";
import { browserArgs, startupError } from "../cli/browser/launch";
import { checkLoadedPage } from "../cli/browser/navigation";
import { allowedOriginKeys } from "../cli/browser/origin";
import { waitForDom2McpBridge } from "../cli/browser/page-bridge";
import { connectViaPlaywright } from "../cli/browser/playwright";
import { createProfileDir, removeStaleProfiles } from "../cli/browser/profile";
import { resolveCallTimeoutMs } from "../cli/config";
import { warn } from "../cli/text";
import { createAgentBridge } from "../index";
import type { PlaywrightPageLike } from "../playwright";
import { listPageResources, readPageResource } from "../playwright";

describe("MCP protocol", () => {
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

  it("advertises MCP 2025-11-25, object outputSchema, extra annotations, and returns structuredContent", async () => {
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

    const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { page });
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
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_order", arguments: {} }
      },
      { page }
    );
    expect(call?.result).toMatchObject({
      isError: false,
      structuredContent: { id: "o1" }
    });

    const stringPage = fakePage(tools, { ok: true, data: "plain", auditId: "a", durationMs: 1 });
    const call2 = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_ids", arguments: {} }
      },
      { page: stringPage }
    );
    expect(call2?.result).not.toHaveProperty("structuredContent");
  });
});

describe("commands and JSON-RPC", () => {
  const PKG_VERSION = (
    JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      version: string;
    }
  ).version;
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

  it("handleMcpMessage & createDom2McpServer expose dynamic DOM tools, dom2mcp_get_context, and forward tools/call via mcp-cli", async () => {
    const bridge = createAgentBridge();
    bridge.setContext("cart", { itemCount: 1, totalUsd: 149 }, "Current cart");
    bridge.registerTool({
      name: "add_to_cart",
      description: "Add SKU to cart",
      inputSchema: {
        type: "object",
        required: ["sku"],
        properties: { sku: { type: "string" } }
      },
      handler: ({ sku }) => ({ added: sku, ok: true })
    });

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg)
    };

    const closeSpy = vi.fn(async () => undefined);
    const connectSpy = vi.fn(async () => ({
      page: mockPage,
      close: closeSpy
    }));

    const init = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    expect(init?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: {
        tools: { listChanged: false },
        resources: {}
      },
      serverInfo: { name: "dom2mcp", version: PKG_VERSION }
    });

    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      })
    ).toBeNull();

    // Stateful server lazily connects on first tools/list and reuses session on tools/call
    const server = createDom2McpServer({
      url: "http://localhost:3000",
      connectPage: connectSpy
    });

    const listRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const listedTools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(listedTools.map((t) => t.name)).toContain("add_to_cart");
    expect(listedTools.map((t) => t.name)).toContain("dom2mcp_get_context");

    const ctxCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "dom2mcp_get_context", arguments: {} }
    });
    expect((ctxCall?.result as { isError: boolean }).isError).toBe(false);
    expect((ctxCall?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain(
      "itemCount"
    );

    const toolCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "add_to_cart", arguments: { sku: "kb_75" } }
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect((toolCall?.result as { isError: boolean }).isError).toBe(false);
    expect((toolCall?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain(
      "kb_75"
    );
    expect(bridge.getAuditLog().at(-1)?.source).toBe("mcp-cli");

    const errCall = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "missing_tool", arguments: {} }
    });
    expect(errCall?.error).toEqual({ code: -32602, message: "Unknown tool: missing_tool" });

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

  it("runCli and parseCliArgs handle --version, --help, list, call, and validation errors offline", async () => {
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
      url: "http://localhost:3000/"
    });
    expect(parseCliArgs(["call", "http://localhost:3000", "foo", "{bad"])).toMatchObject({
      ok: false
    });

    const bridge = createAgentBridge();
    bridge.setContext("userRole", "admin");
    bridge.registerTool({
      name: "echo_msg",
      description: "Echo message",
      inputSchema: {
        type: "object",
        required: ["text"],
        properties: { text: { type: "string" } }
      },
      handler: ({ text }) => ({ echoed: text })
    });

    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg)
    };

    const listHuman = await runCli(["list", "http://localhost:3000"], {
      page: mockPage
    });
    expect(listHuman.exitCode).toBe(0);
    expect(listHuman.output).toContain("echo_msg");
    expect(listHuman.output).toContain("userRole");

    const listJson = await runCli(["list", "localhost:3000", "--json"], {
      page: mockPage
    });
    expect(listJson.exitCode).toBe(0);
    const parsedList = JSON.parse(listJson.output) as {
      tools: Array<{ name: string }>;
      context: Record<string, { value: string }>;
    };
    expect(parsedList.tools.some((t) => t.name === "echo_msg")).toBe(true);
    expect(parsedList.context.userRole?.value).toBe("admin");

    const callOk = await runCli(["call", "http://localhost:3000", "echo_msg", '{"text":"hello"}'], {
      page: mockPage
    });
    expect(callOk.exitCode).toBe(0);
    expect(JSON.parse(callOk.output)).toMatchObject({
      ok: true,
      data: { echoed: "hello" }
    });
    expect(bridge.getAuditLog().at(-1)?.source).toBe("mcp-cli");

    const callFail = await runCli(["call", "http://localhost:3000", "nonexistent"], {
      page: mockPage
    });
    expect(callFail.exitCode).toBe(1);
    expect(JSON.parse(callFail.output)).toMatchObject({
      ok: false,
      code: "TOOL_NOT_FOUND"
    });

    bridge.destroy();
  });

  it("detects symlink execution via fs.realpathSync", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dom2mcp-symlink-"));
    try {
      const cliTarget = path.join(tmpDir, "cli.js");
      const symlinkPath = path.join(tmpDir, "dom2mcp");
      fs.writeFileSync(cliTarget, "");
      fs.symlinkSync(cliTarget, symlinkPath);

      const moduleUrl = pathToFileURL(cliTarget).href;
      expect(isDirectExecution(symlinkPath, moduleUrl)).toBe(true);
      expect(isDirectExecution("/nonexistent/vitest.mjs", moduleUrl)).toBe(false);
      // Another program whose file happens to have the same name.
      const other = path.join(tmpDir, "other", "cli.js");
      fs.mkdirSync(path.dirname(other));
      fs.writeFileSync(other, "");
      expect(isDirectExecution(other, moduleUrl)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Requires `npm run build` first (CI builds before testing). Reported as skipped
  // instead of silently passing when dist/ is missing.
  it.skipIf(!fs.existsSync(path.resolve(__dirname, "../../dist/cli.js")))(
    "executes built dist/cli.js via symlink for --version and stdio MCP",
    () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dom2mcp-bin-"));
      try {
        const distCli = path.resolve(__dirname, "../../dist/cli.js");
        const pkgVersion = (
          JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
            version: string;
          }
        ).version;
        const firstLine = fs.readFileSync(distCli, "utf8").split("\n")[0];
        expect(firstLine).toBe("#!/usr/bin/env node");

        const binLink = path.join(tmpDir, "dom2mcp-bin");
        fs.symlinkSync(distCli, binLink);

        const versionOut = execFileSync(process.execPath, [binLink, "--version"], {
          encoding: "utf8"
        });
        expect(versionOut.trim()).toBe(`dom2mcp v${pkgVersion}`);

        const stdioOut = execFileSync(process.execPath, [binLink, "mcp", "http://localhost:3000"], {
          input:
            '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
          encoding: "utf8"
        });
        const responses = stdioOut
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as { id: number; result?: { serverInfo?: { version: string } } }
          );
        expect(responses).toHaveLength(2);
        expect(responses[0]?.result?.serverInfo?.version).toBe(pkgVersion);
        expect(responses[1]?.id).toBe(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("handleMcpMessage handles JSON-RPC 2.0 ping, notifications/initialized, unknown method (-32601), missing tool name and unknown tool (-32602)", async () => {
    const bridge = createAgentBridge();
    const mockPage: PlaywrightPageLike = {
      evaluate: async <R, Arg = unknown>(
        fn: ((arg: Arg) => R | Promise<R>) | (() => R | Promise<R>),
        arg?: Arg
      ): Promise<R> => (fn as (a?: Arg) => R | Promise<R>)(arg)
    };
    const closeSpy = vi.fn(async () => undefined);
    const connectSpy = vi.fn(async () => ({
      page: mockPage,
      close: closeSpy
    }));

    // ping healthcheck returns empty object {} without opening a browser page
    const pingRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 101, method: "ping" },
      { url: "http://localhost:3000", connectPage: connectSpy }
    );
    expect(pingRes).toEqual({ jsonrpc: "2.0", id: 101, result: {} });
    expect(connectSpy).not.toHaveBeenCalled();

    // notifications/initialized (and any notification without id) returns null
    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      })
    ).toBeNull();
    expect(
      await handleMcpMessage({
        jsonrpc: "2.0",
        id: null,
        method: "notifications/cancelled"
      })
    ).toBeNull();

    // Unknown JSON-RPC method returns -32601 Method not found
    const unknownMethodRes = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 102,
      method: "prompts/unknown"
    });
    expect(unknownMethodRes).toEqual({
      jsonrpc: "2.0",
      id: 102,
      error: {
        code: -32601,
        message: "Method not found: prompts/unknown"
      }
    });

    // tools/call with missing tool name returns -32602 Invalid params
    const missingNameRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: { arguments: {} }
      },
      { page: mockPage }
    );
    expect(missingNameRes).toEqual({
      jsonrpc: "2.0",
      id: 103,
      error: {
        code: -32602,
        message: "Missing required parameter: name"
      }
    });

    // Unknown tool call returns a protocol error and closes the temporary session
    const unknownToolRes = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: { name: "missing_tool_edge", arguments: {} }
      },
      { url: "http://localhost:3000", connectPage: connectSpy }
    );
    expect(unknownToolRes?.jsonrpc).toBe("2.0");
    expect(unknownToolRes?.id).toBe(104);
    expect(unknownToolRes?.error?.code).toBe(-32602);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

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

  it("MCP initialize echoes supported versions and answers unknown ones with the latest supported", async () => {
    const known = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" }
    });
    expect((known?.result as { protocolVersion: string }).protocolVersion).toBe("2024-11-05");
    const unknown = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" }
    });
    expect((unknown?.result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");
  });

  it("CLI parses --wait and forwards it to the page connector", async () => {
    expect(parseCliArgs(["list", "http://localhost:3000", "--wait", "2500"])).toMatchObject({
      ok: true,
      command: "list",
      waitMs: 2500
    });
    expect(parseCliArgs(["mcp", "--wait=100", "localhost:3000"])).toMatchObject({
      ok: true,
      command: "mcp",
      waitMs: 100
    });
    expect(parseCliArgs(["list", "http://localhost:3000", "--wait", "abc"])).toMatchObject({
      ok: false
    });

    const connectPage = vi.fn(async () => ({
      page: { evaluate: async () => [] } as unknown as PlaywrightPageLike,
      close: async () => undefined
    }));
    const res = await runCli(["list", "http://localhost:3000", "--wait", "42", "--json"], {
      connectPage
    });
    expect(res.exitCode).toBe(0);
    expect(connectPage).toHaveBeenCalledWith("http://localhost:3000/", { bridgeWaitMs: 42 });
  });

  it("stdio MCP server returns -32600 for malformed frames without stalling subsequent requests", async () => {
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
      .map(
        (line) =>
          JSON.parse(line) as { id: number | null; error?: { code: number }; result?: unknown }
      );
    expect(lines).toHaveLength(3);
    expect(lines[0]?.error?.code).toBe(-32600);
    expect(lines[1]?.id).toBe(7);
    expect(lines[1]?.error?.code).toBe(-32600);
    expect(lines[2]).toEqual({ jsonrpc: "2.0", id: 8, result: {} });
  });
});

describe("MCP resources", () => {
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

  it("exposes page contexts as sanitized MCP Resources (resources/list, resources/read, -32002)", async () => {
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
    const contents = (
      readRes?.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }
    ).contents;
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

describe("output schema mismatches", () => {
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  beforeEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("OUTPUT_SCHEMA_MISMATCH keeps the returned value and says not to retry; no extra page round-trip after tools/list", async () => {
    let evaluateCalls = 0;
    const tools = [
      {
        name: "objstr",
        description: "returns a string despite an object outputSchema",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object" },
        confirm: "never",
        destructive: false,
        readOnlyHint: false,
        consequentialHint: true
      },
      {
        name: "plain",
        description: "plain",
        inputSchema: { type: "object", properties: {} },
        confirm: "never",
        destructive: false,
        readOnlyHint: true,
        consequentialHint: false
      }
    ];
    const page = {
      evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        evaluateCalls += 1;
        const prev = window.__DOM2MCP__;
        window.__DOM2MCP__ = {
          version: "test",
          listTools: () => tools as never,
          callTool: (async (name: string) => ({
            ok: true,
            data: name === "objstr" ? "order #42 placed" : "plain text",
            auditId: "a",
            durationMs: 1
          })) as never,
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
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { page });
    evaluateCalls = 0;
    const plain = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "plain", arguments: {} } },
      { page }
    );
    expect(plain?.result).toMatchObject({ isError: false });
    expect(evaluateCalls).toBe(1); // only the call itself

    const bad = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "objstr", arguments: {} } },
      { page }
    );
    const text = (bad?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(bad?.result).toMatchObject({ isError: true });
    expect(text).toContain("[OUTPUT_SCHEMA_MISMATCH]");
    expect(text).toContain("order #42 placed");
    expect(text).toMatch(/do not retry/i);

    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "initialize" }, { page });
    expect((init?.result as { instructions: string }).instructions).toContain(
      "OUTPUT_SCHEMA_MISMATCH"
    );
  });
});

describe("stdio server", () => {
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

  it("returns isError for outputSchema mismatches, sends instructions, and sorts tools/list", async () => {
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

  it("answers ping while a tools/call is pending, serializes calls, and honors notifications/cancelled", async () => {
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

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "slow", arguments: {} }
    });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "queued", arguments: {} }
    });
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "third", arguments: {} }
    });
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

describe("CLI stdio framing", () => {
  function startServer(page: unknown = { evaluate: async () => [] }) {
    const server = createDom2McpServer({ page: page as PlaywrightPageLike });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    let pending = "";
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      let idx = pending.indexOf("\n");
      while (idx !== -1) {
        lines.push(JSON.parse(pending.slice(0, idx)) as Record<string, unknown>);
        pending = pending.slice(idx + 1);
        idx = pending.indexOf("\n");
      }
    });
    server.startStdio(stdin, stdout);
    return { stdin, lines };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("rejects an oversized message without buffering it and keeps serving", async () => {
    const { stdin, lines } = startServer();
    const chunk = "x".repeat(1024 * 1024);
    // 20 MiB without a newline: above the 16 MiB default limit.
    for (let i = 0; i < 20; i += 1) stdin.write(chunk);
    stdin.write("\n");
    stdin.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    await flush();
    expect(lines).toEqual([
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: expect.stringContaining("exceeds") }
      },
      { jsonrpc: "2.0", id: 2, result: {} }
    ]);
  });

  it("rejects ids that are not a string or number instead of echoing them", async () => {
    const calls: unknown[] = [];
    const { stdin, lines } = startServer({
      evaluate: async (_fn: unknown, arg: unknown) => {
        calls.push(arg);
        return { ok: true, data: "done" };
      }
    });
    stdin.write('{"jsonrpc":"2.0","id":{"a":1},"method":"ping"}\n');
    stdin.write('{"jsonrpc":"2.0","id":true,"method":"tools/call","params":{"name":"x"}}\n');
    stdin.write('{"jsonrpc":"2.0","id":[1],"method":"tools/list"}\n');
    await flush();
    expect(calls).toHaveLength(0);
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }
    ]);
  });

  it("measures DOM2MCP_MAX_MESSAGE_BYTES in UTF-8 bytes", async () => {
    vi.stubEnv("DOM2MCP_MAX_MESSAGE_BYTES", "100");
    try {
      const { stdin, lines } = startServer();
      const ping = (id: number, pad: string) =>
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { pad } })}\n`;
      stdin.write(ping(1, "x".repeat(40))); // 89 bytes
      stdin.write(ping(2, "\u00e9".repeat(40))); // 89 characters, 129 bytes
      stdin.write(ping(3, "x"));
      await flush();
      // The oversized line is answered synchronously, pings asynchronously.
      expect(lines.filter((l) => l.result).map((l) => l.id)).toEqual([1, 3]);
      const errors = lines.filter((l) => l.error);
      expect(errors).toHaveLength(1);
      expect((errors[0]!.error as { message: string }).message).toContain("100 bytes");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("CLI tool metadata", () => {
  it("cleans input/output schema strings and property names, strips more invisible characters, caps schema size", async () => {
    const hidden =
      "\u00AD\u061C\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFB\u{E0100}\u{E01EF}\u{E0041}\u202E";
    const tools = [
      {
        name: "a_tool",
        title: "a".repeat(254) + "😀b",
        description: `one\u2028two${hidden} 👩\u200D💻 ❤\uFE0F`,
        inputSchema: {
          type: "object",
          properties: {
            [`q${hidden}`]: {
              type: "string",
              title: `Query\u2029${hidden}`,
              description: `hidden${hidden}` + "Z".repeat(10_000),
              enum: [`x${hidden}`],
              pattern: "^[^\u00AD]+$"
            }
          },
          required: [`q${hidden}`]
        },
        outputSchema: { type: "object", description: `out${hidden}` }
      },
      {
        name: "big_tool",
        description: "x",
        inputSchema: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => [
              `p${i}`,
              { type: "string", description: "d".repeat(4000) }
            ])
          )
        }
      },
      {
        name: "deep_tool",
        description: "x",
        inputSchema: JSON.parse('{"items":'.repeat(40) + "{}" + "}".repeat(40))
      }
    ];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { page: { evaluate: async () => tools } as unknown as PlaywrightPageLike }
      );
      const listed = (res?.result as { tools: Array<Record<string, unknown>> }).tools;
      expect(listed.map((t) => t.name)).toEqual(["a_tool", "dom2mcp_get_context"]);
      const tool = listed[0]! as {
        title: string;
        description: string;
        inputSchema: { properties: Record<string, Record<string, unknown>>; required: string[] };
        outputSchema: { description: string };
      };
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(tool.title)).toBe(false);
      expect(tool.title).toBe("a".repeat(254) + "\u2026");
      expect(tool.description).toBe("one\ntwo 👩\u200D💻 ❤\uFE0F");
      expect(Object.keys(tool.inputSchema.properties)).toEqual(["q"]);
      expect(tool.inputSchema.required).toEqual(["q"]);
      const q = tool.inputSchema.properties.q!;
      expect(q.title).toBe("Query\n");
      expect((q.description as string).startsWith("hiddenZZZ")).toBe(true);
      expect(q.description).toHaveLength(4096);
      expect(q.enum).toEqual(["x"]);
      expect(q.pattern).toBe("^[^\u00AD]+$");
      expect(tool.outputSchema.description).toBe("out");
      expect(stderr).toHaveBeenCalledTimes(2);
    } finally {
      stderr.mockRestore();
    }
  });

  it("drops invalid tool names, strips hidden characters and caps titles/descriptions", async () => {
    const tools = [
      {
        name: "ok_tool",
        title: "Title\nwith \u202Ebidi\u202C and \u{E0041}\u{E0042}tags",
        description:
          "Use\u200B me\u2066 \u{E0049}\u{E0047}\nsafely 👩\u200D💻 ❤\uFE0F\u0007" +
          "d".repeat(5000),
        inputSchema: { type: "object" },
        readOnlyHint: true,
        destructive: false
      },
      { name: "bad name", description: "x", inputSchema: { type: "object" } },
      { name: "x".repeat(129), description: "x", inputSchema: { type: "object" } }
    ];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { page: { evaluate: async () => tools } as unknown as PlaywrightPageLike }
      );
      const listed = (
        res?.result as { tools: Array<{ name: string; title?: string; description: string }> }
      ).tools;
      expect(listed.map((t) => t.name)).toEqual(["dom2mcp_get_context", "ok_tool"]);
      const tool = listed[1]!;
      expect(tool.title).toBe("Title with bidi and tags");
      expect(tool.description.startsWith("Use me \nsafely 👩\u200D💻 ❤\uFE0Fddd")).toBe(true);
      expect(tool.description).toHaveLength(4096);
      expect(tool.description.endsWith("\u2026")).toBe(true);
      expect(stderr).toHaveBeenCalledTimes(2);
    } finally {
      stderr.mockRestore();
    }
  });
});

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC results have many shapes
type Loose = any;

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const MODERN_META = { [VERSION_KEY]: "2026-07-28", [CAPABILITIES_KEY]: {} };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A page whose bridge is `bridge`; functions run directly in jsdom. */
function pageWith(bridge: Record<string, unknown>): PlaywrightPageLike {
  return {
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      window.__DOM2MCP__ = { listTools: () => [], getContext: () => ({}), ...bridge } as never;
      return fn(arg);
    }
  } as PlaywrightPageLike;
}

function connectStdio(server: ReturnType<typeof createDom2McpServer>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages: Array<Record<string, Loose>> = [];
  stdout.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean))
      messages.push(JSON.parse(line));
  });
  server.startStdio(stdin, stdout);
  const send = (message: unknown) => stdin.write(`${JSON.stringify(message)}\n`);
  const call = (id: number, name: string) =>
    send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
  return { stdin, stdout, messages, send, call };
}

describe("CLI options", () => {
  it("parses --headed, --no-sandbox and repeated --allow-origin, and passes them on", async () => {
    const argv = [
      "list",
      "localhost:3000",
      "--headed",
      "--no-sandbox",
      "--allow-origin",
      "https://a.example",
      "--allow-origin=http://localhost:4000/"
    ];
    const options = {
      headed: true,
      noSandbox: true,
      allowedOrigins: ["https://a.example", "http://localhost:4000"]
    };
    expect(parseCliArgs(argv)).toMatchObject({ ok: true, ...options });
    const connectPage = vi.fn(async () => ({ page: pageWith({}), close: async () => undefined }));
    await runCli(argv, { connectPage });
    expect(connectPage).toHaveBeenCalledWith(
      "http://localhost:3000/",
      expect.objectContaining(options)
    );
  });

  it("rejects an --allow-origin that is not an origin, and limits --wait to a valid timer", () => {
    for (const value of ["https://a.example/path", "file:///tmp", "nonsense"]) {
      expect(parseCliArgs(["mcp", "localhost:3000", "--allow-origin", value]).ok).toBe(false);
    }
    expect(parseCliArgs(["mcp", "localhost:3000", "--wait", "3000000000"])).toMatchObject({
      waitMs: 2 ** 31 - 1
    });
  });

  it("uses the default for a call timeout of 0, limits a huge one, and reports a missing browser", () => {
    try {
      vi.stubEnv("DOM2MCP_CDP_TIMEOUT_MS", "0");
      expect(resolveCallTimeoutMs()).toBe(120_000);
      vi.stubEnv("DOM2MCP_CDP_TIMEOUT_MS", "3000000000");
      expect(resolveCallTimeoutMs()).toBe(2 ** 31 - 1);
      vi.stubEnv("DOM2MCP_BROWSER_PATH", "/nope/chrome");
      expect(() => findBrowserExecutable()).toThrow("DOM2MCP_BROWSER_PATH does not exist");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not let page text send terminal escapes or forge lines", async () => {
    const tool = { name: "x", description: "\x1b[2J\x9b1m\u202Eab\nforged line" };
    const page = pageWith({ listTools: () => [null, tool] });
    const human = await runCli(["list", "localhost:3000"], { page });
    expect(human.output).toContain("- x (confirm=undefined): [2J1mab forged line\n");
    const json = await runCli(["list", "localhost:3000", "--json"], { page });
    expect(json.output).not.toMatch(/[\x1b\x9b\u202E]/);
    expect(JSON.parse(json.output).tools[1]).toEqual(tool);
  });
});

describe("guarded page", () => {
  afterEach(() => {
    delete window.__DOM2MCP__;
    vi.unstubAllEnvs();
  });

  /** Evaluates the real wrapper expression in jsdom. */
  function setup(
    options: {
      origins?: string[];
      evaluate?: (expression: string) => Promise<unknown>;
      ready?: boolean;
    } = {}
  ) {
    const kill = vi.fn();
    const evaluate =
      options.evaluate ?? (async (expression: string) => runInThisContext(expression));
    const waitUntilReady = vi.fn(async (_page: GuardedPage) => {
      ready = true;
    });
    let ready = options.ready ?? true;
    const page = createGuardedPage(
      {
        // The flag of the real page cannot be removed again, so it is simulated here.
        evaluate: (expression) =>
          evaluate(expression.replace("window.__dom2mcpCliReady", String(ready))),
        kill,
        isClosed: () => false
      },
      options.origins ?? allowedOriginKeys(window.location.href),
      waitUntilReady
    );
    return { page, kill, waitUntilReady };
  }

  it("passes arguments and results unchanged", async () => {
    const { page } = setup();
    const value = JSON.parse('{"__proto__":{"a":1},"t":"\\u2028\\"x"}');
    expect(JSON.stringify(await page.evaluate((v: unknown) => v, value))).toBe(
      JSON.stringify(value)
    );
    expect(await page.evaluate(() => undefined)).toBeUndefined();
  });

  it("runs nothing on another origin, and names the flag that would allow it", async () => {
    const { page } = setup({ origins: ["https://app.example"] });
    (window as Loose).ran = 0;
    const error = await page.evaluate(() => (window as Loose).ran++).catch((e) => e);
    expect(error).toMatchObject({ code: "ORIGIN_NOT_ALLOWED", mayHaveRun: false });
    expect(error.message).toContain("--allow-origin http://localhost");
    expect((window as Loose).ran).toBe(0);
  });

  it("waits for the bridge of a new document and then runs the function once", async () => {
    const { page, waitUntilReady } = setup({ ready: false });
    (window as Loose).ran = 0;
    await page.evaluate(() => (window as Loose).ran++);
    expect((window as Loose).ran).toBe(1);
    expect(waitUntilReady).toHaveBeenCalledTimes(1);
  });

  it("limits the size of results", async () => {
    const { page } = setup();
    await expect(
      page.evaluate((n: number) => "x".repeat(n), MAX_PAGE_RESULT_LENGTH + 1)
    ).rejects.toMatchObject({ code: "RESULT_TOO_LARGE", mayHaveRun: true });
  });

  it("reports a navigation, and replaces a page that no longer answers", async () => {
    const navigated = setup({
      evaluate: async () => {
        throw new Error("Inspected target navigated or closed");
      }
    });
    await expect(navigated.page.evaluate(() => 1)).rejects.toMatchObject({
      code: "PAGE_NAVIGATED",
      mayHaveRun: true
    });

    vi.stubEnv("DOM2MCP_CDP_TIMEOUT_MS", "20");
    const slowTool = setup({
      evaluate: (expression) => (expression === "1" ? Promise.resolve(1) : new Promise(() => {}))
    });
    await expect(slowTool.page.evaluate(() => 1)).rejects.toMatchObject({ code: "PAGE_TIMEOUT" });
    expect(slowTool.kill).not.toHaveBeenCalled();
    const blocked = setup({ evaluate: () => new Promise(() => {}) });
    await expect(blocked.page.evaluate(() => 1)).rejects.toMatchObject({ code: "PAGE_TIMEOUT" });
    expect(blocked.kill).toHaveBeenCalled();
  });

  it("finds the bridge without waiting for the load event", async () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
    window.__DOM2MCP__ = { listTools: () => [], whenReady: async () => undefined } as never;
    const started = Date.now();
    expect(await waitForDom2McpBridge(setup().page, "http://localhost/", 500)).toBe(true);
    expect(Date.now() - started).toBeLessThan(400);
    vi.restoreAllMocks();
  });
});

describe("browser start and connection", () => {
  it("uses the debugging pipe and keeps the sandbox unless told otherwise", () => {
    const args = browserArgs("/tmp/p", {});
    expect(args).toContain("--remote-debugging-pipe");
    expect(args).toContain("--headless=new");
    expect(args.join()).not.toMatch(/no-sandbox|remote-debugging-port/);
    const headed = browserArgs("/tmp/p", { headed: true, noSandbox: true });
    expect(headed).toContain("--no-sandbox");
    expect(headed).not.toContain("--headless=new");
    expect(startupError("chrome", "exited with 1", "FATAL: No usable sandbox!").message).toMatch(
      /start dom2mcp with --no-sandbox/
    );
  });

  it("removes profiles of dead processes only", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dom2mcp-test-"));
    try {
      const own = path.basename(createProfileDir(tmp));
      fs.mkdirSync(path.join(tmp, "dom2mcp-cdp-2147483646-abc"));
      fs.mkdirSync(path.join(tmp, "other"));
      removeStaleProfiles(tmp);
      expect(fs.readdirSync(tmp).sort()).toEqual([own, "other"].sort());
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads split CDP messages and rejects commands once the browser is gone", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new CdpClient(input, output);
    const answered = client.send<{ text: string }>("A");
    const reply = Buffer.from(`${JSON.stringify({ id: 1, result: { text: "ğ😀" } })}\0`);
    for (const byte of reply) output.write(Buffer.from([byte]));
    expect(await answered).toEqual({ text: "ğ😀" });

    const pending = client.send("B");
    output.end();
    await expect(pending).rejects.toThrow("closed");
    await expect(client.send("C")).rejects.toThrow("closed");
    expect(client.isClosed).toBe(true);
  });

  it("fails on an HTTP error only when there is no bridge", () => {
    expect(() => checkLoadedPage("http://x/", 500, false)).toThrow("HTTP 500");
    expect(() => checkLoadedPage("http://x/", 404, true)).not.toThrow();
    expect(() => checkLoadedPage("http://x/", 200, false)).not.toThrow();
  });

  it("never prints the password of a URL", async () => {
    const url = "http://bob:p%40ss@localhost:3000/a?next=x@y";
    const shown = "http://localhost:3000/a?next=x@y";
    const page = pageWith({ listTools: () => [] });
    expect((await runCli(["list", url], { page })).output).toContain(shown);
    expect(JSON.parse((await runCli(["list", url, "--json"], { page })).output).url).toBe(shown);
    const connectPage = async (target: string) => {
      throw new Error(`page.goto: net::ERR_FAILED at ${target}`);
    };
    expect((await runCli(["list", url], { connectPage })).output).toContain(`at ${shown}`);
    const response = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { url, connectPage }
    );
    expect(JSON.stringify(response)).toContain(`at ${shown}`);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    warn(`not found on ${url}`);
    expect(stderr).toHaveBeenCalledWith(`[dom2mcp] not found on ${shown}\n`);
    stderr.mockRestore();
  });

  it("closes the Playwright browser and keeps its error when the page cannot be opened", async () => {
    const close = vi.fn(async () => undefined);
    const newPage = vi.fn(async () => ({
      goto: async () => {
        throw new Error("net::ERR_CONNECTION_REFUSED");
      },
      evaluate: async () => undefined,
      on: () => undefined,
      isClosed: () => false
    }));
    await expect(connectViaPlaywright({ newPage, close }, "http://x/", {})).rejects.toThrow(
      "ERR_CONNECTION_REFUSED"
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(newPage).toHaveBeenCalledWith(expect.objectContaining({ acceptDownloads: false }));
  });
});

describe("page session of the server", () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
  });

  it("opens a new page after the browser is gone, without repeating the failed call", async () => {
    let calls = 0;
    let closed = false;
    const lost = pageWith({});
    const connectPage = vi
      .fn()
      .mockResolvedValueOnce({
        page: {
          evaluate: async (fn: () => unknown, arg?: unknown) => {
            if (!arg) return lost.evaluate(fn);
            calls += 1;
            closed = true;
            throw new PageError("BROWSER_CLOSED", "The browser page was closed.", true);
          }
        },
        close: async () => undefined,
        isClosed: () => closed
      })
      .mockResolvedValue({
        page: pageWith({ callTool: async () => ({ ok: true, data: { n: ++calls } }) }),
        close: async () => undefined
      });
    const server = createDom2McpServer({ url: "http://localhost/", connectPage });
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pay" } };
    const failed = (await server.handleMessage(request))?.result as Loose;
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/BROWSER_CLOSED.*may have run.*do not retry/s);
    expect(calls).toBe(1);
    const next = (await server.handleMessage(request))?.result as Loose;
    expect(next.structuredContent).toEqual({ n: 2 });
    expect(connectPage).toHaveBeenCalledTimes(2);
  });

  it("drops queued calls and closes the page soon after stdin ends", async () => {
    const started: string[] = [];
    const close = vi.fn(async () => undefined);
    const page = pageWith({
      callTool: (name: string) => {
        started.push(name);
        return new Promise(() => {});
      }
    });
    const server = createDom2McpServer({
      url: "http://localhost/",
      connectPage: async () => ({ page, close })
    });
    const { stdin, call, messages } = connectStdio(server);
    call(1, "hang");
    call(2, "delete_all");
    await wait(20);
    stdin.end();
    await wait(1_700);
    expect(started).toEqual(["hang"]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([]);
  });

  it("closes the page when the client closes stdout", async () => {
    const close = vi.fn(async () => undefined);
    const server = createDom2McpServer({
      url: "http://localhost/",
      connectPage: async () => ({ page: pageWith({}), close })
    });
    const { stdout, send } = connectStdio(server);
    send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    await wait(20);
    stdout.destroy(new Error("write EPIPE"));
    await wait(20);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("aborts a cancelled call in the page and goes on with the next one", async () => {
    delete window.__DOM2MCP__;
    const bridge = createAgentBridge({ defaultConfirm: "never" });
    let aborted = false;
    bridge.registerTool({
      name: "slow",
      description: "slow",
      handler: (_args, ctx) =>
        new Promise((_, reject) => {
          ctx.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("stopped"));
          });
        })
    });
    bridge.registerTool({ name: "next", description: "next", handler: () => ({ done: true }) });
    const page = { evaluate: async (fn: Loose, arg: Loose) => fn(arg) } as PlaywrightPageLike;
    const { messages, send, call } = connectStdio(createDom2McpServer({ page }));
    call(1, "slow");
    call(2, "next");
    await wait(20);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await wait(50);
    expect(aborted).toBe(true);
    expect(messages.map((m) => m.id)).toEqual([2]);
    bridge.destroy();
  });

  it("answers a JSON-RPC batch with one array", async () => {
    const page = pageWith({ callTool: async () => ({ ok: true, data: { done: true } }) });
    const { messages, send } = connectStdio(createDom2McpServer({ page }));
    send([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } },
      7
    ]);
    send([]);
    await wait(30);
    const batch = messages.find(Array.isArray) as unknown as Array<Record<string, Loose>>;
    expect(batch.map((m) => m.id ?? m.error.code).sort()).toEqual([-32600, 1, 2]);
    expect(messages.filter((m) => !Array.isArray(m))).toMatchObject([{ error: { code: -32600 } }]);
  });
});

describe("MCP 2026-07-28", () => {
  afterEach(() => {
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
  });
  const ask = async (method: string, params: object, page = pageWith({})) =>
    (await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method, params: params as Record<string, unknown> },
      { page }
    )) as Loose;

  it("answers server/discover and marks results as complete and not cacheable", async () => {
    const { result } = await ask("server/discover", { _meta: MODERN_META });
    expect(result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {}, resources: {} },
      ttlMs: 0,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "dom2mcp" } }
    });
    for (const method of ["tools/list", "resources/list", "resources/templates/list"]) {
      expect((await ask(method, { _meta: MODERN_META })).result).toMatchObject({
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private"
      });
    }
    expect((await ask("tools/list", {})).result).not.toHaveProperty("resultType");
  });

  it("rejects unsupported versions, incomplete _meta and removed methods", async () => {
    const other = { _meta: { ...MODERN_META, [VERSION_KEY]: "2099-01-01" } };
    expect((await ask("tools/list", other)).error).toMatchObject({
      code: -32022,
      data: { requested: "2099-01-01", supported: expect.arrayContaining(["2026-07-28"]) }
    });
    expect((await ask("server/discover", {})).error.code).toBe(-32602);
    const noCapabilities = { _meta: { [VERSION_KEY]: "2026-07-28" } };
    expect((await ask("tools/list", noCapabilities)).error.code).toBe(-32602);
    expect((await ask("ping", { _meta: MODERN_META })).error.code).toBe(-32601);
  });

  it("uses -32602 for a missing resource, and allows output schemas that are not objects", async () => {
    const uri = "dom2mcp://context/none";
    const page = pageWith({
      readResource: () => null,
      listTools: () => [
        {
          name: "ids",
          description: "d",
          outputSchema: { type: "array", items: { type: "number" } }
        }
      ],
      callTool: async () => ({ ok: true, data: [1, 2] })
    });
    expect((await ask("resources/read", { uri, _meta: MODERN_META }, page)).error.code).toBe(
      -32602
    );
    expect((await ask("resources/read", { uri }, page)).error.code).toBe(-32002);

    const modern = await ask("tools/call", { name: "ids", _meta: MODERN_META }, page);
    expect(modern.result.structuredContent).toEqual([1, 2]);
    expect((await ask("tools/call", { name: "ids" }, page)).result).not.toHaveProperty(
      "structuredContent"
    );
  });
});

describe("untrusted page data", () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
  });
  const ask = async (method: string, params: Record<string, unknown>, page: PlaywrightPageLike) =>
    (await handleMcpMessage({ jsonrpc: "2.0", id: 1, method, params }, { page })) as Loose;

  it("skips malformed and duplicate tools instead of failing the list", async () => {
    const page = pageWith({
      listTools: () => [
        null,
        { name: "good", description: "first" },
        { name: "good", description: "second" },
        { name: "text", inputSchema: { type: "string" } },
        { name: "array", inputSchema: [1] },
        { name: "req", inputSchema: { type: "object", required: "a" } },
        { name: "prop", inputSchema: { type: "object", properties: { a: 1 } } },
        { name: "bool", inputSchema: { properties: { a: true, b: false } } }
      ]
    });
    const { tools } = (await ask("tools/list", {}, page)).result;
    expect(tools.map((t: Loose) => t.name)).toEqual(["bool", "dom2mcp_get_context", "good"]);
    expect(tools[0].inputSchema).toEqual({
      type: "object",
      properties: { a: {}, b: { not: {} } }
    });
    expect(tools[2].description).toBe("first");
  });

  it("limits the number and total size of tools, and the length of errors", async () => {
    const many = pageWith({
      listTools: () => Array.from({ length: 3_000 }, (_, i) => ({ name: `t${i}` })),
      callTool: async () => ({ ok: false, code: "X", error: `a\u202E${"E".repeat(100_000)}` })
    });
    expect((await ask("tools/list", {}, many)).result.tools).toHaveLength(513);
    const large = pageWith({
      listTools: () =>
        Array.from({ length: 500 }, (_, i) => ({ name: `t${i}`, description: "d".repeat(4_000) }))
    });
    const listed = JSON.stringify((await ask("tools/list", {}, large)).result);
    expect(listed.length).toBeLessThan(1_100_000);
    const { text } = (await ask("tools/call", { name: "x" }, many)).result.content[0];
    expect(text.startsWith("[X] aEEE")).toBe(true);
    expect(text.length).toBeLessThan(17_000);
  });

  it("offers only cleaned dom2mcp://context/ resources", async () => {
    const page = pageWith({
      listResources: () => [
        { uri: "file:///etc/passwd", name: "p" },
        { uri: "dom2mcp://context/a", name: 5 },
        { uri: "dom2mcp://context/b", name: "b\u202E", description: "z".repeat(9_000), evil: 1 }
      ],
      readResource: (uri: string) =>
        uri.endsWith("b") ? { uri: "other://x", mimeType: "x", text: "1" } : { text: {} }
    });
    const { resources } = (await ask("resources/list", {}, page)).result;
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({ name: "b", mimeType: "application/json" });
    expect(resources[0]).not.toHaveProperty("evil");
    expect(resources[0].description).toHaveLength(4_096);

    const read = (uri: string) => ask("resources/read", { uri }, page);
    expect((await read("dom2mcp://context/b")).result.contents).toEqual([
      { uri: "dom2mcp://context/b", mimeType: "application/json", text: "1" }
    ]);
    expect((await read("dom2mcp://context/bad")).error.code).toBe(-32603);
    expect((await read("file:///etc/passwd")).error.code).toBe(-32002);
    const dirtyUri = `file:///etc/passwd/${"a".repeat(300)}\u001b[31m`;
    const dirtyErr = (await read(dirtyUri)).error;
    expect(dirtyErr.code).toBe(-32002);
    expect(dirtyErr.data.uri.length).toBeLessThanOrEqual(128);
    expect(dirtyErr.message).not.toContain("\u001b");
  });

  it("checks results against the announced outputSchema", async () => {
    const outputSchema = {
      type: "object",
      required: ["a"],
      properties: { a: { type: "number" } }
    };
    const answer = (data: unknown) =>
      ask(
        "tools/call",
        { name: "t" },
        pageWith({
          listTools: () => [{ name: "t", outputSchema }],
          callTool: async () => ({ ok: true, data })
        })
      );
    expect((await answer({ a: 1 })).result.structuredContent).toEqual({ a: 1 });
    const bad = (await answer({ b: 1 })).result;
    expect(bad.isError).toBe(true);
    expect(bad).not.toHaveProperty("structuredContent");
    expect(bad.content[0].text).toMatch(/OUTPUT_SCHEMA_MISMATCH.*result\.a.*do not retry/s);
  });

  it("explains an approval timeout of a headless browser", async () => {
    const page = pageWith({
      callTool: async () => ({ ok: false, code: "APPROVAL_TIMEOUT", error: "timed out" })
    });
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } };
    const text = async (headed: boolean) =>
      ((await handleMcpMessage(request, { page, headed }))?.result as Loose).content[0].text;
    expect(await text(false)).toContain("--headed");
    expect(await text(true)).not.toContain("--headed");
  });
});
