import type {
  AgentToolSchema,
  JsonSchemaObject,
  StandardSchemaIssue,
  StandardSchemaLike,
  ZodLikeSafeParseResult,
  ZodLikeSchema
} from "../types";
import { compilePattern, patternRisk } from "./redos";

/**
 * Result of validating tool input arguments against an `AgentToolSchema`.
 */
export type ValidationResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error: string };

const MAX_SCHEMA_PATTERN_LENGTH = 256;

/**
 * Schema nodes whose `pattern` came from an HTML `pattern` attribute
 * (`scanDeclarativeTools`). Browsers match those per code point (`v` flag), so
 * `validateArgs` compiles them with `u` instead of without flags.
 */
const htmlPatternNodes = new WeakSet<object>();

/** Marks `node.pattern` as an HTML `pattern` attribute (see `htmlPatternNodes`). @internal */
export function markHtmlPattern(node: object): void {
  htmlPatternNodes.add(node);
}

const EMPTY_OBJECT_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
  additionalProperties: false
};

/**
 * Advertised schema for tools registered without an `inputSchema`. Such tools
 * accept any arguments at runtime (see `validateArgs`), so the advertised
 * schema must be permissive too.
 */
const PERMISSIVE_OBJECT_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
  additionalProperties: true
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStandardSchema(schema: unknown): schema is StandardSchemaLike {
  if (!isPlainObject(schema)) return false;
  const std = schema["~standard"];
  return isPlainObject(std) && std.version === 1 && typeof std.validate === "function";
}

function tryStandardJsonSchema(schema: unknown): JsonSchemaObject | undefined {
  if (!isPlainObject(schema)) return undefined;
  const std = schema["~standard"];
  if (!isPlainObject(std) || std.version !== 1 || !isPlainObject(std.jsonSchema)) {
    return undefined;
  }
  const inputFn = std.jsonSchema.input;
  if (typeof inputFn !== "function") {
    return undefined;
  }
  for (const target of ["draft-2020-12", "draft-07"]) {
    try {
      const result = (inputFn as (opts: { target: string }) => unknown)({ target });
      if (isPlainObject(result)) {
        return { ...result } as JsonSchemaObject;
      }
    } catch {
      // Try fallback target or downstream schema conversion
    }
  }
  return undefined;
}

function tryNativeToJsonSchema(schema: unknown): JsonSchemaObject | undefined {
  if (!isPlainObject(schema)) return undefined;
  const fn = (schema as ZodLikeSchema).toJSONSchema;
  if (typeof fn !== "function") return undefined;
  try {
    const result = fn.call(schema);
    if (isPlainObject(result)) {
      return { ...result } as JsonSchemaObject;
    }
  } catch {
    // Fall back to structural Zod inspection
  }
  return undefined;
}

function getZodDef(schema: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(schema)) return undefined;
  const zodLike = schema as ZodLikeSchema;
  if (isPlainObject(zodLike._zod) && isPlainObject(zodLike._zod.def)) {
    return zodLike._zod.def;
  }
  if (isPlainObject(zodLike.def)) {
    return zodLike.def;
  }
  if (isPlainObject(zodLike._def)) {
    return zodLike._def;
  }
  return undefined;
}

function isZodLikeSchema(schema: unknown): schema is ZodLikeSchema {
  if (!isPlainObject(schema)) return false;
  const def = getZodDef(schema);
  if (!def) return false;
  return typeof def.typeName === "string" || typeof def.type === "string";
}

function getZodKind(def: Record<string, unknown>): string {
  if (typeof def.typeName === "string") {
    return def.typeName;
  }
  if (typeof def.type === "string") {
    const map: Record<string, string> = {
      object: "ZodObject",
      string: "ZodString",
      number: "ZodNumber",
      boolean: "ZodBoolean",
      enum: "ZodEnum",
      int: "ZodNumber",
      bigint: "ZodBigInt",
      date: "ZodDate",
      nativeEnum: "ZodNativeEnum",
      native_enum: "ZodNativeEnum",
      literal: "ZodLiteral",
      array: "ZodArray",
      optional: "ZodOptional",
      nullable: "ZodNullable",
      default: "ZodDefault",
      union: "ZodUnion",
      discriminatedUnion: "ZodDiscriminatedUnion",
      discriminated_union: "ZodDiscriminatedUnion",
      record: "ZodRecord",
      tuple: "ZodTuple",
      effects: "ZodEffects",
      pipe: "ZodPipe",
      transform: "ZodTransform",
      never: "ZodNever",
      any: "ZodAny",
      unknown: "ZodUnknown",
      null: "ZodNull",
      undefined: "ZodUndefined",
      void: "ZodVoid",
      catch: "ZodCatch",
      readonly: "ZodReadonly",
      nonoptional: "ZodNonOptional",
      prefault: "ZodDefault",
      lazy: "ZodLazy",
      intersection: "ZodIntersection",
      set: "ZodSet"
    };
    return map[def.type] ?? def.type;
  }
  return "";
}

function getZodDescription(
  schema: ZodLikeSchema,
  def: Record<string, unknown>
): string | undefined {
  if (typeof schema.description === "string" && schema.description.length > 0) {
    return schema.description;
  }
  if (typeof def.description === "string" && def.description.length > 0) {
    return def.description;
  }
  return undefined;
}

function unwrapZodInner(def: Record<string, unknown>): unknown {
  return def.innerType ?? def.schema ?? def.in;
}

/**
 * Returns `value` only when it looks like a schema object. Zod v4 stores the
 * kind discriminator as a string in `def.type` (e.g. `"array"`), while Zod v3
 * re-uses `def.type` for the element schema of `ZodArray` / `ZodBranded`, so
 * every `def.type` read must be guarded against the v4 string form.
 */
function asSchemaObject(value: unknown): AgentToolSchema | undefined {
  return isPlainObject(value) ? (value as AgentToolSchema) : undefined;
}

function resolveLazySchema(def: Record<string, unknown>): AgentToolSchema | undefined {
  if (typeof def.getter === "function") {
    try {
      return asSchemaObject((def.getter as () => unknown)());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isOptionalZodField(
  fieldSchema: unknown,
  seen: WeakSet<object> = new WeakSet()
): boolean {
  if (isPlainObject(fieldSchema)) {
    if (seen.has(fieldSchema)) return false;
    seen.add(fieldSchema);
  }
  const def = getZodDef(fieldSchema);
  if (!def) return false;
  const kind = getZodKind(def);
  if (kind === "ZodOptional" || kind === "ZodDefault" || kind === "ZodCatch") {
    return true;
  }
  if (kind === "ZodLazy") {
    const inner = resolveLazySchema(def);
    return inner !== undefined ? isOptionalZodField(inner, seen) : false;
  }
  if (
    kind === "ZodNullable" ||
    kind === "ZodEffects" ||
    kind === "ZodPipe" ||
    kind === "ZodTransform" ||
    kind === "ZodReadonly" ||
    kind === "ZodBranded"
  ) {
    const inner = unwrapZodInner(def);
    const target = inner ?? asSchemaObject(def.type);
    if (target !== undefined) {
      return isOptionalZodField(target, seen);
    }
  }
  return false;
}

function extractEnumValues(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    return [...raw];
  }
  if (isPlainObject(raw)) {
    return Object.keys(raw)
      .filter((key) => {
        const val = raw[key];
        return typeof raw[String(val)] !== "number";
      })
      .map((key) => raw[key]);
  }
  return [];
}

function applyZodChecks(
  target: JsonSchemaObject,
  def: Record<string, unknown>,
  baseType: "string" | "number"
): void {
  const checks = Array.isArray(def.checks) ? def.checks : [];
  for (const rawCheck of checks) {
    if (!isPlainObject(rawCheck)) continue;
    const checkDef =
      isPlainObject(rawCheck._zod) && isPlainObject(rawCheck._zod.def)
        ? rawCheck._zod.def
        : rawCheck;

    const kind =
      typeof checkDef.kind === "string"
        ? checkDef.kind
        : typeof checkDef.check === "string"
          ? checkDef.check
          : "";

    if (baseType === "string") {
      if (
        (kind === "min" || kind === "min_length") &&
        typeof (checkDef.value ?? checkDef.minimum) === "number"
      ) {
        target.minLength = (checkDef.value ?? checkDef.minimum) as number;
      } else if (
        (kind === "max" || kind === "max_length") &&
        typeof (checkDef.value ?? checkDef.maximum) === "number"
      ) {
        target.maxLength = (checkDef.value ?? checkDef.maximum) as number;
      } else if (
        (kind === "length" || kind === "length_equals") &&
        typeof (checkDef.value ?? checkDef.length) === "number"
      ) {
        const len = (checkDef.value ?? checkDef.length) as number;
        target.minLength = len;
        target.maxLength = len;
      } else if (kind === "regex" && checkDef.regex instanceof RegExp) {
        target.pattern = checkDef.regex.source;
      } else if (kind === "string_format" && checkDef.pattern instanceof RegExp) {
        target.pattern = checkDef.pattern.source;
      }
    } else if (baseType === "number") {
      if ((kind === "min" || kind === "greater_than") && typeof checkDef.value === "number") {
        if (checkDef.inclusive === false) {
          target.exclusiveMinimum = checkDef.value;
        } else {
          target.minimum = checkDef.value;
        }
      } else if ((kind === "max" || kind === "less_than") && typeof checkDef.value === "number") {
        if (checkDef.inclusive === false) {
          target.exclusiveMaximum = checkDef.value;
        } else {
          target.maximum = checkDef.value;
        }
      } else if (kind === "int" || kind === "number_format") {
        if (
          kind === "int" ||
          checkDef.format === "safeint" ||
          checkDef.format === "int32" ||
          checkDef.format === "uint32"
        ) {
          target.type = "integer";
        }
      } else if (
        (kind === "multipleOf" || kind === "multiple_of") &&
        typeof checkDef.value === "number"
      ) {
        target.multipleOf = checkDef.value;
      }
    }
  }
}

function zodToJsonSchema(
  schema: ZodLikeSchema,
  seen: WeakSet<object>
): JsonSchemaObject {
  const def = getZodDef(schema);
  if (!def) {
    return { ...EMPTY_OBJECT_SCHEMA };
  }

  const kind = getZodKind(def);
  const description = getZodDescription(schema, def);
  const withDescription = (obj: JsonSchemaObject): JsonSchemaObject => {
    if (description && !obj.description) {
      return { ...obj, description };
    }
    return obj;
  };

  switch (kind) {
    case "ZodString": {
      const out: JsonSchemaObject = { type: "string" };
      applyZodChecks(out, def, "string");
      return withDescription(out);
    }

    case "ZodNumber": {
      const out: JsonSchemaObject = { type: "number" };
      applyZodChecks(out, def, "number");
      if (def.type === "int" && out.type === "number") {
        out.type = "integer";
      }
      return withDescription(out);
    }

    case "ZodBigInt":
      return withDescription({ type: "integer" });

    case "ZodDate":
      return withDescription({ type: "string", format: "date-time" });

    case "ZodUndefined":
    case "ZodVoid":
      return withDescription({});

    case "ZodBoolean":
      return withDescription({ type: "boolean" });

    case "ZodNull":
      return withDescription({ type: "null" });

    case "ZodAny":
    case "ZodUnknown":
      return withDescription({});

    case "ZodEnum":
    case "ZodNativeEnum": {
      const values = def.values !== undefined
        ? extractEnumValues(def.values)
        : def.entries !== undefined
          ? extractEnumValues(def.entries)
          : [];
      const allStrings = values.length > 0 && values.every((v) => typeof v === "string");
      const allNumbers = values.length > 0 && values.every((v) => typeof v === "number");
      const out: JsonSchemaObject = { enum: values };
      if (allStrings) {
        out.type = "string";
      } else if (allNumbers) {
        out.type = "number";
      }
      return withDescription(out);
    }

    case "ZodLiteral": {
      const literalValue = Array.isArray(def.values) ? def.values[0] : def.value;
      const valueType =
        literalValue === null
          ? "null"
          : typeof literalValue === "string" ||
              typeof literalValue === "number" ||
              typeof literalValue === "boolean"
            ? typeof literalValue
            : undefined;
      return withDescription({
        ...(valueType ? { type: valueType } : {}),
        const: literalValue
      });
    }

    case "ZodArray": {
      // Zod v4: `def.element` (and `def.type === "array"`); Zod v3: `def.type` is the element schema.
      const itemSchema = asSchemaObject(def.element) ?? asSchemaObject(def.type);
      const out: JsonSchemaObject = {
        type: "array",
        items: itemSchema ? toJsonSchemaInternal(itemSchema, seen) : {}
      };
      // Zod v3 array length constraints
      for (const [defKey, jsonKey] of [
        ["minLength", "minItems"],
        ["maxLength", "maxItems"]
      ] as const) {
        const bound = def[defKey];
        if (isPlainObject(bound) && typeof bound.value === "number") {
          out[jsonKey] = bound.value;
        }
      }
      if (isPlainObject(def.exactLength) && typeof def.exactLength.value === "number") {
        out.minItems = def.exactLength.value;
        out.maxItems = def.exactLength.value;
      }
      // Zod v4 array length checks
      for (const rawCheck of Array.isArray(def.checks) ? def.checks : []) {
        if (!isPlainObject(rawCheck)) continue;
        const checkDef =
          isPlainObject(rawCheck._zod) && isPlainObject(rawCheck._zod.def)
            ? rawCheck._zod.def
            : rawCheck;
        if (checkDef.check === "min_length" && typeof checkDef.minimum === "number") {
          out.minItems = checkDef.minimum;
        } else if (checkDef.check === "max_length" && typeof checkDef.maximum === "number") {
          out.maxItems = checkDef.maximum;
        } else if (checkDef.check === "length_equals" && typeof checkDef.length === "number") {
          out.minItems = checkDef.length;
          out.maxItems = checkDef.length;
        }
      }
      return withDescription(out);
    }

    case "ZodSet": {
      const valueSchema = asSchemaObject(def.valueType);
      return withDescription({
        type: "array",
        uniqueItems: true,
        items: valueSchema ? toJsonSchemaInternal(valueSchema, seen) : {}
      });
    }

    case "ZodTuple": {
      const rawItems = Array.isArray(def.items) ? def.items : [];
      const out: JsonSchemaObject = {
        type: "array",
        prefixItems: rawItems.map((item) => toJsonSchemaInternal(item as AgentToolSchema, seen))
      };
      const restSchema = asSchemaObject(def.rest);
      if (restSchema) {
        out.items = toJsonSchemaInternal(restSchema, seen);
      }
      return withDescription(out);
    }

    case "ZodRecord": {
      const valueSchema = asSchemaObject(def.valueType) ?? asSchemaObject(def.type);
      return withDescription({
        type: "object",
        additionalProperties: valueSchema ? toJsonSchemaInternal(valueSchema, seen) : true
      });
    }

    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const rawOptions = Array.isArray(def.options)
        ? def.options
        : def.options instanceof Map
          ? Array.from(def.options.values())
          : def.optionsMap instanceof Map
            ? Array.from(def.optionsMap.values())
            : [];
      return withDescription({
        anyOf: rawOptions.map((opt) => toJsonSchemaInternal(opt as AgentToolSchema, seen))
      });
    }

    case "ZodObject": {
      const rawShape =
        typeof def.shape === "function"
          ? (def.shape as () => Record<string, unknown>)()
          : isPlainObject(def.shape)
            ? def.shape
            : isPlainObject((schema as Record<string, unknown>).shape)
              ? ((schema as Record<string, unknown>).shape as Record<string, unknown>)
              : {};

      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];

      for (const [key, fieldSchema] of Object.entries(rawShape)) {
        setOwnProperty(
          properties as Record<string, unknown>,
          key,
          toJsonSchemaInternal(fieldSchema as AgentToolSchema, seen)
        );
        if (!isOptionalZodField(fieldSchema)) {
          required.push(key);
        }
      }

      const out: JsonSchemaObject = {
        type: "object",
        properties
      };
      if (required.length > 0) {
        out.required = required;
      }
      if (def.unknownKeys === "strict") {
        out.additionalProperties = false;
      } else if (def.catchall !== undefined) {
        const catchallDef = getZodDef(def.catchall);
        const catchallKind = catchallDef ? getZodKind(catchallDef) : "";
        if (catchallKind === "ZodNever") {
          out.additionalProperties = false;
        } else if (
          catchallKind &&
          catchallKind !== "ZodUnknown" &&
          catchallKind !== "ZodAny"
        ) {
          out.additionalProperties = toJsonSchemaInternal(def.catchall as AgentToolSchema, seen);
        }
      }
      return withDescription(out);
    }

    case "ZodOptional":
    case "ZodCatch":
    case "ZodReadonly":
    case "ZodNonOptional": {
      const innerSchema = asSchemaObject(def.innerType);
      const inner = innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {};
      return withDescription(inner);
    }

    case "ZodBranded": {
      // Zod v3 `.brand()` stores the wrapped schema in `def.type`
      const innerSchema = asSchemaObject(def.type);
      return withDescription(innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {});
    }

    case "ZodLazy": {
      const innerSchema = resolveLazySchema(def);
      return withDescription(innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {});
    }

    case "ZodIntersection": {
      const left = asSchemaObject(def.left);
      const right = asSchemaObject(def.right);
      const parts = [left, right]
        .filter((part): part is AgentToolSchema => part !== undefined)
        .map((part) => toJsonSchemaInternal(part, seen));
      return withDescription(parts.length > 0 ? { allOf: parts } : {});
    }

    case "ZodEffects":
    case "ZodPipe":
    case "ZodTransform": {
      const innerSchema = asSchemaObject(unwrapZodInner(def));
      const inner = innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {};
      return withDescription(inner);
    }

    case "ZodDefault": {
      const innerSchema = asSchemaObject(def.innerType);
      const inner = innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {};
      let defaultVal: unknown;
      try {
        defaultVal =
          typeof def.defaultValue === "function"
            ? (def.defaultValue as () => unknown)()
            : def.defaultValue;
      } catch {
        defaultVal = undefined;
      }
      return withDescription({
        ...inner,
        ...(defaultVal !== undefined ? { default: defaultVal } : {})
      });
    }

    case "ZodNullable": {
      const innerSchema = asSchemaObject(def.innerType);
      const inner = innerSchema ? toJsonSchemaInternal(innerSchema, seen) : {};
      if (typeof inner.type === "string" && !inner.anyOf && inner.const === undefined) {
        return withDescription({
          ...inner,
          type: [inner.type, "null"],
          ...(inner.enum ? { enum: [...inner.enum, null] } : {})
        });
      }
      return withDescription({
        anyOf: [inner, { type: "null" }]
      });
    }

    default:
      return withDescription({ type: "object", additionalProperties: true });
  }
}

function toJsonSchemaInternal(
  schema: AgentToolSchema | undefined,
  seen: WeakSet<object>
): JsonSchemaObject {
  if (!schema) {
    return { ...PERMISSIVE_OBJECT_SCHEMA, properties: {} };
  }

  if (isPlainObject(schema)) {
    if (seen.has(schema)) {
      return {};
    }
    seen.add(schema);
  }

  try {
    const standardJsonSchema = tryStandardJsonSchema(schema);
    if (standardJsonSchema) {
      return standardJsonSchema;
    }

    const nativeJsonSchema = tryNativeToJsonSchema(schema);
    if (nativeJsonSchema) {
      return nativeJsonSchema;
    }

    if (isZodLikeSchema(schema)) {
      return zodToJsonSchema(schema, seen);
    }

    if (isStandardSchema(schema)) {
      return {
        type: "object",
        additionalProperties: true
      };
    }

    if (isPlainObject(schema)) {
      return { ...schema } as JsonSchemaObject;
    }

    return { ...EMPTY_OBJECT_SCHEMA };
  } finally {
    if (isPlainObject(schema)) {
      seen.delete(schema);
    }
  }
}

/**
 * Converts Standard JSON Schema v1 (`~standard.jsonSchema.input`), native
 * `.toJSONSchema()`, duck-typed Zod v3/v4 schemas, Standard Schema v1, or plain
 * JSON Schema objects into a WebMCP-compatible JSON Schema object.
 */
export function toJsonSchema(schema?: AgentToolSchema): JsonSchemaObject {
  return toJsonSchemaInternal(schema, new WeakSet<object>());
}

function formatStandardPath(
  path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
): string {
  if (!path || path.length === 0) return "args";
  const parts = path.map((segment) =>
    typeof segment === "object" && segment !== null && "key" in segment
      ? String(segment.key)
      : String(segment)
  );
  return `args.${parts.join(".")}`;
}

function formatStandardIssues(issues: ReadonlyArray<StandardSchemaIssue>): string {
  return issues
    .map((issue) => `${formatStandardPath(issue.path)}: ${issue.message}`)
    .join("; ");
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainRecordObject(a) && isPlainRecordObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

/** Resolve a `$ref` inside the same document (`#`, `#/$defs/Address`); others are not checked. */
function resolveLocalRef(
  root: JsonSchemaObject | boolean,
  ref: string
): JsonSchemaObject | boolean | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    let key = part;
    try {
      key = decodeURIComponent(part);
    } catch {
      // not percent-encoded
    }
    key = key.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "boolean" || isPlainObject(node) ? (node as JsonSchemaObject | boolean) : undefined;
}

/** Index of the first item equal to an earlier one, or -1. Compares only items with equal keys. */
function findDuplicateIndex(items: readonly unknown[]): number {
  const buckets = new Map<unknown, unknown[]>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    let key: unknown = item;
    if (typeof item === "object" && item !== null) {
      try {
        // Same key whatever the property order
        key = `json:${JSON.stringify(item, (_k, v: unknown) =>
          isPlainRecordObject(v)
            ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
            : v
        )}`;
      } catch {
        key = "json:";
      }
    }
    const bucket = buckets.get(key);
    if (!bucket) buckets.set(key, [item]);
    else if (bucket.some((other) => deepEqual(other, item))) return i;
    else bucket.push(item);
  }
  return -1;
}

function validateAgainstJsonSchema(
  schema: JsonSchemaObject | boolean,
  value: unknown,
  path: string,
  root: JsonSchemaObject | boolean = schema,
  activeRefs: readonly string[] = []
): string | null {
  if (typeof schema === "boolean") return schema ? null : `${path}: is not allowed`;
  // `activeRefs`: references being followed for this value; meeting one again adds nothing
  if (typeof schema.$ref === "string" && !activeRefs.includes(schema.$ref)) {
    const target = resolveLocalRef(root, schema.$ref);
    if (target !== undefined) {
      const err = validateAgainstJsonSchema(target, value, path, root, [...activeRefs, schema.$ref]);
      if (err) return err;
    }
  }

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    return `${path}: expected constant value ${JSON.stringify(schema.const)}`;
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((entry) => deepEqual(value, entry));
    if (!matched) {
      return `${path}: expected one of ${JSON.stringify(schema.enum)}`;
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesAny = allowedTypes.some((t) => matchesJsonType(value, t));
    if (!matchesAny) {
      return `${path}: expected ${allowedTypes.join(" | ")}, got ${describeRuntimeType(value)}`;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path}: string length ${value.length} is less than minLength ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}`;
    }
    if (typeof schema.pattern === "string") {
      if (schema.pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
        return `${path}: schema pattern exceeds maximum length (${MAX_SCHEMA_PATTERN_LENGTH})`;
      }
      const unicode = htmlPatternNodes.has(schema);
      const regex = compilePattern(schema.pattern, unicode);
      if (!regex) {
        return `${path}: invalid schema regex pattern`;
      }
      const risk = patternRisk(schema.pattern, value.length, unicode);
      if (risk) {
        return `${path}: schema pattern rejected (ReDoS guard: ${risk})`;
      }
      regex.lastIndex = 0;
      if (!regex.test(value)) {
        return `${path}: string does not match pattern ${schema.pattern}`;
      }
    }
  }

  if (typeof value === "number") {
    const hasNumericConstraint =
      typeof schema.minimum === "number" ||
      typeof schema.exclusiveMinimum === "number" ||
      typeof schema.maximum === "number" ||
      typeof schema.exclusiveMaximum === "number" ||
      typeof schema.multipleOf === "number";
    if (hasNumericConstraint && !Number.isFinite(value)) {
      return `${path}: expected finite number, got ${String(value)}`;
    }
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path}: value ${value} is less than minimum ${schema.minimum}`;
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return `${path}: value ${value} must be greater than ${schema.exclusiveMinimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path}: value ${value} exceeds maximum ${schema.maximum}`;
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return `${path}: value ${value} must be less than ${schema.exclusiveMaximum}`;
    }
    if (
      typeof schema.multipleOf === "number" &&
      Number.isFinite(schema.multipleOf) &&
      schema.multipleOf > 0
    ) {
      const quotient = value / schema.multipleOf;
      // The rounding error of the division grows with the quotient (1234567.89 / 0.01)
      const tolerance = Math.min(0.01, Math.max(1e-9, Math.abs(quotient) * Number.EPSILON * 4));
      const isMultiple =
        Number.isInteger(value) && Number.isInteger(schema.multipleOf)
          ? value % schema.multipleOf === 0
          : Number.isFinite(quotient) && Math.abs(quotient - Math.round(quotient)) <= tolerance;
      if (!isMultiple) {
        return `${path}: value ${value} is not a multiple of ${schema.multipleOf}`;
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path}: array has ${value.length} items, fewer than minItems ${schema.minItems}`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path}: array has ${value.length} items, more than maxItems ${schema.maxItems}`;
    }
    if (schema.uniqueItems === true) {
      const duplicate = findDuplicateIndex(value);
      if (duplicate !== -1) {
        return `${path}: array items must be unique (duplicate at index ${duplicate})`;
      }
    }
    let startIdx = 0;
    if (Array.isArray(schema.prefixItems)) {
      const tupleLen = Math.min(value.length, schema.prefixItems.length);
      for (let i = 0; i < tupleLen; i += 1) {
        const prefixSchema = schema.prefixItems[i];
        if (prefixSchema !== undefined) {
          const err = validateAgainstJsonSchema(prefixSchema, value[i], `${path}[${i}]`, root);
          if (err) return err;
        }
      }
      startIdx = schema.prefixItems.length;
    }

    if (schema.items === false && value.length > startIdx) {
      return `${path}[${startIdx}]: additional tuple item is not allowed`;
    }

    if (isPlainObject(schema.items)) {
      for (let i = startIdx; i < value.length; i += 1) {
        const err = validateAgainstJsonSchema(schema.items, value[i], `${path}[${i}]`, root);
        if (err) return err;
      }
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          return `${path}.${reqKey}: is required`;
        }
      }
    }

    if (schema.properties) {
      for (const [propKey, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(value, propKey) && value[propKey] !== undefined) {
          const err = validateAgainstJsonSchema(
            propSchema,
            value[propKey],
            `${path}.${propKey}`,
            root
          );
          if (err) return err;
        }
      }
    }

    const declared = new Set(schema.properties ? Object.keys(schema.properties) : []);
    if (isPlainObject(schema.patternProperties)) {
      for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
        const regex = pattern.length <= MAX_SCHEMA_PATTERN_LENGTH ? compilePattern(pattern) : null;
        if (!regex) return `${path}: invalid schema regex pattern`;
        for (const key of Object.keys(value)) {
          const risk = patternRisk(pattern, key.length);
          if (risk) return `${path}: schema pattern rejected (ReDoS guard: ${risk})`;
          regex.lastIndex = 0;
          if (!regex.test(key)) continue;
          declared.add(key);
          const err = validateAgainstJsonSchema(
            sub as JsonSchemaObject | boolean,
            value[key],
            `${path}.${key}`,
            root
          );
          if (err) return err;
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!declared.has(key)) {
          return `${path}.${key}: additional property is not allowed`;
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const [key, propVal] of Object.entries(value)) {
        if (!declared.has(key)) {
          const err = validateAgainstJsonSchema(
            schema.additionalProperties as JsonSchemaObject,
            propVal,
            `${path}.${key}`,
            root
          );
          if (err) return err;
        }
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const anyValid = schema.anyOf.some(
      (sub) => validateAgainstJsonSchema(sub, value, path, root, activeRefs) === null
    );
    if (!anyValid) {
      return `${path}: did not match any allowed schema in anyOf`;
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const validCount = schema.oneOf.filter(
      (sub) => validateAgainstJsonSchema(sub, value, path, root, activeRefs) === null
    ).length;
    if (validCount !== 1) {
      return `${path}: must match exactly one schema in oneOf`;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = validateAgainstJsonSchema(sub, value, path, root, activeRefs);
      if (err) return err;
    }
  }

  return null;
}

function isProductionBuild(): boolean {
  try {
    // Bundlers replace `process.env.NODE_ENV`; guarded for browsers without `process`.
    return typeof process !== "undefined" && process.env?.NODE_ENV === "production";
  } catch {
    return false;
  }
}

const warnedPatternKeys = new Set<string>();

/**
 * Development-only: warns once per tool + property when a plain JSON Schema
 * `pattern` would be rejected by the `validateArgs` ReDoS / length guard, so the
 * problem shows up at registration instead of on the first agent call. Zod and
 * Standard Schema validators run their own regexes and are not checked. No-op
 * when `NODE_ENV === "production"`; never changes behaviour.
 */
export function warnRejectedSchemaPatterns(toolName: string, schema: unknown): void {
  if (isProductionBuild() || !isPlainObject(schema)) return;
  if (isZodLikeSchema(schema) || isStandardSchema(schema)) return;
  if (typeof console === "undefined" || typeof console.warn !== "function") return;
  const seen = new WeakSet<object>();
  const visit = (node: unknown, path: string, depth: number): void => {
    if (!isPlainObject(node) || seen.has(node) || depth > 32) return;
    seen.add(node);
    const pattern = node.pattern;
    if (typeof pattern === "string") {
      const unicode = htmlPatternNodes.has(node);
      const risk =
        pattern.length <= MAX_SCHEMA_PATTERN_LENGTH && compilePattern(pattern, unicode)
          ? patternRisk(
              pattern,
              typeof node.maxLength === "number" ? node.maxLength : undefined,
              unicode
            )
          : null;
      const reason =
        pattern.length > MAX_SCHEMA_PATTERN_LENGTH
          ? `is longer than ${MAX_SCHEMA_PATTERN_LENGTH} characters`
          : risk
            ? `can backtrack catastrophically (ReDoS guard: ${risk}${
                risk.startsWith("polynomial") ? "; set a maxLength within that limit" : ""
              })`
            : undefined;
      const key = `${toolName}\u0000${path}`;
      if (reason && !warnedPatternKeys.has(key)) {
        warnedPatternKeys.add(key);
        console.warn(
          `[dom2mcp] Tool "${toolName}": schema pattern at ${path} ${reason}, so affected calls fail with VALIDATION_ERROR. ` +
            "Make it unambiguous: alternatives that cannot match the same text, a delimiter after each " +
            "repeated part, or a character class (e.g. (a|a)+ -> a+, (\\w|\\d)+ -> \\w+, (a+){2,9} -> a{2,}, " +
            "a*a*b -> a*b), and give the string a maxLength."
        );
      }
    }
    if (isPlainObject(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        visit(child, `${path}.${key}`, depth + 1);
      }
    }
    for (const keyword of ["patternProperties", "$defs", "definitions"] as const) {
      const group = node[keyword];
      if (!isPlainObject(group)) continue;
      for (const [key, child] of Object.entries(group)) {
        visit(child, `${path}.${keyword}[${JSON.stringify(key)}]`, depth + 1);
      }
    }
    if (Array.isArray(node.prefixItems)) {
      node.prefixItems.forEach((child, i) => visit(child, `${path}[${i}]`, depth + 1));
    }
    if (isPlainObject(node.items)) visit(node.items, `${path}[]`, depth + 1);
    if (isPlainObject(node.additionalProperties)) {
      visit(node.additionalProperties, `${path}.*`, depth + 1);
    }
    for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
      const list = node[keyword];
      if (Array.isArray(list)) list.forEach((child) => visit(child, path, depth + 1));
    }
  };
  visit(schema, "args", 0);
}

/**
 * Validates input arguments against a Zod-like schema, Standard Schema v1,
 * or plain JSON Schema object without bundling any external validator.
 */
export async function validateArgs(
  schema: AgentToolSchema | undefined,
  input: unknown
): Promise<ValidationResult> {
  if (!schema) {
    return { success: true, data: input ?? {} };
  }

  if (
    isZodLikeSchema(schema) &&
    (typeof schema.safeParseAsync === "function" || typeof schema.safeParse === "function")
  ) {
    let parsed: ZodLikeSafeParseResult;
    try {
      // Prefer the async parser so async refinements / transforms work; the sync
      // parser throws "Encountered Promise during synchronous parse" for those.
      parsed =
        typeof schema.safeParseAsync === "function"
          ? await schema.safeParseAsync(input)
          : schema.safeParse!(input);
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Validation failed"
      };
    }
    if (parsed.success) {
      return { success: true, data: parsed.data };
    }
    const issues = parsed.error?.issues;
    if (Array.isArray(issues) && issues.length > 0) {
      const msg = issues
        .map((issue) => {
          const path =
            issue.path && issue.path.length > 0
              ? `args.${issue.path.join(".")}`
              : "args";
          return `${path}: ${issue.message}`;
        })
        .join("; ");
      return { success: false, error: msg };
    }
    return {
      success: false,
      error: parsed.error?.message ?? "Validation failed"
    };
  }

  if (isStandardSchema(schema)) {
    let result: Awaited<ReturnType<StandardSchemaLike["~standard"]["validate"]>>;
    try {
      result = await schema["~standard"].validate(input);
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Validation failed"
      };
    }
    if (result.issues && result.issues.length > 0) {
      return {
        success: false,
        error: formatStandardIssues(result.issues)
      };
    }
    return {
      success: true,
      data: result.value !== undefined ? result.value : input
    };
  }

  const jsonSchema = toJsonSchema(schema);
  let error: string | null;
  try {
    error = validateAgainstJsonSchema(jsonSchema, input, "args");
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    error = "args: nested too deeply"; // stack overflow through a recursive `$ref`
  }
  if (error) {
    return { success: false, error };
  }

  return { success: true, data: input };
}
