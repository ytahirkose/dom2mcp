/** Checking and showing arguments costs time on the page's main thread. */
const MAX_ARGS_CHARS = 16 * 1024 * 1024;

/** The JSON form of `value`: what an agent can send. Throws when there is none (cycles, BigInt). */
export function toJsonValue(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text !== undefined && text.length > MAX_ARGS_CHARS) throw new RangeError("too large");
  return text === undefined ? undefined : JSON.parse(text);
}

/**
 * Copies plain objects and arrays, reading every property once. The bridge validates, shows and
 * runs this copy, so the caller can no longer change the arguments after a person approved them.
 * Other objects (`File`, `Date`, class instances) are kept: in-page callers may pass them.
 */
export function snapshotArgs(value: unknown, seen: Map<object, unknown> = new Map()): unknown {
  if (typeof value !== "object" || value === null) return value;
  const known = seen.get(value);
  if (known) return known;

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i += 1) copy.push(snapshotArgs(value[i], seen));
    return copy;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return value;
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: snapshotArgs((value as Record<string, unknown>)[key], seen),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return copy;
}

/** A deep copy that nobody can modify, for data handed out to other scripts. */
export function frozenCopy<T>(value: T): T {
  const copy = snapshotArgs(value) as T;
  const freeze = (node: unknown): void => {
    if (typeof node !== "object" || node === null || Object.isFrozen(node)) return;
    const proto = Object.getPrototypeOf(node);
    if (!Array.isArray(node) && proto !== Object.prototype) return;
    Object.freeze(node);
    for (const child of Object.values(node)) freeze(child);
  };
  freeze(copy);
  return copy;
}
