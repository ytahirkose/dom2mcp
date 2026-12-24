const TRUNCATION_SUFFIX = "... [TRUNCATED]";

export interface TreeBudget {
  used: number;
  limit: number;
  maxDepth: number;
  maxArrayLength: number;
}

/** Removes every trailing `<` (a loop, because `/<+$/` is quadratic). */
export function dropTrailingLt(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "<") end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Drops a tag cut in half by truncation. Scrubbed text has no unterminated tag
 * (see scrubTagAttributes), so only the last `<` can start one: when it starts
 * markup and no `>` follows it, the text is cut before it.
 */
function cutHalfTag(text: string): string {
  const lt = text.lastIndexOf("<");
  if (lt < 0 || text.indexOf(">", lt) >= 0) return text;
  const next = text[lt + 1];
  return next === undefined || /[A-Za-z/!?]/.test(next) ? text.slice(0, lt) : text;
}

/** Cuts `text` before index `end`, never between the two halves of a surrogate pair. */
function sliceWhole(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * Shortens `text` to at most `limit` characters, with the truncation marker when
 * it fits. With `html`, a tag cut in half is dropped.
 */
export function truncate(text: string, limit: number, html: boolean): string {
  const fits = limit >= TRUNCATION_SUFFIX.length;
  let kept = sliceWhole(text, fits ? limit - TRUNCATION_SUFFIX.length : limit);
  if (html) {
    kept = cutHalfTag(kept);
    // Never cut an `&lt;` that the scrubber wrote in half, and then never end on a
    // bare `<` (it could start a tag with the next output).
    const amp = kept.lastIndexOf("&");
    if (amp >= 0 && amp > kept.length - 4 && text.startsWith("&lt;", amp))
      kept = kept.slice(0, amp);
    kept = dropTrailingLt(kept);
  }
  return fits ? kept + TRUNCATION_SUFFIX : kept;
}

export function consumeStringBudget(text: string, budget: TreeBudget, html = false): string {
  if (budget.limit <= 0 || !Number.isFinite(budget.limit)) {
    return text;
  }
  const needed = text.length + 2;
  if (budget.used + needed <= budget.limit) {
    budget.used += needed;
    return text;
  }

  const available = Math.max(0, budget.limit - budget.used - 2);
  budget.used = budget.limit;
  if (available === 0) {
    return "";
  }
  return truncate(text, available, html);
}

export function consumeScalarBudget(serializedLength: number, budget: TreeBudget): void {
  if (budget.limit > 0 && Number.isFinite(budget.limit)) {
    budget.used += serializedLength;
  }
}
