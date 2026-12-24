import { stripInvisible } from "./invisible";
import type { SanitizeStringOptions } from "./text";
import { redactAndScrub } from "./text";

/** Short names of ordinary characters contain neither markup nor a secret. */
const PLAIN_KEY_RE = /^[\w .$-]{0,12}$/;

/** Keys are page data too: cleaned like values, but never shortened. */
export function sanitizeKey(key: string, opts: SanitizeStringOptions): string {
  if (PLAIN_KEY_RE.test(key)) return key;
  return redactAndScrub(opts.stripInvisibleUnicode ? stripInvisible(key) : key, opts);
}

/**
 * Gives every key its own name in one output object. Two keys can become equal once
 * cleaned; the second must not replace the first (`"amount<script></script>": 1` would
 * hide the real `amount`), and a changed key never takes the name of an unchanged one.
 */
export function uniqueKeys(
  isSourceKey: (key: string) => boolean
): (key: string, clean: string) => string {
  const used = new Set<string>();
  const counters = new Map<string, number>();
  return (key, clean) => {
    const taken = (name: string): boolean => used.has(name) || (name !== key && isSourceKey(name));
    let name = clean;
    for (let n = counters.get(clean) ?? 2; taken(name); n += 1) {
      name = `${clean} (${n})`;
      counters.set(clean, n + 1);
    }
    used.add(name);
    return name;
  };
}
