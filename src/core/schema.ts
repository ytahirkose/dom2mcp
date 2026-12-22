import type {
  AgentToolSchema,
  JsonSchemaObject,
  StandardSchemaIssue,
  StandardSchemaLike,
  ZodLikeSafeParseResult,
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

interface PatternQuantifier {
  min: number;
  /** `Infinity` for `*`, `+` and `{n,}`. */
  max: number;
  /** Source length, including a lazy `?` suffix. */
  length: number;
}

/** Reads the quantifier (`*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}`) at `idx`, if any. */
function readQuantifierAt(pattern: string, idx: number): PatternQuantifier | null {
  const ch = pattern[idx];
  let q: PatternQuantifier | null = null;
  if (ch === "*") q = { min: 0, max: Infinity, length: 1 };
  else if (ch === "+") q = { min: 1, max: Infinity, length: 1 };
  else if (ch === "?") q = { min: 0, max: 1, length: 1 };
  else if (ch === "{") {
    const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(idx, idx + 24));
    if (match) {
      const min = Number(match[1]);
      const max = match[2] === undefined ? min : match[3] === "" ? Infinity : Number(match[3]);
      q = { min, max, length: match[0].length };
    }
  }
  if (q && pattern[idx + q.length] === "?") q.length += 1; // lazy
  return q;
}

/**
 * Upper bound on the number of ways a repeated group may be matched before
 * `hasUnsafeNestedQuantifier` rejects it (e.g. `(a|a){10}` = 2^10 is allowed,
 * `(a|a){11}` and `(a{1,10}){1,10}` are not).
 */
const MAX_PATTERN_AMBIGUITY = 1024;

interface PatternGroupState {
  start: number;
  hasUnboundedQuantifier: boolean;
  /**
   * Product of the repetition ranges of the quantified atoms inside the group
   * (`a{1,3}` = 3, `a+` = Infinity, `a?` = 1): roughly how many ways the group
   * body can split the same input. 1 means fixed-width.
   */
  variability: number;
  /** This group or a nested group has an alternation whose branches can overlap. */
  overlap: boolean;
}

/** Inclusive UTF-16 / code-point ranges, sorted and non-overlapping. */
type CharRanges = Array<[number, number]>;

const MAX_CODE_POINT = 0x10ffff;
const DIGIT_RANGES: CharRanges = [[0x30, 0x39]];
const WORD_RANGES: CharRanges = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a]
];
const SPACE_RANGES: CharRanges = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
];
const LINE_TERMINATOR_RANGES: CharRanges = [
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029]
];

function normalizeRanges(ranges: CharRanges): CharRanges {
  const sorted = ranges.map((r) => [r[0], r[1]] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: CharRanges = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) {
      if (r[1] > last[1]) last[1] = r[1];
    } else {
      out.push(r);
    }
  }
  return out;
}

function complementRanges(ranges: CharRanges): CharRanges {
  const out: CharRanges = [];
  let next = 0;
  for (const [lo, hi] of normalizeRanges(ranges)) {
    if (lo > next) out.push([next, lo - 1]);
    next = Math.max(next, hi + 1);
  }
  if (next <= MAX_CODE_POINT) out.push([next, MAX_CODE_POINT]);
  return out;
}

function rangesIntersect(a: CharRanges, b: CharRanges): boolean {
  for (const [alo, ahi] of a) {
    for (const [blo, bhi] of b) {
      if (alo <= bhi && blo <= ahi) return true;
    }
  }
  return false;
}

/**
 * Reads one regex escape (`text[0] === "\\"`) as a set of characters, using the
 * no-flag (Annex B) semantics `validateArgs` compiles patterns with. Returns
 * `null` for escapes that are not a single character class (`\b` outside a
 * class, backreferences, `\k`, `\p`, unknown letter escapes) — callers treat
 * `null` as "unknown, may overlap".
 */
function readEscapeSet(
  text: string,
  inClass: boolean
): { set: CharRanges; length: number } | null {
  const next = text[1];
  if (next === undefined) return null;
  const single = (code: number, length = 2) => ({ set: [[code, code]] as CharRanges, length });
  switch (next) {
    case "d":
      return { set: DIGIT_RANGES, length: 2 };
    case "D":
      return { set: complementRanges(DIGIT_RANGES), length: 2 };
    case "w":
      return { set: WORD_RANGES, length: 2 };
    case "W":
      return { set: complementRanges(WORD_RANGES), length: 2 };
    case "s":
      return { set: SPACE_RANGES, length: 2 };
    case "S":
      return { set: complementRanges(SPACE_RANGES), length: 2 };
    case "f":
      return single(0x0c);
    case "v":
      return single(0x0b);
    case "t":
      return single(0x09);
    case "n":
      return single(0x0a);
    case "r":
      return single(0x0d);
    case "b":
      return inClass ? single(0x08) : null;
    case "0":
      return /[0-9]/.test(text[2] ?? "") ? null : single(0);
    case "x": {
      const hex = /^[0-9a-fA-F]{2}/.exec(text.slice(2));
      return hex ? single(parseInt(hex[0], 16), 4) : null;
    }
    case "u": {
      const hex = /^[0-9a-fA-F]{4}/.exec(text.slice(2));
      return hex ? single(parseInt(hex[0], 16), 6) : null;
    }
    case "c": {
      const letter = text[2];
      return letter !== undefined && /[A-Za-z]/.test(letter)
        ? single(letter.charCodeAt(0) % 32, 3)
        : null;
    }
    default:
      // Identity escapes are only unambiguous for non-alphanumeric characters
      // (`\.`, `\-`, `\/`); letters and digits mean something else or nothing.
      if (/[A-Za-z0-9]/.test(next)) return null;
      return single(next.codePointAt(0)!, next.length + 1);
  }
}

/** Reads a `[...]` class (`text[0] === "["`) as a character set. */
function readClassSet(text: string): { set: CharRanges; length: number } | null {
  let i = 1;
  let negate = false;
  if (text[i] === "^") {
    negate = true;
    i += 1;
  }
  const ranges: CharRanges = [];
  const readItem = (): { set: CharRanges; single?: number } | null => {
    if (text[i] === "\\") {
      const esc = readEscapeSet(text.slice(i), true);
      if (!esc) return null;
      i += esc.length;
      const only = esc.set.length === 1 && esc.set[0]![0] === esc.set[0]![1];
      return only ? { set: esc.set, single: esc.set[0]![0] } : { set: esc.set };
    }
    const code = text.codePointAt(i)!;
    i += code > 0xffff ? 2 : 1;
    return { set: [[code, code]], single: code };
  };
  // In JavaScript `[]` matches nothing and `[^]` matches everything.
  while (i < text.length && text[i] !== "]") {
    const first = readItem();
    if (!first) return null;
    if (text[i] === "-" && i + 1 < text.length && text[i + 1] !== "]") {
      i += 1;
      const second = readItem();
      if (!second) return null;
      if (first.single !== undefined && second.single !== undefined) {
        if (first.single > second.single) return null;
        ranges.push([first.single, second.single]);
      } else {
        // Annex B: `[\d-z]` is the union of `\d`, `-` and `z`.
        ranges.push(...first.set, [0x2d, 0x2d], ...second.set);
      }
      continue;
    }
    ranges.push(...first.set);
  }
  if (i >= text.length) return null;
  const set = normalizeRanges(ranges);
  return { set: negate ? complementRanges(set) : set, length: i + 1 };
}

/** Index of the `)` closing the group that opens at `text[0] === "("`, or -1. */
function findGroupEnd(text: string): number {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits regex source at top-level `|` (outside groups and classes). */
function splitTopLevelAlternatives(body: string): string[] {
  const branches: string[] = [];
  let depth = 0;
  let inClass = false;
  let current = "";
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!;
    if (c === "\\") {
      current += c + (body[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      current += c;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    else if (c === "|" && depth === 0) {
      branches.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  branches.push(current);
  return branches;
}

const CAPTURE_PREFIX_RE = /^\?(?::|<[A-Za-z_$][\w$]*>)/;
const ASSERTION_PREFIX_RE = /^\?(?:[=!]|<[=!])/;

/**
 * Set of characters a match of `branch` can start with at any position after
 * the start of the input, or `null` when that cannot be determined (empty
 * branch, optional first atom, lookaround, backreference, `\b`, `\p{...}`).
 * A branch starting with `^` or `$` only matches at the start (no `m` flag) or
 * consumes nothing, so it contributes the empty set: it can be ambiguous at most
 * once and cannot cause exponential backtracking.
 */
function firstCharSet(branch: string, depth = 0): CharRanges | null {
  if (branch.length === 0 || depth > 32) return null;
  const ch = branch[0]!;
  if (ch === "^" || ch === "$") return [];
  let set: CharRanges | null;
  let length: number;
  if (ch === "\\") {
    const esc = readEscapeSet(branch, false);
    if (!esc) return null;
    set = esc.set;
    length = esc.length;
  } else if (ch === "[") {
    const cls = readClassSet(branch);
    if (!cls) return null;
    set = cls.set;
    length = cls.length;
  } else if (ch === ".") {
    set = complementRanges(LINE_TERMINATOR_RANGES);
    length = 1;
  } else if (ch === "(") {
    const end = findGroupEnd(branch);
    if (end < 0) return null;
    let inner = branch.slice(1, end);
    if (ASSERTION_PREFIX_RE.test(inner)) return null;
    const prefix = CAPTURE_PREFIX_RE.exec(inner);
    if (prefix) inner = inner.slice(prefix[0].length);
    else if (inner.startsWith("?")) return null; // modifiers or unknown syntax
    const union: CharRanges = [];
    for (const alt of splitTopLevelAlternatives(inner)) {
      const altSet = firstCharSet(alt, depth + 1);
      if (!altSet) return null;
      union.push(...altSet);
    }
    set = normalizeRanges(union);
    length = end + 1;
  } else if ("|)*+?{".includes(ch)) {
    return null;
  } else {
    const code = branch.codePointAt(0)!;
    set = [[code, code]];
    length = code > 0xffff ? 2 : 1;
  }
  // An optional first atom (`a?`, `a*`, `a{0,2}`) means the branch can start
  // with whatever follows it, so the first character is unknown.
  if (/^(?:[?*]|\{0[,}])/.test(branch.slice(length))) return null;
  return set;
}

/** Inline modifier groups such as `(?i:...)` change matching; analysis bails out. */
const MODIFIER_GROUP_RE = /\(\?(?:[A-Za-z]+(?:-[A-Za-z]*)?|-[A-Za-z]+):/;

/**
 * Splits group content at top-level `|` and reports whether two alternatives can
 * start with the same character. Under an unbounded quantifier such overlap
 * (`(a|a)*`, `(a|ab)+`, `(\w|\d)*`) causes exponential backtracking.
 */
function hasOverlappingAlternation(content: string, assumeOverlap = false): boolean {
  let body = content;
  const prefix = /^\?(?:[:=!]|<[=!]|<[A-Za-z_$][\w$]*>)/.exec(body);
  if (prefix) body = body.slice(prefix[0].length);

  const branches = splitTopLevelAlternatives(body);
  if (branches.length < 2) return false;
  if (assumeOverlap) return true;

  const sets = branches.map((branch) => firstCharSet(branch));
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      const a = sets[i]!;
      const b = sets[j]!;
      if (!a || !b || rangesIntersect(a, b)) return true;
    }
  }
  return false;
}

/**
 * Conservative ReDoS heuristic for developer-supplied JSON Schema `pattern`s that
 * are run against agent-controlled input: rejects nested unbounded quantifiers
 * (`(a+)+`) and unbounded-quantified groups whose alternatives can start with the
 * same character (`(a|a)*`, `(a|ab)+`, `(\w|\d)*`), judged by intersecting the
 * first-character sets of the alternatives (see `firstCharSet`). Disjoint
 * alternations such as `(foo|bar)+`, `([a-z]|[0-9])+` or `(\d|\s)+` are allowed.
 * Bounded repeats count too: a group whose body is ambiguous (contains a
 * variable-length quantifier or overlapping alternatives) is rejected when
 * ambiguity ^ max-repeats exceeds `MAX_PATTERN_AMBIGUITY` (`(a+){2}`,
 * `(a|a){1,100}`, `(a{1,10}){1,10}`, `(a{1,2})+`); `(\d{1,3}\.){3}` is allowed.
 * Adjacent quantifiers outside a repeated group (`a*a*b`, `.*.*=`) are not
 * detected: their cost is polynomial in the input length, so bound it with
 * `maxLength`.
 */
function hasUnsafeNestedQuantifier(pattern: string): boolean {
  const stack: PatternGroupState[] = [];
  let inCharClass = false;
  let lastPopped: PatternGroupState | null = null;
  // `(?i:...)` makes `a` and `A` overlap; treat every alternation as overlapping.
  const assumeOverlap = MODIFIER_GROUP_RE.test(pattern);

  const multiplyInto = (factor: number): void => {
    const top = stack[stack.length - 1];
    if (top && factor > 1) top.variability = Math.min(Infinity, top.variability * factor);
  };
  // A group that is not followed by a quantifier contributes its own variability.
  const flushPopped = (): void => {
    if (lastPopped) multiplyInto(lastPopped.variability);
    lastPopped = null;
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (inCharClass) {
      if (ch === "\\") i += 1;
      else if (ch === "]") inCharClass = false;
      continue;
    }
    const quantifier = readQuantifierAt(pattern, i);
    if (quantifier) {
      const { min, max } = quantifier;
      if (lastPopped) {
        if (max === Infinity && (lastPopped.hasUnboundedQuantifier || lastPopped.overlap)) {
          return true;
        }
        // Bounded repetition of an ambiguous body: `(a+){2,100}`, `(a|a){1,100}`,
        // `(a{1,30}){1,10}`. The cost grows like body-ambiguity ^ max-repeats.
        const body = Math.max(
          lastPopped.hasUnboundedQuantifier ? Infinity : lastPopped.variability,
          lastPopped.overlap ? 2 : 1
        );
        if (max >= 2 && body > 1 && Math.pow(body, max) > MAX_PATTERN_AMBIGUITY) {
          return true;
        }
        multiplyInto(body > 1 ? Math.pow(body, max) : max - min + 1);
      } else if (max !== 1 || min !== 0) {
        // `x?` stays 1 so `(ab?)+` (the documented rewrite of `(a|ab)+`) is allowed.
        multiplyInto(max - min + 1);
      }
      if (max === Infinity && stack.length > 0) {
        stack[stack.length - 1]!.hasUnboundedQuantifier = true;
      }
      lastPopped = null;
      i += quantifier.length - 1;
      continue;
    }
    flushPopped();
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push({ start: i, hasUnboundedQuantifier: false, variability: 1, overlap: false });
      continue;
    }
    if (ch === ")") {
      lastPopped = stack.pop() ?? null;
      if (lastPopped) {
        if (!lastPopped.overlap) {
          lastPopped.overlap = hasOverlappingAlternation(
            pattern.slice(lastPopped.start + 1, i),
            assumeOverlap
          );
        }
        const parent = stack[stack.length - 1];
        if (parent) {
          if (lastPopped.hasUnboundedQuantifier) parent.hasUnboundedQuantifier = true;
          if (lastPopped.overlap) parent.overlap = true;
        }
      }
      continue;
    }
  }

  return false;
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
      if (hasUnsafeNestedQuantifier(schema.pattern)) {
        return `${path}: schema pattern rejected (unsafe nested quantifier or overlapping alternation)`;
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
      if (!Number.isFinite(quotient) || Math.abs(quotient - Math.round(quotient)) > 1e-9) {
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
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepEqual(value[i], value[j])) {
            return `${path}: array items must be unique (duplicate at index ${j})`;
          }
        }
      }
    }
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
      const reason =
        pattern.length > MAX_SCHEMA_PATTERN_LENGTH
          ? `is longer than ${MAX_SCHEMA_PATTERN_LENGTH} characters`
          : hasUnsafeNestedQuantifier(pattern)
            ? "has a nested quantifier or alternatives that can start with the same character under * / + / a large {n,m} (ReDoS guard)"
            : undefined;
      const key = `${toolName}\u0000${path}`;
      if (reason && !warnedPatternKeys.has(key)) {
        warnedPatternKeys.add(key);
        console.warn(
          `[dom2mcp] Tool "${toolName}": schema pattern at ${path} ${reason}, so calls that set it fail with VALIDATION_ERROR. ` +
            "Rewrite it so alternatives start with different characters or use a character class " +
            "(e.g. (a|ab)+ -> (ab?)+, (\\w|\\d)+ -> \\w+, (foo|far)+ -> (f(?:oo|ar))+, (a+){2,9} -> a{2,})."
        );
      }
    }
    if (isPlainObject(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        visit(child, `${path}.${key}`, depth + 1);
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
  const error = validateAgainstJsonSchema(jsonSchema, input, "args");
  if (error) {
    return { success: false, error };
  }

  return { success: true, data: input };
}
