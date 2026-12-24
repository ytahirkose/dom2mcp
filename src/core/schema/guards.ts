import type { StandardSchemaLike, ZodLikeSchema } from "../../types";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `~standard` property of a Standard Schema. ArkType and Effect schemas are functions. */
export function getStandardProps(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema !== "function" && !isPlainObject(schema)) return undefined;
  const std = (schema as unknown as Record<string, unknown>)["~standard"];
  return isPlainObject(std) && std.version === 1 ? std : undefined;
}

export function isStandardSchema(schema: unknown): schema is StandardSchemaLike {
  return typeof getStandardProps(schema)?.validate === "function";
}

export function getZodDef(schema: unknown): Record<string, unknown> | undefined {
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

export function isZodLikeSchema(schema: unknown): schema is ZodLikeSchema {
  if (!isPlainObject(schema)) return false;
  const def = getZodDef(schema);
  if (!def) return false;
  return typeof def.typeName === "string" || typeof def.type === "string";
}

export function isPlainRecordObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
