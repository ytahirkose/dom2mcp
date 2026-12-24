import { isObjectOutputSchema } from "../../core/export";
import type { RegisteredToolInfo } from "../../types";
import { cleanText, toTerminalJson, warn } from "../text";
import { isRecord } from "./jsonrpc";
import { CONTEXT_TOOL_NAME } from "./protocol";

/** MCP tool-name rule (2025-11-25), also enforced by `registerTool` in the page. */
const TOOL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

const MAX_TOOL_TITLE_LENGTH = 256;

const MAX_TOOL_DESCRIPTION_LENGTH = 4096;

/** Longest string kept inside an input/output schema (descriptions, enum values, ...). */
const MAX_SCHEMA_STRING_LENGTH = 4096;

/** Largest input/output schema (serialized JSON, UTF-16 code units) forwarded to the client. */
const MAX_TOOL_SCHEMA_SIZE = 64 * 1024;

const MAX_TOOL_SCHEMA_DEPTH = 32;

class ToolSchemaRejected extends Error {}

/**
 * Cleans every string value and property name of a page-supplied schema like
 * tool descriptions (`pattern` values are kept: changing them would change
 * validation). Throws `ToolSchemaRejected` for schemas that are too deep or too
 * large.
 */
function cleanToolSchema(value: unknown, depth = 0): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH)
    throw new ToolSchemaRejected(`is nested more than ${MAX_TOOL_SCHEMA_DEPTH} levels`);
  if (typeof value === "string") return cleanText(value, MAX_SCHEMA_STRING_LENGTH, true);
  if (Array.isArray(value)) return value.map((item) => cleanToolSchema(item, depth + 1));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      cleanText(key, MAX_TOOL_TITLE_LENGTH, false),
      key === "pattern" && typeof item === "string" ? item : cleanToolSchema(item, depth + 1)
    ])
  );
}

/**
 * MCP clients refuse the whole tool list when one object schema has another shape than
 * `{type: "object", properties?: {name: object}, required?: string[]}`.
 */
function toObjectSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) throw new ToolSchemaRejected("is not a JSON Schema object");
  const { type = "object", properties, required } = schema;
  if (type !== "object") throw new ToolSchemaRejected('does not have type "object"');
  if (properties !== undefined && !isRecord(properties)) {
    throw new ToolSchemaRejected("has invalid properties");
  }
  if (
    required !== undefined &&
    !(Array.isArray(required) && required.every((name) => typeof name === "string"))
  ) {
    throw new ToolSchemaRejected("has an invalid required list");
  }
  const propertyEntries = Object.entries(properties ?? {}).map(([name, property]) => {
    // `true` and `false` are valid schemas, but clients expect objects here.
    if (typeof property === "boolean") return [name, property ? {} : { not: {} }];
    if (!isRecord(property)) throw new ToolSchemaRejected("has invalid properties");
    return [name, property];
  });
  return {
    ...schema,
    type,
    ...(properties === undefined ? {} : { properties: Object.fromEntries(propertyEntries) })
  };
}

/**
 * The output schema as the client sees it. Until 2025-11-25 it had to describe an object, so other
 * schemas are only announced to clients of later revisions.
 */
function toOutputSchema(schema: unknown, modern: boolean): Record<string, unknown> | undefined {
  if (isObjectOutputSchema(schema)) {
    return cleanToolSchema(toObjectSchema(schema)) as Record<string, unknown>;
  }
  return modern && isRecord(schema)
    ? (cleanToolSchema(schema) as Record<string, unknown>)
    : undefined;
}

export interface McpToolDescriptor {
  name: string;
  outputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Throws `ToolSchemaRejected` when the tool cannot be offered to MCP clients. */
function toMcpToolDescriptor(tool: RegisteredToolInfo, modern: boolean): McpToolDescriptor {
  const title = cleanText(tool.title, MAX_TOOL_TITLE_LENGTH, false);
  const inputSchema = cleanToolSchema(
    toObjectSchema(tool.inputSchema ?? { type: "object", properties: {} })
  );
  const outputSchema = toOutputSchema(tool.outputSchema, modern);
  if (JSON.stringify([inputSchema, outputSchema ?? null]).length > MAX_TOOL_SCHEMA_SIZE) {
    throw new ToolSchemaRejected(`has more than ${MAX_TOOL_SCHEMA_SIZE} characters`);
  }
  return {
    name: tool.name,
    ...(title ? { title } : {}),
    description: cleanText(tool.description, MAX_TOOL_DESCRIPTION_LENGTH, true),
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    annotations: {
      readOnlyHint: Boolean(tool.readOnlyHint),
      destructiveHint: Boolean(tool.destructive),
      ...(typeof tool.idempotentHint === "boolean" ? { idempotentHint: tool.idempotentHint } : {}),
      ...(typeof tool.openWorldHint === "boolean" ? { openWorldHint: tool.openWorldHint } : {})
    }
  };
}

const MAX_TOOLS = 512;
/** Largest `tools/list` payload (serialized JSON, UTF-16 code units), about 250k tokens. */
const MAX_TOOL_LIST_SIZE = 1024 * 1024;

/** Turns the page's (untrusted) tool list into MCP tools; one bad entry never hides the others. */
export function toMcpToolList(pageTools: unknown, modern: boolean): McpToolDescriptor[] {
  const byName = new Map<string, McpToolDescriptor>();
  for (const tool of Array.isArray(pageTools) ? pageTools : []) {
    const name: unknown = tool?.name;
    if (name === CONTEXT_TOOL_NAME) continue;
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
      warn(`Skipping page tool with an invalid name: ${toTerminalJson(String(name)).slice(0, 80)}`);
      continue;
    }
    if (byName.has(name)) {
      warn(`Skipping page tool ${name}: the name is already in use`);
      continue;
    }
    try {
      byName.set(name, toMcpToolDescriptor(tool as RegisteredToolInfo, modern));
    } catch (error) {
      if (!(error instanceof ToolSchemaRejected)) throw error;
      warn(`Skipping page tool ${name}: its input/output schema ${error.message}`);
    }
  }

  // Deterministic order (by name) so clients can cache / diff tool lists.
  const sorted = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  let size = 0;
  const kept = sorted.filter((tool, index) => {
    size += JSON.stringify(tool).length;
    return index < MAX_TOOLS && size <= MAX_TOOL_LIST_SIZE;
  });
  if (kept.length < sorted.length) {
    warn(
      `Listing ${kept.length} of ${sorted.length} page tools (limits: ${MAX_TOOLS} tools, ${MAX_TOOL_LIST_SIZE} characters)`
    );
  }
  return kept;
}
