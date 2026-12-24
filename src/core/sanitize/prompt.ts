import type { JsonSchemaObject, SanitizeOptions } from "../../types";
import { resolveLocalRef } from "../schema/refs";
import { setOwnProperty } from "../shared/objects";
import { sanitizeKey, uniqueKeys } from "./keys";
import { isSensitiveKey } from "./sensitive-keys";
import { resolveSettings, sanitizeValue } from "./tree";

export interface PromptArgs {
  /** The arguments for display: sanitized, long values shortened. */
  args: unknown;
  /** Paths left out for lack of space (`order.note`, `items[100...]`), declared ones first, at most 20. */
  omitted: string[];
  /** How many were left out in all. */
  omittedCount: number;
}

/** Less room than this shows nothing useful: the argument is reported as omitted instead. */
const MIN_CHARS_PER_VALUE = 40;
/** Room when `maxTotalChars` is off. */
const UNLIMITED = 1_000_000;
const MAX_OMITTED_LISTED = 20;
const MAX_PATH_CHARS = 120;

type Schema = JsonSchemaObject | boolean | undefined;

/** Property schemas declared for `schema`, also through local references and combinators. */
function declaredProperties(schema: Schema, root: JsonSchemaObject): Map<string, Schema> {
  const found = new Map<string, Schema>();
  const seen = new Set<unknown>([schema]);
  for (const node of seen) {
    if (typeof node !== "object" || node === null) continue;
    const s = node as JsonSchemaObject;
    for (const [key, child] of Object.entries(s.properties ?? {})) {
      if (!found.has(key)) found.set(key, child);
    }
    if (typeof s.$ref === "string") seen.add(resolveLocalRef(root, s.$ref));
    for (const sub of [s.allOf, s.anyOf, s.oneOf, s.then, s.else].flat()) seen.add(sub);
  }
  return found;
}

/** Rough size of `value` in the prompt, counted up to `cap`. */
function charsNeeded(value: unknown, cap: number): number {
  let size = 0;
  const pending = [value];
  // A cyclic value ends at the cap, since every step adds to the size.
  while (pending.length > 0 && size < cap) {
    const item = pending.pop();
    if (typeof item === "string") {
      // Escaping makes markup longer
      size += item.length + 24 + (item.match(/[<>\n]/g)?.length ?? 0) * 5;
    } else if (typeof item === "object" && item !== null) {
      size += 24;
      for (const [key, child] of Object.entries(item)) {
        size += key.length + 24;
        if (size >= cap) break;
        pending.push(child);
      }
    } else {
      size += String(item).length + 24;
    }
  }
  return Math.min(size, cap);
}

/**
 * Splits `available` over the values: small ones get what they need, large ones share
 * the rest equally. When there is not enough for all, the last ones get nothing (`0`).
 */
function shares(needs: number[], available: number): number[] {
  const shown = Math.min(needs.length, Math.floor(available / MIN_CHARS_PER_VALUE));
  const out = needs.map(() => 0);
  const order = Array.from({ length: shown }, (_, i) => i).sort((a, b) => needs[a]! - needs[b]!);
  let left = available;
  for (const [done, i] of order.entries()) {
    out[i] = Math.min(needs[i]!, Math.floor(left / (shown - done)));
    left -= out[i]!;
  }
  return out;
}

/**
 * Sanitizes tool arguments for an approval prompt. Unlike `sanitizeAgentOutput`, which
 * stops when its budget is used up, every argument the schema declares gets its share of
 * the space first, at every level, so an agent cannot push the amount of a payment out of
 * the prompt with long or additional arguments. What does not fit is listed.
 */
export function sanitizeArgsForPrompt(
  args: unknown,
  schema?: JsonSchemaObject,
  options: SanitizeOptions = {}
): PromptArgs {
  const settings = resolveSettings(options);
  const { maxDepth, maxArrayLength } = settings.limits;
  const ancestors = new WeakSet<object>();
  const result: PromptArgs = { args: undefined, omitted: [], omittedCount: 0 };

  // Two lists, so undeclared fillers cannot crowd out the name of a declared argument.
  const omittedDeclared: string[] = [];
  const omittedOther: string[] = [];
  const omit = (path: string, declared: boolean, count = 1): void => {
    result.omittedCount += count;
    const list = declared ? omittedDeclared : omittedOther;
    if (list.length < MAX_OMITTED_LISTED) list.push(shorten(path));
  };

  const show = (value: unknown, node: Schema, limit: number, depth: number, path: string) => {
    const isContainer = Array.isArray(value) || isRecord(value);
    if (!isContainer || depth >= maxDepth || ancestors.has(value)) {
      return sanitizeValue(
        value,
        ancestors,
        settings,
        { ...settings.limits, used: 0, limit },
        depth
      );
    }
    ancestors.add(value);
    const shown = Array.isArray(value)
      ? showArray(value, node, limit, depth, path)
      : showObject(value, node, limit, depth, path);
    ancestors.delete(value);
    return shown;
  };

  const showArray = (
    value: unknown[],
    node: Schema,
    limit: number,
    depth: number,
    path: string
  ): unknown[] => {
    const max = maxArrayLength >= 0 ? maxArrayLength : Infinity;
    const items = value.length > max ? value.slice(0, max) : value;
    const room = shares(
      items.map((item) => charsNeeded(item, limit)),
      limit
    );
    const visible = items.filter((_, i) => room[i]! > 0);
    if (visible.length < value.length) {
      omit(`${path}[${visible.length}...]`, node !== undefined, value.length - visible.length);
    }
    const itemSchema = typeof node === "object" ? (node.items as Schema) : undefined;
    return visible.map((item, i) => show(item, itemSchema, room[i]!, depth + 1, `${path}[${i}]`));
  };

  const showObject = (
    value: Record<string, unknown>,
    node: Schema,
    limit: number,
    depth: number,
    path: string
  ): Record<string, unknown> => {
    const declared = declaredProperties(node, schema ?? {});
    const keys = Object.keys(value);
    const nameFor = uniqueKeys((key) => Object.hasOwn(value, key));
    const roomFor = new Map<string, number>();
    const names = new Map<string, string>();
    let left = limit;
    // Declared arguments first; the others share what is left.
    for (const group of [
      keys.filter((key) => declared.has(key)),
      keys.filter((key) => !declared.has(key))
    ]) {
      const candidates = group.slice(0, Math.floor(left / MIN_CHARS_PER_VALUE));
      for (const key of candidates) names.set(key, sanitizeKey(key, settings.strOpts));
      const keyCosts = candidates.map((key) => names.get(key)!.length + 4);
      const needs = candidates.map((key, i) => charsNeeded(value[key], left) + keyCosts[i]!);
      for (const [i, share] of shares(needs, left).entries()) {
        const room = share - keyCosts[i]!;
        if (room <= 0) continue;
        roomFor.set(candidates[i]!, room);
        left -= share;
      }
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const room = roomFor.get(key);
      const clean = names.get(key) ?? key;
      if (room === undefined) {
        omit(path ? `${path}.${key}` : key, declared.has(key));
        continue;
      }
      const entry = value[key];
      const secret =
        isSensitiveKey(key, entry, settings.sensitive) ||
        isSensitiveKey(clean, entry, settings.sensitive);
      const shown = secret
        ? settings.strOpts.safePlaceholder
        : show(entry, declared.get(key), room, depth + 1, path ? `${path}.${clean}` : clean);
      setOwnProperty(out, nameFor(key, clean), shown);
    }
    return out;
  };

  const shorten = (path: string): string => {
    const clean = sanitizeKey(path.slice(0, MAX_PATH_CHARS * 4), settings.strOpts);
    return clean.length > MAX_PATH_CHARS ? `${clean.slice(0, MAX_PATH_CHARS)}...` : clean;
  };

  const total = settings.limits.limit;
  result.args = show(args, schema, total > 0 ? Math.min(total, UNLIMITED) : UNLIMITED, 0, "");
  result.omitted = [...omittedDeclared, ...omittedOther].slice(0, MAX_OMITTED_LISTED);
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
