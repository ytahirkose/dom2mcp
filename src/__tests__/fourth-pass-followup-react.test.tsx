import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { z } from "zod";
import { AgentProvider, useAgentAction } from "../react";
import { createAgentBridge } from "../index";

describe("1.7.1 fourth review pass: follow-up (React)", () => {
  describe("React form arrays", () => {
    function submit(schema: z.ZodTypeAny, children: React.ReactNode): Promise<unknown> {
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
  });
});
