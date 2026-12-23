import { describe, expect, it } from "vitest";
import { patternRisk } from "../core/redos";
import { validateArgs } from "../index";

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
});
