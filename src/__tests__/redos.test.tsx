import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { compilePattern, patternRisk } from "../core/redos";
import { toJsonSchema, validateArgs } from "../index";
import realWorldPatterns from "./fixtures/real-world-patterns.json";
import realWorldPatterns2 from "./fixtures/real-world-patterns-2.json";

describe("ReDoS guard: regex modifiers", () => {
  // Regex modifiers (`(?s:…)`, `(?i:…)`) need V8 >= 12.5 (Node 23+, Chrome 125+). On
  // older engines such patterns are invalid and rejected as invalid instead.
  const SUPPORTS_REGEX_MODIFIERS = (() => {
    try {
      new RegExp("(?s:a)");
      return true;
    } catch {
      return false;
    }
  })();
  const patternSchema = (pattern: string) => ({
    type: "object",
    properties: { v: { type: "string", pattern } }
  });

  it("(?s:...) lets `.` overlap line terminators, so (.|\\n)* under s is exponential", () => {
    for (const pattern of [
      "^(?s:(.|\\n)*)y$",
      "^(?s:.|\\n)*y$",
      "^(?s:(?:.|\\r)+)y$",
      "^(?s:(.|[\\s\\S])+)$",
      "^(?m-i:(?s:(.|\\u2028)*))y$"
    ]) {
      expect(patternRisk(pattern), pattern).toMatch(/exponential/);
    }
    // Without `s` (or with `-s`), `.` excludes line terminators: unambiguous.
    expect(patternRisk("^(.|\\n)*y$")).toBeNull();
    expect(patternRisk("^(?-s:(.|\\n)*)y$")).toBeNull();
    expect(patternRisk("^(?s:(?-s:(.|\\n)*))y$")).toBeNull();
  });

  it("(?m:^) is a line-start assertion, not a start anchor", () => {
    // `^` anchors: one start position, linear.
    expect(patternRisk("^\\w+x")).toBeNull();
    // `(?m:^)` can match after every newline, so the engine retries: quadratic.
    expect(patternRisk("(?m:^)\\w+x", 100_000)).toMatch(/polynomial/);
  });

  it.skipIf(!SUPPORTS_REGEX_MODIFIERS)("the dotAll bypass is refused before it runs", async () => {
    const started = performance.now();
    const result = await validateArgs(patternSchema("^(?s:(.|\\n)*)y$"), {
      v: "\n".repeat(40)
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toMatch(/schema pattern rejected/);
  });
});

describe("overlapping and disjoint alternatives", () => {
  // `(?i:…)` modifiers need V8 ≥ 12.5 (Node 23+); on older engines such patterns are invalid and rejected as such.
  const SUPPORTS_REGEX_MODIFIERS = (() => {
    try {
      new RegExp("(?i:a)");
      return true;
    } catch {
      return false;
    }
  })();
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

  it("ReDoS guard: disjoint class alternatives are allowed, overlapping first-character sets (incl. \\f, \\v, \\xHH) are rejected, fast", async () => {
    const check = async (pattern: string, value: string) => {
      const started = Date.now();
      const res = await validateArgs(
        { type: "object", properties: { s: { type: "string", pattern } }, required: ["s"] },
        { s: value }
      );
      expect(Date.now() - started).toBeLessThan(200);
      return res;
    };
    const allowed: Array<[string, string]> = [
      ["^([a-z]|[0-9])+$", "abc123"],
      ["^(\\d|\\s)+$", "1 2"],
      ["^([a-zA-Z]|[-_])+$", "ab-c"],
      ["^(\\w|\\.)+$", "a.b"],
      ["^(?:[a-z]|\\d)*$", "ab12"],
      ["^(foo|bar)+$", "foobar"],
      ["^([a-z0-9]|-)+$", "a-b"],
      ["^(\\d|x)+$", "1x"],
      ["^([^a]|a)+$", "ab"],
      ["^(\\x41|b)+$", "Ab"],
      ["^((25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(25[0-5]|2[0-4]\\d|1?\\d?\\d)$", "192.168.0.1"]
    ];
    for (const [pattern, value] of allowed) {
      expect(await check(pattern, value), pattern).toMatchObject({ success: true });
    }
    const evil = (c: string) => c.repeat(28) + "!";
    const rejected: Array<[string, string]> = [
      ["^(\\f|\\s)*$", evil("\f")],
      ["^(\\v|\\s)*$", evil("\v")],
      ["^(\\f|[\\f])*$", evil("\f")],
      ["^(\\x61|a)*$", evil("a")],
      ["^(\\u0061|[a])*$", evil("a")],
      ["^(\\cJ|\\n)*$", evil("\n")],
      ["^(\\0|\\x00)*$", evil("\0")],
      ["^([\\d-z]|-)*$", evil("-")],
      ["^([^b]|a)*$", evil("a")],
      ["^((?:a)|a)*$", evil("a")],
      ...(SUPPORTS_REGEX_MODIFIERS ? [["^(?i:(a|A)*)$", evil("a")] as [string, string]] : []),
      ["^(a|a)*$", evil("a")],
      ["^(\\w|\\d)*$", evil("1")],
      ["^(x|.)+$", evil("x")],
      ["^(a?b|b)*$", evil("b")],
      ["^((a|a)b)*$", evil("a")]
    ];
    for (const [pattern, value] of rejected) {
      const res = await check(pattern, value);
      expect(res, pattern).toMatchObject({ success: false });
      expect((res as { error: string }).error, pattern).toMatch(/schema pattern rejected/);
    }
  });
});

describe("ReDoS guard", () => {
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
  const a = (n: number, tail = "!") => "a".repeat(n) + tail;
  const rejected = async (pattern: string, value: string) => {
    const started = Date.now();
    const res = await validateArgs(patternSchema(pattern), { v: value });
    expect(Date.now() - started, pattern).toBeLessThan(2_500);
    return !res.success && res.error.includes("schema pattern rejected");
  };

  it("rejects exponential patterns (B1, zero-padded quantifiers, sequences, 1.6.0 cases) without running them", async () => {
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

  it("accepts the real-world corpora (HTML/Zod email, hostname, IPv4/IPv6, BCP 47, rgb(), validator.js, ajv-formats, ...)", async () => {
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
      await expect(
        validateArgs(patternSchema(pattern), { v: value }),
        pattern
      ).resolves.toMatchObject({
        success: true
      });
    }
    const hostname = toJsonSchema(z.object({ h: z.hostname() }));
    await expect(validateArgs(hostname, { h: "example.com" })).resolves.toMatchObject({
      success: true
    });
    const email = toJsonSchema(z.object({ e: z.email({ pattern: z.regexes.html5Email }) }));
    await expect(validateArgs(email, { e: "a@b.co" })).resolves.toMatchObject({ success: true });
  });

  it("runs polynomial patterns only on strings short enough (quadratic: 5,000 / ambiguity; cubic: 100)", async () => {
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
      expect(await rejected(pattern, unit.repeat(Math.ceil(215 / unit.length))), pattern).toBe(
        true
      );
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

  it("models backreferences as a copy of the group (validator.js taxID / MAC / postal code)", async () => {
    const mac = "^(?:[0-9a-fA-F]{2}([-:\\s]))([0-9a-fA-F]{2}\\1){6}([0-9a-fA-F]{2})$";
    await expect(
      validateArgs(patternSchema(mac), { v: "01:23:45:67:89:ab:cd:ef" })
    ).resolves.toMatchObject({
      success: true
    });
    await expect(
      validateArgs(patternSchema(mac), { v: "01:23-45:67:89:ab:cd:ef" })
    ).resolves.toMatchObject({
      success: false
    });
    await expect(validateArgs(patternSchema("^(.)\\1+$"), { v: "aaaa" })).resolves.toMatchObject({
      success: true
    });
    expect(patternRisk("^(.)\\1+$", 1_000_000)).toBeNull();
    expect(patternRisk("^(?!(\\d)\\1{3})[13-9]{4}[1346-9][013-9]{5}$", 1_000_000)).toBeNull();
    // A backreference to a group that is still open stays "any text".
    expect(patternRisk("^(a\\1)+$")).not.toBeNull();
  });

  it("property: every accepted generated pattern runs in under 50 ms on 30-40 character adversarial inputs", () => {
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
        expect(performance.now() - started, `${pattern} on ${JSON.stringify(input)}`).toBeLessThan(
          50
        );
      }
    }
    expect(accepted).toBeGreaterThan(100);
  });

  it("analysis stays bounded for pathological patterns", () => {
    const pattern = "(?:(?:a{0,4}){0,4}|(?:a?|\\w+)|(?:b|a+|a{0,4})){0,4}";
    const started = performance.now();
    expect(patternRisk(pattern)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(2_500);
  });

  it("compiles `\\p{...}` patterns with the u flag, everything else as in 1.6.0", async () => {
    const letters = patternSchema("^(?:\\p{L}+)$");
    await expect(validateArgs(letters, { v: "José" })).resolves.toMatchObject({ success: true });
    await expect(validateArgs(letters, { v: "p{L}" })).resolves.toMatchObject({ success: false });
    // `\p{...}` never silently becomes literal text: invalid with `u` means invalid.
    await expect(
      validateArgs(patternSchema("^[^\\p{Cc}]+[\\w-.]*$"), { v: "a\u0007b" })
    ).resolves.toEqual({
      success: false,
      error: "args.v: invalid schema regex pattern"
    });
    // Without `\p{`/`\u{`, no flag (1.6.0 semantics): surrogate classes keep their meaning.
    await expect(
      validateArgs(patternSchema("^[^\\uD800-\\uDFFF]+$"), { v: "😀" })
    ).resolves.toMatchObject({
      success: false
    });
    await expect(validateArgs(patternSchema("^.$"), { v: "😀" })).resolves.toMatchObject({
      success: false
    });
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

describe("ReDoS guard 2.0", () => {
  const run = async (pattern: string, value: string) => {
    const started = performance.now();
    const result = await validateArgs({ properties: { v: { pattern } } } as never, { v: value });
    return { result, ms: performance.now() - started };
  };

  it("counts the paths of bounded repeats", async () => {
    // 1.2 to more than 12 s each at 4,990 characters, which 1.x accepted
    for (const pattern of [
      "\\s*.{0,200}$",
      "\\w*\\w{0,40}$",
      "\\w*\\w{0,500}$",
      "[\\w ]*[\\w ]{1,64}$"
    ]) {
      const input = pattern.startsWith("\\s")
        ? `${" ".repeat(4_990)}\na\n`
        : `${"a".repeat(4_990)}!`;
      const { result, ms } = await run(pattern, input);
      expect(result.success, pattern).toBe(false);
      expect(ms, pattern).toBeLessThan(500);
      expect(patternRisk(pattern, 200), pattern).toBeNull();
    }
    expect(patternRisk("^[a-z]{0,500}$")).toBeNull();
    expect(patternRisk("^\\w*\\w{0,200}$")).toBeNull();
  });

  it("a cheap alternative does not hide an exponential one", () => {
    for (const pattern of [
      "^(?:b(x{10,20}){0,9}c|a?a?a?d)$",
      "^(?:b(x{1,9}){0,9}c|a?a?a?d)$",
      "\\w{10,20}(?<=ab{1,3}([^b]{10,20}){0,9}|([^b]?){0,9}).+?c$"
    ]) {
      expect(patternRisk(pattern, 40), pattern).toMatch(/exponential/);
    }
  });

  it("follows \\p{...} exactly", () => {
    expect(patternRisk("^\\p{L}+(?:\\s\\p{L}+)*$")).toBeNull();
    expect(patternRisk("^(\\p{Lu}|\\p{Ll})+$")).toBeNull();
    expect(patternRisk("^(\\p{L}|\\p{Lu})+$", 10)).toMatch(/exponential/);
    // The complement was modelled as empty, so this was accepted
    expect(patternRisk("^([^\\p{L}]|1)*$", 10)).toMatch(/exponential/);
  });

  it("limits the matching work of one call", async () => {
    const schema = { properties: { tags: { items: { pattern: "\\s+$|x" } } } } as never;
    const text = `${" ".repeat(4_990)}x`;
    const started = performance.now();
    const refused = await validateArgs(schema, { tags: Array(1_000).fill(text) });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(refused).toMatchObject({ success: false });
    const emails = { properties: { tags: { items: { pattern: "^\\S+@\\S+\\.\\S+$" } } } } as never;
    const many = Array.from(
      { length: 5_000 },
      (_, i) => `someone.with.a.name${i}@mail.example.com`
    );
    expect(await validateArgs(emails, { tags: many })).toMatchObject({ success: true });
  });
});
