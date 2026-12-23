import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcpMessage } from "../cli";
import { createAgentBridge, scanDeclarativeTools, validateArgs } from "../index";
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function clearModelContext(): void {
  for (const host of [document, navigator]) {
    delete (host as unknown as Record<string, unknown>).modelContext;
  }
}

type AgentSubmitEvent = Event & {
  agentInvoked?: boolean;
  respondWith?: (value: unknown) => void;
};

describe("v1.6.0 independent review fixes", () => {
  beforeEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("R1. toolautosubmit works for a form inside an open shadow root (agentInvoked, respondWith, activity state)", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <form toolname="s" tooldescription="Search" toolautosubmit>
        <input name="q" /><button type="submit">Go</button>
      </form>`;
    const form = shadow.querySelector("form")!;
    const seen: Array<boolean | undefined> = [];
    form.addEventListener("submit", (event) => {
      const e = event as AgentSubmitEvent;
      seen.push(e.agentInvoked);
      e.preventDefault();
      e.respondWith?.(Promise.resolve({ found: 3 }));
    });
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: shadow, emitActivityEvents: true });

    await expect(bridge.callTool("s", { q: "x" })).resolves.toMatchObject({
      ok: true,
      data: { found: 3 }
    });
    expect(seen).toEqual([true]);
    // Activity state was cleared by the submit inside the shadow root
    expect(form.hasAttribute("data-tool-form-active")).toBe(false);
    stop();
    bridge.destroy();
  });

  it("R1b. a user reset of an active form sends exactly one toolcancel (window + root listeners)", async () => {
    document.body.innerHTML = `<form toolname="r" tooldescription="d"><input name="a" /></form>`;
    const form = document.querySelector("form")!;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, emitActivityEvents: true });
    const cancel = vi.fn();
    window.addEventListener("toolcancel", cancel);
    await bridge.callTool("r", { a: "x" });
    expect(form.hasAttribute("data-tool-form-active")).toBe(true);
    form.reset();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(form.hasAttribute("data-tool-form-active")).toBe(false);
    window.removeEventListener("toolcancel", cancel);
    stop();
    bridge.destroy();
  });

  it("R2. a pattern is only advertised when its anchored form fits the 256-char limit, so calls never fail on length", async () => {
    const fits = "a".repeat(250); // anchored: 256
    const tooLong = "b".repeat(251); // anchored: 257
    document.body.innerHTML = `
      <form toolname="p" tooldescription="d">
        <input name="ok" pattern="${fits}" /><input name="long" pattern="${tooLong}" />
      </form>`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const props = bridge.listTools()[0]!.inputSchema.properties!;
    expect(props.ok!.pattern).toBe(`^(?:${fits})$`);
    expect(props.long).not.toHaveProperty("pattern");
    await expect(bridge.callTool("p", { ok: fits, long: tooLong })).resolves.toMatchObject({
      ok: true
    });
    stop();
    bridge.destroy();
  });

  it("R3/R4. ReDoS guard: disjoint class alternatives are allowed, overlapping first-character sets (incl. \\f, \\v, \\xHH) are rejected, fast", async () => {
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

  it("R5/R6. OUTPUT_SCHEMA_MISMATCH keeps the returned value and says not to retry; no extra page round-trip after tools/list", async () => {
    let evaluateCalls = 0;
    const tools = [
      {
        name: "objstr",
        description: "returns a string despite an object outputSchema",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object" },
        confirm: "never",
        destructive: false,
        readOnlyHint: false,
        consequentialHint: true
      },
      {
        name: "plain",
        description: "plain",
        inputSchema: { type: "object", properties: {} },
        confirm: "never",
        destructive: false,
        readOnlyHint: true,
        consequentialHint: false
      }
    ];
    const page = {
      evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        evaluateCalls += 1;
        const prev = window.__DOM2MCP__;
        window.__DOM2MCP__ = {
          version: "test",
          listTools: () => tools as never,
          callTool: (async (name: string) => ({
            ok: true,
            data: name === "objstr" ? "order #42 placed" : "plain text",
            auditId: "a",
            durationMs: 1
          })) as never,
          getContext: () => ({}),
          listResources: () => [],
          readResource: () => null,
          whenReady: async () => undefined,
          detectWebMcpSupport: () => ({}) as never
        };
        try {
          return await fn(arg);
        } finally {
          window.__DOM2MCP__ = prev;
        }
      }
    } as PlaywrightPageLike;
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { page });
    evaluateCalls = 0;
    const plain = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "plain", arguments: {} } },
      { page }
    );
    expect(plain?.result).toMatchObject({ isError: false });
    expect(evaluateCalls).toBe(1); // only the call itself

    const bad = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "objstr", arguments: {} } },
      { page }
    );
    const text = (bad?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(bad?.result).toMatchObject({ isError: true });
    expect(text).toContain("[OUTPUT_SCHEMA_MISMATCH]");
    expect(text).toContain("order #42 placed");
    expect(text).toMatch(/do not retry/i);

    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 4, method: "initialize" }, { page });
    expect((init?.result as { instructions: string }).instructions).toContain("OUTPUT_SCHEMA_MISMATCH");
  });

  it("R7. observe: changing an <option>/radio value attribute updates the enum", async () => {
    document.body.innerHTML = `
      <form toolname="o" tooldescription="d">
        <select name="c"><option value="a">A</option><option value="b">B</option></select>
        <input type="radio" name="r" value="x" /><input type="radio" name="r" value="y" />
      </form>`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    document.querySelector("option")!.setAttribute("value", "z");
    document.querySelector('input[type="radio"]')!.setAttribute("value", "w");
    await flush();
    const props = bridge.listTools()[0]!.inputSchema.properties!;
    expect(props.c!.enum).toEqual(["z", "b"]);
    expect(props.r!.enum).toEqual(["w", "y"]);
    await expect(bridge.callTool("o", { c: "z", r: "w" })).resolves.toMatchObject({ ok: true });
    stop();
    bridge.destroy();
  });

  it("R8. a pattern that is invalid under the HTML `v` flag is dropped when the engine supports `v`", () => {
    let supportsV = true;
    try {
      new RegExp("", "v");
    } catch {
      supportsV = false;
    }
    document.body.innerHTML = `<form toolname="v" tooldescription="d"><input name="slug" pattern="[a-z-_]+" /></form>`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const slug = bridge.listTools()[0]!.inputSchema.properties!.slug!;
    if (supportsV) {
      expect(slug).not.toHaveProperty("pattern");
    } else {
      expect(slug.pattern).toBe("^(?:[a-z-_]+)$");
    }
    stop();
    bridge.destroy();
  });

  it("R9. observe: a schema change during an in-flight call waits for the call before re-registering", async () => {
    document.body.innerHTML = `
      <form toolname="f" tooldescription="d" toolautosubmit>
        <input name="country" /><button type="submit">Go</button>
      </form>`;
    const form = document.querySelector("form")!;
    let answer: (value: unknown) => void = () => undefined;
    form.addEventListener("submit", (event) => {
      const e = event as AgentSubmitEvent;
      e.preventDefault();
      // The page reacts to the agent's input by adding a field, then answers later.
      form.insertAdjacentHTML("afterbegin", `<input name="state" />`);
      e.respondWith?.(new Promise((resolve) => (answer = resolve)));
    });
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const unregisterSpy = vi.fn();
    const originalRegister = bridge.registerTool.bind(bridge);
    vi.spyOn(bridge, "registerTool").mockImplementation(((def: never) => {
      const off = originalRegister(def);
      return () => {
        unregisterSpy();
        off();
      };
    }) as never);
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });

    const pending = bridge.callTool("f", { country: "US" });
    await flush();
    await flush();
    // The tool is still registered with the old schema while the call runs
    expect(unregisterSpy).not.toHaveBeenCalled();
    expect(Object.keys(bridge.listTools()[0]!.inputSchema.properties!)).toEqual(["country"]);

    answer({ done: true });
    await expect(pending).resolves.toMatchObject({ ok: true, data: { done: true } });
    await flush();
    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(bridge.listTools()[0]!.inputSchema.properties!).sort()).toEqual([
      "country",
      "state"
    ]);
    stop();
    bridge.destroy();
  });
});

describe("dev-only warning for schema patterns the ReDoS guard rejects", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("R10. warns once per tool + property at registration (registerTool and scanDeclarativeTools), not in production", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const def = {
      name: "w1",
      description: "d",
      inputSchema: {
        type: "object" as const,
        properties: {
          bad: { type: "string" as const, pattern: "^(a|ab|a)+$" },
          ok: { type: "string" as const, pattern: "^([a-z]|[0-9])+$" }
        }
      },
      handler: () => "x"
    };
    bridge.registerTool(def);
    bridge.registerTool(def); // re-registration: no second warning
    const patternWarnings = () =>
      warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("schema pattern"));
    expect(patternWarnings()).toHaveLength(1);
    expect(patternWarnings()[0]).toContain('Tool "w1"');
    expect(patternWarnings()[0]).toContain("args.bad");
    expect(patternWarnings()[0]).toContain("ReDoS guard");

    document.body.innerHTML = `<form toolname="w2" tooldescription="d"><input name="code" pattern="(a|a)*" /></form>`;
    const stop = scanDeclarativeTools({ bridge, root: document });
    expect(patternWarnings()).toHaveLength(2);
    expect(patternWarnings()[1]).toContain('Tool "w2"');
    expect(patternWarnings()[1]).toContain("args.code");
    stop();

    vi.stubEnv("NODE_ENV", "production");
    bridge.registerTool({ ...def, name: "w3" });
    expect(patternWarnings()).toHaveLength(2);
    bridge.destroy();
  });
});
