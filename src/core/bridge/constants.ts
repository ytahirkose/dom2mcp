declare const __DOM2MCP_VERSION__: string | undefined;

// Injected from package.json by tsdown (build) and vitest (tests).
export const DOM2MCP_VERSION: string =
  typeof __DOM2MCP_VERSION__ !== "undefined" ? __DOM2MCP_VERSION__ : "0.0.0-dev";

export const TOOL_NAME_RE: RegExp = /^[a-zA-Z0-9._-]{1,128}$/;

export const CONTEXT_RESOURCE_PREFIX = "dom2mcp://context/";

export const MAX_TIMEOUT_MS = 2_147_483_647;

export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000;

export const DEFAULT_MAX_AUDIT_ENTRIES = 200;

export const DEFAULT_CONTEXT_TOOL_NAME = "get_page_context";

export const RATE_WINDOW_MS = 60_000;
