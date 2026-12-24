import { isPlainRecordObject } from "./guards";

export function deepEqual(a: unknown, b: unknown): boolean {
  // `===` as well: JSON Schema compares numbers mathematically, so 0 equals -0.
  if (a === b || Object.is(a, b)) return true;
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

/** Index of the first item equal to an earlier one, or -1. Compares only items with equal keys. */
export function findDuplicateIndex(items: readonly unknown[]): number {
  const buckets = new Map<unknown, unknown[]>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    let key: unknown = item;
    if (typeof item === "object" && item !== null) {
      try {
        // Same key whatever the property order
        key = `json:${JSON.stringify(item, (_k, v: unknown) =>
          isPlainRecordObject(v)
            ? Object.fromEntries(
                Object.keys(v)
                  .sort()
                  .map((k) => [k, v[k]])
              )
            : v
        )}`;
      } catch {
        key = "json:";
      }
    }
    const bucket = buckets.get(key);
    if (!bucket) buckets.set(key, [item]);
    else if (bucket.some((other) => deepEqual(other, item))) return i;
    else bucket.push(item);
  }
  return -1;
}
