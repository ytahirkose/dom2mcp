import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createDom2McpServer, handleMcpMessage } from "../cli";
import { z } from "zod";
import { compilePattern, patternRisk } from "../core/redos";
import { toJsonSchema, validateArgs } from "../index";
import realWorldPatterns from "./fixtures/real-world-patterns.json";
import realWorldPatterns2 from "./fixtures/real-world-patterns-2.json";
import type { PlaywrightPageLike } from "../playwright";

// `(?i:…)` modifiers need V8 ≥ 12.5 (Node 23+); on older engines such patterns are invalid and rejected as such.
const SUPPORTS_REGEX_MODIFIERS = (() => {
  try {
    new RegExp("(?i:a)");
    return true;
  } catch {
    return false;
  }
})();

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

describe("1.7.0 third review pass", () => {
  describe("ReDoS guard", () => {
    const a = (n: number, tail = "!") => "a".repeat(n) + tail;
    const rejected = async (pattern: string, value: string) => {
      const started = Date.now();
      const res = await validateArgs(patternSchema(pattern), { v: value });
      expect(Date.now() - started, pattern).toBeLessThan(2_500);
      return !res.success && res.error.includes("schema pattern rejected");
    };

    it("C1. rejects exponential patterns (B1, zero-padded quantifiers, sequences, 1.6.0 cases) without running them", async () => {
      // Every pattern here takes seconds or more on the given input when run.
      const attacks: Array<[string, string]> = [
        // bounded repeats of an ambiguous body (round-3 B1)
        ["^(a+){2,100}b$", a(40, "")],
        ["^(a|a){1,100}$", a(40)],
        ["^(a|aa){1,1000}$", a(40)],
        ["^(a{1,30}){1,10}$", a(60)],
        ["^(a{1,10}){1,10}$", a(101)],
        ["^(a{1,2})+$", a(40)],
        ["^(?:(a|a)b?){1,50}$", a(40)],
        ["^(?:a{1,4}){1,5}(?:a{1,4}){1,5}b$", a(40, "")],
        // quantifiers with zero-padded counts (M1)
        ["^(a+){0000000000000000000002,}b$", a(30, "")],
        ["^(a+){2,0000000000000000000100}b$", a(30, "")],
        ["^(a|a){0000000000000000000000100}$", a(30)],
        // sequences of individually small ambiguities (M2)
        ["^(a|a){10}(a|a){10}(a|a){8}$", a(28)],
        ["^(?:a{1,32}){1,2}(?:a{1,32}){1,2}(?:a{1,32}){1,2}b$", a(150, "")],
        ["^" + "(a|a)".repeat(24) + "$", a(24)],
        ["^" + "a{0,3}".repeat(14) + "$", a(29)],
        ["^" + "(?:a{0,2}){2}".repeat(9) + "$", a(17)],
        ["^" + "a?".repeat(30) + "a{30}$", a(30, "b")],
        ["^(a?){30}a{30}$", a(30, "b")],
        ["^(?:a?a?){20}a{20}$", a(20, "b")],
        ["^(?:(?:a|a)(?:a|a)){12}$", a(24, "b")],
        ["^(a|a?){30}$", a(29, "b")],
        ["^(a|a|a|a|a|a|a|a){10}$", a(10, "b")],
        // nested / overlapping under * and + (1.6.0 cases and variants)
        ["^(a+)+$", a(40)],
        ["^(a*)*$", a(30)],
        ["^(a*b*)*$", a(30)],
        ["^((a*)*)*c$", a(30, "")],
        ["^(a|a)*$", a(40)],
        ["^(\\w|\\d)*$", a(40)],
        ["^(a?b|b)*$", "b".repeat(40) + "!"],
        ["^((a|a)b)*$", "ab".repeat(30) + "!"],
        ["^(x|.)+$", "x".repeat(40) + "\n"],
        ["^(?:a|a){2,}$", a(40)],
        ["^(\\f|\\s)*$", "\f".repeat(40) + "!"],
        ["^(\\x61|a)+$", a(30, "b")],
        ["^(\\u0061|a)+$", a(30, "b")],
        ["^(\\141|a)+$", a(30, "b")],
        ...(SUPPORTS_REGEX_MODIFIERS ? [["^(?i:A|a)+$", a(30, "b")] as [string, string]] : []),
        ["^(\\cA|\\x01)+$", "\x01".repeat(30) + "b"],
        ["^(\\w|\\p{L})+$", a(30)],
        ["^([\\s\\S]|a)+$", a(30, "\n")],
        ["^([^b]|a)+$", a(30, "b")],
        ["^(a|[^\\]])+$", a(30, "]")],
        ["^((a|a)\\2){12}$", a(24, "b")],
        ["^(?=(a|a)*)", a(30, "b")],
        ["^(.*a){12}$", a(40, "")],
        // wide overlapping alternations: k^n paths, not 2^n (round-3 review 2, M1)
        ["^x{70}(?:a|a|a|a|a|a|a|a){10}$", "x".repeat(70) + a(10, "c")],
        ["^.{64}(?:a|a|a|a|a|a|a|a|a|a|a|a|a|a|a|a){10}$", a(74, "c")],
        ["^.{64}(?:a|a|a|a|a|a){10}$", a(74, "c")],
        ["^(?:a|a|a|a|a|a){10}.*.*.*b", a(10, "c")],
        ["^(?:a|a|a|a){6}(?:a|a|a){4}$", a(10, "c")],
        // round-3 review 1 probes
        ["^" + "(a|a)".repeat(30) + "$", a(30, "b")],
        ["^(a?){1,30}a{30}$", a(30, "b")],
        ["^" + "a{0,3}".repeat(25) + "$", a(60, "b")],
        ["^(?:a?){28}a{28}$", a(28)]
      ];
      for (const [pattern, value] of attacks) {
        expect(await rejected(pattern, value), pattern).toBe(true);
      }
    });

    it("C1b. accepts the real-world corpora (HTML/Zod email, hostname, IPv4/IPv6, BCP 47, rgb(), validator.js, ajv-formats, ...)", async () => {
      // 100 characters: inside the safe length of cubic patterns. Only
      // super-linear patterns are refused above it (listed below).
      const gated: Record<string, number> = {};
      for (const corpus of [realWorldPatterns, realWorldPatterns2] as Array<Record<string, string>>) {
        for (const [name, pattern] of Object.entries(corpus)) {
          if (pattern.length > 256) continue; // refused by the length cap
          expect(patternRisk(pattern, 100), name).toBeNull();
          if (patternRisk(pattern) !== null) gated[name] = pattern.length;
        }
      }
      // Truly super-linear: "a@" + "."*n + " " (O(n^2) / O(n^3)), and the slug
      // lookahead `.*[-_]{2,}` (over-approximated: real cost is linear).
      expect(Object.keys(gated).sort()).toEqual(["email2", "simple-email", "validator:isSlug#0"]);
      const samples: Array<[string, string]> = [
        ["^(\\d+\\.){3}\\d+$", "192.168.0.1"],
        ["^([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$", "2001:db8:0:0:0:0:2:1"],
        ["^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$", "en-US"],
        ["^(\\w+\\s){2}\\w+$", "one two three"],
        ["^rgb\\((\\s*\\d{1,3}\\s*,){2}\\s*\\d{1,3}\\s*\\)$", "rgb(1, 2, 3)"],
        ["^(ab?)+$", "abaab"],
        ["^(a|ab)+$", "aab"],
        ["^(foo|far)+$", "foofar"],
        ["^(a|a){1,10}$", "aaa"]
      ];
      for (const [pattern, value] of samples) {
        await expect(validateArgs(patternSchema(pattern), { v: value }), pattern).resolves.toMatchObject({
          success: true
        });
      }
      const hostname = toJsonSchema(z.object({ h: z.hostname() }));
      await expect(validateArgs(hostname, { h: "example.com" })).resolves.toMatchObject({ success: true });
      const email = toJsonSchema(z.object({ e: z.email({ pattern: z.regexes.html5Email }) }));
      await expect(validateArgs(email, { e: "a@b.co" })).resolves.toMatchObject({ success: true });
    });

    it("C1c. runs polynomial patterns only on strings short enough (quadratic: 5,000 / ambiguity; cubic: 100)", async () => {
      const cubic: Array<[string, string]> = [
        ["^(a+){3}b$", "a"],
        ["^a*a*a*b$", "a"],
        ["^\\S+@\\S+\\.\\S+$", "@"],
        ["\\w+\\d+x", "1"],
        ["^\\d+\\d+\\d+\\d+$", "1"],
        ["^.*.*.*.*.*=$", "x"],
        // lookarounds re-run inside a loop multiply the work (round-3 review 2, H1)
        ["^(?:(?!.*password.*=).)*$", "password "],
        ["^(?:(?!.*token.*:).)*$", "token"],
        ["^(?:(?!.*.*b).)*$", "a"],
        ["^(?:(?!(?:(?!.*.*b).)*c).)*$", "a"],
        [
          "a*a*?(?!(?:(?:[a-c]\\d{2,}|a?)+(?:\\s)+a*?(?:\\s|\\d*?a)*?|[ab]? ?(?:\\wb)*[a-c]))\\s?$",
          "a"
        ]
      ];
      for (const [pattern, unit] of cubic) {
        expect(await rejected(pattern, unit.repeat(Math.ceil(215 / unit.length))), pattern).toBe(true);
        expect(await rejected(pattern, unit.repeat(3000)), pattern).toBe(true);
        expect(await rejected(pattern, "a".repeat(12)), pattern).toBe(false);
      }
      await expect(
        validateArgs(patternSchema("^\\S+@\\S+\\.\\S+$"), { v: "someone@example.com" })
      ).resolves.toMatchObject({ success: true });
      // Quadratic patterns run on up to 5,000 characters (fewer when ambiguous).
      expect(patternRisk("\\w+x", 5_000)).toBeNull();
      expect(patternRisk("\\w+x", 5_001)).toContain("O(n^2)");
      expect(patternRisk("^(a+){2}b$", 3_535)).toBeNull();
      expect(patternRisk("^(a+){2}b$", 3_536)).toContain("3535 characters");
      // Lookarounds that are not re-run, or have no loop, stay linear.
      for (const linear of ["^(?:(?!foo).)*$", "^(?=.*[A-Z])(?=.*\\d).{8,}$", "[a-z]+", "^\\d+$"]) {
        expect(patternRisk(linear, 1_000_000), linear).toBeNull();
      }
    });

    it("C1f. models backreferences as a copy of the group (validator.js taxID / MAC / postal code)", async () => {
      const mac = "^(?:[0-9a-fA-F]{2}([-:\\s]))([0-9a-fA-F]{2}\\1){6}([0-9a-fA-F]{2})$";
      await expect(validateArgs(patternSchema(mac), { v: "01:23:45:67:89:ab:cd:ef" })).resolves.toMatchObject({
        success: true
      });
      await expect(validateArgs(patternSchema(mac), { v: "01:23-45:67:89:ab:cd:ef" })).resolves.toMatchObject({
        success: false
      });
      await expect(validateArgs(patternSchema("^(.)\\1+$"), { v: "aaaa" })).resolves.toMatchObject({ success: true });
      expect(patternRisk("^(.)\\1+$", 1_000_000)).toBeNull();
      expect(patternRisk("^(?!(\\d)\\1{3})[13-9]{4}[1346-9][013-9]{5}$", 1_000_000)).toBeNull();
      // A backreference to a group that is still open stays "any text".
      expect(patternRisk("^(a\\1)+$")).not.toBeNull();
    });

    it("C1d. property: every accepted generated pattern runs in under 50 ms on 30-40 character adversarial inputs", () => {
      let seed = 20261223;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const atoms = ["a", "a", "b", "\\w", "\\d", ".", "[ab]", "[a-z]", "\\s", "a?", "(?:a|b)"];
      const quants = ["", "", "", "*", "+", "?", "{1,3}", "{2}", "{0,4}", "{1,12}", "{3,}", "{0,2}"];
      const gen = (depth: number): string => {
        const parts: string[] = [];
        const n = 1 + rnd(4);
        for (let i = 0; i < n; i += 1) {
          let atom: string;
          if (depth < 2 && rnd(8) === 0) {
            // lookarounds, which re-run wherever they are reached
            parts.push(["(?=", "(?!", "(?<!"][rnd(3)]! + gen(depth + 1) + ")");
            continue;
          }
          if (depth < 2 && rnd(3) === 0) {
            const alts: string[] = [];
            const k = 1 + rnd(3);
            for (let j = 0; j < k; j += 1) alts.push(gen(depth + 1));
            atom = `(?:${alts.join("|")})`;
          } else {
            atom = atoms[rnd(atoms.length)]!;
          }
          parts.push(atom + quants[rnd(quants.length)]!);
        }
        return parts.join("");
      };
      const inputs = (len: number) => [
        "a".repeat(len) + "\u0000",
        "ab".repeat(len / 2) + "!",
        "1".repeat(len) + "!",
        " ".repeat(len) + "!",
        "a1".repeat(len / 2) + "!",
        "ba".repeat(len / 2) + "\u0000"
      ];
      let accepted = 0;
      for (let t = 0; t < 250; t += 1) {
        const pattern = (rnd(4) ? "^" : "") + gen(0) + (rnd(2) ? "$" : "");
        const len = 30 + rnd(11);
        const re = compilePattern(pattern);
        if (!re) continue; // e.g. `a?{0,4}`
        if (patternRisk(pattern, len + 1) !== null) continue;
        accepted += 1;
        for (const input of inputs(len)) {
          const started = performance.now();
          re.test(input);
          expect(performance.now() - started, `${pattern} on ${JSON.stringify(input)}`).toBeLessThan(50);
        }
      }
      expect(accepted).toBeGreaterThan(100);
    });

    it("C1e. analysis stays bounded for pathological patterns", () => {
      const pattern = "(?:(?:a{0,4}){0,4}|(?:a?|\\w+)|(?:b|a+|a{0,4})){0,4}";
      const started = performance.now();
      expect(patternRisk(pattern)).not.toBeNull();
      expect(performance.now() - started).toBeLessThan(2_500);
    });

    it("L2/L3. compiles `\\p{...}` patterns with the u flag, everything else as in 1.6.0", async () => {
      const letters = patternSchema("^(?:\\p{L}+)$");
      await expect(validateArgs(letters, { v: "José" })).resolves.toMatchObject({ success: true });
      await expect(validateArgs(letters, { v: "p{L}" })).resolves.toMatchObject({ success: false });
      // `\p{...}` never silently becomes literal text: invalid with `u` means invalid.
      await expect(validateArgs(patternSchema("^[^\\p{Cc}]+[\\w-.]*$"), { v: "a\u0007b" })).resolves.toEqual({
        success: false,
        error: "args.v: invalid schema regex pattern"
      });
      // Without `\p{`/`\u{`, no flag (1.6.0 semantics): surrogate classes keep their meaning.
      await expect(validateArgs(patternSchema("^[^\\uD800-\\uDFFF]+$"), { v: "😀" })).resolves.toMatchObject({
        success: false
      });
      await expect(validateArgs(patternSchema("^.$"), { v: "😀" })).resolves.toMatchObject({ success: false });
      // `[\w-.]` is a SyntaxError with `u`; it keeps the 1.6.0 (no-flag) meaning.
      const annexB = patternSchema("^[\\w-.]+$");
      await expect(validateArgs(annexB, { v: "a-b.c" })).resolves.toMatchObject({ success: true });
      await expect(validateArgs(annexB, { v: "a b" })).resolves.toMatchObject({ success: false });
      await expect(validateArgs(patternSchema("("), { v: "x" })).resolves.toEqual({
        success: false,
        error: "args.v: invalid schema regex pattern"
      });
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

    it("N1. measures DOM2MCP_MAX_MESSAGE_BYTES in UTF-8 bytes", async () => {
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
    it("L4b. cleans input/output schema strings and property names, strips more invisible characters, caps schema size", async () => {
      const hidden = "\u00AD\u061C\u115F\u1160\u180E\u3164\uFFA0\uFFF9\uFFFB\u{E0100}\u{E01EF}\u{E0041}\u202E";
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
              Array.from({ length: 40 }, (_, i) => [`p${i}`, { type: "string", description: "d".repeat(4000) }])
            )
          }
        },
        {
          name: "deep_tool",
          description: "x",
          inputSchema: JSON.parse("{\"items\":".repeat(40) + "{}" + "}".repeat(40))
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

    it("L4. drops invalid tool names, strips hidden characters and caps titles/descriptions", async () => {
      const tools = [
        {
          name: "ok_tool",
          title: "Title\nwith \u202Ebidi\u202C and \u{E0041}\u{E0042}tags",
          description:
            "Use\u200B me\u2066 \u{E0049}\u{E0047}\nsafely 👩\u200D💻 ❤\uFE0F\u0007" + "d".repeat(5000),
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
        const listed = (res?.result as { tools: Array<{ name: string; title?: string; description: string }> })
          .tools;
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
});
