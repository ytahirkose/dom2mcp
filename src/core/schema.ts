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
      literal: "ZodLiteral",
      array: "ZodArray",
      optional: "ZodOptional",
      nullable: "ZodNullable",
      default: "ZodDefault"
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

function isOptionalZodField(fieldSchema: unknown): boolean {
  const def = getZodDef(fieldSchema);
  if (!def) return false;
  const kind = getZodKind(def);
  if (kind === "ZodOptional" || kind === "ZodDefault") {
    return true;
  }
  if (kind === "ZodNullable" && def.innerType !== undefined) {
    return isOptionalZodField(def.innerType);
  }
  return false;
}

function applyZodChecks(
  target: JsonSchemaObject,
  def: Record<string, unknown>,
  baseType: "string" | "number"
): void {
  const checks = Array.isArray(def.checks) ? def.checks : [];
  for (const rawCheck of checks) {
    if (!isPlainObject(rawCheck)) continue;
    const checkDef = isPlainObject(rawCheck._zod) && isPlainObject(rawCheck._zod.def)
      ? rawCheck._zod.def
      : rawCheck;

    const kind =
      typeof checkDef.kind === "string"
        ? checkDef.kind
        : typeof checkDef.check === "string"
          ? checkDef.check
          : "";

    if (baseType === "string") {
      if ((kind === "min" || kind === "min_length") && typeof (checkDef.value ?? checkDef.minimum) === "number") {
        target.minLength = (checkDef.value ?? checkDef.minimum) as number;
      } else if ((kind === "max" || kind === "max_length") && typeof (checkDef.value ?? checkDef.maximum) === "number") {
        target.maxLength = (checkDef.value ?? checkDef.maximum) as number;
      } else if (kind === "regex" && checkDef.regex instanceof RegExp) {
        target.pattern = checkDef.regex.source;
      } else if (kind === "string_format" && checkDef.pattern instanceof RegExp) {
        target.pattern = checkDef.pattern.source;
      }
    } else if (baseType === "number") {
      if ((kind === "min" || kind === "greater_than") && typeof checkDef.value === "number") {
        target.minimum = checkDef.value;
      } else if ((kind === "max" || kind === "less_than") && typeof checkDef.value === "number") {
        target.maximum = checkDef.value;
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

    case "ZodEnum": {
      let values: unknown[] = [];
      if (Array.isArray(def.values)) {
        values = [...def.values];
      } else if (isPlainObject(def.entries)) {
        values = Object.values(def.entries);
      }
      const allStrings = values.every((v) => typeof v === "string");
      return withDescription({
        type: allStrings ? "string" : undefined,
        enum: values
      });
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
      }
      return withDescription(out);
    }

    case "ZodOptional": {
      const inner = def.innerType
        ? toJsonSchema(def.innerType as AgentToolSchema)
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
 * Converts a plain JSON Schema object, duck-typed Zod v3/v4 schema, or
 * Standard Schema v1 object into a plain JSON Schema object compatible with WebMCP.
 */
export function toJsonSchema(schema?: AgentToolSchema): JsonSchemaObject {
  if (!schema) {
    return { ...EMPTY_OBJECT_SCHEMA };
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
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path}: value ${value} exceeds maximum ${schema.maximum}`;
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateAgainstJsonSchema(schema.items, value[i], `${path}[${i}]`);
      if (err) return err;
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

    if (schema.additionalProperties === false && schema.properties) {
      const allowed = new Set(Object.keys(schema.properties));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
          return `${path}.${key}: additional property is not allowed`;
        }
      }
    } else if (isPlainObject(schema.additionalProperties) && schema.properties) {
      const declared = new Set(Object.keys(schema.properties));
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
          const path = issue.path && issue.path.length > 0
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
