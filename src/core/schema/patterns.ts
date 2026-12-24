import { compilePattern, patternRisk } from "../redos";
import { isPlainObject, isStandardSchema, isZodLikeSchema } from "./guards";
import { htmlPatternNodes } from "./html-patterns";
import { resolveLocalRef } from "./refs";
import { subschemas } from "./subschemas";

export const MAX_SCHEMA_PATTERN_LENGTH = 256;

// Typed locally: the library must not depend on Node types (see tsconfig.browser.json).
declare const process: { env?: Record<string, string | undefined> } | undefined;

function isProductionBuild(): boolean {
  try {
    // Bundlers replace `process.env.NODE_ENV`; guarded for browsers without `process`.
    return typeof process !== "undefined" && process.env?.NODE_ENV === "production";
  } catch {
    return false;
  }
}

const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "null", "array", "object"]);

/** Keywords (and misspellings) of `node` that `validateArgs` does not enforce. */
function unenforcedKeywords(
  node: Record<string, unknown>,
  root: Record<string, unknown>
): string[] {
  const found = [
    "unevaluatedProperties",
    "unevaluatedItems",
    "$dynamicRef",
    "$recursiveRef"
  ].filter((keyword) => node[keyword] !== undefined);
  const { $ref: ref, type } = node;
  if (typeof ref === "string" && !ref.startsWith("#") && !resolveLocalRef(root, ref)) {
    found.push(`$ref ${JSON.stringify(ref)}`);
  }
  for (const name of Array.isArray(type) ? type : [type]) {
    if (name !== undefined && !JSON_TYPES.has(name as string)) {
      found.push(`type ${JSON.stringify(name)}`);
    }
  }
  if (node.enum !== undefined && !Array.isArray(node.enum)) found.push("enum (not an array)");
  return found;
}

/** Why the ReDoS / length guard refuses `node.pattern`, if it does. */
function rejectedPatternReason(node: Record<string, unknown>): string | undefined {
  const { pattern, maxLength } = node;
  if (typeof pattern !== "string") return undefined;
  if (pattern.length > MAX_SCHEMA_PATTERN_LENGTH) {
    return `is longer than ${MAX_SCHEMA_PATTERN_LENGTH} characters`;
  }
  const unicode = htmlPatternNodes.has(node);
  if (!compilePattern(pattern, unicode)) return undefined;
  const risk = patternRisk(pattern, typeof maxLength === "number" ? maxLength : undefined, unicode);
  if (!risk) return undefined;
  const hint = risk.startsWith("polynomial") ? "; set a maxLength within that limit" : "";
  return `can backtrack catastrophically (ReDoS guard: ${risk}${hint})`;
}

const warnedKeys = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(message);
}

/**
 * Development-only: warns once per tool + property when `validateArgs` would refuse a
 * plain JSON Schema `pattern` (ReDoS / length guard) or not enforce a keyword, so the
 * problem shows up at registration instead of on an agent call. Zod and Standard
 * Schema validators check their input themselves. No-op when
 * `NODE_ENV === "production"`; never changes behaviour.
 */
export function warnRejectedSchemaPatterns(toolName: string, schema: unknown): void {
  if (isProductionBuild() || !isPlainObject(schema)) return;
  if (isZodLikeSchema(schema) || isStandardSchema(schema)) return;
  if (typeof console === "undefined" || typeof console.warn !== "function") return;
  const seen = new WeakSet<object>();
  const visit = (node: unknown, path: string, depth: number): void => {
    if (!isPlainObject(node) || seen.has(node) || depth > 32) return;
    seen.add(node);
    const reason = rejectedPatternReason(node);
    if (reason) {
      warnOnce(
        `${toolName}\u0000${path}`,
        `[dom2mcp] Tool "${toolName}": schema pattern at ${path} ${reason}, so affected calls fail with VALIDATION_ERROR. ` +
          "Make it unambiguous: alternatives that cannot match the same text, a delimiter after each " +
          "repeated part, or a character class (e.g. (a|a)+ -> a+, (\\w|\\d)+ -> \\w+, (a+){2,9} -> a{2,}, " +
          "a*a*b -> a*b), and give the string a maxLength."
      );
    }
    const ignored = unenforcedKeywords(node, schema);
    if (ignored.length > 0) {
      warnOnce(
        `${toolName}\u0000${path}\u0000keywords`,
        `[dom2mcp] Tool "${toolName}": the schema at ${path} uses ${ignored.join(", ")}, which dom2mcp does not check. ` +
          "Check it in the handler, or use a Zod / Standard Schema validator."
      );
    }
    for (const [child, suffix] of subschemas(node)) visit(child, path + suffix, depth + 1);
  };
  visit(schema, "args", 0);
}
