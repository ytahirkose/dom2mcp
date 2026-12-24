import type { JsonSchemaObject } from "../../types";
import { setOwnProperty } from "../shared/objects";
import { htmlPatternNodes } from "./html-patterns";

/**
 * Marks a converted document that is about to be nested in another one, so its
 * `#...` references still mean "from here". A symbol: object spread keeps it and
 * `copySchema` drops it.
 */
export const EMBEDDED_ROOT: unique symbol = Symbol("dom2mcp.embeddedRoot");

const pointerPart = (key: string): string =>
  encodeURI(key.replace(/~/g, "~0").replace(/\//g, "~1")).replace(/#/g, "%23");

/**
 * Deep copy of a JSON Schema: callers hand the result to other scripts, which
 * must not reach the author's schema through it. References inside nested
 * converted documents are rewritten to where the document now is.
 */
export function copySchema(schema: JsonSchemaObject): JsonSchemaObject {
  const copies = new Map<object, unknown>();
  const copy = (node: unknown, pointer: string, base: string): unknown => {
    if (typeof node !== "object" || node === null) return node;
    if (node instanceof Date) return new Date(node);
    if (node instanceof RegExp || node instanceof Map || node instanceof Set) return node;
    const known = copies.get(node);
    if (known) return known;
    if (Array.isArray(node)) {
      const list: unknown[] = [];
      copies.set(node, list);
      for (const [i, item] of node.entries()) list.push(copy(item, `${pointer}/${i}`, base));
      return list;
    }
    const embedded = pointer !== "" && Object.hasOwn(node, EMBEDDED_ROOT);
    const from = embedded ? pointer : base;
    const out: Record<string, unknown> = {};
    copies.set(node, out);
    if (htmlPatternNodes.has(node)) htmlPatternNodes.add(out);
    for (const [key, value] of Object.entries(node)) {
      if (embedded && key === "$schema") continue; // only allowed at a document root
      const isLocalRef = key === "$ref" && typeof value === "string" && /^#(?:\/|$)/.test(value);
      setOwnProperty(
        out,
        key,
        isLocalRef
          ? `#${from}${value.slice(1)}`
          : copy(value, `${pointer}/${pointerPart(key)}`, from)
      );
    }
    return out;
  };
  return copy(schema, "", "") as JsonSchemaObject;
}
