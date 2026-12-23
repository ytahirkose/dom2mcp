import { describe, expect, it } from "vitest";
import { patternRisk } from "../core/redos";
import { createAgentBridge, sanitizeAgentOutput, scanDeclarativeTools, validateArgs } from "../index";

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

describe("1.7.1 fourth review pass", () => {
  describe("ReDoS guard: regex modifiers", () => {
    it("D1. (?s:...) lets `.` overlap line terminators, so (.|\\n)* under s is exponential", () => {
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

    it("D1b. (?m:^) is a line-start assertion, not a start anchor", () => {
      // `^` anchors: one start position, linear.
      expect(patternRisk("^\\w+x")).toBeNull();
      // `(?m:^)` can match after every newline, so the engine retries: quadratic.
      expect(patternRisk("(?m:^)\\w+x", 100_000)).toMatch(/polynomial/);
    });

    it.skipIf(!SUPPORTS_REGEX_MODIFIERS)("D1c. the dotAll bypass is refused before it runs", async () => {
      const started = performance.now();
      const result = await validateArgs(patternSchema("^(?s:(.|\\n)*)y$"), { v: "\n".repeat(40) });
      expect(performance.now() - started).toBeLessThan(500);
      expect(result.success).toBe(false);
      expect(result.success ? "" : result.error).toMatch(/schema pattern rejected/);
    });
  });

  describe("declarative HTML pattern semantics", () => {
    const SUPPORTS_V = (() => {
      try {
        new RegExp("", "v");
        return true;
      } catch {
        return false;
      }
    })();

    it("D2. HTML patterns are matched per code point, as the browser does", async () => {
      document.body.innerHTML = `<form toolname="emo" tooldescription="d">
        <input name="short" pattern=".{1,3}" /><input name="notA" pattern="[^a]" /></form>`;
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      // Two emoji are 4 UTF-16 code units but 2 characters for the browser.
      const result = await bridge.callTool("emo", { short: "😀😀", notA: "😀" });
      expect(result).toMatchObject({ ok: true });
      await expect(bridge.callTool("emo", { short: "😀😀😀😀" })).resolves.toMatchObject({
        code: "VALIDATION_ERROR"
      });
      // Plain JSON Schema patterns keep the 1.6.0 flag policy (no `u` unless needed).
      const plain = await validateArgs(patternSchema("^(?:.{1,3})$"), { v: "😀😀" });
      expect(plain.success).toBe(false);
      stop();
      bridge.destroy();
    });

    it.skipIf(!SUPPORTS_V)("D2b. patterns that only exist with the v flag are not advertised", () => {
      document.body.innerHTML = `<form toolname="vonly" tooldescription="d">
        <input name="a" pattern="[\\p{L}--[a-z]]+" /><input name="b" pattern="[a-z]+" /></form>`;
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const stop = scanDeclarativeTools({ bridge, root: document });
      const props = bridge.listTools()[0]!.inputSchema.properties!;
      expect(props.a).not.toHaveProperty("pattern");
      expect(props.b!.pattern).toBe("^(?:[a-z]+)$");
      stop();
      bridge.destroy();
    });
  });

  describe("sanitizeAgentOutput", () => {
    const timed = (fn: () => unknown): number => {
      const started = performance.now();
      fn();
      return performance.now() - started;
    };

    it("D3. stays linear on adversarial keys and strings", () => {
      // Sensitive-key matching was cubic in the number of words in a key.
      const key = "a_".repeat(2000);
      expect(timed(() => sanitizeAgentOutput({ [key]: 1 }, { maxTotalChars: 0 }))).toBeLessThan(250);
      for (const text of [
        "eyJ-".repeat(20_000), // JWT detector restarted at every `-`
        "<!--".repeat(20_000), // unterminated comments
        "<script>".repeat(15_000), // unclosed blocks
        "<scr".repeat(6_000) + "<script>" + "ipt>".repeat(6_000) // one reassembly per pass
      ]) {
        expect(timed(() => sanitizeAgentOutput(text, { maxTotalChars: 0 })), text.slice(0, 8)).toBeLessThan(250);
      }
      const big = new Uint8Array(5_000_000);
      expect(timed(() => sanitizeAgentOutput({ big }))).toBeLessThan(250);
    });

    it("D3b. same redaction and HTML results as before", () => {
      const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
      expect(sanitizeAgentOutput(`token ${jwt}.`)).toBe("token [REDACTED].");
      expect(sanitizeAgentOutput(`(${jwt})`)).toBe("([REDACTED])");
      expect(sanitizeAgentOutput({ user_api_key: "x", userCreditCardNo: "y", secretary: "z" })).toEqual({
        user_api_key: "[REDACTED]",
        userCreditCardNo: "[REDACTED]",
        secretary: "z"
      });
      expect(sanitizeAgentOutput("a<!-- c -->b<SCRIPT x>bad()</script >c<scr<script>ipt>d<link rel=x><!-- open")).toBe(
        "abcd<!-- open"
      );
      expect(sanitizeAgentOutput(new Uint8Array([1, 2]))).toEqual({ 0: 1, 1: 2 });
    });

    it("D4. a custom placeholder is inserted literally", () => {
      const out = sanitizeAgentOutput("key sk-abcdefghijklmnop and Bearer abcdefghijk end", {
        redactedPlaceholder: "<$&$'>"
      });
      expect(out).toBe("key <$&$'> and <$&$'> end");
    });

    it("D5. truncation respects the limit and never splits a surrogate pair", () => {
      expect(sanitizeAgentOutput("hello world", { maxOutputChars: 5 })).toBe("hello");
      const cut = sanitizeAgentOutput("ab" + "😀".repeat(20), { maxOutputChars: 18 }) as string;
      expect(cut.length).toBeLessThanOrEqual(18);
      expect(cut).toBe("ab... [TRUNCATED]");
      expect(sanitizeAgentOutput({ t: "😀".repeat(40) }, { maxTotalChars: 30 })).toEqual({
        t: "😀".repeat(3) + "... [TRUNCATED]"
      });
    });
  });
});
