import type {
  AgentCallOptions,
  AgentCallResult,
  AgentContextEntry,
  McpResourceContent,
  McpResourceDescriptor,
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

/**
 * Waits until `window.__DOM2MCP__.whenReady()` settles (bounded by optional `timeoutMs`).
 * Returns `true` when readiness settled within the timeout (or if `whenReady` is absent
 * on an older bridge), and `false` if the timeout elapsed first.
 */
export async function waitForPageReady(
  page: PlaywrightPageLike,
  timeoutMs = 5_000
): Promise<boolean> {
  return page.evaluate(async (limitMs) => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        whenReady?: () => Promise<void>;
      };
    };
    if (!w.__DOM2MCP__ || typeof w.__DOM2MCP__.whenReady !== "function") {
      return true;
    }
    if (limitMs <= 0 || !Number.isFinite(limitMs)) {
      await w.__DOM2MCP__.whenReady();
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        w.__DOM2MCP__.whenReady().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), limitMs);
        })
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }, timeoutMs);
}

/**
 * Lists active page context entries exposed as MCP Resources via `window.__DOM2MCP__.listResources()`.
 * Falls back to deriving resource descriptors from `getContext()` on older bridges.
 */
export async function listPageResources(
  page: PlaywrightPageLike
): Promise<McpResourceDescriptor[]> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        listResources?: () => McpResourceDescriptor[];
        getContext?: () => Record<string, AgentContextEntry>;
      };
    };
    if (!w.__DOM2MCP__) {
      return [];
    }
    if (typeof w.__DOM2MCP__.listResources === "function") {
      return w.__DOM2MCP__.listResources();
    }
    if (typeof w.__DOM2MCP__.getContext === "function") {
      const ctx = w.__DOM2MCP__.getContext();
      return Object.keys(ctx).map((key) => {
        const entry = ctx[key];
        return {
          uri: `dom2mcp://context/${encodeURIComponent(key)}`,
          name: key,
          ...(entry?.description !== undefined ? { description: entry.description } : {}),
          mimeType: "application/json" as const
        };
      });
    }
    return [];
  });
}

/**
 * Reads a single sanitized page context MCP Resource by URI (`dom2mcp://context/<encoded-key>`).
 * Returns `null` when the bridge is absent or the resource URI is unknown.
 */
export async function readPageResource(
  page: PlaywrightPageLike,
  uri: string
): Promise<McpResourceContent | null> {
  return page.evaluate((resourceUri) => {
    const w = window as unknown as {
      __DOM2MCP__?: {
        readResource?: (u: string) => McpResourceContent | null;
        getContext?: () => Record<string, AgentContextEntry>;
      };
    };
    if (!w.__DOM2MCP__) {
      return null;
    }
    if (typeof w.__DOM2MCP__.readResource === "function") {
      return w.__DOM2MCP__.readResource(resourceUri);
    }
    if (
      typeof w.__DOM2MCP__.getContext === "function" &&
      resourceUri.startsWith("dom2mcp://context/")
    ) {
      const encoded = resourceUri.slice("dom2mcp://context/".length);
      if (!encoded) return null;
      let key: string;
      try {
        key = decodeURIComponent(encoded);
      } catch {
        return null;
      }
      const ctx = w.__DOM2MCP__.getContext();
      if (!Object.prototype.hasOwnProperty.call(ctx, key)) return null;
      const entry = ctx[key];
      const text = JSON.stringify(entry?.value === undefined ? null : entry.value, null, 2);
      return {
        uri: `dom2mcp://context/${encodeURIComponent(key)}`,
        mimeType: "application/json" as const,
        text
      };
    }
    return null;
  }, uri);
}
