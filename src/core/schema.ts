import type {
  AgentToolSchema,
  JsonSchemaObject,
  StandardSchemaIssue,
  StandardSchemaLike,
  ZodLikeSchema
} from "../types";

/**
 * Result of validating tool input arguments against an `AgentToolSchema`.
 */
export type ValidationResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error: string };

const MAX_SCHEMA_PATTERN_LENGTH = 256;

const EMPTY_OBJECT_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
  additionalProperties: false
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
      null: "ZodNull"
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

function isOptionalZodField(fieldSchema: unknown): boolean {
  const def = getZodDef(fieldSchema);
  if (!def) return false;
  const kind = getZodKind(def);
  if (kind === "ZodOptional" || kind === "ZodDefault") {
    return true;
  }
  if (
    kind === "ZodNullable" ||
    kind === "ZodEffects" ||
    kind === "ZodPipe" ||
    kind === "ZodTransform"
  ) {
    const inner = unwrapZodInner(def);
    if (inner !== undefined) {
      return isOptionalZodField(inner);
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
        if (kind === "int" || checkDef.format === "safeint") {
          target.type = "integer";
        }
      }
    }
  }
}

function zodToJsonSchema(schema: ZodLikeSchema): JsonSchemaObject {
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
      return withDescription(out);
    }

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
      const itemSchema = def.type ?? def.element;
      return withDescription({
        type: "array",
        items: itemSchema ? toJsonSchema(itemSchema as AgentToolSchema) : {}
      });
    }

    case "ZodTuple": {
      const rawItems = Array.isArray(def.items) ? def.items : [];
      const out: JsonSchemaObject = {
        type: "array",
        prefixItems: rawItems.map((item) => toJsonSchema(item as AgentToolSchema))
      };
      if (def.rest !== undefined && def.rest !== null) {
        out.items = toJsonSchema(def.rest as AgentToolSchema);
      }
      return withDescription(out);
    }

    case "ZodRecord": {
      const valueSchema = def.valueType ?? def.type;
      return withDescription({
        type: "object",
        additionalProperties: valueSchema
          ? toJsonSchema(valueSchema as AgentToolSchema)
          : true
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
        anyOf: rawOptions.map((opt) => toJsonSchema(opt as AgentToolSchema))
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
        properties[key] = toJsonSchema(fieldSchema as AgentToolSchema);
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
          out.additionalProperties = toJsonSchema(def.catchall as AgentToolSchema);
        }
      }
      return withDescription(out);
    }

    case "ZodOptional": {
      const inner = def.innerType
        ? toJsonSchema(def.innerType as AgentToolSchema)
        : {};
      return withDescription(inner);
    }

    case "ZodEffects":
    case "ZodPipe":
    case "ZodTransform": {
      const innerSchema = unwrapZodInner(def);
      const inner = innerSchema
        ? toJsonSchema(innerSchema as AgentToolSchema)
        : {};
      return withDescription(inner);
    }

    case "ZodDefault": {
      const inner = def.innerType
        ? toJsonSchema(def.innerType as AgentToolSchema)
        : {};
      const defaultVal =
        typeof def.defaultValue === "function"
          ? (def.defaultValue as () => unknown)()
          : def.defaultValue;
      return withDescription({
        ...inner,
        ...(defaultVal !== undefined ? { default: defaultVal } : {})
      });
    }

    case "ZodNullable": {
      const inner = def.innerType
        ? toJsonSchema(def.innerType as AgentToolSchema)
        : {};
      if (typeof inner.type === "string" && !inner.anyOf) {
        return withDescription({
          ...inner,
          type: [inner.type, "null"]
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

/**
 * Converts Standard JSON Schema v1 (`~standard.jsonSchema.input`), native
 * `.toJSONSchema()`, duck-typed Zod v3/v4 schemas, Standard Schema v1, or plain
 * JSON Schema objects into a WebMCP-compatible JSON Schema object.
 */
export function toJsonSchema(schema?: AgentToolSchema): JsonSchemaObject {
  if (!schema) {
    return { ...EMPTY_OBJECT_SCHEMA };
  }

  const standardJsonSchema = tryStandardJsonSchema(schema);
  if (standardJsonSchema) {
    return standardJsonSchema;
  }

  const nativeJsonSchema = tryNativeToJsonSchema(schema);
  if (nativeJsonSchema) {
    return nativeJsonSchema;
  }

  if (isZodLikeSchema(schema)) {
    return zodToJsonSchema(schema);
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
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

function validateAgainstJsonSchema(
  schema: JsonSchemaObject,
  value: unknown,
  path: string
): string | null {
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
      try {
        const regex = new RegExp(schema.pattern);
        if (!regex.test(value)) {
          return `${path}: string does not match pattern ${schema.pattern}`;
        }
      } catch {
        return `${path}: invalid schema regex pattern`;
      }
    }
  }

  if (typeof value === "number") {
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
  }

  if (Array.isArray(value)) {
    let startIdx = 0;
    if (Array.isArray(schema.prefixItems)) {
      const tupleLen = Math.min(value.length, schema.prefixItems.length);
      for (let i = 0; i < tupleLen; i += 1) {
        const prefixSchema = schema.prefixItems[i];
        if (prefixSchema) {
          const err = validateAgainstJsonSchema(prefixSchema, value[i], `${path}[${i}]`);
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
        const err = validateAgainstJsonSchema(schema.items, value[i], `${path}[${i}]`);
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
            `${path}.${propKey}`
          );
          if (err) return err;
        }
      }
    }

    const declared = new Set(schema.properties ? Object.keys(schema.properties) : []);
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
            `${path}.${key}`
          );
          if (err) return err;
        }
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const anyValid = schema.anyOf.some(
      (sub) => validateAgainstJsonSchema(sub, value, path) === null
    );
    if (!anyValid) {
      return `${path}: did not match any allowed schema in anyOf`;
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const validCount = schema.oneOf.filter(
      (sub) => validateAgainstJsonSchema(sub, value, path) === null
    ).length;
    if (validCount !== 1) {
      return `${path}: must match exactly one schema in oneOf`;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = validateAgainstJsonSchema(sub, value, path);
      if (err) return err;
    }
  }

  return null;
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

  if (isZodLikeSchema(schema) && typeof schema.safeParse === "function") {
    const parsed = schema.safeParse(input);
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
    const result = await schema["~standard"].validate(input);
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
  const error = validateAgainstJsonSchema(jsonSchema, input, "args");
  if (error) {
    return { success: false, error };
  }

  return { success: true, data: input };
}
