import type {
  AgentCallOptions,
  AgentCallResult,
  AgentContextEntry,
  RegisteredToolInfo,
  WebMcpSupportInfo
} from "./types";

/**
 * Minimal structural interface compatible with Playwright `Page` and `Frame`.
 * Allows Playwright, Cursor, and Claude Code test runners to interact with `dom2mcp`
 * without requiring `playwright` as a runtime dependency.
 */
export interface PlaywrightPageLike {
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>;
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
}

/**
 * JSON-serializable subset of `AgentCallOptions` safe to pass across `page.evaluate`.
 */
export type PlaywrightCallOptions = Pick<AgentCallOptions, "timeoutMs" | "source">;

/**
 * Lists all `dom2mcp` tools registered on the target Playwright page via `window.__DOM2MCP__`.
 * Returns `[]` if `dom2mcp` is not mounted on the page.
 */
export async function getPageTools(
  page: PlaywrightPageLike
): Promise<RegisteredToolInfo[]> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        listTools?: () => RegisteredToolInfo[];
      };
    };
    if (!w.__DOM2MCP__ || typeof w.__DOM2MCP__.listTools !== "function") {
      return [];
    }
    return w.__DOM2MCP__.listTools();
  });
}

/**
 * Executes a registered `dom2mcp` tool on the target Playwright page via `window.__DOM2MCP__`.
 */
export async function callPageTool<T = unknown>(
  page: PlaywrightPageLike,
  name: string,
  args: unknown = {},
  options: PlaywrightCallOptions = {}
): Promise<AgentCallResult<T>> {
  const safeOptions: PlaywrightCallOptions = {
    ...(typeof options.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {}),
    source: options.source ?? "playwright"
  };

  return page.evaluate(
    async ({ toolName, toolArgs, callOptions }) => {
      const w = window as unknown as {
        __DOM2MCP__?: {
          callTool?: (
            n: string,
            a?: unknown,
            o?: PlaywrightCallOptions
          ) => Promise<AgentCallResult<T>>;
        };
      };
      if (!w.__DOM2MCP__ || typeof w.__DOM2MCP__.callTool !== "function") {
        return {
          ok: false,
          error: "dom2mcp bridge (window.__DOM2MCP__) is not available on this page",
          code: "BRIDGE_NOT_FOUND",
          auditId: "",
          durationMs: 0
        };
      }
      return w.__DOM2MCP__.callTool(toolName, toolArgs, callOptions);
    },
    { toolName: name, toolArgs: args, callOptions: safeOptions }
  );
}

/**
 * Reads live read-only page context exposed on the target Playwright page via `window.__DOM2MCP__`.
 */
export async function getPageContext(
  page: PlaywrightPageLike
): Promise<Record<string, AgentContextEntry>> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        getContext?: () => Record<string, AgentContextEntry>;
      };
    };
    if (!w.__DOM2MCP__ || typeof w.__DOM2MCP__.getContext !== "function") {
      return {};
    }
    return w.__DOM2MCP__.getContext();
  });
}

/**
 * Inspects native Chrome WebMCP support (`document.modelContext` / `navigator.modelContext`)
 * on the target Playwright page.
 */
export async function detectPageWebMcpSupport(
  page: PlaywrightPageLike
): Promise<WebMcpSupportInfo | null> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        detectWebMcpSupport?: () => WebMcpSupportInfo;
      };
    };
    if (!w.__DOM2MCP__ || typeof w.__DOM2MCP__.detectWebMcpSupport !== "function") {
      return null;
    }
    return w.__DOM2MCP__.detectWebMcpSupport();
  });
}
