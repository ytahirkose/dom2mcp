import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createDom2McpServer } from "../cli";
import { validateArgs } from "../index";
import type { PlaywrightPageLike } from "../playwright";

const patternSchema = (pattern: string) => ({
  type: "object",
  properties: { v: { type: "string", pattern } }
});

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

describe("1.6.1 third review pass", () => {
  describe("ReDoS guard", () => {
    it("C1. rejects ambiguous groups under large bounded quantifiers ({n,m}) and stays fast", async () => {
      // Each of these blocks the main thread for seconds (or longer) on ~40 characters
      // of input with 1.6.0, because only unbounded quantifiers (*, +, {n,}) were checked.
      const unsafe = [
        "^(a+){2,100}b$",
        "^(a|a){1,100}$",
        "^(a|aa){1,1000}$",
        "^(a{1,30}){1,10}$",
        "^(a{1,10}){1,10}$",
        "^(a{1,2})+$",
        "^(a+){3}b$",
        "^(?:(a|a)b?){1,50}$"
      ];
      for (const pattern of unsafe) {
        const started = Date.now();
        const res = await validateArgs(patternSchema(pattern), { v: `${"a".repeat(40)}!` });
        expect(res, pattern).toEqual({
          success: false,
          error: expect.stringContaining("schema pattern rejected")
        });
        expect(Date.now() - started, pattern).toBeLessThan(200);
      }
    });

    it("C1b. keeps common bounded patterns working", async () => {
      const safe: Array<[string, string]> = [
        ["^(\\d{1,3}\\.){3}\\d{1,3}$", "192.168.0.1"],
        ["^(ab?)+$", "abaab"],
        ["^(ab){2,5}$", "ababab"],
        ["^(a|b){1,10}$", "abba"],
        ["^\\d{3}-\\d{4}$", "555-1234"],
        ["^(\\+\\d{1,3})?\\d{4,14}$", "+901234567"],
        ["^[A-Z]{2}\\d{2}(?: ?\\d{4}){4}$", "TR12 3456 7890 1234 5678"],
        ["^(foo|bar)+$", "foobar"]
      ];
      for (const [pattern, value] of safe) {
        await expect(validateArgs(patternSchema(pattern), { v: value }), pattern).resolves.toMatchObject({
          success: true
        });
      }
    });
  });

  describe("CLI stdio framing", () => {
    it("C2. rejects an oversized message without buffering it and keeps serving", async () => {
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

    it("C3. rejects ids that are not a string or number instead of echoing them", async () => {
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
  });
});
