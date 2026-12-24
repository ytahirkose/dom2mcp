declare const __DOM2MCP_VERSION__: string | undefined;

export const DOM2MCP_VERSION: string =
  typeof __DOM2MCP_VERSION__ !== "undefined" ? __DOM2MCP_VERSION__ : "0.0.0-dev";

/**
 * Default time limit for one operation on the page (CDP and Playwright). Must exceed the bridge's default 60s
 * human-approval timeout so `tools/call` on a guarded tool is not cut off
 * while the user is still deciding. Override with `DOM2MCP_CDP_TIMEOUT_MS`.
 */
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/**
 * Default time to wait for `window.__DOM2MCP__` after page load. Override with
 * `--wait <ms>` or `DOM2MCP_BRIDGE_TIMEOUT_MS`.
 */
const DEFAULT_BRIDGE_WAIT_MS = 5_000;

/**
 * Largest stdio JSON-RPC message (one line, in UTF-8 bytes, newline excluded)
 * the MCP server buffers. Longer lines are discarded and answered with `-32600`, so a client that
 * never sends a newline cannot grow memory without bound. Override with
 * `DOM2MCP_MAX_MESSAGE_BYTES`.
 */
const DEFAULT_MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

/** Node turns longer timer delays into 1 ms. */
export const MAX_TIMER_MS: number = 2 ** 31 - 1;

function readIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function resolveCallTimeoutMs(): number {
  // 0 would fail every command, so it means "use the default".
  const value = readIntEnv("DOM2MCP_CDP_TIMEOUT_MS") || DEFAULT_CALL_TIMEOUT_MS;
  return Math.min(value, MAX_TIMER_MS);
}

export function resolveMaxMessageSize(): number {
  return readIntEnv("DOM2MCP_MAX_MESSAGE_BYTES") || DEFAULT_MAX_MESSAGE_SIZE;
}

export function resolveBridgeWaitMs(explicit?: number): number {
  const value = explicit ?? readIntEnv("DOM2MCP_BRIDGE_TIMEOUT_MS") ?? DEFAULT_BRIDGE_WAIT_MS;
  return Math.min(value, MAX_TIMER_MS);
}
