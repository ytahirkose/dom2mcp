import type { JsonSchemaObject } from "../../types";

export const EMPTY_OBJECT_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
  additionalProperties: false
};

/**
 * Advertised schema for tools registered without an `inputSchema`. Such tools
 * accept any arguments at runtime (see `validateArgs`), so the advertised
 * schema must be permissive too.
 */
export const PERMISSIVE_OBJECT_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {},
  additionalProperties: true
};
