import type { SanitizeOptions } from "../../types";
import { setOwnProperty } from "../shared/objects";
import { sanitizeKey, uniqueKeys } from "./keys";
import {
  DEFAULT_MAX_ARRAY_LENGTH,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_MAX_TOTAL_CHARS,
  DEFAULT_REDACTED_PLACEHOLDER
} from "./options";
import type { SensitiveKeys } from "./sensitive-keys";
import { isSensitiveKey, sensitiveKeys } from "./sensitive-keys";
import type { SanitizeStringOptions } from "./text";
import { sanitizeString, scrubMarkup } from "./text";
import type { TreeBudget } from "./truncate";
import { consumeScalarBudget, consumeStringBudget } from "./truncate";

/** Options of one `sanitizeAgentOutput` call, resolved. */
export interface SanitizeSettings {
  strOpts: SanitizeStringOptions;
  sensitive: SensitiveKeys;
  limits: Omit<TreeBudget, "used">;
}

export function resolveSettings(options: SanitizeOptions): SanitizeSettings {
  const placeholder = options.redactedPlaceholder ?? DEFAULT_REDACTED_PLACEHOLDER;
  const stripHtmlTags = options.stripHtmlTags ?? true;
  return {
    strOpts: {
      maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      stripHtmlTags,
      stripInvisibleUnicode: options.stripInvisibleUnicode ?? true,
      redactSecrets: options.redactSecrets ?? true,
      placeholder,
      safePlaceholder:
        stripHtmlTags && placeholder !== DEFAULT_REDACTED_PLACEHOLDER
          ? scrubMarkup(placeholder)
          : placeholder
    },
    sensitive: sensitiveKeys(options.redactKeys),
    limits: {
      limit: options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
      maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH
    }
  };
}

/**
 * Index entries of a typed array (or Buffer), produced lazily: the same entries
 * as `Object.entries`, but the output budget stops the loop before a large
 * array is materialised.
 */
function* typedArrayEntries(view: ArrayLike<unknown>): Generator<[string, unknown]> {
  for (let i = 0; i < view.length; i += 1) yield [String(i), view[i]];
}

export function sanitizeValue(
  value: unknown,
  ancestors: WeakSet<object>,
  settings: SanitizeSettings,
  budget: TreeBudget,
  depth: number
): unknown {
  const { strOpts, sensitive } = settings;
  if (value === null || value === undefined) {
    consumeScalarBudget(4, budget);
    return value;
  }

  if (typeof value === "string") {
    return consumeStringBudget(sanitizeString(value, strOpts), budget, strOpts.stripHtmlTags);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    consumeScalarBudget(String(value).length, budget);
    return value;
  }

  if (typeof value === "bigint") {
    return consumeStringBudget(value.toString(), budget);
  }

  if (typeof value === "function") {
    return consumeStringBudget("[Function]", budget);
  }

  if (typeof value === "symbol") {
    // The description is page data like any other string.
    return consumeStringBudget(
      sanitizeString(value.toString(), strOpts),
      budget,
      strOpts.stripHtmlTags
    );
  }

  if (typeof value !== "object") {
    return consumeStringBudget(
      sanitizeString(String(value), strOpts),
      budget,
      strOpts.stripHtmlTags
    );
  }

  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    return consumeStringBudget(iso, budget);
  }

  if (value instanceof RegExp) {
    // The source is page data like any other string.
    return consumeStringBudget(
      sanitizeString(value.toString(), strOpts),
      budget,
      strOpts.stripHtmlTags
    );
  }

  if (ancestors.has(value)) {
    return consumeStringBudget("[Circular]", budget);
  }

  if (depth >= budget.maxDepth) {
    return consumeStringBudget("[MaxDepth]", budget);
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value) || value instanceof Set) {
      const sourceArr = Array.isArray(value) ? value : Array.from(value);
      const maxLen =
        budget.maxArrayLength >= 0 && Number.isFinite(budget.maxArrayLength)
          ? Math.min(sourceArr.length, budget.maxArrayLength)
          : sourceArr.length;

      consumeScalarBudget(2, budget);
      const out: unknown[] = [];
      for (let i = 0; i < maxLen; i += 1) {
        const commaCost = i > 0 ? 1 : 0;
        if (
          budget.limit > 0 &&
          Number.isFinite(budget.limit) &&
          budget.used + commaCost + 2 > budget.limit
        ) {
          break;
        }
        if (commaCost > 0) {
          consumeScalarBudget(1, budget);
        }
        out.push(sanitizeValue(sourceArr[i], ancestors, settings, budget, depth + 1));
      }
      return out;
    }

    const entries: Iterable<[string, unknown]> =
      ArrayBuffer.isView(value) && !(value instanceof DataView)
        ? typedArrayEntries(value as unknown as ArrayLike<unknown>)
        : value instanceof Map
          ? Array.from(value.entries()).map(([k, v]) => [String(k), v])
          : value instanceof Error
            ? [
                ["name", value.name],
                ["message", value.message],
                ...Object.entries(value).filter(([key]) => key !== "name" && key !== "message")
              ]
            : Object.entries(value);

    consumeScalarBudget(2, budget);
    const out: Record<string, unknown> = {};
    const nameFor = uniqueKeys((key) =>
      value instanceof Map ? value.has(key) : Object.hasOwn(value, key)
    );
    let written = 0;
    for (const [key, entryVal] of entries) {
      const clean = sanitizeKey(key, strOpts);
      const keyCost = clean.length + 3 + (written > 0 ? 1 : 0);
      if (
        budget.limit > 0 &&
        Number.isFinite(budget.limit) &&
        budget.used + keyCost + 2 > budget.limit
      ) {
        break;
      }
      consumeScalarBudget(keyCost, budget);

      const redacted =
        isSensitiveKey(key, entryVal, sensitive) ||
        (clean !== key && isSensitiveKey(clean, entryVal, sensitive));
      setOwnProperty(
        out,
        nameFor(key, clean),
        redacted
          ? consumeStringBudget(strOpts.safePlaceholder, budget)
          : sanitizeValue(entryVal, ancestors, settings, budget, depth + 1)
      );
      written += 1;
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}
