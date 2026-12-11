import type { JsonSchemaObject, RegisteredToolInfo } from "../types";

/**
 * Target AI provider / protocol format for `exportToolsForProvider`.
 */
export type ToolExportFormat = "mcp" | "openai" | "anthropic";

/**
 * Model Context Protocol (MCP) tool descriptor.
 */
export interface McpExportedTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    consequentialHint: boolean;
  };
}

/**
 * OpenAI Chat Completions / Responses API function tool descriptor.
 */
export interface OpenAiExportedTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonSchemaObject;
  };
}

/**
 * Anthropic Messages API tool descriptor.
 */
export interface AnthropicExportedTool {
  name: string;
  description: string;
  input_schema: JsonSchemaObject;
}

const PROVIDER_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const PROVIDER_TOOL_NAME_MAX = 64;

function hashName(name: string): string {
  // FNV-1a 32-bit — deterministic, dependency-free, good enough for suffixing.
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function withHashSuffix(base: string, original: string): string {
  const suffix = `_${hashName(original)}`;
  return `${base.slice(0, PROVIDER_TOOL_NAME_MAX - suffix.length)}${suffix}`;
}

/**
 * Builds a deterministic mapping from dom2mcp tool names to names accepted by
 * OpenAI and Anthropic (`^[a-zA-Z0-9_-]{1,64}$`).
 *
 * - Valid names are kept unchanged.
 * - Disallowed characters (e.g. `.` in `cart.add`) are replaced with `_`.
 * - Names longer than 64 characters are truncated and suffixed with an 8-char hash.
 * - If a rewritten name collides with another tool's name, it is suffixed with a
 *   hash of the original name.
 *
 * Returns a `Map<originalName, providerName>`. Use it (or its inverse) to route a
 * provider's tool call back to `bridge.callTool(originalName, ...)`.
 */
export function createProviderToolNameMap(
  names: readonly string[]
): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();

  // Valid names claim their slot first so they are never renamed.
  for (const name of names) {
    if (PROVIDER_TOOL_NAME_RE.test(name) && !result.has(name)) {
      result.set(name, name);
      used.add(name);
    }
  }

  for (const name of names) {
    if (result.has(name)) continue;
    let candidate = name.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (candidate.length === 0) {
      candidate = "tool";
    }
    if (candidate.length > PROVIDER_TOOL_NAME_MAX) {
      candidate = withHashSuffix(candidate, name);
    }
    if (used.has(candidate)) {
      candidate = withHashSuffix(candidate, name);
    }
    if (used.has(candidate) || !PROVIDER_TOOL_NAME_RE.test(candidate)) {
      throw new Error(
        `dom2mcp: cannot derive a unique OpenAI/Anthropic-compatible name for tool "${name}" (must match /^[a-zA-Z0-9_-]{1,64}$/)`
      );
    }
    result.set(name, candidate);
    used.add(candidate);
  }

  return result;
}

function normalizeParametersSchema(schema: JsonSchemaObject | undefined): JsonSchemaObject {
  if (schema && typeof schema === "object") {
    return schema;
  }
  return { type: "object", properties: {} };
}

function toMcpExportedTool(tool: RegisteredToolInfo): McpExportedTool {
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: normalizeParametersSchema(tool.inputSchema),
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    annotations: {
      readOnlyHint: tool.readOnlyHint,
      destructiveHint: tool.destructive,
      consequentialHint: tool.consequentialHint
    }
  };
}

function toOpenAiExportedTool(
  tool: RegisteredToolInfo,
  providerName: string
): OpenAiExportedTool {
  return {
    type: "function",
    function: {
      name: providerName,
      description: tool.description,
      parameters: normalizeParametersSchema(tool.inputSchema)
    }
  };
}

function toAnthropicExportedTool(
  tool: RegisteredToolInfo,
  providerName: string
): AnthropicExportedTool {
  return {
    name: providerName,
    description: tool.description,
    input_schema: normalizeParametersSchema(tool.inputSchema)
  };
}

/**
 * Exports registered `dom2mcp` tools into provider-specific JSON tool schemas
 * for MCP (`'mcp'`), OpenAI (`'openai'`), or Anthropic (`'anthropic'`).
 *
 * OpenAI and Anthropic only accept tool names matching `^[a-zA-Z0-9_-]{1,64}$`,
 * so names containing `.` or longer than 64 characters are rewritten via
 * `createProviderToolNameMap()`; use that map to translate provider tool calls
 * back to the original dom2mcp tool names. MCP exports keep names unchanged.
 */
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: "mcp"
): McpExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: "openai"
): OpenAiExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: "anthropic"
): AnthropicExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: ToolExportFormat
): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: ToolExportFormat
): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[] {
  switch (format) {
    case "mcp":
      return tools.map(toMcpExportedTool);
    case "openai": {
      const names = createProviderToolNameMap(tools.map((tool) => tool.name));
      return tools.map((tool) => toOpenAiExportedTool(tool, names.get(tool.name) ?? tool.name));
    }
    case "anthropic": {
      const names = createProviderToolNameMap(tools.map((tool) => tool.name));
      return tools.map((tool) =>
        toAnthropicExportedTool(tool, names.get(tool.name) ?? tool.name)
      );
    }
    default:
      throw new Error(
        `dom2mcp: unsupported tool export format "${String(format)}" (expected "mcp", "openai", or "anthropic")`
      );
  }
}
