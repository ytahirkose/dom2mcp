import type { PlaywrightPageLike } from "../../playwright";
import { connectToPage } from "../browser/connect";
import { cleanText, errorMessage } from "../text";
import type { Dom2McpPageSession } from "../types";
import { isModernRequest, SERVER_INFO, toModernResult } from "./era";
import {
  errorResponse,
  INTERNAL_ERROR,
  isRequestId,
  METHOD_NOT_FOUND,
  RpcError,
  requestParams
} from "./jsonrpc";
import {
  LATEST_LEGACY_MCP_VERSION,
  LEGACY_MCP_VERSIONS,
  MODERN_MCP_VERSIONS,
  SERVER_CAPABILITIES,
  serverInstructions
} from "./protocol";
import { listResources, readResource } from "./resources";
import { callTool, listTools } from "./tools";
import type { Dom2McpServerOptions, JsonRpcRequest, JsonRpcResponse } from "./types";

export interface RequestContext {
  getPage: () => Promise<PlaywrightPageLike>;
  headed: boolean;
  /** Identifies the page call of a `tools/call` request. */
  callId: string;
}

async function handleMethod(
  method: string,
  params: Record<string, unknown>,
  modern: boolean,
  { getPage, headed, callId }: RequestContext
): Promise<object> {
  switch (method) {
    case "tools/list":
      return listTools(await getPage(), modern);
    case "tools/call":
      return callTool(getPage, params, { modern, headed, callId });
    case "resources/list":
      return listResources(await getPage());
    case "resources/read":
      return readResource(getPage, params.uri, modern);
    case "resources/templates/list":
      return { resourceTemplates: [] };
  }
  if (modern && method === "server/discover") {
    return {
      supportedVersions: MODERN_MCP_VERSIONS,
      capabilities: SERVER_CAPABILITIES,
      instructions: serverInstructions(headed)
    };
  }
  if (!modern && method === "ping") return {};
  if (!modern && method === "initialize") {
    // Echo the client's version when supported, otherwise offer the latest one.
    const requested = String(params.protocolVersion);
    return {
      protocolVersion: LEGACY_MCP_VERSIONS.includes(requested)
        ? requested
        : LATEST_LEGACY_MCP_VERSION,
      capabilities: SERVER_CAPABILITIES,
      serverInfo: SERVER_INFO,
      instructions: serverInstructions(headed)
    };
  }
  throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
}

/** Answers one request; `null` for notifications. Never rejects. */
export async function answerRequest(
  request: JsonRpcRequest,
  context: RequestContext
): Promise<JsonRpcResponse | null> {
  const { id, method } = request;
  if (!isRequestId(id)) return null;
  const params = requestParams(request);
  try {
    const modern = isModernRequest(method, params);
    const result = await handleMethod(method, params, modern, context);
    return { jsonrpc: "2.0", id, result: modern ? toModernResult(method, result) : result };
  } catch (error) {
    if (error instanceof RpcError) return errorResponse(id, error);
    const message = cleanText(errorMessage(error), 4_096, true);
    return errorResponse(id, new RpcError(INTERNAL_ERROR, `${method} failed: ${message}`));
  }
}

/** Opens the browser session for `options`; shared by the server and `handleMcpMessage()`. */
export function openServerSession(options: Dom2McpServerOptions): Promise<Dom2McpPageSession> {
  const { url, page, connectPage = connectToPage, ...connectOptions } = options;
  if (!url) return Promise.reject(new Error("No target URL or page instance provided."));
  return connectPage(url, connectOptions);
}

/**
 * Handles a single JSON-RPC 2.0 MCP message in a page session of its own.
 * Returns `null` for notifications (requests without `id`).
 */
export async function handleMcpMessage(
  request: JsonRpcRequest,
  deps: Dom2McpServerOptions = {}
): Promise<JsonRpcResponse | null> {
  let session: Dom2McpPageSession | undefined;
  const getPage = async (): Promise<PlaywrightPageLike> => {
    if (deps.page) return deps.page;
    session ??= await openServerSession(deps);
    return session.page;
  };
  try {
    return await answerRequest(request, { getPage, headed: Boolean(deps.headed), callId: "1" });
  } finally {
    await session?.close().catch(() => undefined);
  }
}
