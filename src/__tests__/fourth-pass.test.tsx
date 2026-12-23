import { describe, expect, it } from "vitest";
import { patternRisk } from "../core/redos";
import { createAgentBridge, scanDeclarativeTools, validateArgs } from "../index";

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
});
