import type { AgentToolSchema, JsonSchemaObject, ZodLikeSchema } from "../../types";
import { EMPTY_OBJECT_SCHEMA, PERMISSIVE_OBJECT_SCHEMA } from "./constants";
import { copySchema, EMBEDDED_ROOT } from "./copy";
import { getStandardProps, isPlainObject, isStandardSchema, isZodLikeSchema } from "./guards";
import { zodToJsonSchema } from "./zod";

function tryStandardJsonSchema(schema: unknown): JsonSchemaObject | undefined {
  const converters = getStandardProps(schema)?.jsonSchema;
  const inputFn = isPlainObject(converters) ? converters.input : undefined;
  if (typeof inputFn !== "function") {
    return undefined;
  }
  for (const target of ["draft-2020-12", "draft-07"]) {
    try {
      const result = (inputFn as (opts: { target: string }) => unknown)({ target });
      if (isPlainObject(result)) {
        return { ...result, [EMBEDDED_ROOT]: true } as JsonSchemaObject;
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
      return { ...result, [EMBEDDED_ROOT]: true } as JsonSchemaObject;
    }
  } catch {
    // Fall back to structural Zod inspection
  }
  return undefined;
}

export function toJsonSchemaInternal(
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
      return zodToJsonSchema(schema, seen, toJsonSchemaInternal);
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
 * JSON Schema objects into a WebMCP-compatible JSON Schema object. The result is a
 * deep copy: changing it never changes `schema`.
 */
export function toJsonSchema(schema?: AgentToolSchema): JsonSchemaObject {
  return copySchema(toJsonSchemaInternal(schema, new WeakSet<object>()));
}
