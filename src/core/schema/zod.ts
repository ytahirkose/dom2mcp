import type { AgentToolSchema, JsonSchemaObject, ZodLikeSchema } from "../../types";
import { setOwnProperty } from "../shared/objects";
import { EMPTY_OBJECT_SCHEMA } from "./constants";
import { getZodDef, isPlainObject } from "./guards";

/** Converts a nested schema of any supported kind (passed in, so this module stays a leaf). */
type ConvertSchema = (schema: AgentToolSchema, seen: WeakSet<object>) => JsonSchemaObject;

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

function isOptionalZodField(fieldSchema: unknown, seen: WeakSet<object> = new WeakSet()): boolean {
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

export function zodToJsonSchema(
  schema: ZodLikeSchema,
  seen: WeakSet<object>,
  convert: ConvertSchema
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
      const values =
        def.values !== undefined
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
        items: itemSchema ? convert(itemSchema, seen) : {}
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
        items: valueSchema ? convert(valueSchema, seen) : {}
      });
    }

    case "ZodTuple": {
      const rawItems = Array.isArray(def.items) ? def.items : [];
      const out: JsonSchemaObject = {
        type: "array",
        prefixItems: rawItems.map((item) => convert(item as AgentToolSchema, seen))
      };
      const restSchema = asSchemaObject(def.rest);
      if (restSchema) {
        out.items = convert(restSchema, seen);
      }
      return withDescription(out);
    }

    case "ZodRecord": {
      const valueSchema = asSchemaObject(def.valueType) ?? asSchemaObject(def.type);
      return withDescription({
        type: "object",
        additionalProperties: valueSchema ? convert(valueSchema, seen) : true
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
        anyOf: rawOptions.map((opt) => convert(opt as AgentToolSchema, seen))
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
          convert(fieldSchema as AgentToolSchema, seen)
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
        } else if (catchallKind && catchallKind !== "ZodUnknown" && catchallKind !== "ZodAny") {
          out.additionalProperties = convert(def.catchall as AgentToolSchema, seen);
        }
      }
      return withDescription(out);
    }

    case "ZodOptional":
    case "ZodCatch":
    case "ZodReadonly":
    case "ZodNonOptional": {
      const innerSchema = asSchemaObject(def.innerType);
      const inner = innerSchema ? convert(innerSchema, seen) : {};
      return withDescription(inner);
    }

    case "ZodBranded": {
      // Zod v3 `.brand()` stores the wrapped schema in `def.type`
      const innerSchema = asSchemaObject(def.type);
      return withDescription(innerSchema ? convert(innerSchema, seen) : {});
    }

    case "ZodLazy": {
      const innerSchema = resolveLazySchema(def);
      return withDescription(innerSchema ? convert(innerSchema, seen) : {});
    }

    case "ZodIntersection": {
      const left = asSchemaObject(def.left);
      const right = asSchemaObject(def.right);
      const parts = [left, right]
        .filter((part): part is AgentToolSchema => part !== undefined)
        .map((part) => convert(part, seen));
      return withDescription(parts.length > 0 ? { allOf: parts } : {});
    }

    case "ZodEffects":
    case "ZodPipe":
    case "ZodTransform": {
      const innerSchema = asSchemaObject(unwrapZodInner(def));
      const inner = innerSchema ? convert(innerSchema, seen) : {};
      return withDescription(inner);
    }

    case "ZodDefault": {
      const innerSchema = asSchemaObject(def.innerType);
      const inner = innerSchema ? convert(innerSchema, seen) : {};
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
      const inner = innerSchema ? convert(innerSchema, seen) : {};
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
