import type { JsonSchemaObject } from "../../types";
import { isPlainObject } from "./guards";
import { subschemas } from "./subschemas";

export type JsonSchema = JsonSchemaObject | boolean;

/** Follows a JSON pointer (`/$defs/Address`) from `root`. */
function followPointer(root: JsonSchema, pointer: string): JsonSchema | undefined {
  let node: unknown = root;
  for (const part of pointer.slice(1).split("/")) {
    let key = part;
    try {
      key = decodeURIComponent(part);
    } catch {
      // not percent-encoded
    }
    key = key.replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "boolean" || isPlainObject(node) ? (node as JsonSchema) : undefined;
}

/** The subschema whose `keyword` (`$anchor` or `$id`) equals `name`. */
function findNamed(
  root: JsonSchema,
  keyword: "$anchor" | "$id",
  name: string
): JsonSchema | undefined {
  const seen = new Set<unknown>([root]);
  for (const node of seen) {
    if (!isPlainObject(node)) continue;
    if (node[keyword] === name) return node as JsonSchemaObject;
    for (const [child] of subschemas(node)) seen.add(child);
  }
  return undefined;
}

/**
 * Resolves a `$ref` inside the same document: `#`, `#/$defs/Address`, `#anchor`
 * or the `$id` of a subschema. `undefined` when the target is not in it.
 */
export function resolveLocalRef(root: JsonSchema, ref: string): JsonSchema | undefined {
  if (ref === "#") return root;
  if (ref.startsWith("#/")) return followPointer(root, ref.slice(1));
  return ref.startsWith("#")
    ? findNamed(root, "$anchor", ref.slice(1))
    : findNamed(root, "$id", ref);
}
