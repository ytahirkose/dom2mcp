import { describe, expect, it } from "vitest";
import { validateArgs } from "../index";

const patternSchema = (pattern: string) => ({
  type: "object",
  properties: { v: { type: "string", pattern } }
});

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
});
