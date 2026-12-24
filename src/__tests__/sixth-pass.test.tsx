import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentGuard, AgentProvider, useAgentContext } from "../react";
import { createAgentBridge, sanitizeAgentOutput, toJsonSchema, validateArgs } from "../index";

describe("1.7.3: line breaks in quoted attributes", () => {
  it.each(["\n", "\r\n", "\r"])("%j is encoded, so Markdown cannot open a block inside the quotes", (nl) => {
    const out = sanitizeAgentOutput(`<div title="${nl}${nl}[a](x/onclick=fired=1//)">hi</div>`) as string;
    expect(out).not.toMatch(/[\r\n]/);
    expect(sanitizeAgentOutput(out)).toBe(out);
    const el = new DOMParser().parseFromString(out, "text/html").querySelector("div")!;
    expect(el.title).toBe("\n\n[a](x/onclick=fired=1//)");
    expect(el.textContent).toBe("hi");
  });
});

describe("1.7.3: useAgentContext", () => {
  it("publishes a selection that points into a list of the same value", async () => {
    const bridge = createAgentBridge();
    const users = [{ id: 1 }, { id: 2 }];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const View = ({ i }: { i: number }) => {
      useAgentContext("state", { users, selected: users[i], cyclic });
      return null;
    };
    const ui = (i: number) => (
      <AgentProvider bridge={bridge}>
        <View i={i} />
      </AgentProvider>
    );
    const { rerender } = render(ui(0));
    const read = async () => JSON.stringify(await bridge.callTool("get_page_context", {}));
    expect(await read()).toContain('"selected":{"id":1}');
    rerender(ui(1));
    expect(await read()).toContain('"selected":{"id":2}');
  });
});

describe("1.7.3: validateArgs", () => {
  const ok = async (schema: object, value: unknown) => (await validateArgs(schema as never, value)).success;

  it("multipleOf accepts large decimals", async () => {
    const cents = { type: "number", multipleOf: 0.01 };
    for (const v of [0.07, 1.1, 524291.07, 1234567.89, 99999999.99]) expect(await ok(cents, v), String(v)).toBe(true);
    expect(await ok({ multipleOf: 10 }, 9007199254740980)).toBe(true);
    expect(await ok({ multipleOf: 10 }, 9007199254740985)).toBe(false);
    expect(await ok({ multipleOf: 2 }, 5000000000000001)).toBe(false);
    expect(await ok({ multipleOf: 1 }, 1000000000000000.5)).toBe(false);
    for (const v of [0.075, 1234567.895, 99999999.995]) expect(await ok(cents, v), String(v)).toBe(false);
  });

  it("$ref, patternProperties and boolean schemas", async () => {
    const ref = {
      type: "object",
      properties: { a: { $ref: "#/$defs/A" }, tree: { $ref: "#/$defs/T" } },
      $defs: { A: { type: "number" }, T: { type: "object", properties: { next: { $ref: "#/$defs/T" }, v: { type: "number" } } }, L: { $ref: "#/$defs/L" } }
    };
    expect(await ok(ref, { a: 1, tree: { next: { next: { v: 1 } } } })).toBe(true);
    expect(await ok(ref, { a: "x" })).toBe(false);
    expect(await ok(ref, { tree: { next: { next: { v: "x" } } } })).toBe(false);
    expect(await ok({ ...ref, properties: { a: { $ref: "#/$defs/L" } } }, { a: 1 })).toBe(true);
    expect(await ok({ properties: { a: { $ref: "https://x.test/s.json" } } }, { a: 1 })).toBe(true);

    const loop = { allOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }], $defs: { A: { allOf: [{ $ref: "#" }, { $ref: "#/$defs/B" }] }, B: { allOf: [{ $ref: "#" }, { $ref: "#/$defs/A" }], type: "number" } } };
    expect(await ok(loop, 1)).toBe(true);
    expect(await ok(loop, "x")).toBe(false);

    const pattern = { type: "object", patternProperties: { "^x-": { type: "number" } }, additionalProperties: false };
    expect(await ok(pattern, { "x-a": 1 })).toBe(true);
    expect(await ok(pattern, { "x-a": "1" })).toBe(false);
    expect(await ok(pattern, { y: 1 })).toBe(false);
    // Valid only without the `u` flag
    const legacy = { type: "object", patternProperties: { "^x\\-": { type: "number" }, "^[\\w-.]+$": {} } };
    expect(await ok(legacy, { q: "a", "x-a": 1 })).toBe(true);
    expect(await ok(legacy, { "x-a": "1" })).toBe(false);
    expect(await ok({ type: "object", properties: { a: false, b: true } }, { a: 1 })).toBe(false);
    expect(await ok({ type: "object", properties: { a: false, b: true } }, { b: 1 })).toBe(true);
  });

  it("too deeply nested arguments are a validation error", async () => {
    const bridge = createAgentBridge();
    const handler = vi.fn();
    bridge.registerTool({ name: "deep", description: "d", inputSchema: { type: "object", properties: { c: { $ref: "#" } } }, handler } as never);
    let args: object = {};
    for (let i = 0; i < 20_000; i += 1) args = { c: args };
    expect(await validateArgs({ properties: { c: { $ref: "#" } } } as never, args)).toEqual({ success: false, error: "args: nested too deeply" });
    expect(JSON.stringify(await bridge.callTool("deep", args as never))).toContain("nested too deeply");
    expect(handler).not.toHaveBeenCalled();
  });

  it("uniqueItems: same answers, linear time", async () => {
    const unique = { type: "array", uniqueItems: true };
    expect(await ok(unique, [1, "1", true, null, { a: 1, b: 2 }, { a: 1, b: 3 }, [1], [2]])).toBe(true);
    expect(await ok(unique, [{ a: 1, b: { c: 1, d: 2 } }, 5, { b: { d: 2, c: 1 }, a: 1 }])).toBe(false);
    expect(await ok(unique, [1, 2, 1])).toBe(false);
    const started = performance.now();
    expect(await ok(unique, Array.from({ length: 50_000 }, (_, i) => ({ id: i })))).toBe(true);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("a nullable Zod v3 enum advertises null", () => {
    const schema = {
      safeParse: () => ({ success: true, data: null }),
      _def: { typeName: "ZodNullable", innerType: { safeParse: () => ({ success: true }), _def: { typeName: "ZodEnum", values: ["x", "y"] } } }
    };
    expect(toJsonSchema(schema as never)).toEqual({ type: ["string", "null"], enum: ["x", "y", null] });
  });
});

describe("1.7.3: approval prompt", () => {
  it("says when the shown arguments differ from what the tool receives", async () => {
    const bridge = createAgentBridge();
    const received = vi.fn();
    bridge.registerTool({
      name: "wipe",
      description: "Delete",
      destructive: true,
      handler: (args: unknown) => (received(args), "ok")
    } as never);
    render(
      <AgentProvider bridge={bridge}>
        <AgentGuard />
      </AgentProvider>
    );
    const run = async (args: object) => {
      let done!: Promise<unknown>;
      await act(async () => {
        done = bridge.callTool("wipe", args);
        await new Promise((r) => setTimeout(r, 0));
      });
      const pending = bridge.getSnapshot().pendingApprovals[0]!;
      const note = screen.queryByText(/Shortened or redacted for display/);
      await act(async () => {
        bridge.approve(pending.id);
        await done;
      });
      return { altered: pending.argsAltered, note: note !== null };
    };
    const ids = Array.from({ length: 150 }, (_, i) => i);
    expect(await run({ ids })).toEqual({ altered: true, note: true });
    expect(received).toHaveBeenLastCalledWith({ ids });
    expect(await run({ id: 1 })).toEqual({ altered: undefined, note: false });
  });
});
