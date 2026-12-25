import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { StandardSchemaLike } from "../index";
import { createAgentBridge, scanDeclarativeTools, toJsonSchema, validateArgs } from "../index";

describe("conversion and validation", () => {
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

  it("converts duck-typed Zod v3 schemas to JSON Schema preserving descriptions and checks", () => {
    const zodV3Schema = {
      description: "Create invoice payload",
      _def: {
        typeName: "ZodObject",
        shape: () => ({
          customerEmail: {
            description: "Billing email",
            _def: {
              typeName: "ZodString",
              checks: [
                { kind: "min", value: 5 },
                { kind: "max", value: 120 }
              ]
            }
          },
          amount: {
            _def: {
              typeName: "ZodNumber",
              checks: [{ kind: "min", value: 1 }]
            }
          },
          currency: {
            _def: {
              typeName: "ZodDefault",
              defaultValue: () => "USD",
              innerType: {
                _def: { typeName: "ZodEnum", values: ["USD", "EUR"] }
              }
            }
          },
          tags: {
            _def: {
              typeName: "ZodOptional",
              innerType: {
                _def: {
                  typeName: "ZodArray",
                  type: { _def: { typeName: "ZodString" } }
                }
              }
            }
          },
          note: {
            _def: {
              typeName: "ZodNullable",
              innerType: { _def: { typeName: "ZodString" } }
            }
          },
          kind: {
            _def: { typeName: "ZodLiteral", value: "invoice" }
          },
          paid: {
            _def: { typeName: "ZodBoolean" }
          }
        })
      }
    };

    const json = toJsonSchema(zodV3Schema);
    expect(json).toEqual({
      type: "object",
      description: "Create invoice payload",
      required: ["customerEmail", "amount", "note", "kind", "paid"],
      properties: {
        customerEmail: {
          type: "string",
          description: "Billing email",
          minLength: 5,
          maxLength: 120
        },
        amount: {
          type: "number",
          minimum: 1
        },
        currency: {
          type: "string",
          enum: ["USD", "EUR"],
          default: "USD"
        },
        tags: {
          type: "array",
          items: { type: "string" }
        },
        note: {
          type: ["string", "null"]
        },
        kind: {
          type: "string",
          const: "invoice"
        },
        paid: {
          type: "boolean"
        }
      }
    });
  });

  it("converts duck-typed Zod v4 schemas (_zod.def) to JSON Schema", () => {
    const zodV4Schema = {
      _zod: {
        def: {
          type: "object",
          description: "Filter orders",
          shape: {
            status: {
              _zod: {
                def: {
                  type: "enum",
                  entries: { OPEN: "open", CLOSED: "closed" },
                  description: "Order status"
                }
              }
            },
            limit: {
              _zod: {
                def: {
                  type: "optional",
                  innerType: {
                    _zod: { def: { type: "number" } }
                  }
                }
              }
            }
          }
        }
      }
    };

    const json = toJsonSchema(zodV4Schema);
    expect(json.type).toBe("object");
    expect(json.description).toBe("Filter orders");
    expect(json.required).toEqual(["status"]);
    expect(json.properties?.status).toEqual({
      type: "string",
      enum: ["open", "closed"],
      description: "Order status"
    });
    expect(json.properties?.limit).toEqual({ type: "number" });
  });

  it("validates arguments via Zod safeParse() and Standard Schema v1 (~standard.validate)", async () => {
    const zodSchema = {
      _def: { typeName: "ZodObject", shape: () => ({}) },
      safeParse: (input: unknown) => {
        const obj = input as { count?: number };
        if (typeof obj?.count === "number" && obj.count > 0) {
          return { success: true as const, data: { count: obj.count } };
        }
        return {
          success: false as const,
          error: {
            issues: [{ message: "Must be positive", path: ["count"] }]
          }
        };
      }
    };

    expect(await validateArgs(zodSchema, { count: 3 })).toEqual({
      success: true,
      data: { count: 3 }
    });
    expect(await validateArgs(zodSchema, { count: -1 })).toEqual({
      success: false,
      error: "args.count: Must be positive"
    });

    const stdSchema: StandardSchemaLike<unknown, { slug: string }> = {
      "~standard": {
        version: 1,
        vendor: "mock-valibot",
        validate: async (val) => {
          const obj = val as { slug?: unknown };
          if (typeof obj?.slug === "string" && obj.slug.length >= 2) {
            return { value: { slug: obj.slug.trim() } };
          }
          return {
            issues: [{ message: "Slug too short", path: [{ key: "slug" }] }]
          };
        }
      }
    };

    expect(await validateArgs(stdSchema, { slug: " demo " })).toEqual({
      success: true,
      data: { slug: "demo" }
    });
    expect(await validateArgs(stdSchema, { slug: "a" })).toEqual({
      success: false,
      error: "args.slug: Slug too short"
    });
  });

  it("validates JSON Schema objects (including omitted properties + additionalProperties: false and ReDoS pattern cap)", async () => {
    const schema = {
      type: "object",
      required: ["email", "age", "role", "tags"],
      additionalProperties: false,
      properties: {
        email: { type: "string", minLength: 5, maxLength: 50, pattern: "@" },
        age: { type: "integer", minimum: 18, maximum: 120 },
        role: { type: "string", enum: ["admin", "user"] },
        tags: { type: "array", items: { type: "string", minLength: 2 } }
      }
    };

    const valid = await validateArgs(schema, {
      email: "ada@example.com",
      age: 30,
      role: "admin",
      tags: ["vip"]
    });
    expect(valid.success).toBe(true);

    expect((await validateArgs(schema, { age: 30, role: "admin", tags: [] })).success).toBe(false);
    expect(
      (await validateArgs(schema, { email: "bad", age: 30, role: "admin", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 12, role: "admin", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 20, role: "guest", tags: [] })).success
    ).toBe(false);
    expect(
      (await validateArgs(schema, { email: "a@b.c", age: 20, role: "user", tags: ["x"] })).success
    ).toBe(false);
    expect(
      (
        await validateArgs(schema, {
          email: "a@b.c",
          age: 20,
          role: "user",
          tags: ["ok"],
          extra: 1
        })
      ).success
    ).toBe(false);

    // additionalProperties: false with properties omitted
    const emptyOnly = { type: "object", additionalProperties: false };
    expect((await validateArgs(emptyOnly, {})).success).toBe(true);
    expect((await validateArgs(emptyOnly, { unexpected: true })).success).toBe(false);

    // ReDoS pattern cap (> 256 chars)
    const longPattern = {
      type: "object",
      properties: {
        code: { type: "string", pattern: "a".repeat(257) }
      }
    };
    const patternRes = await validateArgs(longPattern, { code: "a" });
    expect(patternRes.success).toBe(false);
    if (!patternRes.success) {
      expect(patternRes.error).toContain("maximum length");
    }
  });

  it("supports Standard JSON Schema v1, native .toJSONSchema(), and Zod union/record/tuple/effects/nativeEnum/v4 strict catchall/exclusive bounds", async () => {
    // Priority 1: Standard JSON Schema v1 (~standard.jsonSchema.input)
    const stdJsonSchema: StandardSchemaLike = {
      "~standard": {
        version: 1,
        vendor: "valibot",
        validate: (v) => ({ value: v }),
        jsonSchema: {
          input: ({ target }) => ({
            type: "object",
            description: `target:${target}`,
            properties: { id: { type: "string" } },
            required: ["id"]
          })
        }
      }
    };
    expect(toJsonSchema(stdJsonSchema)).toEqual({
      type: "object",
      description: "target:draft-2020-12",
      properties: { id: { type: "string" } },
      required: ["id"]
    });

    // Priority 2: Native schema.toJSONSchema()
    const nativeSchema = {
      toJSONSchema: () => ({
        type: "object",
        properties: { flag: { type: "boolean" } }
      }),
      _def: { typeName: "ZodObject", shape: () => ({}) }
    };
    expect(toJsonSchema(nativeSchema)).toEqual({
      type: "object",
      properties: { flag: { type: "boolean" } }
    });

    // Priority 3: Zod advanced types (union, record, tuple, effects, nativeEnum, v4 catchall: never, exclusive bounds)
    const complexZod = {
      _zod: {
        def: {
          type: "object",
          catchall: { _zod: { def: { type: "never" } } },
          shape: {
            choice: {
              _def: {
                typeName: "ZodDiscriminatedUnion",
                options: [{ _def: { typeName: "ZodString" } }, { _def: { typeName: "ZodNumber" } }]
              }
            },
            scores: {
              _def: {
                typeName: "ZodRecord",
                valueType: { _def: { typeName: "ZodNumber" } }
              }
            },
            coords: {
              _def: {
                typeName: "ZodTuple",
                items: [{ _def: { typeName: "ZodNumber" } }, { _def: { typeName: "ZodNumber" } }]
              }
            },
            refined: {
              _def: {
                typeName: "ZodEffects",
                schema: {
                  _zod: {
                    def: {
                      type: "number",
                      checks: [
                        { _zod: { def: { check: "greater_than", value: 0, inclusive: false } } },
                        { _zod: { def: { check: "less_than", value: 10, inclusive: false } } }
                      ]
                    }
                  }
                }
              }
            },
            dir: {
              _def: {
                typeName: "ZodNativeEnum",
                values: { Up: 0, Down: 1, "0": "Up", "1": "Down" }
              }
            }
          }
        }
      }
    };

    const converted = toJsonSchema(complexZod);
    expect(converted.additionalProperties).toBe(false);
    expect(converted.properties?.choice).toEqual({
      anyOf: [{ type: "string" }, { type: "number" }]
    });
    expect(converted.properties?.scores).toEqual({
      type: "object",
      additionalProperties: { type: "number" }
    });
    expect(converted.properties?.coords).toEqual({
      type: "array",
      prefixItems: [{ type: "number" }, { type: "number" }]
    });
    expect(converted.properties?.refined).toEqual({
      type: "number",
      exclusiveMinimum: 0,
      exclusiveMaximum: 10
    });
    expect(converted.properties?.dir).toEqual({
      type: "number",
      enum: [0, 1]
    });

    // Exclusive bounds validation
    expect((await validateArgs(converted.properties!.refined, 0)).success).toBe(false);
    expect((await validateArgs(converted.properties!.refined, 10)).success).toBe(false);
    expect((await validateArgs(converted.properties!.refined, 5)).success).toBe(true);
  });
});

describe("regressions", () => {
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

  it("converts duck-typed Zod v4 arrays using def.element (def.type is the string 'array')", () => {
    const v4String = { _zod: { def: { type: "string" } } };
    const v4Array = {
      _zod: {
        def: {
          type: "array",
          element: v4String,
          checks: [{ _zod: { def: { check: "min_length", minimum: 1 } } }]
        }
      }
    };
    expect(toJsonSchema(v4Array as never)).toEqual({
      type: "array",
      items: { type: "string" },
      minItems: 1
    });

    // Zod v3 keeps the element schema in def.type
    const v3Array = {
      _def: { typeName: "ZodArray", type: { _def: { typeName: "ZodNumber", checks: [] } } }
    };
    expect(toJsonSchema(v3Array as never)).toEqual({ type: "array", items: { type: "number" } });

    // Zod v4 record must not treat def.type ("record") as the value schema
    const v4Record = { _zod: { def: { type: "record", keyType: v4String } } };
    expect(toJsonSchema(v4Record as never)).toEqual({
      type: "object",
      additionalProperties: true
    });
  });

  it("real Zod v4 schemas convert and validate (arrays, nested objects, optional)", async () => {
    const schema = z.object({
      tags: z.array(z.string()).min(1),
      qty: z.number().int().optional()
    });
    const json = toJsonSchema(schema);
    expect(json.type).toBe("object");
    expect((json.properties?.tags as { items?: { type?: string } }).items?.type).toBe("string");
    expect(json.required).toEqual(["tags"]);

    expect((await validateArgs(schema, { tags: ["a"] })).success).toBe(true);
    const bad = await validateArgs(schema, { tags: [1] });
    expect(bad.success).toBe(false);
  });

  it("tools without inputSchema advertise a permissive object schema consistent with validation", async () => {
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({ name: "free_form", description: "No schema", handler: (args) => args });
    const info = bridge.listTools()[0]!;
    expect(info.inputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: true
    });
    const res = await bridge.callTool("free_form", { anything: 1 });
    expect(res).toMatchObject({ ok: true, data: { anything: 1 } });
    bridge.destroy();
  });

  it("schema engine handles cyclic ZodLazy, __proto__ keys, ReDoS nested quantifiers, non-finite multipleOf, Date deepEqual, and throwing validators", async () => {
    // Cyclic ZodLazy must not overflow the call stack
    const lazyNode: Record<string, unknown> = {};
    lazyNode._def = {
      typeName: "ZodLazy",
      getter: () => ({
        _def: {
          typeName: "ZodObject",
          shape: () => ({
            value: { _def: { typeName: "ZodString" } },
            next: { _def: { typeName: "ZodOptional", innerType: lazyNode } }
          })
        }
      })
    };
    const lazyJson = toJsonSchema(lazyNode as never);
    expect(lazyJson.type).toBe("object");
    expect(lazyJson.properties?.value).toEqual({ type: "string" });
    expect(lazyJson.properties?.next).toEqual({});

    // __proto__ property in ZodObject must not pollute Object.prototype
    const protoShape = JSON.parse('{"__proto__":{"_def":{"typeName":"ZodString"}}}') as Record<
      string,
      unknown
    >;
    const protoObjSchema = { _def: { typeName: "ZodObject", shape: () => protoShape } };
    const protoJson = toJsonSchema(protoObjSchema as never);
    expect(Object.getPrototypeOf(protoJson.properties)).toBe(Object.prototype);
    expect(Object.hasOwn(protoJson.properties!, "__proto__")).toBe(true);

    // ReDoS nested unbounded quantifier rejected, safe bounded regex allowed
    const redosSchema = {
      type: "object",
      properties: { code: { type: "string", pattern: "^(a+)+$" } }
    };
    const redosRes = await validateArgs(redosSchema, { code: "a".repeat(25) + "!" });
    expect(redosRes.success).toBe(false);
    if (!redosRes.success) {
      expect(redosRes.error).toContain("nested quantifier");
    }
    const ipv4Schema = {
      type: "object",
      properties: { ip: { type: "string", pattern: "^(\\d{1,3}\\.){3}\\d{1,3}$" } }
    };
    expect((await validateArgs(ipv4Schema, { ip: "127.0.0.1" })).success).toBe(true);

    // Non-finite multipleOf quotient rejected
    expect((await validateArgs({ type: "number", multipleOf: 0.1 }, 1e308)).success).toBe(false);
    expect((await validateArgs({ minimum: 5 }, Number.NaN)).success).toBe(false);

    // deepEqual distinguishes Date instances
    expect((await validateArgs({ const: new Date(1000) }, new Date(2000))).success).toBe(false);
    expect((await validateArgs({ const: new Date(1000) }, new Date(1000))).success).toBe(true);

    // Throwing Zod safeParse & Standard Schema validate return validation errors cleanly
    const throwingZod = {
      _def: { typeName: "ZodObject", shape: () => ({}) },
      safeParse: () => {
        throw new Error("zod crashed");
      }
    };
    expect(await validateArgs(throwingZod as never, {})).toEqual({
      success: false,
      error: "zod crashed"
    });
    const throwingStd: StandardSchemaLike = {
      "~standard": {
        version: 1,
        vendor: "broken",
        validate: async () => {
          throw new Error("std crashed");
        }
      }
    };
    expect(await validateArgs(throwingStd, {})).toEqual({
      success: false,
      error: "std crashed"
    });
  });
});

describe("dev-only warning for schema patterns the ReDoS guard rejects", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("warns once per tool + property at registration (registerTool and scanDeclarativeTools), not in production", () => {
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

describe("schema validation", () => {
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
    clearModelContext();
    delete window.__DOM2MCP__;
    cleanup();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("supports Zod async refinements via safeParseAsync", async () => {
    const schema = z.object({
      sku: z.string().refine(async (v) => v.startsWith("kb_"), { message: "unknown sku" })
    });
    await expect(validateArgs(schema, { sku: "kb_75" })).resolves.toEqual({
      success: true,
      data: { sku: "kb_75" }
    });
    const bad = await validateArgs(schema, { sku: "x" });
    expect(bad).toEqual({ success: false, error: "args.sku: unknown sku" });

    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "a",
      description: "a",
      inputSchema: schema,
      handler: (args) => args
    });
    await expect(bridge.callTool("a", { sku: "kb_1" })).resolves.toMatchObject({ ok: true });
    bridge.destroy();
  });

  it("rejects overlapping alternation under unbounded quantifiers (ReDoS) and stays fast", async () => {
    const unsafe = [
      "^(a|a)*$",
      "^(\\w|\\d)*$",
      "^(a?b|b)*$",
      "^((a|a)b)*$",
      "^(x|.)+$",
      "^(?:a|a){2,}$"
    ];
    for (const pattern of unsafe) {
      const started = Date.now();
      const res = await validateArgs(
        { type: "object", properties: { v: { type: "string", pattern } } },
        { v: `${"a".repeat(30)}!` }
      );
      expect(res, pattern).toEqual({
        success: false,
        error: expect.stringContaining("schema pattern rejected")
      });
      expect(Date.now() - started, pattern).toBeLessThan(200);
    }

    const safe: Array<[string, string]> = [
      ["^(foo|bar)+$", "foobarfoo"],
      ["^([a-z0-9]|-)+$", "my-slug-1"],
      ["^(\\d|x)+$", "12x3"],
      ["^(a|b)*c$", "ababc"],
      ["^\\d{5}$", "12345"],
      // Unambiguous (1.7.0 guard): rejected by the 1.6.0 heuristic, safe to run.
      ["^(a|ab)+$", "aab"],
      ["^(|a)*$", "aa"]
    ];
    for (const [pattern, value] of safe) {
      await expect(
        validateArgs(
          { type: "object", properties: { v: { type: "string", pattern } } },
          { v: value }
        ),
        pattern
      ).resolves.toMatchObject({ success: true });
    }
  });
});

describe("validateArgs", () => {
  const ok = async (schema: object, value: unknown) =>
    (await validateArgs(schema as never, value)).success;

  it("multipleOf accepts large decimals", async () => {
    const cents = { type: "number", multipleOf: 0.01 };
    for (const v of [0.07, 1.1, 524291.07, 1234567.89, 99999999.99])
      expect(await ok(cents, v), String(v)).toBe(true);
    expect(await ok({ multipleOf: 10 }, 9007199254740980)).toBe(true);
    expect(await ok({ multipleOf: 10 }, 9007199254740985)).toBe(false);
    expect(await ok({ multipleOf: 2 }, 5000000000000001)).toBe(false);
    expect(await ok({ multipleOf: 1 }, 1000000000000000.5)).toBe(false);
    for (const v of [0.075, 1234567.895, 99999999.995])
      expect(await ok(cents, v), String(v)).toBe(false);
  });

  it("$ref, patternProperties and boolean schemas", async () => {
    const ref = {
      type: "object",
      properties: { a: { $ref: "#/$defs/A" }, tree: { $ref: "#/$defs/T" } },
      $defs: {
        A: { type: "number" },
        T: { type: "object", properties: { next: { $ref: "#/$defs/T" }, v: { type: "number" } } },
        L: { $ref: "#/$defs/L" }
      }
    };
    expect(await ok(ref, { a: 1, tree: { next: { next: { v: 1 } } } })).toBe(true);
    expect(await ok(ref, { a: "x" })).toBe(false);
    expect(await ok(ref, { tree: { next: { next: { v: "x" } } } })).toBe(false);
    expect(await ok({ ...ref, properties: { a: { $ref: "#/$defs/L" } } }, { a: 1 })).toBe(true);
    expect(await ok({ properties: { a: { $ref: "https://x.test/s.json" } } }, { a: 1 })).toBe(true);

    const loop = {
      allOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }],
      $defs: {
        A: { allOf: [{ $ref: "#" }, { $ref: "#/$defs/B" }] },
        B: { allOf: [{ $ref: "#" }, { $ref: "#/$defs/A" }], type: "number" }
      }
    };
    expect(await ok(loop, 1)).toBe(true);
    expect(await ok(loop, "x")).toBe(false);

    const pattern = {
      type: "object",
      patternProperties: { "^x-": { type: "number" } },
      additionalProperties: false
    };
    expect(await ok(pattern, { "x-a": 1 })).toBe(true);
    expect(await ok(pattern, { "x-a": "1" })).toBe(false);
    expect(await ok(pattern, { y: 1 })).toBe(false);
    // Valid only without the `u` flag
    const legacy = {
      type: "object",
      patternProperties: { "^x\\-": { type: "number" }, "^[\\w-.]+$": {} }
    };
    expect(await ok(legacy, { q: "a", "x-a": 1 })).toBe(true);
    expect(await ok(legacy, { "x-a": "1" })).toBe(false);
    expect(await ok({ type: "object", properties: { a: false, b: true } }, { a: 1 })).toBe(false);
    expect(await ok({ type: "object", properties: { a: false, b: true } }, { b: 1 })).toBe(true);
  });

  it("too deeply nested arguments are a validation error", async () => {
    const bridge = createAgentBridge();
    const handler = vi.fn();
    bridge.registerTool({
      name: "deep",
      description: "d",
      inputSchema: { type: "object", properties: { c: { $ref: "#" } } },
      handler
    } as never);
    let args: object = {};
    for (let i = 0; i < 20_000; i += 1) args = { c: args };
    expect(await validateArgs({ properties: { c: { $ref: "#" } } } as never, args)).toEqual({
      success: false,
      error: "args: nested too deeply"
    });
    expect(JSON.stringify(await bridge.callTool("deep", args as never))).toContain(
      "nested too deeply"
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("uniqueItems: same answers, linear time", async () => {
    const unique = { type: "array", uniqueItems: true };
    expect(await ok(unique, [1, "1", true, null, { a: 1, b: 2 }, { a: 1, b: 3 }, [1], [2]])).toBe(
      true
    );
    expect(await ok(unique, [{ a: 1, b: { c: 1, d: 2 } }, 5, { b: { d: 2, c: 1 }, a: 1 }])).toBe(
      false
    );
    expect(await ok(unique, [1, 2, 1])).toBe(false);
    const started = performance.now();
    expect(
      await ok(
        unique,
        Array.from({ length: 50_000 }, (_, i) => ({ id: i }))
      )
    ).toBe(true);
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("a nullable Zod v3 enum advertises null", () => {
    const schema = {
      safeParse: () => ({ success: true, data: null }),
      _def: {
        typeName: "ZodNullable",
        innerType: {
          safeParse: () => ({ success: true }),
          _def: { typeName: "ZodEnum", values: ["x", "y"] }
        }
      }
    };
    expect(toJsonSchema(schema as never)).toEqual({
      type: ["string", "null"],
      enum: ["x", "y", null]
    });
  });
});

describe("2.0", () => {
  const ok = async (schema: unknown, value: unknown) =>
    (await validateArgs(schema as never, value)).success;

  it("enforces the remaining JSON Schema keywords", async () => {
    const cases: Array<[object, unknown, unknown]> = [
      [{ not: { required: ["a"] } }, {}, { a: 1 }],
      [
        {
          if: { properties: { a: { const: 1 } }, required: ["a"] },
          // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword
          then: { required: ["b"] },
          else: { maxProperties: 1 }
        },
        { a: 1, b: 2 },
        { a: 1 }
      ],
      [{ if: { required: ["a"] }, else: { required: ["b"] } }, { b: 1 }, {}],
      [{ dependentRequired: { a: ["b"] } }, { b: 1 }, { a: 1 }],
      [{ dependentSchemas: { a: { required: ["b"] } } }, { a: 1, b: 1 }, { a: 1 }],
      [{ dependencies: { a: ["b"], c: { required: ["d"] } } }, { a: 1, b: 1 }, { c: 1 }],
      [{ propertyNames: { pattern: "^a" } }, { ab: 1 }, { b: 1 }],
      [{ minProperties: 1 }, { a: 1 }, { a: undefined }],
      [{ maxProperties: 1 }, { a: 1 }, { a: 1, b: 1 }],
      [{ contains: { const: 1 } }, [2, 1], [2]],
      [{ contains: { const: 1 }, minContains: 0, maxContains: 1 }, [2], [1, 1]],
      [{ items: [{ type: "string" }], additionalItems: false }, ["a"], ["a", 1]],
      [{ $ref: "#n", $defs: { x: { $anchor: "n", type: "number" } } }, 1, "1"],
      [{ $ref: "num", $defs: { x: { $id: "num", type: "number" } } }, 1, "1"],
      [{ anyOf: [{ type: "string" }] }, "a", 1]
    ];
    for (const [schema, valid, invalid] of cases) {
      expect(await ok(schema, valid), JSON.stringify(schema)).toBe(true);
      expect(await ok(schema, invalid), JSON.stringify(schema)).toBe(false);
    }
    // Schema bugs are refused, not skipped
    expect(await ok({ anyOf: [] }, 1)).toBe(false);
    expect(await ok({ $ref: "#/$defs/missing" }, 1)).toBe(false);
  });

  it("warns about keywords that are not enforced", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const bridge = createAgentBridge({ exposeGlobal: false });
    bridge.registerTool({
      name: "unenforced_keywords",
      description: "d",
      inputSchema: {
        properties: { a: { type: "nubmer" }, b: { $ref: "https://x.test/s.json" } },
        unevaluatedProperties: false
      } as never,
      handler: () => 1
    });
    const text = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(text).toContain('args.a uses type "nubmer"');
    expect(text).toContain('args.b uses $ref "https://x.test/s.json"');
    expect(text).toContain("args uses unevaluatedProperties");
    warn.mockRestore();
    bridge.destroy();
  });

  it("strings count code points; -0 equals 0; multipleOf has no absolute tolerance", async () => {
    expect(await ok({ maxLength: 1 }, "😀")).toBe(true);
    expect(await ok({ minLength: 2 }, "😀")).toBe(false);
    expect(await ok({ minLength: 2, maxLength: 2 }, "\uDC00\uD800")).toBe(true);
    expect(await ok({ const: 0 }, -0)).toBe(true);
    expect(await ok({ enum: [{ a: 0 }] }, { a: -0 })).toBe(true);
    expect(await ok({ uniqueItems: true }, [0, -0])).toBe(false);
    expect(await ok({ multipleOf: 1 }, 1.0000000005)).toBe(false);
    expect(await ok({ multipleOf: 1 }, 5e-10)).toBe(false);
    expect(await ok({ multipleOf: 0.1 }, 0.1 + 0.2)).toBe(true);
  });

  it("recursive oneOf checks every value once", async () => {
    const branch = (name: string) => ({
      properties: { child: { $ref: "#" }, t: { const: name } },
      required: ["t"]
    });
    let value: object = { t: "a" };
    for (let i = 0; i < 60; i += 1) value = { child: value, t: "a" };
    expect(await ok({ type: "object", oneOf: [branch("a"), branch("b")] }, value)).toBe(true);
  });

  it("stops when nested references ask for 2^n checks", async () => {
    const depth = 40;
    const $defs: Record<string, unknown> = { [`a${depth}`]: {} };
    for (let i = 0; i < depth; i += 1) {
      const next = { $ref: `#/$defs/a${i + 1}` };
      $defs[`a${i}`] = { allOf: [next, next] };
    }
    const schema = { type: "object", $defs, properties: { x: { $ref: "#/$defs/a0" } } };
    expect(await validateArgs(schema as never, { x: 1 })).toMatchObject({
      success: false,
      error: expect.stringContaining("validation stopped")
    });
  }, 20_000);

  it("refuses a value when a pattern inside not, if or oneOf cannot be tested", async () => {
    const risky = { pattern: "^(a+)+$" };
    const text = `${"a".repeat(3_000)}!`;
    const check = (x: unknown) =>
      validateArgs({ type: "object", properties: { x } } as never, { x: text });
    const refused = { success: false, error: expect.stringContaining("ReDoS guard") };
    expect(await check({ not: risky })).toMatchObject(refused);
    expect(await check({ if: risky, else: { type: "string" } })).toMatchObject(refused);
    expect(await check({ not: { anyOf: [risky] } })).toMatchObject(refused);
    expect(await check({ oneOf: [risky, { type: "string" }] })).toMatchObject(refused);
    // Another branch allows the value, so the untested one does not matter
    expect(await check({ anyOf: [risky, { type: "string" }] })).toMatchObject({ success: true });
  });

  it("accepts Standard Schemas that are functions (ArkType, Effect)", async () => {
    const schema = Object.assign(() => undefined, {
      "~standard": {
        version: 1,
        vendor: "arktype",
        validate: (value: unknown) =>
          typeof (value as { q?: unknown }).q === "string"
            ? { value }
            : { issues: [{ message: "must be a string", path: ["q"] }] },
        jsonSchema: { input: () => ({ type: "object", required: ["q"] }) }
      }
    });
    expect(await ok(schema, { q: "x" })).toBe(true);
    expect(await validateArgs(schema as never, { q: 1 })).toEqual({
      success: false,
      error: "args.q: must be a string"
    });
    expect(toJsonSchema(schema as never)).toEqual({ type: "object", required: ["q"] });
  });

  it("never falls back to unvalidated input when a validator returns undefined", async () => {
    const schema = {
      "~standard": { version: 1, vendor: "x", validate: () => ({ value: undefined }) }
    };
    expect(await validateArgs(schema as never, { raw: 1 })).toEqual({
      success: true,
      data: undefined
    });
  });

  it("toJsonSchema returns a deep copy", () => {
    const shared = { type: "string", enum: ["a"] };
    const schema = { type: "object", properties: { a: shared, b: shared }, required: ["a"] };
    const before = JSON.stringify(schema);
    const copy = toJsonSchema(schema);
    expect(copy).toEqual(schema);
    (copy.properties!.a!.enum as unknown[]).push("b");
    copy.properties!.c = {};
    copy.required!.push("c");
    expect(JSON.stringify(schema)).toBe(before);
    const own = toJsonSchema(JSON.parse('{"properties":{"__proto__":{"type":"string"}}}'));
    expect(Object.keys(own.properties!)).toEqual(["__proto__"]);
  });

  it("references inside nested converted Zod schemas point at their new place", async () => {
    const node = z.object({
      v: z.string(),
      get kids() {
        return z.array(node);
      }
    });
    const named = z.object({ a: z.string() }).meta({ id: "Named" });
    const json = toJsonSchema(
      z.object({ when: z.date(), "a/b": node, pair: z.object({ x: named, y: named }) })
    );
    const text = JSON.stringify(json);
    expect(text).toContain('"$ref":"#/properties/a~1b"');
    expect(text).toContain('"$ref":"#/properties/pair/$defs/Named"');
    const valid = {
      when: "x",
      "a/b": { v: "1", kids: [{ v: "2", kids: [] }] },
      pair: { x: { a: "1" }, y: { a: "2" } }
    };
    expect(await ok(json, valid)).toBe(true);
    expect(await ok(json, { ...valid, "a/b": { v: "1", kids: [{ v: 2, kids: [] }] } })).toBe(false);
    expect(await ok(json, { ...valid, pair: { x: { a: "1" }, y: { a: 2 } } })).toBe(false);
  });
});
