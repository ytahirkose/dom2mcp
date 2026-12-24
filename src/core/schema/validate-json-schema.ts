import type { JsonSchemaObject } from "../../types";
import { compilePattern, patternRisk, patternWork } from "../redos";
import { deepEqual, findDuplicateIndex } from "./equality";
import { isPlainObject } from "./guards";
import { htmlPatternNodes } from "./html-patterns";
import { MAX_SCHEMA_PATTERN_LENGTH } from "./patterns";
import type { JsonSchema } from "./refs";
import { resolveLocalRef } from "./refs";

/**
 * Regex work allowed for one call, over all its strings: each string stays within the
 * ReDoS guard's limit, but an agent can send many. The estimate is a worst case, so a
 * call is refused only when it has really taken long as well.
 */
const MAX_CALL_REGEX_WORK = 1e8;
const MAX_CALL_REGEX_MS = 200;

/** State of one validation run. */
interface Run {
  root: JsonSchema;
  /** Results per `$ref` target and value: recursive `oneOf`s would check a value 2^depth times. */
  refResults: Map<JsonSchema, Map<object, string | null>>;
  regexWork: number;
  startedAt: number;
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

/** Length in code points, which is what `minLength` / `maxLength` count. */
function codePointLength(text: string): number {
  let length = text.length;
  for (let i = 1; i < text.length; i += 1) {
    const isPair =
      (text.charCodeAt(i) & 0xfc00) === 0xdc00 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800;
    if (isPair) length -= 1;
  }
  return length;
}

/** Error suffix when `text` does not match `pattern` (or may not be tested), else `null`. */
function checkPattern(pattern: string, text: string, unicode: boolean, run: Run): string | null {
  if (pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
    return `schema pattern exceeds maximum length (${MAX_SCHEMA_PATTERN_LENGTH})`;
  }
  const regex = compilePattern(pattern, unicode);
  if (!regex) return "invalid schema regex pattern";
  const risk = patternRisk(pattern, text.length, unicode);
  if (risk) return `schema pattern rejected (ReDoS guard: ${risk})`;
  run.regexWork += patternWork(pattern, text.length, unicode);
  if (
    run.regexWork > MAX_CALL_REGEX_WORK &&
    performance.now() - run.startedAt > MAX_CALL_REGEX_MS
  ) {
    return "schema pattern rejected (ReDoS guard: too much text to match in one call)";
  }
  regex.lastIndex = 0;
  return regex.test(text) ? null : `string does not match pattern ${pattern}`;
}

function validateString(schema: JsonSchemaObject, value: string, run: Run): string | null {
  const { minLength, maxLength, pattern } = schema;
  if (typeof minLength === "number" || typeof maxLength === "number") {
    const length = codePointLength(value);
    if (typeof minLength === "number" && length < minLength) {
      return `string length ${length} is less than minLength ${minLength}`;
    }
    if (typeof maxLength === "number" && length > maxLength) {
      return `string length ${length} exceeds maxLength ${maxLength}`;
    }
  }
  return typeof pattern === "string"
    ? checkPattern(pattern, value, htmlPatternNodes.has(schema), run)
    : null;
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (Number.isInteger(value) && Number.isInteger(divisor)) return value % divisor === 0;
  const quotient = value / divisor;
  // Only the rounding error of the division, which grows with the quotient (1234567.89 / 0.01)
  const tolerance = Math.min(0.01, Math.abs(quotient) * Number.EPSILON * 4);
  return Number.isFinite(quotient) && Math.abs(quotient - Math.round(quotient)) <= tolerance;
}

function validateNumber(schema: JsonSchemaObject, value: number): string | null {
  const { minimum, exclusiveMinimum, maximum, exclusiveMaximum, multipleOf } = schema;
  const limits = [minimum, exclusiveMinimum, maximum, exclusiveMaximum, multipleOf];
  if (!Number.isFinite(value) && limits.some((limit) => typeof limit === "number")) {
    return `expected finite number, got ${String(value)}`;
  }
  if (typeof minimum === "number" && value < minimum) {
    return `value ${value} is less than minimum ${minimum}`;
  }
  if (typeof exclusiveMinimum === "number" && value <= exclusiveMinimum) {
    return `value ${value} must be greater than ${exclusiveMinimum}`;
  }
  if (typeof maximum === "number" && value > maximum) {
    return `value ${value} exceeds maximum ${maximum}`;
  }
  if (typeof exclusiveMaximum === "number" && value >= exclusiveMaximum) {
    return `value ${value} must be less than ${exclusiveMaximum}`;
  }
  if (
    typeof multipleOf === "number" &&
    Number.isFinite(multipleOf) &&
    multipleOf > 0 &&
    !isMultipleOf(value, multipleOf)
  ) {
    return `value ${value} is not a multiple of ${multipleOf}`;
  }
  return null;
}

function validateArray(
  schema: JsonSchemaObject,
  value: unknown[],
  path: string,
  run: Run
): string | null {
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

  // Draft-07 tuples: `items: [...]` plus `additionalItems`
  const legacyTuple = Array.isArray(schema.items);
  const tuple = (legacyTuple ? schema.items : schema.prefixItems) as JsonSchema[] | undefined;
  const rest = (legacyTuple ? schema.additionalItems : schema.items) as JsonSchema | undefined;
  const tupleLength = Array.isArray(tuple) ? tuple.length : 0;
  if (rest === false && value.length > tupleLength) {
    return `${path}[${tupleLength}]: additional tuple item is not allowed`;
  }
  for (let i = 0; i < value.length; i += 1) {
    const itemSchema = i < tupleLength ? tuple![i] : rest;
    if (itemSchema === undefined) continue;
    const err = validateChild(itemSchema, value[i], `${path}[${i}]`, run);
    if (err) return err;
  }

  if (schema.contains !== undefined) {
    const min = typeof schema.minContains === "number" ? schema.minContains : 1;
    const max = typeof schema.maxContains === "number" ? schema.maxContains : Infinity;
    const matches = value.filter(
      (item) => validateChild(schema.contains as JsonSchema, item, path, run) === null
    ).length;
    if (matches < min || matches > max) {
      return `${path}: ${matches} items match "contains", expected ${
        max === Infinity ? `at least ${min}` : `${min} to ${max}`
      }`;
    }
  }
  return null;
}

/** `properties`, `patternProperties`, `additionalProperties` and `propertyNames`. */
function validateProperties(
  schema: JsonSchemaObject,
  value: Record<string, unknown>,
  path: string,
  run: Run
): string | null {
  const properties = schema.properties ?? {};
  for (const [key, propSchema] of Object.entries(properties)) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      const err = validateChild(propSchema, value[key], `${path}.${key}`, run);
      if (err) return err;
    }
  }

  const declared = new Set(Object.keys(properties));
  if (isPlainObject(schema.patternProperties)) {
    for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
      for (const key of Object.keys(value)) {
        const mismatch = checkPattern(pattern, key, false, run);
        if (mismatch?.startsWith("string does not match")) continue;
        if (mismatch) return `${path}: ${mismatch}`;
        declared.add(key);
        const err = validateChild(sub as JsonSchema, value[key], `${path}.${key}`, run);
        if (err) return err;
      }
    }
  }

  const additional = schema.additionalProperties;
  for (const key of Object.keys(value)) {
    if (schema.propertyNames !== undefined) {
      const err = validateChild(schema.propertyNames as JsonSchema, key, `${path}.${key}`, run);
      if (err) return `${err} (property name)`;
    }
    if (declared.has(key)) continue;
    if (additional === false) return `${path}.${key}: additional property is not allowed`;
    if (isPlainObject(additional)) {
      const err = validateChild(additional as JsonSchemaObject, value[key], `${path}.${key}`, run);
      if (err) return err;
    }
  }
  return null;
}

function validateObject(
  schema: JsonSchemaObject,
  value: Record<string, unknown>,
  path: string,
  run: Run
): string | null {
  // An `undefined` value counts as absent, as it would be in JSON.
  const has = (key: string): boolean => Object.hasOwn(value, key) && value[key] !== undefined;
  const missing = (keys: unknown): unknown =>
    Array.isArray(keys) ? keys.find((key) => !has(key as string)) : undefined;

  const absent = missing(schema.required);
  if (absent !== undefined) return `${path}.${String(absent)}: is required`;

  if (typeof schema.minProperties === "number" || typeof schema.maxProperties === "number") {
    const count = Object.keys(value).filter(has).length;
    if (typeof schema.minProperties === "number" && count < schema.minProperties) {
      return `${path}: object has ${count} properties, fewer than minProperties ${schema.minProperties}`;
    }
    if (typeof schema.maxProperties === "number" && count > schema.maxProperties) {
      return `${path}: object has ${count} properties, more than maxProperties ${schema.maxProperties}`;
    }
  }

  const err = validateProperties(schema, value, path, run);
  if (err) return err;

  // `dependencies` is the draft-07 form of both keywords.
  for (const group of [schema.dependentRequired, schema.dependentSchemas, schema.dependencies]) {
    if (!isPlainObject(group)) continue;
    for (const [key, dependency] of Object.entries(group)) {
      if (!has(key)) continue;
      const needed = missing(dependency);
      if (needed !== undefined) return `${path}.${String(needed)}: is required with "${key}"`;
      if (Array.isArray(dependency)) continue;
      const depErr = validateNode(dependency as JsonSchema, value, path, run, []);
      if (depErr) return depErr;
    }
  }
  return null;
}

/** `anyOf`, `oneOf`, `allOf`, `not` and `if` / `then` / `else`, all on the same value. */
function validateCombinators(
  schema: JsonSchemaObject,
  value: unknown,
  path: string,
  run: Run,
  activeRefs: readonly string[]
): string | null {
  const check = (sub: unknown): string | null =>
    validateNode(sub as JsonSchema, value, path, run, activeRefs);

  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((sub) => check(sub) === null)) {
    return `${path}: did not match any allowed schema in anyOf`;
  }
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.filter((sub) => check(sub) === null).length !== 1
  ) {
    return `${path}: must match exactly one schema in oneOf`;
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = check(sub);
      if (err) return err;
    }
  }
  if (schema.not !== undefined && check(schema.not) === null) {
    return `${path}: matches a schema that is not allowed`;
  }
  if (schema.if !== undefined) {
    const branch = check(schema.if) === null ? schema.then : schema.else;
    if (branch !== undefined) return check(branch);
  }
  return null;
}

function validateRef(
  ref: string,
  value: unknown,
  path: string,
  run: Run,
  activeRefs: readonly string[]
): string | null {
  const target = resolveLocalRef(run.root, ref);
  if (target === undefined) {
    // A dangling local reference is a schema bug: refuse instead of skipping the check.
    return ref.startsWith("#") ? `${path}: schema reference ${ref} not found` : null;
  }
  const check = () => validateNode(target, value, path, run, [...activeRefs, ref]);
  // Reusable only when no other reference is being followed: `activeRefs` changes the result.
  if (activeRefs.length > 0 || typeof value !== "object" || value === null) return check();
  let results = run.refResults.get(target);
  if (!results) {
    results = new Map();
    run.refResults.set(target, results);
  }
  let result = results.get(value);
  if (result === undefined) {
    result = check();
    results.set(value, result);
  }
  return result;
}

/** `activeRefs`: references being followed for this value; meeting one again adds nothing. */
function validateNode(
  schema: JsonSchema,
  value: unknown,
  path: string,
  run: Run,
  activeRefs: readonly string[]
): string | null {
  if (typeof schema === "boolean") return schema ? null : `${path}: is not allowed`;
  if (typeof schema.$ref === "string" && !activeRefs.includes(schema.$ref)) {
    const err = validateRef(schema.$ref, value, path, run, activeRefs);
    if (err) return err;
  }

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    return `${path}: expected constant value ${JSON.stringify(schema.const)}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    return `${path}: expected one of ${JSON.stringify(schema.enum)}`;
  }
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((t) => matchesJsonType(value, t))) {
      return `${path}: expected ${allowedTypes.join(" | ")}, got ${describeRuntimeType(value)}`;
    }
  }

  let err: string | null = null;
  if (typeof value === "string") err = validateString(schema, value, run);
  else if (typeof value === "number") err = validateNumber(schema, value);
  if (err) return `${path}: ${err}`;
  if (Array.isArray(value)) err = validateArray(schema, value, path, run);
  else if (isPlainObject(value)) err = validateObject(schema, value, path, run);
  return err ?? validateCombinators(schema, value, path, run, activeRefs);
}

function validateChild(schema: JsonSchema, value: unknown, path: string, run: Run): string | null {
  return validateNode(schema, value, path, run, []);
}

/** The first violation of `schema` by `value`, or `null`. */
export function validateAgainstJsonSchema(
  schema: JsonSchema,
  value: unknown,
  path: string
): string | null {
  const run: Run = {
    root: schema,
    refResults: new Map(),
    regexWork: 0,
    startedAt: performance.now()
  };
  return validateNode(schema, value, path, run, []);
}
