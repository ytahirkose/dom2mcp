import type { AgentCallSource, JsonSchemaObject, RegisteredToolInfo } from "../types";
import { copySchema } from "./schema/copy";

/**
 * Target AI provider / protocol format for `exportToolsForProvider`.
 */
export type ToolExportFormat = "mcp" | "openai" | "anthropic" | "vercel-ai";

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
    /** Only present when set on the tool definition. */
    idempotentHint?: boolean;
    /** Only present when set on the tool definition. */
    openWorldHint?: boolean;
    /** WebMCP-specific hint (not part of the MCP spec; clients ignore unknown keys). */
    consequentialHint: boolean;
    /** WebMCP-specific hint; only present (and `true`) when set on the tool definition. */
    untrustedContentHint?: boolean;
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

/**
 * Vercel AI SDK (`generateText` / `streamText`) tool schema descriptor.
 */
export interface VercelAiExportedTool {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
}

/**
 * Executable tool entry compatible with Vercel AI SDK `generateText` / `streamText`.
 *
 * `TSchema` is `JsonSchemaObject` by default. AI SDK v5+ does NOT accept a raw
 * JSON Schema object as `inputSchema`; pass `{ jsonSchema }` (imported from `"ai"`)
 * to `createVercelAITools()` so `inputSchema` is wrapped and `TSchema` becomes the
 * AI SDK `Schema` type.
 */
export interface VercelAiExecutableTool<TSchema = JsonSchemaObject> {
  description: string;
  inputSchema: TSchema;
  execute: (args: unknown, execOptions?: { abortSignal?: AbortSignal }) => Promise<unknown>;
}

/**
 * Options accepted by `createVercelAITools(bridge?, options?)`.
 */
export interface CreateVercelAIToolsOptions<TSchema = JsonSchemaObject> {
  /**
   * Wraps each tool's JSON Schema before it is assigned to `inputSchema`.
   * Pass the `jsonSchema` helper from the `ai` package — AI SDK v5+ rejects raw
   * JSON Schema objects (`asSchema()` only accepts Zod, Standard Schema, or
   * `jsonSchema()` results):
   *
   * ```ts
   * import { jsonSchema, generateText } from "ai";
   * const tools = createVercelAITools(bridge, { jsonSchema });
   * ```
   *
   * Kept as an injected function so `dom2mcp` stays dependency-free.
   */
  jsonSchema?: (schema: JsonSchemaObject) => TSchema;
  /** Audit source tag forwarded to `bridge.callTool` (default: `"bridge"`). */
  source?: AgentCallSource;
  /** Optional caller `AbortSignal` applied to tool executions. */
  signal?: AbortSignal;
  /** Optional per-call timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional allowlist of original tool names to include. */
  include?: readonly string[];
  /** Optional denylist of original tool names to exclude. */
  exclude?: readonly string[];
  /**
   * Throw an Error when `bridge.callTool` returns `{ ok: false }` so Vercel AI SDK
   * marks the tool result as an error (default: `true`). Set `false` to return the
   * raw `AgentCallResult` object.
   */
  throwOnError?: boolean;
  /**
   * Rewrite tool names outside `^[a-zA-Z0-9_-]{1,64}$` using
   * `createProviderToolNameMap` while routing `execute` back to the original name
   * (default: `true`).
   */
  rewriteNames?: boolean;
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
export function createProviderToolNameMap(names: readonly string[]): Map<string, string> {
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
    // A copy: callers adapt the schema (OpenAI strict mode), and the registered one is frozen.
    return copySchema(schema);
  }
  return { type: "object", properties: {} };
}

/**
 * MCP (2025-11-25) requires `outputSchema` to describe an object (`type: "object"`
 * at the root). Other shapes are dropped from MCP tool descriptors.
 */
export function isObjectOutputSchema(schema: unknown): schema is JsonSchemaObject {
  return (
    typeof schema === "object" &&
    schema !== null &&
    !Array.isArray(schema) &&
    (schema as { type?: unknown }).type === "object"
  );
}

function toMcpExportedTool(tool: RegisteredToolInfo): McpExportedTool {
  return {
    name: tool.name,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    description: tool.description,
    inputSchema: normalizeParametersSchema(tool.inputSchema),
    ...(isObjectOutputSchema(tool.outputSchema)
      ? { outputSchema: copySchema(tool.outputSchema) }
      : {}),
    annotations: {
      readOnlyHint: tool.readOnlyHint,
      destructiveHint: tool.destructive,
      ...(tool.idempotentHint !== undefined ? { idempotentHint: tool.idempotentHint } : {}),
      ...(tool.openWorldHint !== undefined ? { openWorldHint: tool.openWorldHint } : {}),
      consequentialHint: tool.consequentialHint,
      ...(tool.untrustedContentHint ? { untrustedContentHint: true } : {})
    }
  };
}

function toOpenAiExportedTool(tool: RegisteredToolInfo, providerName: string): OpenAiExportedTool {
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

function toVercelAiExportedTool(
  tool: RegisteredToolInfo,
  providerName: string
): VercelAiExportedTool {
  return {
    name: providerName,
    description: tool.description,
    inputSchema: normalizeParametersSchema(tool.inputSchema)
  };
}

/**
 * Exports registered `dom2mcp` tools into provider-specific JSON tool schemas
 * for MCP (`'mcp'`), OpenAI (`'openai'`), Anthropic (`'anthropic'`), or
 * Vercel AI SDK (`'vercel-ai'`).
 *
 * OpenAI, Anthropic, and Vercel AI SDK exports rewrite tool names outside
 * `^[a-zA-Z0-9_-]{1,64}$` via `createProviderToolNameMap()`; use that map to
 * translate provider tool calls back to the original dom2mcp tool names.
 * MCP exports keep names unchanged.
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
  format: "vercel-ai"
): VercelAiExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: ToolExportFormat
): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[] | VercelAiExportedTool[];
export function exportToolsForProvider(
  tools: readonly RegisteredToolInfo[],
  format: ToolExportFormat
): McpExportedTool[] | OpenAiExportedTool[] | AnthropicExportedTool[] | VercelAiExportedTool[] {
  switch (format) {
    case "mcp":
      return tools.map(toMcpExportedTool);
    case "openai": {
      const names = createProviderToolNameMap(tools.map((tool) => tool.name));
      return tools.map((tool) => toOpenAiExportedTool(tool, names.get(tool.name) ?? tool.name));
    }
    case "anthropic": {
      const names = createProviderToolNameMap(tools.map((tool) => tool.name));
      return tools.map((tool) => toAnthropicExportedTool(tool, names.get(tool.name) ?? tool.name));
    }
    case "vercel-ai": {
      const names = createProviderToolNameMap(tools.map((tool) => tool.name));
      return tools.map((tool) => toVercelAiExportedTool(tool, names.get(tool.name) ?? tool.name));
    }
    default:
      throw new Error(
        `dom2mcp: unsupported tool export format "${String(format)}" (expected "mcp", "openai", "anthropic", or "vercel-ai")`
      );
  }
}
