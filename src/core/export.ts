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

function toOpenAiExportedTool(tool: RegisteredToolInfo): OpenAiExportedTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: normalizeParametersSchema(tool.inputSchema)
    }
  };
}

function toAnthropicExportedTool(tool: RegisteredToolInfo): AnthropicExportedTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: normalizeParametersSchema(tool.inputSchema)
  };
}

/**
 * Exports registered `dom2mcp` tools into provider-specific JSON tool schemas
 * for MCP (`'mcp'`), OpenAI (`'openai'`), or Anthropic (`'anthropic'`).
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
    case "openai":
      return tools.map(toOpenAiExportedTool);
    case "anthropic":
      return tools.map(toAnthropicExportedTool);
    default:
      throw new Error(
        `dom2mcp: unsupported tool export format "${String(format)}" (expected "mcp", "openai", or "anthropic")`
      );
  }
}
