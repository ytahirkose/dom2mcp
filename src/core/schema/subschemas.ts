import { isPlainObject } from "./guards";

const SINGLE = [
  ["items", "[]"],
  ["additionalProperties", ".*"],
  ["additionalItems", "[]"],
  ["contains", "[]"],
  ["propertyNames", ".(name)"],
  ["not", ""],
  ["if", ""],
  ["then", ""],
  ["else", ""]
] as const;
const LISTS = ["anyOf", "oneOf", "allOf"] as const;
const MAPS = [
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies"
] as const;

/** Direct subschemas of a JSON Schema node, each with the path suffix used in messages. */
export function* subschemas(node: Record<string, unknown>): Generator<[unknown, string]> {
  if (isPlainObject(node.properties)) {
    for (const [key, child] of Object.entries(node.properties)) yield [child, `.${key}`];
  }
  for (const keyword of MAPS) {
    const group = node[keyword];
    if (!isPlainObject(group)) continue;
    for (const [key, child] of Object.entries(group)) {
      yield [child, `.${keyword}[${JSON.stringify(key)}]`];
    }
  }
  for (const tuple of [node.prefixItems, node.items]) {
    if (!Array.isArray(tuple)) continue;
    for (const [i, child] of tuple.entries()) yield [child, `[${i}]`];
  }
  for (const [keyword, suffix] of SINGLE) {
    if (isPlainObject(node[keyword])) yield [node[keyword], suffix];
  }
  for (const keyword of LISTS) {
    const list = node[keyword];
    if (Array.isArray(list)) for (const child of list) yield [child, ""];
  }
}
