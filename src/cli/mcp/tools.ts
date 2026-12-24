import { validateAgainstJsonSchema } from "../../core/schema/validate-json-schema";
import type { PlaywrightPageLike } from "../../playwright";
import { getPageContext, getPageTools } from "../../playwright";
import type { AgentCallResult } from "../../types";
import { PageError } from "../browser/errors";
import { abortPageCall, startPageCall } from "../page-call";
import { cleanText, errorMessage, warn } from "../text";
import { INVALID_PARAMS, isRecord, RpcError } from "./jsonrpc";
import { BUILTIN_GET_CONTEXT_TOOL, CONTEXT_TOOL_NAME } from "./protocol";
import type { McpToolDescriptor } from "./tool-descriptor";
import { toMcpToolList } from "./tool-descriptor";

const MAX_ERROR_LENGTH = 16 * 1024;

export interface CallToolContext {
  modern: boolean;
  headed: boolean;
  /** Identifies the call for `abortPageCall()`. */
  callId: string;
}

type OutputSchemas = Map<string, McpToolDescriptor["outputSchema"]>;

/** Per page: tool name -> outputSchema as last announced, which is what clients validate against. */
const announcedSchemas = {
  legacy: new WeakMap<object, OutputSchemas>(),
  modern: new WeakMap<object, OutputSchemas>()
};

async function listPageTools(page: PlaywrightPageLike, modern: boolean) {
  const tools = toMcpToolList(await getPageTools(page), modern);
  const schemas: OutputSchemas = new Map(tools.map((tool) => [tool.name, tool.outputSchema]));
  announcedSchemas[modern ? "modern" : "legacy"].set(page, schemas);
  return { tools, schemas };
}

export async function listTools(
  page: PlaywrightPageLike,
  modern: boolean
): Promise<Record<string, unknown>> {
  const { tools } = await listPageTools(page, modern);
  return {
    tools: [...tools, BUILTIN_GET_CONTEXT_TOOL].sort((a, b) => (a.name < b.name ? -1 : 1))
  };
}

async function getOutputSchema(page: PlaywrightPageLike, name: string, modern: boolean) {
  const announced = announcedSchemas[modern ? "modern" : "legacy"].get(page);
  if (announced?.has(name)) return announced.get(name);
  return (await listPageTools(page, modern)).schemas.get(name);
}

function textResult(text: string, isError: boolean) {
  return { isError, content: [{ type: "text", text }] };
}

function pageErrorResult(error: PageError) {
  const note = error.mayHaveRun
    ? " The tool may have run and its action may have happened: do not retry it automatically, read the page state first."
    : "";
  return textResult(`[${error.code}] ${error.message}${note}`, true);
}

function schemaViolation(schema: Record<string, unknown>, data: unknown): string | null {
  try {
    return validateAgainstJsonSchema(schema, data, "result");
  } catch (error) {
    return `result: ${errorMessage(error)}`; // e.g. a recursive schema that is nested too deeply
  }
}

function successResult(
  name: string,
  data: unknown,
  outputSchema: Record<string, unknown> | undefined
) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  const violation = outputSchema ? schemaViolation(outputSchema, data) : null;
  if (violation) {
    // MCP: structuredContent MUST match the announced schema, and SDK clients throw the result
    // away otherwise, so the value is reported as a tool error.
    const message = `[OUTPUT_SCHEMA_MISMATCH] Tool "${name}" returned a value that does not match its outputSchema (${cleanText(violation, 1_024, false)}).`;
    warn(message);
    return textResult(
      `${message} The tool DID run and its action has already happened; do not retry it. Returned value:\n${text}`,
      true
    );
  }
  // The text block stays for clients that only read `content`. Values that are not objects are
  // only allowed as structuredContent since 2026-07-28, which is when they can have a schema.
  const structured = outputSchema !== undefined || isRecord(data);
  return { ...textResult(text, false), ...(structured ? { structuredContent: data } : {}) };
}

function failureResult(result: AgentCallResult, headed: boolean) {
  const code = typeof result.code === "string" ? `[${cleanText(result.code, 64, false)}] ` : "";
  const message = cleanText(result.error, MAX_ERROR_LENGTH, true) || "Tool execution failed";
  const hint =
    result.code === "APPROVAL_TIMEOUT" && !headed
      ? "\nThe browser is headless, so nobody can approve. The user can restart dom2mcp with --headed."
      : "";
  return textResult(`${code}${message}${hint}`, true);
}

export async function callTool(
  getPage: () => Promise<PlaywrightPageLike>,
  params: Record<string, unknown>,
  { modern, headed, callId }: CallToolContext
): Promise<Record<string, unknown>> {
  const { name } = params;
  if (typeof name !== "string" || !name) {
    throw new RpcError(INVALID_PARAMS, "Missing required parameter: name");
  }
  if (params.arguments !== undefined && !isRecord(params.arguments)) {
    throw new RpcError(INVALID_PARAMS, "Invalid parameter: arguments must be an object");
  }

  let page: PlaywrightPageLike | undefined;
  try {
    page = await getPage();
    if (name === CONTEXT_TOOL_NAME) {
      return textResult(JSON.stringify(await getPageContext(page), null, 2), false);
    }
    // Read before the call: afterwards a failure here would hide the result of a tool that ran.
    const outputSchema = await getOutputSchema(page, name, modern);
    const result: unknown = await startPageCall(page, callId, name, params.arguments ?? {});
    if (!isRecord(result)) throw new Error("the page returned an invalid tool result");
    if (result.ok) return successResult(name, result.data ?? null, outputSchema);
    if (result.code === "TOOL_NOT_FOUND") {
      throw new RpcError(INVALID_PARAMS, `Unknown tool: ${cleanText(name, 128, false)}`);
    }
    return failureResult(result as unknown as AgentCallResult, headed);
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (error instanceof PageError) {
      // Nobody waits for this call any more, so it should not go on in the background.
      if (page && error.code === "PAGE_TIMEOUT") {
        abortPageCall(page, callId).catch(() => undefined);
      }
      return pageErrorResult(error);
    }
    return textResult(
      `tools/call failed: ${cleanText(errorMessage(error), MAX_ERROR_LENGTH, true)}`,
      true
    );
  }
}
