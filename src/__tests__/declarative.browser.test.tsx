import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentBridge, scanDeclarativeTools, validateArgs } from "../index";

describe("submitting", () => {
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearModelContext();
    delete window.__DOM2MCP__;
  });

  it("submits plain HTML forms with requestSubmit() (real submit path) and decorates the real event", async () => {
    document.body.innerHTML = `
        <form toolname="newsletter" tooldescription="Subscribe" toolautosubmit action="/subscribe">
          <input name="email" type="email" />
          <button type="submit" id="go">Go</button>
        </form>`;
    const form = document.querySelector("form")!;
    const seen: Array<{ agentInvoked?: boolean; submitter?: unknown }> = [];
    form.addEventListener("submit", (event) => {
      seen.push({
        agentInvoked: (event as Event & { agentInvoked?: boolean }).agentInvoked,
        submitter: (event as SubmitEvent).submitter
      });
      event.preventDefault();
    });
    const requestSubmit = vi.spyOn(form, "requestSubmit");

    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const result = await bridge.callTool("newsletter", { email: "a@b.co" });

    expect(requestSubmit).toHaveBeenCalledWith(document.getElementById("go"));
    expect(seen).toEqual([{ agentInvoked: true, submitter: document.getElementById("go") }]);
    expect(result).toMatchObject({
      ok: true,
      data: { submitted: true, defaultPrevented: true, values: { email: "a@b.co" } }
    });
    stop();
    bridge.destroy();
    document.body.innerHTML = "";
  });

  it("reports validation_failed when constraint validation blocks the submit", async () => {
    document.body.innerHTML = `
        <form toolname="signup" tooldescription="Sign up" toolautosubmit>
          <input name="name" />
          <input name="code" pattern="[0-9]{4}" />
          <button type="submit">Go</button>
        </form>`;
    const onSubmit = vi.fn((e: Event) => e.preventDefault());
    document.querySelector("form")!.addEventListener("submit", onSubmit);
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });

    // The derived schema enforces the pattern, so bypass it by leaving the field
    // invalid through a value the browser rejects but the schema never sees.
    const input = document.querySelector<HTMLInputElement>('input[name="code"]')!;
    input.setCustomValidity("server says no");
    const result = await bridge.callTool("signup", { name: "Ada" });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      data: { submitted: false, reason: "validation_failed", values: { name: "Ada" } }
    });
    stop();
    bridge.destroy();
    document.body.innerHTML = "";
  });
});

describe("form discovery", () => {
  function clearMockModelContext(): void {
    for (const host of [document, navigator]) {
      try {
        delete (host as unknown as Record<string, unknown>).modelContext;
      } catch {
        Object.defineProperty(host, "modelContext", {
          configurable: true,
          writable: true,
          value: undefined
        });
      }
    }
  }
  beforeEach(() => {
    clearMockModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    cleanup();
    clearMockModelContext();
    delete window.__DOM2MCP__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("scanDeclarativeTools discovers forms, derives JSON Schema, updates React controlled inputs, honors toolautosubmit & approvals, and cleans up", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    const submittedValues: Array<Record<string, unknown>> = [];

    function ReactSearchForm() {
      const [query, setQuery] = useState("");
      return (
        <form
          toolname="catalog_search"
          tooldescription="Search storefront catalog"
          toolautosubmit=""
          onSubmit={(e) => {
            e.preventDefault();
            submittedValues.push({ query });
          }}
        >
          <input
            name="query"
            type="text"
            required
            minLength={2}
            pattern="^[a-zA-Z0-9 ]+$"
            toolparamdescription="Search keywords"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <input name="maxPrice" type="number" min={1} max={500} />
          <input name="inStock" type="checkbox" />
          <input name="tags" type="checkbox" value="wireless" />
          <input name="tags" type="checkbox" value="rgb" />
          <input name="sort" type="radio" value="price" />
          <input name="sort" type="radio" value="rating" />
          <select name="category">
            <option value="keyboards">Keyboards</option>
            <option value="mice">Mice</option>
          </select>
          <textarea name="notes" maxLength={100} />
          <input name="csrf" type="hidden" defaultValue="ignored" />
          <button type="submit">Go</button>
        </form>
      );
    }

    const container = document.createElement("div");
    container.innerHTML = `
        <form toolname="draft_note" tooldescription="Fill note without auto-submit">
          <label for="note-body">Note Body</label>
          <input id="note-body" name="body" required />
          <button type="submit">Save</button>
        </form>
      `;
    document.body.appendChild(container);
    const draftSubmitSpy = vi.fn((e: Event) => e.preventDefault());
    container.querySelector("form")!.addEventListener("submit", draftSubmitSpy);

    render(<ReactSearchForm />);

    const cleanupScan = scanDeclarativeTools({ bridge });
    const searchTool = bridge.listTools().find((t) => t.name === "catalog_search");
    expect(searchTool).toBeDefined();
    expect(searchTool?.inputSchema.additionalProperties).toBe(false);
    expect(searchTool?.inputSchema.required).toEqual(["query"]);
    expect(searchTool?.inputSchema.properties?.query).toMatchObject({
      type: "string",
      description: "Search keywords",
      minLength: 2,
      // HTML `pattern` is anchored the way browsers apply it: ^(?:...)$ (v1.6.0+)
      pattern: "^(?:^[a-zA-Z0-9 ]+$)$"
    });
    expect(searchTool?.inputSchema.properties?.maxPrice).toMatchObject({
      type: "number",
      minimum: 1,
      maximum: 500
    });
    expect(searchTool?.inputSchema.properties?.inStock).toEqual({ type: "boolean" });
    expect(searchTool?.inputSchema.properties?.tags).toEqual({
      type: "array",
      items: { type: "string", enum: ["wireless", "rgb"] }
    });
    expect(searchTool?.inputSchema.properties?.sort).toEqual({
      type: "string",
      enum: ["price", "rating"]
    });
    expect(searchTool?.inputSchema.properties?.category).toEqual({
      type: "string",
      enum: ["keyboards", "mice"]
    });
    expect(searchTool?.inputSchema.properties?.csrf).toBeUndefined();

    // Rejects invalid bounds before touching DOM
    expect(await bridge.callTool("catalog_search", { query: "kb", maxPrice: 999 })).toMatchObject({
      ok: false,
      code: "VALIDATION_ERROR"
    });

    // Updates React controlled input via native setter & submits with toolautosubmit
    const okRes = await act(async () =>
      bridge.callTool("catalog_search", {
        query: "mechanical",
        maxPrice: 200,
        inStock: true,
        tags: ["wireless"],
        sort: "rating",
        category: "keyboards",
        notes: "quiet switches"
      })
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toMatchObject({ toolName: "catalog_search", submitted: true });
    expect(submittedValues).toEqual([{ query: "mechanical" }]);

    // Form without toolautosubmit populates fields without silently submitting
    const draftRes = await bridge.callTool("draft_note", { body: "hello" });
    expect(draftRes.ok).toBe(true);
    expect(draftRes.data).toMatchObject({
      toolName: "draft_note",
      submitted: false,
      reason: "toolautosubmit_not_set"
    });
    expect(draftSubmitSpy).not.toHaveBeenCalled();
    expect((container.querySelector("#note-body") as HTMLInputElement).value).toBe("hello");

    // Idempotent cleanup unregisters discovered forms
    cleanupScan();
    cleanupScan();
    expect(bridge.listTools()).toHaveLength(0);

    // Honors confirm: "always" approval guard
    const guardedCleanup = scanDeclarativeTools({
      root: container,
      bridge,
      confirm: "always"
    });
    const guardedCall = bridge.callTool("draft_note", { body: "guarded" });
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    bridge.reject(bridge.getPendingApprovals()[0]!.id, "blocked");
    expect(await guardedCall).toMatchObject({ ok: false, code: "APPROVAL_REJECTED" });
    guardedCleanup();
    container.remove();
    bridge.destroy();
  });
});

describe("declarative patterns", () => {
  it("patterns read differently under u and v are not advertised", () => {
    document.body.innerHTML = `<form toolname="uv" tooldescription="d">
        <input name="a" pattern="[\\w&&\\d]+" /><input name="b" pattern="[a[b]]" />
        <input name="c" pattern="[a-z]+-[0-9]+" /><input name="d" pattern="\\[x\\]" /></form>`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const props = bridge.listTools()[0]!.inputSchema.properties!;
    expect(props.a).not.toHaveProperty("pattern");
    expect(props.b).not.toHaveProperty("pattern");
    expect(props.c!.pattern).toBe("^(?:[a-z]+-[0-9]+)$");
    expect(props.d!.pattern).toBe("^(?:\\[x\\])$");
    stop();
    bridge.destroy();
  });
});

describe("declarative HTML pattern semantics", () => {
  const patternSchema = (pattern: string) => ({
    type: "object",
    properties: { v: { type: "string", pattern } }
  });
  const SUPPORTS_V = (() => {
    try {
      new RegExp("", "v");
      return true;
    } catch {
      return false;
    }
  })();

  it("HTML patterns are matched per code point, as the browser does", async () => {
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

  it.skipIf(!SUPPORTS_V)("patterns that only exist with the v flag are not advertised", () => {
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

describe("shadow roots, resets and live updates", () => {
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
  beforeEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    clearModelContext();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("toolautosubmit works for a form inside an open shadow root (agentInvoked, respondWith, activity state)", async () => {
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

  it("a user reset of an active form sends exactly one toolcancel (window + root listeners)", async () => {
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

  it("a pattern is only advertised when its anchored form fits the 256-char limit, so calls never fail on length", async () => {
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

  it("rescans schema when an external form-associated control changes", async () => {
    document.body.innerHTML = `
      <form id="ext-form" toolname="ext" tooldescription="External controls"></form>
      <input id="ext-input" form="ext-form" name="q" />`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    expect(bridge.listTools()[0]!.inputSchema.required ?? []).toEqual([]);

    const input = document.getElementById("ext-input")!;
    input.setAttribute("required", "");
    await flush();
    expect(bridge.listTools()[0]!.inputSchema.required).toEqual(["q"]);
    stop();
    bridge.destroy();
  });

  it("rescans the schema when a control joins the form through its `form` attribute", async () => {
    document.body.innerHTML = `
      <form id="ext-form" toolname="ext" tooldescription="External controls"><input name="q" /></form>
      <input id="ext-input" name="city" />`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    const params = () => Object.keys(bridge.listTools()[0]!.inputSchema.properties ?? {});
    expect(params()).toEqual(["q"]);

    document.getElementById("ext-input")!.setAttribute("form", "ext-form");
    await flush();
    expect(params()).toEqual(["q", "city"]);
    stop();
    bridge.destroy();
  });

  it.each<[string, (city: Element, form: Element) => void, string[]]>([
    ["loses its `form` attribute", (city) => city.removeAttribute("form"), ["q"]],
    ["points to another form", (city) => city.setAttribute("form", "other"), ["q"]],
    ["is removed from the page", (city) => city.remove(), ["q"]],
    ["loses the form because its id changes", (_, form) => form.setAttribute("id", "new"), ["q"]],
    [
      "is added to the page",
      (city) => city.insertAdjacentHTML("afterend", `<input form="ext-form" name="late" />`),
      ["q", "city", "late"]
    ]
  ])("rescans the schema when a control outside the form %s", async (_, change, expected) => {
    document.body.innerHTML = `
      <form id="ext-form" toolname="ext" tooldescription="External controls"><input name="q" /></form>
      <input id="ext-input" form="ext-form" name="city" required />`;
    const form = document.querySelector("form")!;
    form.addEventListener("submit", (event) => event.preventDefault());
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    expect(bridge.listTools()[0]!.inputSchema.required).toEqual(["city"]);

    change(document.getElementById("ext-input")!, form);
    await flush();
    expect(Object.keys(bridge.listTools()[0]!.inputSchema.properties ?? {})).toEqual(expected);
    const { ok } = await bridge.callTool("ext", { q: "x" });
    expect(ok).toBe(!expected.includes("city"));
    stop();
    bridge.destroy();
  });

  it("observe: a change elsewhere on the page does not register the form again", async () => {
    document.body.innerHTML = `
      <form id="ext-form" toolname="ext" tooldescription="External controls"><input name="q" /></form>
      <input form="ext-form" name="city" />`;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    const register = vi.spyOn(bridge, "registerTool");
    document.body.append(document.createElement("p"), document.createElement("input"));
    await flush();
    expect(register).not.toHaveBeenCalled();
    stop();
    bridge.destroy();
  });

  it("observe: changing an <option>/radio value attribute updates the enum", async () => {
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

  it("a pattern that is invalid under the HTML `v` flag is dropped when the engine supports `v`", () => {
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

  it("observe: a schema change during an in-flight call waits for the call before re-registering", async () => {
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

describe("observe and activity events", () => {
  function setDocumentModelContext(mock: unknown): void {
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      writable: true,
      value: mock
    });
  }
  function clearModelContext(): void {
    for (const host of [document, navigator]) {
      delete (host as unknown as Record<string, unknown>).modelContext;
    }
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  beforeEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
  });
  afterEach(() => {
    clearModelContext();
    delete window.__DOM2MCP__;
    cleanup();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("exports HTML pattern anchored like the browser applies it and rejects partial matches", async () => {
    document.body.innerHTML = `
        <form toolname="zip" tooldescription="Zip" toolautosubmit>
          <input name="zip" pattern="\\d{5}" required />
          <input name="bad" pattern="(" />
          <button type="submit">Go</button>
        </form>`;
    const onSubmit = vi.fn((e: Event) => e.preventDefault());
    document.querySelector("form")!.addEventListener("submit", onSubmit);
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const props = bridge.listTools()[0]!.inputSchema.properties!;
    expect(props.zip!.pattern).toBe("^(?:\\d{5})$");
    expect(props.bad).not.toHaveProperty("pattern");

    const res = await bridge.callTool("zip", { zip: "abc12345x" });
    expect(res).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });
    expect(onSubmit).not.toHaveBeenCalled();
    await expect(bridge.callTool("zip", { zip: "12345" })).resolves.toMatchObject({
      ok: true,
      data: { submitted: true }
    });
    stop();
    bridge.destroy();
  });

  it("reports the real submit even when an ancestor capture listener stops propagation, and respondWith works for capture handlers", async () => {
    document.body.innerHTML = `
        <div id="root">
          <form toolname="t2" tooldescription="d" toolautosubmit><input name="a" /><button type="submit">Go</button></form>
        </div>`;
    const handled = vi.fn();
    document.getElementById("root")!.addEventListener(
      "submit",
      (event) => {
        handled((event as Event & { agentInvoked?: boolean }).agentInvoked);
        event.preventDefault();
        event.stopPropagation();
      },
      { capture: true }
    );
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const res = await bridge.callTool("t2", { a: "x" });
    expect(handled).toHaveBeenCalledWith(true);
    expect(res).toMatchObject({ ok: true, data: { submitted: true, defaultPrevented: true } });
    stop();

    // document-level capture handler answering through respondWith
    document.body.innerHTML = `<form toolname="t3" tooldescription="d" toolautosubmit><button type="submit">Go</button></form>`;
    const onDocSubmit = (event: Event) => {
      event.preventDefault();
      (event as Event & { respondWith?: (v: unknown) => void }).respondWith?.(
        Promise.resolve({ answer: 42 })
      );
    };
    document.addEventListener("submit", onDocSubmit, { capture: true });
    const stop2 = scanDeclarativeTools({ bridge, root: document });
    await expect(bridge.callTool("t3", {})).resolves.toMatchObject({
      ok: true,
      data: { answer: 42 }
    });
    document.removeEventListener("submit", onDocSubmit, { capture: true });
    stop2();
    bridge.destroy();
  });

  it("observe: tracks added/removed/renamed forms with one re-scan per microtask batch and disconnects on cleanup", async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const register = vi.spyOn(bridge, "registerTool");
    const stop = scanDeclarativeTools({ bridge, root: document, observe: true });
    expect(bridge.listTools()).toHaveLength(0);

    // Many synchronous mutations -> a single re-scan
    for (let i = 0; i < 20; i += 1) {
      const form = document.createElement("form");
      form.setAttribute("toolname", `f${i}`);
      form.setAttribute("tooldescription", `Form ${i}`);
      form.innerHTML = `<input name="q" />`;
      document.body.appendChild(form);
    }
    const listSpy = vi.spyOn(bridge, "listTools");
    await flush();
    expect(listSpy).toHaveBeenCalledTimes(1); // one takenNames snapshot = one re-scan
    expect(register).toHaveBeenCalledTimes(20);
    expect(bridge.listTools()).toHaveLength(20);

    // Rename, change controls, remove
    const forms = Array.from(document.querySelectorAll("form"));
    forms[0]!.setAttribute("toolname", "renamed");
    forms[1]!.insertAdjacentHTML("beforeend", `<input name="extra" required />`);
    forms[2]!.remove();
    await flush();
    const names = bridge.listTools().map((t) => t.name);
    expect(names).toContain("renamed");
    expect(names).not.toContain("f0");
    expect(names).not.toContain("f2");
    expect(bridge.listTools().find((t) => t.name === "f1")!.inputSchema.required).toEqual([
      "extra"
    ]);

    stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(bridge.listTools()).toHaveLength(0);
    // No re-scan after cleanup
    document.body.appendChild(Object.assign(document.createElement("form"), {}));
    document.querySelector("form")!.setAttribute("toolname", "late");
    await flush();
    expect(bridge.listTools()).toHaveLength(0);
    bridge.destroy();
  });

  it("emitActivityEvents: fallback-only toolactivated/toolcancel + data attributes, never with native WebMCP", async () => {
    document.body.innerHTML = `<form toolname="draft" tooldescription="Draft"><input name="q" /><button type="submit">Go</button></form>`;
    const form = document.querySelector("form")!;
    const events: string[] = [];
    const onActivated = (e: Event) =>
      events.push(`activated:${(e as Event & { toolName?: string }).toolName}`);
    const onCancel = (e: Event) =>
      events.push(`cancel:${(e as Event & { toolName?: string }).toolName}`);
    window.addEventListener("toolactivated", onActivated);
    window.addEventListener("toolcancel", onCancel);
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    let stop = scanDeclarativeTools({ bridge, root: document, emitActivityEvents: true });
    await bridge.callTool("draft", { q: "hi" });
    expect(events).toEqual(["activated:draft"]);
    expect(form.hasAttribute("data-tool-form-active")).toBe(true);
    expect(form.querySelector("button")!.hasAttribute("data-tool-submit-active")).toBe(true);
    form.reset();
    expect(events).toEqual(["activated:draft", "cancel:draft"]);
    expect(form.hasAttribute("data-tool-form-active")).toBe(false);
    // Only the listener that guards native submits stays while the form is registered.
    expect(addSpy.mock.calls.length - removeSpy.mock.calls.length).toBe(1);

    // Cleanup while active removes the listeners and attributes
    await bridge.callTool("draft", { q: "again" });
    stop();
    expect(form.hasAttribute("data-tool-form-active")).toBe(false);
    expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);

    // Native WebMCP present -> nothing emitted
    events.length = 0;
    setDocumentModelContext({ registerTool: () => Promise.resolve() });
    stop = scanDeclarativeTools({ bridge, root: document, emitActivityEvents: true });
    await bridge.callTool("draft", { q: "x" });
    expect(events).toEqual([]);
    expect(form.hasAttribute("data-tool-form-active")).toBe(false);

    // Default: off
    clearModelContext();
    stop();
    stop = scanDeclarativeTools({ bridge, root: document });
    await bridge.callTool("draft", { q: "x" });
    expect(events).toEqual([]);
    stop();
    window.removeEventListener("toolactivated", onActivated);
    window.removeEventListener("toolcancel", onCancel);
    bridge.destroy();
  });
});

describe("filling forms like a person would", () => {
  const form = () => document.querySelector("form")!;
  function scan(html: string, confirm: "always" | "never" = "never") {
    document.body.innerHTML = html;
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    const stop = scanDeclarativeTools({ bridge, root: document, confirm });
    return {
      bridge,
      done: () => {
        stop();
        bridge.destroy();
        document.body.innerHTML = "";
      }
    };
  }

  it("fills the inputs that exist now, not those from the scan", async () => {
    const { bridge, done } = scan(
      `<form toolname="t" tooldescription="T"><input name="q" /></form>`
    );
    form().innerHTML = `<input name="q" />`;
    expect(await bridge.callTool("t", { q: "hi" })).toMatchObject({ ok: true });
    expect(form().querySelector("input")!.value).toBe("hi");
    done();
  });

  it("leaves read-only and disabled fields alone", async () => {
    const { bridge, done } = scan(`<form toolname="t" tooldescription="T">
      <input name="price" value="10" readonly />
      <fieldset disabled><input name="vip" /></fieldset>
      <input name="q" />
    </form>`);
    expect(Object.keys(bridge.listTools()[0]!.inputSchema.properties!)).toEqual(["q"]);
    const q = form().querySelector<HTMLInputElement>("[name=q]")!;
    q.readOnly = true;
    expect(await bridge.callTool("t", { q: "x" })).toMatchObject({ ok: false });
    expect(q.value).toBe("");
    done();
  });

  it("updates controlled React checkboxes and radios", async () => {
    document.body.innerHTML = "";
    const bridge = createAgentBridge({ exposeGlobal: false, defaultConfirm: "never" });
    function Form() {
      const [on, setOn] = useState(false);
      const [plan, setPlan] = useState("a");
      return (
        <form toolname="prefs" tooldescription="Prefs">
          <input type="checkbox" name="on" checked={on} onChange={(e) => setOn(e.target.checked)} />
          {["a", "b"].map((value) => (
            <input
              key={value}
              type="radio"
              name="plan"
              value={value}
              checked={plan === value}
              onChange={() => setPlan(value)}
            />
          ))}
          <output>{`${on}-${plan}`}</output>
        </form>
      );
    }
    render(<Form />);
    const stop = scanDeclarativeTools({ bridge, root: document });
    await act(async () => {
      expect(await bridge.callTool("prefs", { on: true, plan: "b" })).toMatchObject({ ok: true });
    });
    expect(document.querySelector("output")!.textContent).toBe("true-b");
    stop();
    bridge.destroy();
    cleanup();
  });

  it("reports a checkbox that refuses the value", async () => {
    const { bridge, done } = scan(
      `<form toolname="t" tooldescription="T"><input type="checkbox" name="ok" /></form>`
    );
    form()
      .querySelector("input")!
      .addEventListener("click", (event) => event.preventDefault());
    expect(await bridge.callTool("t", { ok: true })).toMatchObject({ ok: false });
    done();
  });

  it("does not submit while every submit button is disabled, and finds buttons outside the form", async () => {
    const { bridge, done } = scan(`
      <form id="f" toolname="t" tooldescription="T" toolautosubmit><input name="q" /></form>
      <button form="f" disabled>Go</button>`);
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form().addEventListener("submit", submitted);
    expect(await bridge.callTool("t", { q: "x" })).toMatchObject({
      data: { submitted: false, reason: "submit_disabled" }
    });
    const button = document.querySelector("button")!;
    button.disabled = false;
    expect(await bridge.callTool("t", { q: "x" })).toMatchObject({ data: { submitted: true } });
    expect((submitted.mock.calls[0]![0] as SubmitEvent).submitter).toBe(button);
    done();
  });

  it("waits for a form library that enables the button after async validation", async () => {
    const { bridge, done } = scan(
      `<form toolname="t" tooldescription="T" toolautosubmit><input name="q" /><button disabled>Go</button></form>`
    );
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form().addEventListener("submit", submitted);
    form().addEventListener("input", () =>
      setTimeout(() => {
        form().querySelector("button")!.disabled = false;
      }, 80)
    );
    expect(await bridge.callTool("t", { q: "x" })).toMatchObject({ data: { submitted: true } });
    expect(submitted).toHaveBeenCalledTimes(1);
    done();
  });

  it("a password field does not switch off the app's own redactKeys", async () => {
    document.body.innerHTML = `<form toolname="t" tooldescription="T"><input name="iban" /><input type="password" name="pin" /></form>`;
    const bridge = createAgentBridge({
      exposeGlobal: false,
      defaultConfirm: "never",
      sanitize: { redactKeys: ["iban"] }
    });
    const stop = scanDeclarativeTools({ bridge, root: document });
    const result = await bridge.callTool("t", { iban: "DE123", pin: "hunter2" });
    const seen = JSON.stringify([result, bridge.getAuditLog()]);
    expect(seen).not.toMatch(/DE123|hunter2/);
    stop();
    bridge.destroy();
  });

  it("returns the clamped range value and never a password", async () => {
    const { bridge, done } = scan(`<form toolname="t" tooldescription="T">
      <input type="range" name="vol" min="0" max="10" step="5" /><input type="password" name="pin" />
    </form>`);
    const result = await bridge.callTool("t", { vol: 10, pin: "hunter2" });
    expect(result).toMatchObject({ ok: true, data: { values: { vol: 10, pin: "[REDACTED]" } } });
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(bridge.getAuditLog())).not.toContain("hunter2");
    done();
  });

  it("describes a field by its label text only", () => {
    const { bridge, done } = scan(`<form toolname="t" tooldescription="T">
      <label>Size <select name="size"><option>Small</option><option>Large</option></select></label>
    </form>`);
    const { size } = bridge.listTools()[0]!.inputSchema.properties!;
    expect(JSON.stringify((size as { description?: string }).description)).not.toContain("Large");
    done();
  });

  it("survives forms whose controls are named like form methods", async () => {
    const { bridge, done } = scan(`
      <form toolname="bad" tooldescription="B"><input name="getAttribute" /></form>
      <form toolname="t" tooldescription="T" toolautosubmit><input name="requestSubmit" /><button>Go</button></form>
    `);
    expect(bridge.listTools().map((tool) => tool.name)).toContain("t");
    const submitted = vi.fn((event: Event) => event.preventDefault());
    document.querySelectorAll("form")[1]!.addEventListener("submit", submitted);
    expect(await bridge.callTool("t", { requestSubmit: "x" })).toMatchObject({
      data: { submitted: true }
    });
    expect(submitted).toHaveBeenCalledTimes(1);
    done();
  });

  it("holds the browser agent's own submit until a person approves it", async () => {
    const { bridge, done } = scan(
      `<form toolname="t" tooldescription="T" toolautosubmit><input name="q" value="x" /><button>Go</button></form>`,
      "always"
    );
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form().addEventListener("submit", submitted);
    const native = (agentInvoked: boolean) => {
      const respondWith = vi.fn((result: Promise<unknown>) => void result.catch(() => undefined));
      const event = new Event("submit", { bubbles: true, cancelable: true });
      form().dispatchEvent(Object.assign(event, { agentInvoked, respondWith }));
      return respondWith;
    };

    native(false); // a person pressed the button
    expect(submitted).toHaveBeenCalledTimes(1);

    const respondWith = native(true);
    expect(submitted).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(bridge.getPendingApprovals()).toHaveLength(1));
    expect(bridge.getPendingApprovals()[0]!.args).toEqual({ q: "x" });
    bridge.approve(bridge.getPendingApprovals()[0]!.id);
    expect(await respondWith.mock.calls[0]![0]).toMatchObject({ submitted: true });
    expect(submitted).toHaveBeenCalledTimes(2);
    done();
  });
});
