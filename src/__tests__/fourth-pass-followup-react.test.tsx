import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { z } from "zod";
import { AgentProvider, useAgentAction } from "../react";
import { createAgentBridge } from "../index";

describe("1.7.1 fourth review pass: follow-up (React)", () => {
  describe("React form arrays", () => {
    function submit(schema: z.ZodTypeAny | Record<string, unknown>, children: React.ReactNode): Promise<unknown> {
      const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
      const handler = vi.fn((args: unknown) => args);
      function Form() {
        const { formProps } = useAgentAction({
          name: "pick",
          description: "d",
          declarative: false,
          inputSchema: schema,
          handler
        });
        return (
          <form {...formProps} data-testid="f">
            {children}
          </form>
        );
      }
      const { getByTestId, unmount } = render(
        <AgentProvider bridge={bridge}>
          <Form />
        </AgentProvider>
      );
      fireEvent.submit(getByTestId("f"));
      return waitFor(() => expect(handler).toHaveBeenCalled()).then(() => {
        unmount();
        bridge.destroy();
        return handler.mock.calls[0]![0];
      });
    }
    const box = (name: string, value: string) => (
      <input key={value} type="checkbox" name={name} value={value} defaultChecked />
    );

    it("A1. nullable, $ref'd and anyOf array schemas keep a single entry as an array", async () => {
      const Nums = z.array(z.number()).meta({ id: "Nums" });
      await expect(
        submit(z.object({ tags: z.array(z.string()).nullable(), nums: Nums, more: Nums.optional() }), [
          box("tags", "red"),
          box("nums", "2"),
          box("more", "3")
        ])
      ).resolves.toEqual({ tags: ["red"], nums: [2], more: [3] });
    });

    it("A2. a property that also allows a scalar keeps one value as a scalar (as in 1.7.0)", async () => {
      await expect(
        submit(z.object({ v: z.union([z.string(), z.array(z.string())]) }), [box("v", "x")])
      ).resolves.toEqual({ v: "x" });
      await expect(
        submit(z.object({ v: z.union([z.string(), z.array(z.string())]) }), [box("v", "x"), box("v", "y")])
      ).resolves.toEqual({ v: ["x", "y"] });
    });
    it("S9. allOf and type:array combined with anyOf keep a single entry as an array", async () => {
      const arr = { type: "array", items: { type: "number" } };
      await expect(
        submit(
          {
            type: "object",
            properties: {
              a: { allOf: [arr] },
              b: { type: "array", items: { type: "number" }, anyOf: [{ minItems: 1 }, { maxItems: 3 }] },
              c: { anyOf: [{ allOf: [{ $ref: "#/$defs/A" }] }, { type: "null" }] },
              d: { allOf: [{ type: ["string", "array"] }] }
            },
            $defs: { A: arr }
          },
          [box("a", "1"), box("b", "2"), box("c", "3"), box("d", "x")]
        )
      ).resolves.toEqual({ a: [1], b: [2], c: [3], d: "x" });
    });

    it("S5. many shared or cyclic branches are classified once (no blow-up)", async () => {
      const branches = Array.from({ length: 60 }, () => ({ $ref: "#/$defs/U" }));
      const schema = {
        type: "object",
        properties: { v: { anyOf: branches }, w: { $ref: "#/$defs/Loop" } },
        $defs: {
          U: { anyOf: branches.concat([{ $ref: "#/$defs/A" }]) },
          A: { type: "array", items: { type: "string" } },
          Loop: { anyOf: [{ $ref: "#/$defs/Loop" }, { type: "array" }] }
        }
      };
      const start = performance.now();
      const args = await submit(schema, [box("v", "x"), box("w", "y")]);
      expect(performance.now() - start).toBeLessThan(1000);
      // U refers to itself, so it is not known to be array-only: 1.7.0 behaviour.
      expect(args).toEqual({ v: "x", w: "y" });
    });
  });
});
